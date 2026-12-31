// One restructuring and several machines (#418), on each host: two persons accept it at once, the machine that carries it out dies,
// sleeps or is offline, and one that has no job for it (its store was lost) finishes or stops it. The new Items are made once. Meta branch
// machines are clones of one temporary repository; GitHub and Jira are the fakes, with their records in memory. Names are synthetic.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { itemTextHash } from "../core/answerReuse.ts";
import type { ItemPage } from "../core/views.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { DEFAULT_META_REF } from "../hosts/metaBranch/adapter.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { RunGit } from "../hosts/metaBranch/git.ts";
import { gitIn } from "../hosts/metaBranch/git.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import { memoryRecords } from "../hosts/memoryRecords.ts";
import type { RestructureOp } from "../model/restructure.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Host, WritePort } from "../ports/host.ts";
import { openStore } from "../store/store.ts";
import { createServer } from "./server.ts";
import { HOLD_MS } from "./restructureHold.ts";

const REASON = "Triage proposes 2 new Items.";
const ID = "abc12345";

interface Site {
  clock: { ms: number };
  subject: Ref;
  machine: (name: string) => { host: Host; online: (on: boolean) => void; fetch?: () => Promise<unknown> };
  /** The meta branch only: from the push on that closes the subject, the machines get no answer from the remote while `on`. */
  cut?: { on: boolean };
  /** The meta branch only: called before a machine's push, and after it; what it waits for is what gets in first. */
  pushes?: { before?: (machine: string) => Promise<void>; after?: (machine: string) => void };
  stop: () => void;
}

const SITES: Record<string, () => Promise<Site>> = {
  "the meta branch": async () => {
    const clock = { ms: Date.parse("2026-11-22T09:00:00Z") };
    const origin = createTestRepo();
    origin.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
    origin.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
    const clones: { cleanup: () => void }[] = [origin];
    const cut = { on: false };
    const pushes: Site["pushes"] = {};
    const closed = (): boolean => /^state: abandoned$/m.test(origin.git(["cat-file", "-p", `${DEFAULT_META_REF}:items/A-1/item.md`]));
    const machine: Site["machine"] = (name) => {
      const clone = cloneTestRepo(origin);
      clones.unshift(clone);
      const network: RunGit = async (args, input, env) => {
        const push = args.includes("push");
        if (push) await pushes.before?.(name);
        const ran = await gitIn(clone.dir)(args, input, env);
        if (push) pushes.after?.(name);
        return cut.on && closed() ? { code: 128, stdout: Buffer.alloc(0), stderr: "fatal: the connection was lost (test)" } : ran;
      };
      const host = createMetaBranchHost({
        network, repoDir: clone.dir, allowWrites: true, person: { name: "Ada", email: "ada@example.invalid" }, machine: name, idPrefix: name === "laptop-b" ? "B" : "A", now: () => new Date((clock.ms += 1000)).toISOString(),
      });
      return { host, fetch: () => host.writer!.share(), online: (on) => void clone.git(["remote", "set-url", "origin", on ? origin.dir : `${origin.dir}-gone`]) };
    };
    const first = machine("laptop-c").host;
    const { work: subject } = await first.write!.createWork!({ title: "Show the tides", body: "Heights and times." });
    await first.write!.createWork!({ title: "Show the moon", body: "Its phases." });
    return { clock, subject, machine, cut, pushes, stop: () => clones.forEach((each) => each.cleanup()) };
  },
  GitHub: async () => {
    const clock = { ms: Date.parse("2026-11-22T09:00:00Z") };
    const fake = fakeIssues("harbour/tides", [1, 2]);
    const remote = memoryRecords(() => new Date((clock.ms += 1000)).toISOString());
    const machine: Site["machine"] = (name) => {
      const records = remote.machine(name);
      const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records, login: "scopesoup-bot" });
      return { host, online: (on) => void (records.online = on) };
    };
    return { clock, subject: { host: "github", kind: "work", id: "1" }, machine, stop: () => {} };
  },
  Jira: async () => {
    const w = writable("cloud");
    w.fake.issues.get("DEMO-3")!.fields.status = w.fake.issues.get("DEMO-5")!.fields.status;
    const machine: Site["machine"] = (name) => {
      const records = w.records.machine(name);
      return { host: w.another(name, { records }), online: (on) => void (records.online = on) };
    };
    return { clock: w.clock, subject: w.ref("DEMO-3"), machine, stop: () => {} };
  },
};

interface Board {
  /** What the machine writes on the Items, by its titles and ids. */
  wrote: string[];
  /** Called after each write of an Item. */
  afterWrite?: (count: number) => Promise<void> | void;
  /** The machine is gone: no write of it goes through any more. */
  dead: boolean;
  /** The Items cannot be written, its lines still can. */
  failing: boolean;
  online: (on: boolean) => void;
  /** The meta branch only: brings what the others have here, as each sync of the app does first. */
  fetch?: () => Promise<unknown>;
  page: () => Promise<ItemPage>;
  post: (action: string, more?: Record<string, unknown>) => Promise<{ status: number; code: string; message: string }>;
  items: () => Promise<WorkItem[]>;
}

/** A site with the restructuring proposed on its Item, and boards on it with a store of their own and no job for the Item. */
async function on(name: string, run: (board: (machine: string) => Promise<Board>, site: Site, ops: RestructureOp[]) => Promise<void>): Promise<void> {
  const site = await SITES[name]!();
  const stops: (() => Promise<void>)[] = [];
  try {
    const { host } = site.machine("laptop-c");
    const item = (await host.work!.getWork(site.subject))!;
    const ops: RestructureOp[] = [
      { op: "create", item: "new-heights", title: "Tide heights", description: "Read the heights.", verification: "" },
      { op: "create", item: "new-times", title: "Tide times", description: "Read the times.", verification: "" },
      { op: "edit", item: site.subject.id, seen: itemTextHash(item), title: "Show the tide chart" },
    ];
    const proposal = { id: ID, reason: REASON, ops };
    if (host.write!.askQuestions) await host.write!.askQuestions(site.subject, [{ question: `Proposed restructuring: ${REASON}`, options: [], parked: "needs-decision", step: "triage", proposal }]);
    else await host.write!.appendLog!(site.subject, { kind: "question", by: { who: "scopesoup", agent: true }, fields: { question: REASON, proposal, parked: "needs-decision" } });
    const board = async (machine: string): Promise<Board> => {
      const made = site.machine(machine);
      const real = made.host.write!;
      const store = openStore(":memory:");
      const alive = (): void => {
        if (b.dead) throw new Error("The machine is gone.");
      };
      const noted = <A extends unknown[], R>(words: (...args: A) => string, call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
        alive();
        if (b.failing) throw new Error("The host did not answer.");
        const result = await call(...args);
        b.wrote.push(words(...args));
        await b.afterWrite?.(b.wrote.length);
        return result;
      };
      const lines = <A extends unknown[], R>(call: ((...args: A) => Promise<R>) | undefined) => (call ? async (...args: A): Promise<R> => (alive(), call(...args)) : undefined);
      const appendLog = lines(real.appendLog?.bind(real));
      const logLine = lines(real.logLine?.bind(real));
      const write: WritePort = {
        ...real,
        createWork: noted((input) => `create ${input.title}`, real.createWork!.bind(real)), editWork: noted((ref, _patch) => `edit ${ref.id}`, real.editWork!.bind(real)),
        ...(appendLog ? { appendLog } : {}), ...(logLine ? { logLine } : {}),
      };
      const sync = async (): Promise<void> => {
        for (const each of (await made.host.work!.listWork()).items) store.put(each, "sync", new Date(site.clock.ms).toISOString());
      };
      await sync();
      const id = site.subject.host;
      const server = createServer({
        store, port: 0, now: () => new Date(site.clock.ms), planning: () => ({ bugLabels: [] }),
        ...(id === "metaBranch" ? { items: { host: id, write, work: made.host.work! } } : { hostEdit: { host: id, edit: async (ref, patch) => (await write.editWork!(ref, patch)) !== undefined } }),
        ...(real.answerQuestion ? { questions: { host: id, answer: async (to: Ref, question: string | null, answer: Parameters<NonNullable<WritePort["answerQuestion"]>>[2]) => (alive(), (await real.answerQuestion!(to, question, answer)) as { open: number }) } } : {}),
        restructure: [{ host: id, write, machine, read: (ref) => made.host.work!.getWork(ref), ...(id === "metaBranch" ? {} : { verificationInBody: true }) }], syncNow: sync,
      });
      const { url } = await server.start();
      stops.push(async () => {
        await server.stop();
        store.close();
      });
      const key = refKey(site.subject);
      const page = async (): Promise<ItemPage> => (await (await fetch(`${url}/api/item?ref=${key}`)).json()) as ItemPage;
      const b: Board = {
        wrote: [], dead: false, failing: false, online: made.online, ...(made.fetch ? { fetch: made.fetch } : {}), page,
        items: async () => {
          await sync();
          return store.list<WorkItem>("work");
        },
        post: async (action, more = {}) => {
          const shown = more.id ?? (await page()).proposal?.id;
          const response = await fetch(`${url}/api/proposal`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key, id: shown, action, ...more }) });
          const { error } = (await response.json()) as { error?: { code: string; message: string } };
          return { status: response.status, code: error?.code ?? "", message: error?.message ?? "" };
        },
      };
      return b;
    };
    await run(board, site, ops);
  } finally {
    for (const stop of stops) await stop();
    site.stop();
  }
}

const tides = (items: WorkItem[]): string[] => items.filter((item) => /^Tide (heights|times|hours)$/.test(item.title)).map((item) => item.title).sort();
const BOTH = ["Tide heights", "Tide times"];
const titleOf = (items: WorkItem[], subject: Ref): string | undefined => items.find((item) => refKey(item.ref) === refKey(subject))?.title;

for (const name of Object.keys(SITES)) {
  describe(`a restructuring and several machines on ${name}`, { concurrency: 2 }, () => {
    test("accepted on two at once, one carries it out and the other is told who", () => on(name, async (board, site) => {
      const [a, b] = [await board("laptop-a"), await board("laptop-b")];
      const got = await Promise.all([a.post("accept"), b.post("accept")]);
      assert.deepEqual(got.map((each) => each.status).sort(), [200, 409], JSON.stringify(got));
      const [won, lost] = got[0]!.status === 200 ? ["laptop-a", got[1]!] : ["laptop-b", got[0]!];
      assert.match(`${lost.code} ${lost.message}`, new RegExp(`^RESTRUCTURE_ELSEWHERE Ada .* on ${won}|^ALREADY_ANSWERED Ada `));
      // The laptop that was refused may have read the shared data just before the other wrote that the proposal is done. Without a new
      // read it would still show the proposal, and the checks below would fail at random.
      for (const each of [a, b]) await each.fetch?.();
      const items = await a.items();
      assert.deepEqual(tides(items), BOTH);
      assert.equal(titleOf(items, site.subject), "Show the tide chart");
      await b.items();
      assert.equal((await b.page()).proposal, undefined);
      assert.equal((await a.page()).proposal, undefined);
    }));

    for (const action of ["accept", "stop"] as const) {
      test(`its machine died halfway: another, without a job for it, is told who has it and can ${action} once the hold ran out`, () => on(name, async (board, site) => {
        const a = await board("laptop-a");
        a.afterWrite = () => void (a.dead = true);
        assert.equal((await a.post("accept")).status, 502);
        assert.deepEqual(a.wrote, ["create Tide heights"]);

        const b = await board("laptop-b");
        const { proposal } = await b.page();
        assert.deepEqual([proposal?.elsewhere?.who, proposal?.elsewhere?.machine], ["Ada", "laptop-a"]);
        const refused = await b.post(action);
        assert.deepEqual([refused.status, refused.code], [409, "RESTRUCTURE_ELSEWHERE"]);
        assert.match(refused.message, /on laptop-a, which carries it out now/);
        assert.deepEqual(b.wrote, []);

        site.clock.ms += HOLD_MS;
        const shown = (await b.page()).proposal;
        assert.equal(shown?.elsewhere, undefined);
        assert.deepEqual(shown?.done.map((each) => each.op), [0]);
        const rejected = await b.post("reject");
        assert.equal(rejected.status, 409, "something is done of it");
        const ended = await b.post(action);
        assert.equal(ended.status, 200, ended.message);
        const items = await b.items();
        assert.deepEqual(tides(items), action === "accept" ? BOTH : ["Tide heights"]);
        assert.equal(titleOf(items, site.subject) === "Show the tide chart", action === "accept");
        assert.equal((await b.page()).proposal, undefined);
      }));
    }

    test("a person's own version is finished as they made it on another machine", () => on(name, async (board, site, ops) => {
      const a = await board("laptop-a");
      a.afterWrite = () => void (a.dead = true);
      const own = [ops[0]!, { ...ops[1]!, title: "Tide hours" } as RestructureOp];
      assert.equal((await a.post("edit", { ops: own })).status, 502);
      site.clock.ms += HOLD_MS;
      const b = await board("laptop-b");
      assert.deepEqual((await b.page()).proposal?.ops.map((op) => op.op === "create" && op.title), ["Tide heights", "Tide hours"]);
      const ended = await b.post("accept");
      assert.equal(ended.status, 200, ended.message);
      const items = await b.items();
      assert.deepEqual(tides(items), ["Tide heights", "Tide hours"]);
      assert.notEqual(titleOf(items, site.subject), "Show the tide chart");
    }));

    test("a machine that slept halfway does nothing more once another went on", () => on(name, async (board, site) => {
      const [a, b] = [await board("laptop-a"), await board("laptop-b")];
      let other: Awaited<ReturnType<Board["post"]>> | undefined;
      a.afterWrite = async () => {
        a.afterWrite = undefined;
        site.clock.ms += HOLD_MS;
        await b.items();
        other = await b.post("accept");
      };
      const woke = await a.post("accept");
      assert.equal(other?.status, 200, other?.message);
      assert.equal(woke.status, 409, woke.message);
      assert.deepEqual(a.wrote, ["create Tide heights"]);
      assert.deepEqual(tides(await b.items()), BOTH);
    }));

    for (const how of ["dies", "fails and lets go"] as const) {
      test(`a machine that slept while another went on and ${how} does not go on from what it knew`, () => on(name, async (board, site) => {
        const [a, b] = [await board("laptop-a"), await board("laptop-b")];
        a.afterWrite = async () => {
          a.afterWrite = undefined;
          site.clock.ms += HOLD_MS;
          await b.items();
          b.afterWrite = () => void (b[how === "dies" ? "dead" : "failing"] = true);
          assert.equal((await b.post("accept")).status, 502);
          if (how === "dies") site.clock.ms += HOLD_MS;
        };
        const woke = await a.post("accept");
        assert.deepEqual([woke.status, woke.code], [409, "RESTRUCTURE_ELSEWHERE"], woke.message);
        assert.match(woke.message, /^Ada went on with the restructuring of .* on laptop-b meanwhile, .* Reload the item and decide again/);
        assert.deepEqual([a.wrote, b.wrote], [["create Tide heights"], ["create Tide times"]]);
        // Pressed again, it starts from what both did.
        const again = await a.post("accept");
        assert.equal(again.status, 200, again.message);
        const items = await a.items();
        assert.deepEqual(tides(items), BOTH);
        assert.equal(titleOf(items, site.subject), "Show the tide chart");
      }));
    }

    test("links and closes written by a machine that died are known as done", () => on(name, async (board, site, ops) => {
      const a = await board("laptop-a");
      const twin = (await a.items()).find((item) => refKey(item.ref) !== refKey(site.subject) && item.state === "todo" && !item.holder);
      const own: RestructureOp[] = [{ op: "link", item: site.subject.id, type: "blockedBy", to: twin!.ref.id }, ops[2]!, { op: "close", item: twin!.ref.id }];
      // The edit, then the link, then the close.
      a.afterWrite = (count) => void (a.failing = count === 2);
      assert.equal((await a.post("edit", { ops: own })).status, 502);
      const b = await board("laptop-b");
      assert.deepEqual((await b.page()).proposal?.done.map((each) => each.op), [0, 1]);
    }));

    test("a person's version that is too long to share is refused with the reason", () => on(name, async (board, _site, ops) => {
      const a = await board("laptop-a");
      const refused = await a.post("edit", { ops: [{ ...ops[0]!, description: "Long. ".repeat(4000) }] });
      assert.deepEqual([refused.status, refused.code], [400, "WRITE_REFUSED"], refused.message);
      assert.match(refused.message, /your version of the list is too long to share with the other machines\. Shorten its texts/);
      assert.deepEqual(a.wrote, []);
    }));

    test("a machine that cannot share its hold does nothing, and the others are not kept waiting", () => on(name, async (board) => {
      const [a, b] = [await board("laptop-a"), await board("laptop-b")];
      a.online(false);
      for (const action of ["accept", "reject"]) {
        const refused = await a.post(action);
        assert.deepEqual([refused.status, refused.code], [502, "NOT_SHARED"], refused.message);
      }
      assert.deepEqual(a.wrote, []);
      // What it wrote meanwhile reaches the others, and holds nothing.
      a.online(true);
      await a.items();
      const done = await b.post("accept");
      assert.equal(done.status, 200, done.message);
      assert.deepEqual(tides(await b.items()), BOTH);
    }));
  });
}

test("on the meta branch, a machine that loses the remote halfway stops at the write it cannot share, and the new Items are made once", () => on("the meta branch", async (board, site) => {
  const [a, b] = [await board("laptop-a"), await board("laptop-b")];
  a.afterWrite = () => {
    a.afterWrite = undefined;
    a.online(false);
  };
  const stopped = await a.post("accept");
  assert.deepEqual([stopped.status, stopped.code], [502, "RESTRUCTURE_INCOMPLETE"], stopped.message);
  assert.match(stopped.message, /^1 of 3 operations are done; "New Item "Tide times"" failed: the other machines could not be told, so it was not kept here either: /);
  assert.deepEqual(tides(await a.items()), ["Tide heights"]);
  site.clock.ms += HOLD_MS;
  await b.items();
  const other = await b.post("accept");
  assert.equal(other.status, 200, other.message);
  a.online(true);
  site.clock.ms += HOLD_MS;
  for (const each of [await a.items(), await (await board("laptop-d")).items()]) assert.deepEqual(tides(each), BOTH);
  // One Accept is one line of the Item's history, however often its machine told the others of it.
  const item = (await b.page()).history.filter((line) => line.kind === "restructuring");
  assert.deepEqual(item.map((line) => line.text), ["Began to decide on the proposed restructuring.", "Began to decide on the proposed restructuring."]);
}));

test("on the meta branch, one accepted while each of its pushes loses to the machine that has it is told who, and leaves no line to go later (#565)", () => on("the meta branch", async (board, site) => {
  const [a, b] = [await board("laptop-a"), await board("laptop-b")];
  // Laptop-b read the Item with nobody on it. Each of the five pushes of its line waits until one of laptop-a's has landed;
  // then laptop-a, halfway, writes nothing more until laptop-b has its answer.
  let accepted: ReturnType<Board["post"]> | undefined;
  let open = false;
  let allowed = 0;
  let turn: (() => void) | undefined;
  let landed: (() => void) | undefined;
  let refused = 0;
  site.pushes!.before = async (machine) => {
    if (open) return;
    if (machine === "laptop-a") {
      if (allowed === 0) await new Promise<void>((go) => void (turn = go));
      allowed--;
      return;
    }
    if (refused === 5) return;
    refused++;
    const pushed = new Promise<void>((done) => void (landed = done));
    allowed++;
    turn?.();
    turn = undefined;
    accepted ??= a.post("accept");
    await Promise.race([pushed, accepted]);
  };
  site.pushes!.after = (machine) => void (machine === "laptop-a" && landed?.());
  const lost = await b.post("accept");
  open = true;
  turn?.();
  assert.equal(refused, 5);
  assert.deepEqual([lost.status, lost.code], [409, "RESTRUCTURE_ELSEWHERE"], lost.message);
  assert.match(lost.message, /^Ada .* on laptop-a, which carries it out now/);
  const won = await accepted!;
  assert.equal(won.status, 200, won.message);
  await b.fetch!();
  await a.fetch!();
  assert.deepEqual(b.wrote, []);
  assert.deepEqual(tides(await a.items()), BOTH);
  assert.deepEqual((await a.page()).history.filter((line) => line.kind === "restructuring").map((line) => line.text), ["Began to decide on the proposed restructuring."]);
}));

test("on the meta branch, a new Item whose every push lost to the others is not made later, beside the one of the machine that went on (#565)", () => on("the meta branch", async (board, site) => {
  const [a, b] = [await board("laptop-a"), await board("laptop-b")];
  const other = site.machine("laptop-d").host;
  const moon = (await other.work!.listWork()).items.find((item) => item.title === "Show the moon")!.ref;
  // Laptop-a's take lands. Before each of the five pushes of its first new Item someone else's write does; then its connection is gone.
  let pushed = 0;
  site.pushes!.before = async (machine) => {
    if (machine !== "laptop-a" || pushed++ === 0) return;
    if (pushed > 6) a.online(false);
    else await other.write!.appendLog!(moon, { kind: "comment", by: { who: "Mira", agent: false }, fields: { text: `Note ${pushed}` } });
  };
  const stopped = await a.post("accept");
  assert.deepEqual([stopped.status, stopped.code], [502, "RESTRUCTURE_INCOMPLETE"], stopped.message);
  assert.match(stopped.message, /kept moving/);
  delete site.pushes!.before;
  site.clock.ms += HOLD_MS;
  await b.items();
  const went = await b.post("accept");
  assert.equal(went.status, 200, went.message);
  a.online(true);
  await a.fetch!();
  for (const each of [await a.items(), await (await board("laptop-e")).items()]) assert.deepEqual(tides(each), BOTH);
}));

test("on the meta branch, a close of the Item itself that landed while its answer was lost: the person is told that it may be done (#390)", () => on("the meta branch", async (board, site) => {
  const a = await board("laptop-a");
  site.cut!.on = true;
  const stopped = await a.post("edit", { ops: [{ op: "close", item: site.subject.id }] });
  assert.deepEqual([stopped.status, stopped.code], [502, "RESTRUCTURE_INCOMPLETE"], stopped.message);
  assert.match(stopped.message, /It may be done already: reload when the connection is back, and accept again only if the restructuring is still offered\.$/);
  site.cut!.on = false;
  // The next fetch brings the close, and the page offers nothing to press.
  await a.fetch!();
  const item = (await a.items()).find((each) => refKey(each.ref) === refKey(site.subject));
  assert.equal(item?.state, "abandoned");
  assert.equal((await a.page()).proposal ?? null, null);
}));

test("on the meta branch, a close of the Item itself that did not land is offered again, as the person was told (#390)", () => on("the meta branch", async (board, site) => {
  const a = await board("laptop-a");
  // The new Item is written; the connection is gone before the close.
  a.afterWrite = () => {
    a.afterWrite = undefined;
    a.online(false);
  };
  const stopped = await a.post("edit", { ops: [{ op: "create", item: "new-1", title: "Instead", description: "Do it.", verification: "" }, { op: "close", item: site.subject.id }] });
  assert.match(stopped.message, /accept again only if the restructuring is still offered\.$/);
  a.online(true);
  await a.fetch!();
  await a.items();
  const again = await a.post("accept");
  assert.equal(again.status, 200, again.message);
  assert.equal((await a.items()).find((each) => refKey(each.ref) === refKey(site.subject))?.state, "abandoned");
}));
