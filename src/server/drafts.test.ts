// Approve and Deny of draft Items (#339) over HTTP. On a meta branch project Approve clears the mark; on a GitHub project it
// moves the draft there (one issue, made only then) and keeps its link to the Item it was proposed from; Deny closes it as abandoned,
// in History. All names are synthetic; the meta branch is the simulator's in memory and GitHub is the fake one.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildActivity } from "../core/activity.ts";
import type { BoardView, ItemPage } from "../core/views.ts";
import { createGitHubHost } from "../hosts/github/index.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { optionText, refKey } from "../model/types.ts";
import { DRAFT_OPTIONS, draftQuestion } from "../core/draftQuestion.ts";
import type { Host, WritePort } from "../ports/host.ts";
import { proposeDrafts } from "../orchestrator/drafts.ts";
import { loadJobs, saveJobs } from "../orchestrator/jobs.ts";
import { MetaRemote, metaHost } from "../sim/metaHost.ts";
import { readLinks } from "../store/links.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { DraftsPort } from "./drafts.ts";
import { createServer } from "./server.ts";

const AT = "2026-11-25T10:00:00.000Z";

/**
 * A board over the store, with the drafts on an in-memory meta branch; `syncNow` reads every host into the store. `metaProject`: the
 * project's Items are on that meta branch too; else it is kept beside another host. `write` wraps the meta branch's writes.
 */
async function setUp(options: { moveTo?: (meta: Host) => DraftsPort["moveTo"]; approveOff?: string; hosts?: Host[]; metaProject?: true; write?: (write: WritePort) => WritePort; now?: () => Date } = {}) {
  const store = openStore(":memory:");
  const remote = new MetaRemote();
  const meta = metaHost({ remote, machine: "laptop-a", idPrefix: "D", now: () => AT });
  // Another machine with the same meta branch.
  const other = metaHost({ remote, machine: "laptop-b", idPrefix: "E", now: () => AT });
  const hosts = [meta, ...(options.hosts ?? [])];
  const syncNow = async () => {
    for (const host of hosts) for (const work of (await host.work!.listWork()).items) store.put(work, "sync", AT);
  };
  const moveTo = options.moveTo?.(meta);
  const write = options.write ? options.write(meta.write!) : meta.write!;
  const server = createServer({
    store, port: 0, syncNow, ...(options.now ? { now: options.now } : {}),
    ...(options.metaProject ? { items: { host: meta.info.id, write, work: meta.work! } } : {}),
    drafts: { host: meta.info.id, write, read: (ref) => meta.work!.getWork(ref), machine: "laptop-a", ...(moveTo ? { moveTo } : {}), ...(options.approveOff ? { approveOff: options.approveOff } : {}) },
  });
  const base = (await server.start()).url;
  const call = async (path: string, person?: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers: Record<string, string> = person ? { "X-ScopeSoup-Person": person } : {};
    const response = await fetch(base + path, body === undefined ? { headers } : { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const propose = async (from: Ref, titles: string[]) => {
    const made = await proposeDrafts(store, { host: meta.info.id, write: meta.write!, read: (ref) => meta.work!.getWork(ref) }, from, "reviewer", titles.map((title) => ({ title, description: `Why ${title}.`, verification: "It is done." })), { at: AT, actor: "orchestrator" });
    return made.made.map((each) => refKey(each.ref));
  };
  // A person's answer to the draft's question, as its Item page sends it: the option's text, naming the question by its `at`.
  const decide = async (ref: string | undefined, person: string | undefined, action: "approve" | "deny") => {
    const draft = store.list<WorkItem>("work").find((work) => refKey(work.ref) === ref);
    const asked = draft ? draftQuestion(draft) : undefined;
    const to = asked?.at ?? draft?.log?.find((line) => line.kind === "created")?.at;
    const answer = asked ? optionText(asked.options[action === "approve" ? 0 : 1]!) : DRAFT_OPTIONS[action];
    return call("/api/answers", person, { ref, answers: [{ answer, ...(to ? { to } : {}) }] });
  };
  return { store, meta, other, call, decide, propose, syncNow, stop: () => server.stop() };
}

const activity = (store: Store) => buildActivity({ works: store.list<WorkItem>("work"), changes: [], sessions: [], batches: [], events: store.eventsAfter(0, 1000), settings: [] }, AT).rows.map((row) => `${row.who}: ${row.text}`);

describe("draft Items on a meta branch project", { concurrency: 1 }, () => {
  test("a draft is in every person's Your turn and opens its Item page; Approve needs a person and clears the mark; the link stays", async () => {
    const s = await setUp({ metaProject: true });
    try {
      const source: Ref = { host: "metaBranch", kind: "work", id: "A-1" };
      s.store.put({ ref: source, title: "Parse tide tables", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT }, "sync", AT);
      const [key] = await s.propose(source, ["Tidy the parser"]);
      for (const person of ["mira", "ola"]) {
        const board = (await s.call("/api/board", person)).body as unknown as BoardView;
        assert.deepEqual(board.yourTurn.map((card) => [card.key, card.waits, card.reason]), [[key, "1 question", "Pick an option: The reviewer of A-1 proposed this Item. No agent starts it until a person approves it."]]);
      }
      const page = (await s.call(`/api/item?ref=${encodeURIComponent(key!)}`, "mira")).body as unknown as ItemPage;
      assert.deepEqual([page.item.draft?.role, page.item.draft && "key" in page.item.draft.from ? page.item.draft.from.key : undefined], ["reviewer", refKey(source)]);
      assert.deepEqual(page.questions.map((question) => [question.options.map((option) => (typeof option === "string" ? option : option.label)), question.recommendation, question.fixed]), [[["Approve", "Deny"], "Approve", true]], "only the options answer it: no Other");
      assert.equal((await s.decide(key, undefined, "approve")).status, 400);
      // An answer that is neither option, or to another question, is refused, and the question stays open.
      const other = await s.call("/api/answers", "mira", { ref: key, answers: [{ answer: "Maybe later", to: page.questions[0]!.at }] });
      assert.deepEqual([other.status, (other.body.error as { code: string }).code], [400, "BAD_ANSWER"]);
      const wrong = await s.call("/api/answers", "mira", { ref: key, answers: [{ answer: "Approve", to: "2026-01-01T00:00:00.000Z" }] });
      assert.deepEqual([wrong.status, (wrong.body.error as { code: string }).code], [404, "QUESTION_NOT_FOUND"]);
      const still = (await s.call(`/api/item?ref=${encodeURIComponent(key!)}`, "mira")).body as unknown as ItemPage;
      assert.equal(still.questions.length, 1);
      const done = await s.decide(key, "mira", "approve");
      assert.equal(done.status, 200, JSON.stringify(done.body));
      const approved = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!;
      assert.deepEqual([approved.draft, approved.backlog, approved.state, approved.proposedBy?.item.id], [undefined, true, "todo", "A-1"]);
      const after = (await s.call(`/api/item?ref=${encodeURIComponent(key!)}`, "mira")).body as unknown as ItemPage;
      assert.deepEqual(after.links.map((link) => [link.side, link.item.label, link.by]), [["related", "A-1", "the reviewer, which proposed this draft"]]);
      const again = await s.decide(key, "ola", "deny");
      assert.deepEqual([again.status, (again.body.error as { code: string }).code], [404, "QUESTION_NOT_FOUND"], "answered: no question is open");
      assert.deepEqual(after.questions, []);
      // Sent from a page read before, naming no question: refused, and no answer is written on the Item another person approved.
      const stale = await s.call("/api/answers", "ola", { ref: key, answers: [{ answer: "Deny: It is closed as abandoned." }] });
      assert.deepEqual([stale.status, (stale.body.error as { message: string }).message], [409, "D-1 is not a draft any more: reload it."]);
      assert.ok(!(await s.meta.work!.getWork(approved.ref))!.log!.some((line) => line.kind === "answer"), "no answer line");
      assert.ok(activity(s.store).includes("mira: Approved the draft: Tidy the parser"), activity(s.store).join("\n"));
    } finally {
      await s.stop();
    }
  });

  test("an approved draft whose change waits for a person's review takes Approve as that review, not as a stale draft answer (#462)", async () => {
    const s = await setUp({ metaProject: true });
    try {
      const source: Ref = { host: "metaBranch", kind: "work", id: "A-1" };
      s.store.put({ ref: source, title: "Parse tide tables", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT }, "sync", AT);
      const [key] = await s.propose(source, ["Tidy the parser"]);
      assert.equal((await s.decide(key, "mira", "approve")).status, 200);
      const ref = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!.ref;
      const head = "2".repeat(40);
      // Parked as a person's review is parked: on the reviewer's approval of that revision, without which an Approve counts for nothing
      // (#482).
      saveJobs(s.store, { [key!]: { item: ref, workspace: "w", branch: `scopesoup/${ref.id}`, failures: 0, fixRounds: 0, review: { verdict: "approve", findings: [] }, startedAt: AT, reviewedHead: head, at: { kind: "parked", step: "review", parked: { as: "needs-review", reason: "A person reviews it before the merge queue.", at: AT } } } });
      const got = await s.call("/api/answers", "mira", { ref: key, answers: [{ answer: "Approve: into the merge queue" }] });
      assert.equal(got.status, 200, JSON.stringify(got.body));
      assert.equal(loadJobs(s.store)[key!]?.personApproved, head);
    } finally {
      await s.stop();
    }
  });

  test("Deny closes it as abandoned, in its history and in History; a pick to start or claim a draft is refused, and so is giving it to someone", async () => {
    const s = await setUp({ metaProject: true });
    try {
      const [key, other] = await s.propose({ host: "metaBranch", kind: "work", id: "A-1" }, ["Document the cache", "Split the importer"]);
      const page = (await s.call(`/api/item?ref=${encodeURIComponent(other!)}`, "mira")).body as unknown as ItemPage;
      const pick = await s.call("/api/item/pick", "mira", { ref: other, seen: page.item.stamp, steps: [{ kind: "move", to: "triage" }] });
      assert.deepEqual([pick.status, (pick.body.error as { message: string }).message], [409, "D-2 is a draft: approve it first."]);
      const given = await s.call("/api/item/assign", "mira", { id: "D-2", to: "ola" });
      assert.deepEqual([given.status, (given.body.error as { message: string }).message], [409, 'D-2 "Split the importer" is a draft an agent proposed: a person approves it on the board first.']);
      const denied = await s.decide(key, "ola", "deny");
      assert.equal(denied.status, 200, JSON.stringify(denied.body));
      const closed = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!;
      assert.deepEqual([closed.state, closed.draft], ["abandoned", undefined]);
      assert.match(closed.history?.at(-1)?.text ?? "", /^Changed state \(draft denied\)\./);
      assert.ok(activity(s.store).includes("ola: Denied the draft: Document the cache"), activity(s.store).join("\n"));
      assert.equal((await s.decide("metaBranch:work:nope", "ola", "deny")).status, 404);
    } finally {
      await s.stop();
    }
  });
});

describe("draft Items on a GitHub project", { concurrency: 1 }, () => {
  const github = (given?: ReturnType<typeof fakeIssues>) => {
    const fake = given ?? fakeIssues("harbour/tides", [7]);
    if (!given) Object.assign(fake.issues.get("7")!, { title: "Parse tide tables" });
    const host = createGitHubHost({ token: "ghp-synthetic", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a") });
    return { fake, host };
  };

  test("nothing reaches GitHub before Approve; Approve makes exactly one issue, closes the draft and keeps the link to its source", async () => {
    const { fake, host } = github();
    const links: [string, string][] = [];
    let opened = 0;
    const s = await setUp({ hosts: [host], moveTo: () => ({ kind: "github", open: () => ((opened += 1), { to: github(fake).host }), link: async (item, source) => void links.push([refKey(item), refKey(source)]) }) });
    try {
      await s.syncNow();
      const issues = fake.issues.size;
      const [key] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser"]);
      assert.equal(fake.issues.size, issues, "a draft is not on GitHub");
      assert.equal(fake.calls.some((call) => call.startsWith("POST")), false);
      const done = await s.decide(key, "mira", "approve");
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(fake.issues.size, issues + 1, "exactly one issue");
      const made = done.body.ref as string;
      const issue = fake.issues.get(made.split(":").pop()!)!;
      assert.equal(issue.title, "Tidy the parser");
      assert.match(issue.body ?? "", /Found while working on #7\./);
      // Changed in #459: GitHub's create now keeps the draft's verification as the body's `## Verification` section, after the marker
      // line (it was dropped before, as GitHub has no field for it).
      assert.match(issue.body ?? "", /Moved from Scope Soup's meta branch: Item D-1\.\n\n## Verification\n\nIt is done\.$/);
      assert.deepEqual(links, [[made, "github:work:7"]]);
      assert.deepEqual(readLinks(s.store).map((link) => [link.from, link.type, link.to]), [[made, "related", "github:work:7"]]);
      const draft = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!;
      assert.deepEqual([draft.state, draft.draft], ["abandoned", undefined]);
      // The move had a GitHub host of its own, not the one the sync reads.
      assert.equal(opened, 1);
      // Approve again: it is no draft any more, so its question is gone, and nothing more is made; nor is it reopened on the meta branch.
      assert.equal((await s.decide(key, "mira", "approve")).status, 404);
      assert.equal(fake.issues.size, issues + 1);
      const reopen = await s.call("/api/item/edit", "mira", { ref: key, state: "todo" });
      assert.deepEqual([reopen.status, (reopen.body.error as { message: string }).message], [409, `D-1 moved to ${made.replace("github:work:", "#")} when it was approved: it is not reopened here.`]);
    } finally {
      await s.stop();
    }
  });

  test("a draft that waits on a meta branch Item has that blocker left out, and the Approve message names it", async () => {
    const { fake, host } = github();
    const s = await setUp({ hosts: [host], moveTo: () => ({ kind: "github", open: () => ({ to: github(fake).host }) }) });
    try {
      await s.syncNow();
      const [key] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser"]);
      const stays = await s.meta.write!.createWork!({ title: "Stays on the meta branch" });
      await s.meta.write!.editWork!({ host: "metaBranch", kind: "work", id: key!.split(":").pop()! }, { blockedBy: [stays.work] });
      await s.syncNow();
      const done = await s.decide(key, "mira", "approve");
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.match(String((done.body as { message?: string }).message ?? JSON.stringify(done.body)), /Left out, since it is not on GitHub: blocked by D-\d+ \(stays on the meta branch\)\./);
    } finally {
      await s.stop();
    }
  });

  test("a draft beside GitHub is edited, linked and scoped on its meta branch like any meta branch Item; it has no place in an order", async () => {
    const { host } = github();
    const s = await setUp({ hosts: [host], moveTo: () => ({ kind: "github", open: () => ({ to: host }) }) });
    try {
      const [key, other] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser", "Document the cache"]);
      const page = (await s.call(`/api/item?ref=${encodeURIComponent(key!)}`, "mira")).body as unknown as ItemPage & { canEdit?: boolean; states?: string[] };
      assert.deepEqual([page.canEdit, page.states?.includes("doing"), page.canLink?.keeps.includes("related"), page.canVote, page.scope?.canEdit], [true, true, true, undefined, true]);
      const edited = await s.call("/api/item/edit", "mira", { ref: key, title: "Tidy the tide parser" });
      assert.equal(edited.status, 200, JSON.stringify(edited.body));
      const link = await s.call("/api/item/link", "mira", { ref: key, add: { type: "related", item: other!.split(":").pop()! } });
      assert.equal(link.status, 200, JSON.stringify(link.body));
      const scope = await s.call("/api/item/scope", "mira", { ref: key, size: "small", paths: ["src/parser.ts"] });
      assert.equal(scope.status, 200, JSON.stringify(scope.body));
      const vote = await s.call("/api/item/vote", "mira", { ref: key, direction: "up" });
      assert.equal(vote.status, 409);
      assert.match((vote.body.error as { message: string }).message, /D-1 is a draft: it has no place in the order until a person approves it\./);
    } finally {
      await s.stop();
    }
  });

  test("a new issue outside the host's filter stops Approve before the draft is closed", async () => {
    const { fake, host } = github();
    const s = await setUp({ hosts: [host], moveTo: () => ({ kind: "github", open: () => ({ to: host, outside: async () => "falls outside host.filter (synthetic): Scope Soup would not read, show or touch it." }) }) });
    try {
      const [key] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser"]);
      const issues = fake.issues.size;
      const done = await s.decide(key, "mira", "approve");
      assert.equal(done.status, 502);
      assert.match((done.body.error as { message: string }).message, /^Approve stopped: #\d+ falls outside host\.filter/);
      await s.syncNow();
      const draft = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!;
      assert.deepEqual([draft.state, draft.draft, fake.issues.size], ["todo", true, issues + 1]);
    } finally {
      await s.stop();
    }
  });

  test("an Approve whose `approved` line failed after the move is finished by Approve again, with no second issue, even once that issue is closed", async () => {
    const { fake, host } = github();
    let failOnce = true;
    const s = await setUp({
      hosts: [host], moveTo: () => ({ kind: "github", open: () => ({ to: host }) }),
      write: (write) => ({ ...write, appendLog: async (ref, line) => {
        if (line.kind === "approved" && failOnce) {
          failOnce = false;
          throw new Error("the push was refused");
        }
        return write.appendLog!(ref, line);
      } }),
    });
    try {
      const [key] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser"]);
      const issues = fake.issues.size;
      assert.equal((await s.decide(key, "mira", "approve")).status, 502);
      await s.syncNow();
      const half = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!;
      assert.deepEqual([half.state, half.draft], ["abandoned", true], "closed by the move, still a draft until its approved line");
      assert.equal((await s.decide(key, "ola", "deny")).status, 409, "being approved: not denied");
      // Someone closed the new issue meanwhile: the retry takes it from the draft's `moved` line, not from a search of open issues.
      const madeNow = [...fake.issues.values()].find((each) => each.title === "Tidy the parser")!;
      Object.assign(madeNow, { state: "closed", state_reason: "completed" });
      const done = await s.decide(key, "mira", "approve");
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(fake.issues.size, issues + 1, "the issue the first Approve made is found again");
      const after = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!;
      assert.deepEqual([after.state, after.draft], ["abandoned", undefined]);
    } finally {
      await s.stop();
    }
  });

  test("another machine's recent Approve holds this one and Deny back; after five minutes this machine takes over and finds its issue", async () => {
    const { fake, host } = github();
    let clock = Date.parse(AT) + 60_000;
    const s = await setUp({ hosts: [host], moveTo: () => ({ kind: "github", open: () => ({ to: host }) }), now: () => new Date(clock) });
    try {
      const [key] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser"]);
      const ref = { host: "metaBranch", kind: "work" as const, id: "D-1" };
      await s.other.work!.fetch!().then(() => s.other.write!.appendLog!(ref, { kind: "approving", by: { who: "ola", agent: false }, fields: { token: "laptop-b's" } }));
      await s.meta.work!.fetch!();
      const issues = fake.issues.size;
      for (const action of ["approve", "deny"] as const) {
        const held = await s.decide(key, "mira", action);
        assert.deepEqual([held.status, (held.body.error as { message: string }).message], [409, "D-1 is being approved on laptop-b (by ola): try again in a few minutes."]);
      }
      assert.equal(fake.issues.size, issues, "nothing made here");
      const held = (await s.call(`/api/item?ref=${encodeURIComponent(key!)}`, "mira")).body as unknown as ItemPage;
      assert.equal(held.questions.length, 1, "a refused answer leaves the question open");
      clock += 5 * 60_000;
      const done = await s.decide(key, "mira", "approve");
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(fake.issues.size, issues + 1);
    } finally {
      await s.stop();
    }
  });

  test("of two machines approving at once neither goes on; a push that did not land stops Approve", async () => {
    const { fake, host } = github();
    let pending = false;
    let theirs = false;
    const s = await setUp({
      hosts: [host], moveTo: () => ({ kind: "github", open: () => ({ to: host }) }),
      write: (write) => ({ ...write, appendLog: async (ref, line) => {
        // laptop-b's Approve pushes its line in the same moment as this one's.
        if (line.kind === "approving" && (theirs || !pending)) await s.other.work!.fetch!().then(() => s.other.write!.appendLog!(ref, { kind: "approving", by: { who: "ola", agent: false }, fields: { token: "laptop-b's" } }));
        const done = await write.appendLog!(ref, line);
        return pending && line.kind === "approving" ? { ...done, shared: "pending" as const } : done;
      } }),
      now: () => new Date(Date.parse(AT) + 1000),
    });
    try {
      const [key, other] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser", "Document the cache"]);
      const issues = fake.issues.size;
      const both = await s.decide(key, "mira", "approve");
      assert.deepEqual([both.status, (both.body.error as { message: string }).message], [409, "D-1 is being approved on laptop-b (by ola): try again in a few minutes."]);
      pending = true;
      const unshared = await s.decide(other, "mira", "approve");
      assert.deepEqual([unshared.status, (unshared.body.error as { code: string }).code], [502, "NOT_SHARED"]);
      // The pushes that were refused brought laptop-b's line: it is named (#565).
      theirs = true;
      const refused = await s.decide(other, "mira", "approve");
      assert.deepEqual([refused.status, (refused.body.error as { message: string }).message], [409, "D-2 is being approved on laptop-b (by ola): try again in a few minutes."]);
      assert.equal(fake.issues.size, issues, "nothing made");
    } finally {
      await s.stop();
    }
  });

  test("an Approve that keeps failing leaves a draft a person may deny once its line is old", async () => {
    const { host } = github();
    let clock = Date.parse(AT) + 1000;
    const s = await setUp({ hosts: [host], moveTo: () => ({ kind: "github", open: () => ({ to: host, outside: async () => "falls outside host.filter (synthetic): Scope Soup would not read, show or touch it." }) }), now: () => new Date(clock) });
    try {
      const [key] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser"]);
      const failed = await s.decide(key, "mira", "approve");
      assert.equal(failed.status, 502);
      assert.match((failed.body.error as { message: string }).message, /Approve again: the issues made so far are found again/);
      assert.equal((await s.decide(key, "ola", "deny")).status, 409, "its Approve is recent");
      clock += 5 * 60_000;
      const denied = await s.decide(key, "ola", "deny");
      assert.equal(denied.status, 200);
      // The issue that Approve made before its filter check stopped it is named, for a person to close.
      assert.match(String(denied.body.message), /An Approve that stopped had already made #\d+ on the project's host for it: close that issue there\.$/);
    } finally {
      await s.stop();
    }
  });

  test("with writes off on GitHub, Approve says why and Deny still works", async () => {
    const s = await setUp({ approveOff: "Approve moves a draft to GitHub, and writes there are off." });
    try {
      const [key] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser"]);
      const refused = await s.decide(key, "mira", "approve");
      assert.deepEqual([refused.status, (refused.body.error as { code: string }).code], [403, "READ_ONLY"]);
      assert.equal((await s.decide(key, "mira", "deny")).status, 200);
    } finally {
      await s.stop();
    }
  });
});
