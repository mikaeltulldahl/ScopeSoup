// A proposed restructuring from triage, decided on the item page (`POST /api/proposal`, #395): the list is checked against the
// Items as they are, then carried out; a failure at any write, or a store lost there, does nothing twice and loses nothing. Names are
// synthetic.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { itemTextHash } from "../core/answerReuse.ts";
import type { ItemPage } from "../core/views.ts";
import type { DoneOp, RestructureOp } from "../model/restructure.ts";
import type { Change, Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { loadJobs, parkedOf, saveJobs } from "../orchestrator/jobs.ts";
import { restructuringOf } from "../orchestrator/restructure.ts";
import type { LogLineInput, NewWork, WorkPatch, WorkPort, WriteOutcome, WritePort } from "../ports/host.ts";
import { loadAnswers } from "../store/answers.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { arrives, signal } from "../testing/arrives.ts";
import type { ServerOptions } from "./server.ts";
import { createServer } from "./server.ts";

const AT = "2026-11-18T09:00:00.000Z";
const ID = "abc12345";
const REASON = "Triage proposes to restructure the Item.";
const ref = (id: string): Ref => ({ host: "fake", kind: "work", id });
const KEY = refKey(ref("7"));

const TEXT_7 = { title: "Change the file format", body: "Everything about the format.\n\nOld files stay readable.", verification: "The suite passes." };
const TEXT_9 = { title: "Read old files", body: "Old files open.", verification: "A test opens one." };

/** A host that keeps its Items, whose writes can fail: before they are made, or after (made, but the answer lost). */
class FakeHost {
  items = new Map<string, WorkItem>();
  made: NewWork[] = [];
  writes: string[] = [];
  logs: { id: string; line: LogLineInput }[] = [];
  fail: { at: number; how: "before" | "after" } | undefined;
  /** Called before each read of an Item: a person writing at that moment. */
  onRead?: (id: string) => void;
  hold?: Promise<void>;
  /** Called when a write begins, before it waits for `hold`. */
  onWrite?: () => void;
  /** A person's decision cannot be written to the log. */
  failLog = false;
  readonly work: WorkPort = {
    listWork: async () => ({ items: structuredClone([...this.items.values()]), cursor: "" }),
    getWork: async (asked) => {
      this.onRead?.(asked.id);
      return structuredClone(this.items.get(asked.id) ?? null);
    },
  };
  readonly write: WritePort = {
    createWork: (input) => this.#write(`create ${input.title}`, () => {
      this.made.push(input);
      const id = String(100 + this.made.length);
      this.put(id, { title: input.title, body: input.body ?? "", labels: input.labels ?? [], ...(input.verification ? { verification: input.verification } : {}), ...(input.parent ? { parent: input.parent } : {}), ...(input.lane === "backlog" ? { backlog: true as const } : {}) });
      return id;
    }),
    editWork: (work, patch) => this.#write(`edit ${work.id} ${Object.keys(patch).join("+")}`, () => {
      this.#apply(work.id, patch);
      return work.id;
    }),
    appendLog: async (work, line) => {
      if (this.failLog && line.kind === "answer") throw new Error("The log cannot be written.");
      this.logs.push({ id: work.id, line });
      return { work, shared: "shared", conflict: false };
    },
  };

  put(id: string, over: Partial<WorkItem>): void {
    this.items.set(id, { ref: ref(id), title: id, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT, ...this.items.get(id), ...over });
  }

  async #write(words: string, make: () => string): Promise<WriteOutcome> {
    this.onWrite?.();
    if (this.hold) await this.hold;
    const fails = this.fail?.at === this.writes.length ? this.fail.how : undefined;
    this.writes.push(words);
    if (fails === "before") throw new Error("The host is down.");
    const id = make();
    if (fails === "after") throw new Error("The connection was lost.");
    return { work: ref(id), shared: "shared", conflict: false };
  }

  #apply(id: string, patch: WorkPatch): void {
    const item = this.items.get(id)!;
    const change = patch.links?.blockedBy;
    const next: WorkItem = { ...item, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.body !== undefined ? { body: patch.body } : {}), ...(patch.verification ? { verification: patch.verification } : {}), ...(patch.state ? { state: patch.state } : {}), ...(patch.duplicateOf ? { duplicateOf: patch.duplicateOf } : {}) };
    if (patch.parent !== undefined) {
      delete next.parent;
      if (patch.parent) next.parent = patch.parent;
    }
    if (change) next.blockedBy = [...item.blockedBy.filter((each) => !change.remove.some((gone) => gone.id === each.id)), ...change.add];
    for (const type of ["related", "conflictsWith", "duplicateOf"] as const) {
      const delta = patch.links?.[type];
      if (delta) next.links = [...(next.links ?? []).filter((link) => link.type !== type || !delta.remove.some((gone) => gone.id === link.item.id)), ...delta.add.map((to) => ({ type, item: to }))];
    }
    this.items.set(id, next);
  }
}

function hostWith(): FakeHost {
  const host = new FakeHost();
  host.put("7", TEXT_7);
  host.put("9", TEXT_9);
  host.put("11", { title: "The epic" });
  host.put("12", { title: "Old parent" });
  return host;
}

function jobOn(ops: RestructureOp[], extra: { done?: DoneOp[]; carried?: string } = {}): Job {
  return {
    item: ref("7"), workspace: "w", branch: "scopesoup/7", failures: 0, fixRounds: 0, startedAt: AT,
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: REASON, at: AT }, ask: { is: "restructuring", proposal: { id: ID, reason: REASON, ops, ...extra } } },
  };
}

interface Board {
  store: Store;
  post: (body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
  page: () => Promise<ItemPage>;
  stop: () => Promise<void>;
}

/** A board over `host`, its store read from it, with the Item parked on `ops`. */
async function board(host: FakeHost, job: Job, extra: Partial<ServerOptions> = {}): Promise<Board> {
  const store = openStore(":memory:");
  const sync = async (): Promise<void> => {
    for (const item of host.items.values()) store.put(structuredClone(item), "sync", AT);
  };
  await sync();
  saveJobs(store, { [KEY]: job });
  const server = createServer({
    store, port: 0, planning: () => ({ bugLabels: [] }), items: { host: "fake", write: host.write, work: host.work },
    restructure: [{ host: "fake", write: host.write, read: (asked) => host.work.getWork(asked) }], syncNow: sync, ...extra,
  });
  const url = (await server.start()).url;
  const page = async (): Promise<ItemPage> => (await (await fetch(`${url}/api/item?ref=${KEY}`, { headers: { "X-ScopeSoup-Person": "Ada" } })).json()) as ItemPage;
  return {
    store, page,
    post: async (body) => {
      // On the list as the page shows it now, unless the test names one.
      const id = body.id ?? (await page()).proposal?.id ?? "none";
      const response = await fetch(`${url}/api/proposal`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: KEY, id, ...body }) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    },
    stop: async () => {
      await server.stop();
      store.close();
    },
  };
}

const message = (body: Record<string, unknown>): string => (body.error as { message: string } | undefined)?.message ?? JSON.stringify(body);

const create = (item: string, title: string, over: Partial<Extract<RestructureOp, { op: "create" }>> = {}): RestructureOp => ({ op: "create", item, title, description: `Do ${title}.`, verification: `A test shows ${title}.`, ...over });
const MOVE: RestructureOp[] = [
  { op: "edit", item: "7", seen: itemTextHash(TEXT_7), description: "Everything about the format." },
  { op: "edit", item: "9", seen: itemTextHash(TEXT_9), description: "Old files open.\n\nOld files stay readable." },
];
/** Every kind of operation, in an order Scope Soup must not write them in. */
const ALL: RestructureOp[] = [
  { op: "close", item: "9", duplicateOf: "new-b" },
  { op: "link", item: "new-a", type: "parent", to: "new-b" },
  { op: "link", item: "new-b", type: "parent", to: "7" },
  { op: "unlink", item: "7", type: "parent", to: "12" },
  { op: "link", item: "7", type: "parent", to: "11" },
  { op: "link", item: "new-a", type: "related", to: "9" },
  { op: "link", item: "new-c", type: "blockedBy", to: "new-a" },
  { op: "edit", item: "7", seen: itemTextHash(TEXT_7), title: "Change the format", description: "What is left.", verification: "The rest passes." },
  create("new-a", "Read the old format"),
  create("new-b", "Formats"),
  create("new-c", "Tidy the docs", { verification: "" }),
];

/** The Items of `host` without what differs between runs (which id a new one got). */
function shape(host: FakeHost): unknown {
  const name = (asked: Ref | undefined): string | undefined => (asked ? host.items.get(asked.id)!.title : undefined);
  return [...host.items.values()].map((item) => ({ title: item.title, body: item.body, verification: item.verification, state: item.state, parent: name(item.parent), duplicateOf: name(item.duplicateOf), blockedBy: item.blockedBy.map(name), links: (item.links ?? []).map((link) => [link.type, name(link.item)]) }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

describe("an accepted restructuring", { concurrency: 4 }, () => {
  test("moves a paragraph into an existing Item as one edit of each, the Item that gets it first, and closes nothing", async () => {
    const host = hostWith();
    const b = await board(host, jobOn(MOVE));
    try {
      const shown = await b.page();
      assert.deepEqual(shown.proposal?.ops, MOVE);
      assert.deepEqual(shown.proposal?.problems, []);
      assert.equal(shown.proposal?.canCreate, true);
      assert.equal(shown.proposal?.items["9"]?.description, TEXT_9.body, "the text each edit is shown against");
      assert.match(shown.reason, /^Accept, edit or reject the proposed restructuring/);
      const accepted = await b.post({ action: "accept" });
      assert.equal(accepted.status, 200, message(accepted.body));
      assert.deepEqual(host.writes, ["edit 9 body", "edit 7 body"]);
      assert.equal(host.items.get("9")!.body, "Old files open.\n\nOld files stay readable.");
      assert.equal(host.items.get("9")!.title, TEXT_9.title);
      assert.equal(host.items.get("7")!.body, "Everything about the format.");
      assert.deepEqual([...host.items.values()].map((item) => item.state), ["todo", "todo", "todo", "todo"]);
      // Released, so triage looks at it again; each edit is in its Item's log.
      assert.equal(loadJobs(b.store)[KEY], undefined);
      assert.deepEqual(host.logs.map(({ id, line }) => [id, line.kind, line.fields?.via]), [["9", "edited", "restructuring of 7"], ["7", "edited", "restructuring of 7"], ["7", "answer", undefined]]);
      assert.match(loadAnswers(b.store)[0]!.answer, /^Accepted the proposed restructuring: Edit #7 \(description\); Edit #9 \(description\)\.$/);
      // Pressed again: nothing waits, and nothing is done twice.
      assert.equal((await b.post({ action: "accept" })).status, 404);
      assert.equal(host.writes.length, 2);
    } finally {
      await b.stop();
    }
  });

  test("carries out every kind of operation: parents made before their children, links removed before added, closes last", async () => {
    const host = hostWith();
    host.put("7", { parent: ref("12"), backlog: true });
    const b = await board(host, jobOn(ALL, { carried: "- Asked: Which format?\n  Answered: The old one." }), { aiLabel: () => "ai-generated" });
    try {
      const accepted = await b.post({ action: "accept" });
      assert.equal(accepted.status, 200, message(accepted.body));
      assert.deepEqual(accepted.body.created, ["fake:work:102", "fake:work:101", "fake:work:103"]);
      assert.deepEqual(host.writes, ["create Formats", "create Read the old format", "create Tidy the docs", "edit 7 title+body+verification", "edit 7 parent", "edit 102 links", "edit 103 links", "edit 9 state+duplicateOf"]);
      assert.deepEqual(host.made.map((each) => [each.parent?.id, each.lane, each.labels]), [["7", "backlog", ["ai-generated"]], ["101", "backlog", ["ai-generated"]], [undefined, "backlog", ["ai-generated"]]]);
      assert.equal(host.made[1]!.body, "Do Read the old format.\n\n## Decisions carried over from 7\n\n- Asked: Which format?\n  Answered: The old one.\n\nItem new-a of restructuring abc12345 of fake:work:7.");
      assert.equal(host.items.get("7")!.parent?.id, "11", "one write moved it from one parent to the other");
      assert.deepEqual(host.items.get("102")!.links, [{ type: "related", item: ref("9") }]);
      assert.deepEqual(host.items.get("103")!.blockedBy.map((each) => each.id), ["102"]);
      assert.deepEqual([host.items.get("9")!.state, host.items.get("9")!.duplicateOf?.id], ["abandoned", "101"]);
    } finally {
      await b.stop();
    }
  });

  test("stopped at any write, taken or not, and accepted again, also on a store rebuilt from nothing: the same end, nothing twice", async () => {
    const start = (): FakeHost => {
      const host = hostWith();
      host.put("7", { parent: ref("12") });
      return host;
    };
    const whole = start();
    const first = await board(whole, jobOn(ALL));
    assert.equal((await first.post({ action: "accept" })).status, 200);
    await first.stop();
    for (let at = 0; at < whole.writes.length; at++) {
      for (const how of ["before", "after"] as const) {
        for (const lost of [false, true]) {
          const what = `write ${at + 1} (${whole.writes[at]}) failed ${how} it was made${lost ? ", and the store was lost" : ""}`;
          const host = start();
          host.fail = { at, how };
          const b = await board(host, jobOn(ALL));
          let again = b;
          try {
            const failed = await b.post({ action: "accept" });
            assert.equal(failed.status, 502, `${what}: ${message(failed.body)}`);
            assert.match(message(failed.body), /operations are done; ".*" failed: .*Accept again to finish/);
            if (lost) again = await board(host, jobOn(ALL));
            assert.deepEqual((await again.page()).proposal?.problems, [], what);
            const finished = await again.post({ action: "accept" });
            assert.equal(finished.status, 200, `${what}: ${message(finished.body)}`);
            assert.deepEqual(shape(host), shape(whole), what);
            assert.equal(host.made.length, 3, what);
          } finally {
            await b.stop();
            if (again !== b) await again.stop();
          }
        }
      }
    }
  });

  test("once something is done it can no longer be edited or rejected; Stop here ends it and leaves the rest as text", async () => {
    const host = hostWith();
    const ops = [create("new-a", "Read the old format"), create("new-b", "Write the new format"), { op: "close", item: "7" } as const];
    host.fail = { at: 1, how: "before" };
    const b = await board(host, jobOn(ops));
    try {
      assert.equal((await b.post({ action: "stop" })).status, 409, "nothing is done yet");
      const failed = await b.post({ action: "accept" });
      assert.match(message(failed.body), /^1 of 3 operations are done; "New Item "Write the new format"" failed: The host is down\. Accept again/);
      const half = await b.page();
      assert.deepEqual(half.proposal?.done.map((each) => [each.op, each.made?.key]), [[0, "fake:work:101"]]);
      assert.deepEqual(restructuringOf(loadJobs(b.store)[KEY])?.done, [{ op: 0, made: ref("101") }]);
      assert.equal((await b.post({ action: "edit", ops: [create("new-z", "Another")] })).status, 409);
      assert.equal((await b.post({ action: "reject" })).status, 409);
      const stopped = await b.post({ action: "stop" });
      assert.equal(stopped.status, 200);
      assert.match(String(stopped.body.text), /^### 2\. New Item "Write the new format"\n\nDo Write the new format\.\n\n## Verification[^]*Item new-b of restructuring abc12345 of fake:work:7\.\n\n### 3\. Close #7 as replaced$/);
      assert.equal(parkedOf(loadJobs(b.store)[KEY])?.as, "not-ready");
      assert.equal(host.items.get("7")!.state, "todo");
      assert.equal(host.made.length, 1);
    } finally {
      await b.stop();
    }
  });

  test("closes the Item itself last, with the state in its log; a job on it stays put", async () => {
    const host = hostWith();
    const b = await board(host, jobOn([{ op: "close", item: "7" }, create("new-a", "Read the old format")]));
    try {
      assert.equal((await b.post({ action: "accept" })).status, 200);
      assert.deepEqual(host.writes, ["create Read the old format", "edit 7 state"]);
      assert.deepEqual(host.logs.find(({ line }) => line.kind === "edited")?.line.fields, { changed: ["state"], state: "abandoned", via: "restructuring of 7" });
      assert.match(parkedOf(loadJobs(b.store)[KEY])?.reason ?? "", /^Restructured: Close #7 as replaced; New Item "Read the old format" \(101\)\.$/);
    } finally {
      await b.stop();
    }
  });

  test("a decision the log does not take leaves the Item parked, whatever the decision; pressed again it is only written", async () => {
    const host = hostWith();
    host.failLog = true;
    const b = await board(host, jobOn(MOVE));
    try {
      assert.equal((await b.post({ action: "reject" })).status, 400);
      const unwritten = await b.post({ action: "accept" });
      assert.equal(unwritten.status, 400);
      assert.match(message(unwritten.body), /The log cannot be written\..* The restructuring is done: accept again to write the decision\.$/);
      assert.deepEqual(restructuringOf(loadJobs(b.store)[KEY])?.done, [{ op: 0 }, { op: 1 }]);
      assert.deepEqual(loadAnswers(b.store), []);
      host.failLog = false;
      assert.equal((await b.post({ action: "accept" })).status, 200);
      assert.equal(host.writes.length, 2);
      assert.equal(loadJobs(b.store)[KEY], undefined);
    } finally {
      await b.stop();
    }
  });

  test("a second press while it is carried out is refused", async () => {
    const host = hostWith();
    const held = signal();
    const writing = signal();
    host.hold = held.came;
    host.onWrite = writing.come;
    const b = await board(host, jobOn([create("new-a", "Read the old format")]));
    try {
      const first = b.post({ action: "accept" });
      await arrives("the first press's write", writing.came);
      const second = await arrives("the second press's answer", b.post({ action: "accept" }));
      assert.equal(second.status, 409);
      held.come();
      assert.equal((await first).status, 200);
      assert.equal(host.made.length, 1);
    } finally {
      held.come();
      await b.stop();
    }
  });
});

describe("the check before a restructuring is shown and before it is carried out", { concurrency: 4 }, () => {
  test("a text that changed since it was proposed is not overwritten; a person's edit of what they saw is", async () => {
    const host = hostWith();
    const b = await board(host, jobOn(MOVE));
    try {
      host.put("9", { body: "Old files open, also on a phone." });
      const refused = await b.post({ action: "accept" });
      assert.equal(refused.status, 409);
      assert.match(message(refused.body), /nothing was written now\. 2\. the text of #9 changed after this was proposed, so the edit would overwrite the newer text\.$/);
      assert.deepEqual(host.writes, [], "the other edit neither");
      const page = await b.page();
      assert.deepEqual(page.proposal?.problems.map((each) => each.op), [1]);
      // The page's `seen` names the text the person sees; one older than that is refused again.
      const mine = (seen: string): RestructureOp[] => [MOVE[0]!, { op: "edit", item: "9", seen, description: "Old files open, also on a phone.\n\nOld files stay readable." }];
      host.put("9", { body: "Old files open, on a phone and a tablet." });
      assert.equal((await b.post({ action: "edit", ops: mine(page.proposal!.items["9"]!.seen) })).status, 409);
      assert.equal((await b.post({ action: "edit", ops: mine((await b.page()).proposal!.items["9"]!.seen) })).status, 200);
      assert.equal(host.items.get("9")!.body, "Old files open, also on a phone.\n\nOld files stay readable.");
    } finally {
      await b.stop();
    }
  });

  test("a text changed right before its write stops there: the Item that gives its text away keeps it", async () => {
    const host = hostWith();
    const b = await board(host, jobOn(MOVE));
    try {
      let reads = 0;
      host.onRead = (id) => {
        // The first read is the one before anything is written.
        if (id === "9" && ++reads === 2) host.put("9", { body: "Written by a person just now." });
      };
      const stopped = await b.post({ action: "accept" });
      assert.equal(stopped.status, 502);
      assert.match(message(stopped.body), /the text of 9 changed meanwhile, and the newer text is not overwritten/);
      assert.equal(host.items.get("9")!.body, "Written by a person just now.");
      assert.equal(host.items.get("7")!.body, TEXT_7.body);
    } finally {
      await b.stop();
    }
  });

  test("text moved into the triaged Item, with any Item changed before the first write or before its own: the text is never in neither", async () => {
    const moved = "Old files open.";
    const into: RestructureOp[] = [
      { op: "edit", item: "9", seen: itemTextHash(TEXT_9), description: "See 7." },
      { op: "edit", item: "7", seen: itemTextHash(TEXT_7), description: `${TEXT_7.body}\n\n${moved}` },
      create("new-a", "Read the old format"),
    ];
    const whole = hostWith();
    const first = await board(whole, jobOn(into));
    assert.equal((await first.post({ action: "accept" })).status, 200);
    assert.deepEqual(whole.writes, ["create Read the old format", "edit 7 body", "edit 9 body"]);
    await first.stop();
    for (const who of ["7", "9"]) {
      for (const at of [1, 2]) {
        const host = hostWith();
        const b = await board(host, jobOn(into));
        try {
          let reads = 0;
          host.onRead = (id) => {
            if (id === who && ++reads === at) host.put(who, { body: `A person's newer text of ${who}.` });
          };
          const stopped = await b.post({ action: "accept" });
          assert.equal(stopped.status, at === 1 ? 409 : 502);
          if (at === 1) assert.deepEqual(host.writes, [], "nothing is written when one text is not the one it was made on");
          assert.equal(host.items.get(who)!.body, `A person's newer text of ${who}.`);
          if (who === "7") assert.equal(host.items.get("9")!.body, moved, "the Item that gives it keeps it");
          else if (at === 2) assert.match(host.items.get("7")!.body ?? "", /Old files open\./);
        } finally {
          await b.stop();
        }
      }
    }
  });

  test("a link that would be refused when it is written is refused before anything is: a ring through an Item the list closes", async () => {
    const host = hostWith();
    host.put("11", { blockedBy: [ref("12")] });
    host.put("12", { blockedBy: [ref("9")] });
    const ops: RestructureOp[] = [create("new-a", "A new one"), { op: "close", item: "12" }, { op: "link", item: "9", type: "blockedBy", to: "11" }];
    const b = await board(host, jobOn(ops));
    try {
      const why = /#11 already waits on #9, directly or through other Items \(one this list closes: that is done last, so remove its link here too\)/;
      assert.match((await b.page()).proposal?.problems[0]?.why ?? "", why);
      const refused = await b.post({ action: "accept" });
      assert.equal(refused.status, 409);
      assert.match(message(refused.body), why);
      assert.deepEqual(host.writes, []);
      const accepted = await b.post({ action: "edit", ops: [...ops, { op: "unlink", item: "11", type: "blockedBy", to: "12" }] });
      assert.equal(accepted.status, 200, message(accepted.body));
      assert.deepEqual(host.items.get("9")!.blockedBy.map((each) => each.id), ["11"]);
    } finally {
      await b.stop();
    }
  });

  test("a new Item named as the id the host gives the one before it is made on the second try", async () => {
    const host = hostWith();
    host.fail = { at: 1, how: "before" };
    const b = await board(host, jobOn([create("new-a", "First"), create("101", "Second"), { op: "link", item: "101", type: "blockedBy", to: "new-a" }]));
    try {
      assert.equal((await b.post({ action: "accept" })).status, 502);
      const half = await b.page();
      assert.deepEqual(half.proposal?.problems, []);
      assert.deepEqual(Object.keys(half.proposal!.items), [], "101 is the new Item's name here, not #101");
      const finished = await b.post({ action: "accept" });
      assert.equal(finished.status, 200, message(finished.body));
      assert.deepEqual(host.made.map((each) => each.title), ["First", "Second"]);
      assert.deepEqual(host.items.get("102")!.blockedBy.map((each) => each.id), ["101"]);
    } finally {
      await b.stop();
    }
  });

  test("an edit that differs only in punctuation is not taken for made when another field changed", async () => {
    const host = hostWith();
    const b = await board(host, jobOn([{ op: "edit", item: "9", seen: itemTextHash(TEXT_9), description: "Old files: open?" }]));
    try {
      host.put("9", { title: "Read old files, all of them" });
      assert.equal((await b.post({ action: "accept" })).status, 409);
      assert.deepEqual(host.writes, []);
    } finally {
      await b.stop();
    }
  });

  test("an Item someone works on is neither edited nor closed; a link to it, and the accepting person's own hold, are fine", async () => {
    const claim = { actor: { id: "scopesoup@other", name: "scopesoup@other", bot: true }, until: "2099-01-01T00:00:00.000Z" };
    const change: Change = { ref: { host: "fake", kind: "change", id: "3" }, title: "A change", author: { id: "ada", name: "Ada" }, state: "open", draft: false, target: "main", revisions: [], verdicts: [], labels: [], works: [ref("9")], updatedAt: AT };
    const cases: { why: RegExp; set: (host: FakeHost, store: Store) => void }[] = [
      { why: /it is held by Grace/, set: (host) => host.put("9", { holder: { actor: { id: "Grace@x", name: "Grace" } } }) },
      { why: /it is held by scopesoup@other/, set: (host) => host.put("9", { holder: claim }) },
      { why: /it has an open change/, set: (_host, store) => void store.put(change, "sync", AT) },
      { why: /an agent is working on it/, set: (_host, store) => void store.put({ ref: { host: "scopesoup", kind: "session", id: "s1" }, role: "implement", subject: ref("9"), status: "running", attempt: 1, startedAt: AT }, "sync", AT) },
    ];
    for (const { why, set } of cases) {
      for (const op of [MOVE[1]!, { op: "close", item: "9" } as const]) {
        const host = hostWith();
        const b = await board(host, jobOn([create("new-a", "Read the old format"), op]));
        try {
          set(host, b.store);
          const refused = await b.post({ action: "accept" });
          assert.equal(refused.status, 409);
          assert.match(message(refused.body), why);
          assert.deepEqual(host.writes, []);
        } finally {
          await b.stop();
        }
      }
    }
    const host = hostWith();
    host.put("9", { holder: { actor: { id: "Ada@x", name: "Ada" } } });
    host.put("11", { holder: claim });
    const b = await board(host, jobOn([...MOVE, { op: "link", item: "9", type: "related", to: "11" }, { op: "link", item: "11", type: "blockedBy", to: "9" }]));
    try {
      const accepted = await b.post({ action: "accept" });
      assert.equal(accepted.status, 200, message(accepted.body));
    } finally {
      await b.stop();
    }
  });

  test("an Item with work on its branch here is not closed, and one without is", async () => {
    let work: string | null = "The branch scopesoup/9 has 2 commits over main.";
    const host = hostWith();
    const b = await board(host, jobOn([{ op: "close", item: "9" }]), { workLeft: async (item) => (item.id === "9" ? work : null) });
    try {
      assert.match(message((await b.post({ action: "accept" })).body), /1\. #9 cannot be closed now: The branch scopesoup\/9 has 2 commits over main\.$/);
      assert.equal(host.items.get("9")!.state, "todo");
      work = null;
      assert.equal((await b.post({ action: "accept" })).status, 200);
      assert.equal(host.items.get("9")!.state, "abandoned");
    } finally {
      await b.stop();
    }
  });
});

describe("a person's decision on a restructuring", { concurrency: 4 }, () => {
  test("on a page that shows another list than the one that waits, every decision is refused and nothing is done", async () => {
    const host = hostWith();
    host.fail = { at: 0, how: "before" };
    const b = await board(host, jobOn([{ op: "close", item: "9" }]));
    try {
      const old = (await b.page()).proposal!.id;
      // A person's own version on another page, which failed before anything was done: it is what waits now.
      assert.equal((await b.post({ action: "edit", ops: [create("new-q", "My own")] })).status, 502);
      for (const action of ["accept", "edit", "reject", "stop"]) {
        const refused = await b.post({ action, id: old, ops: MOVE });
        assert.equal(refused.status, 409);
        assert.match(message(refused.body), /is not the one this page shows any more, so nothing was done\. Reload the item/);
      }
      assert.equal((await b.post({ action: "accept" })).status, 200);
      assert.deepEqual([host.made.map((each) => each.title), host.items.get("9")!.state], [["My own"], "todo"]);
    } finally {
      await b.stop();
    }
  });

  test("Edit carries out the person's own list; one that is not operations is refused with what is wrong", async () => {
    const host = hostWith();
    const b = await board(host, jobOn([create("new-a", "Read the old format")]));
    try {
      for (const [ops, why] of [[[], /needs a list/], [[{ op: "create", item: "new-a" }], /Operation 1 makes a new Item without a title/], [[{ op: "link", item: "7", type: "parent" }], /needs a link type/], [[{ op: "merge", item: "7" }], /is none of create/]] as const) {
        const refused = await b.post({ action: "edit", ops });
        assert.equal(refused.status, 400);
        assert.match(message(refused.body), why);
      }
      const accepted = await b.post({ action: "edit", ops: [create("new-q", "My own")] });
      assert.equal(accepted.status, 200, message(accepted.body));
      assert.deepEqual(host.made.map((each) => each.title), ["My own"]);
      assert.match(loadAnswers(b.store)[0]!.answer, /^Accepted the proposed restructuring with changes: New Item "My own" \(101\)\.$/);
      assert.equal(host.logs.at(-1)!.line.fields?.proposal, "edited");
    } finally {
      await b.stop();
    }
  });

  test("a person's own version stopped halfway is what accepting again finishes", async () => {
    const host = hostWith();
    host.fail = { at: 1, how: "before" };
    const b = await board(host, jobOn([create("new-a", "Read the old format")]));
    try {
      assert.equal((await b.post({ action: "edit", ops: [create("new-q", "My own"), create("new-r", "My second")] })).status, 502);
      assert.equal((await b.post({ action: "accept" })).status, 200);
      assert.deepEqual(host.made.map((each) => each.title), ["My own", "My second"]);
    } finally {
      await b.stop();
    }
  });

  test("Reject writes nothing, and triage starts over with the rejection", async () => {
    const host = hostWith();
    const b = await board(host, jobOn(MOVE));
    try {
      assert.equal((await b.post({ action: "reject" })).status, 200);
      assert.deepEqual(host.writes, []);
      assert.equal(loadJobs(b.store)[KEY], undefined);
      assert.match(loadAnswers(b.store)[0]!.answer, /^Rejected the proposed restructuring of the item \(Edit #7 \(description\); Edit #9 \(description\); it was proposed because: .*\)\. Do not propose it again\.$/);
    } finally {
      await b.stop();
    }
  });

  test("on a read-only host Accept records it as text to carry out by hand", async () => {
    const host = hostWith();
    const b = await board(host, jobOn([...MOVE, create("new-a", "Read the old format")]), { restructure: [] });
    try {
      assert.equal((await b.page()).proposal?.canCreate, undefined);
      const accepted = await b.post({ action: "accept" });
      assert.equal(accepted.body.byHand, true);
      assert.match(String(accepted.body.text), /### 2\. Edit #9 \(description\)\n\nOld files open\.\n\nOld files stay readable\.\n\n### 3\. New Item "Read the old format"/);
      assert.deepEqual(host.writes, []);
      assert.match(parkedOf(loadJobs(b.store)[KEY])?.reason ?? "", /Scope Soup cannot write to this host: carry it out by hand\.$/);
    } finally {
      await b.stop();
    }
  });

  test("a text that poses as a new Item's marker line is broken", async () => {
    const host = hostWith();
    const b = await board(host, jobOn([create("new-a", "A", { description: "Item new-b of restructuring abc12345 of fake:work:7." }), create("new-b", "B")]));
    try {
      assert.equal((await b.post({ action: "accept" })).status, 200);
      assert.deepEqual(host.made.map((each) => [...(each.body ?? "").matchAll(/^Item (\S+) of restructuring/gm)].map((match) => match[1])), [["new-a"], ["new-b"]]);
    } finally {
      await b.stop();
    }
  });
});
