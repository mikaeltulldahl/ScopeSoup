// Which earlier issue a move takes as its own (decision 98, decision 173). All names are synthetic; GitHub is the fake one.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createGitHubHost } from "../hosts/github/index.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { WorkItem } from "../model/types.ts";
import { historyComment, moveItems, moveLines } from "./moveToHost.ts";
import { childMap, openChildrenOf } from "../core/links.ts";

const AT = "2026-11-25T10:00:00.000Z";

/** A-1, moved to #7 once (since closed) and back on the meta branch, open again. */
function setUp() {
  const fake = fakeIssues("harbour/tides", [7]);
  Object.assign(fake.issues.get("7")!, { title: "Tidy the parser", state: "closed", state_reason: "completed" });
  const to = createGitHubHost({ token: "ghp-synthetic", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a") });
  const item: WorkItem = {
    ref: { host: "metaBranch", kind: "work", id: "A-1" }, title: "Tidy the parser", state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT,
    log: [{ at: AT, by: { who: "mira", agent: false }, kind: "moved", fields: { to: "#7", host: "github" } }],
  };
  const from = { appendLog: async () => ({ shared: "local" as const }), editWork: async () => ({}) } as never;
  return { fake, to, item, from };
}

describe("moveItems: the issue an earlier run made", () => {
  test("a Connect does not take the issue an old `moved` line names: it makes a new one", async () => {
    const { fake, to, item, from } = setUp();
    const report = await moveItems({ kind: "github", items: [item], from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    assert.deepEqual([report.rows[0]!.to, report.rows[0]!.did.includes("created"), fake.issues.size], ["#8", true, 2]);
  });

  test("an issue the caller knows of is taken as it is, closed too; one made is told to the caller before anything else", async () => {
    const { fake, to, item, from } = setUp();
    const known = await moveItems({ kind: "github", items: [item], from, to, by: "mira", known: new Map([["A-1", "#7"]]) });
    assert.deepEqual([known.rows[0]!.to, known.rows[0]!.did[0], fake.issues.size], ["#7", "found", 1]);
    const told: string[] = [];
    const fresh = await moveItems({ kind: "github", items: [{ ...item, log: [] }], from, to, by: "mira", created: async (each, name) => told.push(`${each.ref.id} ${name}`) });
    assert.deepEqual([fresh.rows[0]!.to, told], ["#8", ["A-1 #8"]]);
  });
});

// --- relationships (decision 177) ---

const meta = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: { host: "metaBranch", kind: "work", id }, title: `Item ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT, ...over });
const m = (id: string) => ({ host: "metaBranch", kind: "work" as const, id });

/** The meta branch's writes, recorded: the `moved` lines and the closes. */
function source() {
  const lines: string[] = [];
  const closed: string[] = [];
  const from = {
    appendLog: async (item: { id: string }, line: { kind: string }) => (lines.push(`${item.id} ${line.kind}`), { shared: "local" as const }),
    editWork: async (item: { id: string }, patch: { state?: string }) => (patch.state === "abandoned" && closed.push(item.id), {}),
  } as never;
  return { from, lines, closed };
}

const githubHost = (fake: ReturnType<typeof fakeIssues>) => createGitHubHost({ token: "ghp-synthetic", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a") });

/** A-5 is the root, A-3 its child, A-1 the child's child (so ids run against the order the issues must be made in); A-2 blocks A-1 and is related to A-3. */
const tree = () => [
  meta("A-1", { title: "Leaf", parent: m("A-3"), blockedBy: [m("A-2")] }),
  meta("A-2", { title: "Blocker" }),
  meta("A-3", { title: "Middle", parent: m("A-5"), links: [{ type: "related", item: m("A-2") }, { type: "conflictsWith", item: m("A-2") }] }),
  meta("A-5", { title: "Root" }),
];

const GRAPH = (host: ReturnType<typeof githubHost>, ids: string[]) => Promise.all(ids.map(async (id) => {
  const found = (await host.work!.getWork({ host: "github", kind: "work", id }))!;
  return { id, parent: found.parent?.id, blockedBy: found.blockedBy.map((ref) => ref.id), links: (found.links ?? []).map((link) => `${link.type} ${link.item.id}`).sort() };
}));

describe("moveItems: parent, blockers and links", () => {
  test("GitHub: a three-level tree with a blocker and links moves as sub-issues and links, parents made first", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = githubHost(fake);
    const { from, closed } = source();
    const report = await moveItems({ kind: "github", items: tree(), all: tree(), from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    const to_ = (id: string) => report.rows.find((row) => row.id === id)!.to!;
    // Made parents first: root, middle, leaf; then the blocker.
    assert.deepEqual(["A-5", "A-3", "A-1"].map((id) => Number(to_(id).slice(1))), [102, 103, 104]);
    const root = to_("A-5").slice(1), middle = to_("A-3").slice(1), leaf = to_("A-1").slice(1), blocker = to_("A-2").slice(1);
    assert.deepEqual(await GRAPH(to, [root, middle, leaf]), [
      { id: root, parent: undefined, blockedBy: [], links: [] },
      { id: middle, parent: root, blockedBy: [], links: [`conflictsWith ${blocker}`, `related ${blocker}`] },
      { id: leaf, parent: middle, blockedBy: [blocker], links: [] },
    ]);
    assert.deepEqual(report.rows.find((row) => row.id === "A-1")!.links, [`blocked by #${blocker}`]);
    assert.deepEqual(report.rows.find((row) => row.id === "A-1")!.parent, { to: to_("A-3"), kept: "host" });
    assert.deepEqual(closed.sort(), ["A-1", "A-2", "A-3", "A-5"]);
    // The parent waits on its open child on the new host.
    const works = await Promise.all([root, middle, leaf].map(async (id) => (await to.work!.getWork({ host: "github", kind: "work", id }))!));
    assert.equal(openChildrenOf(works[1]!, childMap(works)).count, 1);
  });

  test("a move stopped between two issues, and one stopped between two links, are finished by running it again: nothing twice", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = githubHost(fake);
    const { from, closed } = source();
    // The second issue is refused.
    let posts = 0;
    fake.fail((call) => call === "POST /repos/harbour/tides/issues" && ++posts === 2, 403, { times: 1 });
    const options = { kind: "github" as const, items: tree(), all: tree(), from, to, by: "mira" };
    const first = await moveItems(options);
    assert.equal(first.failed === undefined, false, "stopped at the second issue");
    assert.equal(closed.length, 0, "nothing closed");
    assert.equal(fake.issues.size, 2, "the first issue exists");
    // The dependency write is refused once: the move stops between links.
    fake.fail((call) => /POST .*\/dependencies\/blocked_by$/.test(call), 403, { times: 1 });
    const second = await moveItems(options);
    assert.equal(second.failed === undefined, false, "stopped between links");
    assert.deepEqual(closed, []);
    const third = await moveItems(options);
    assert.equal(third.failed, undefined, JSON.stringify(third.failed));
    assert.equal(fake.issues.size, 5, "no issue twice");
    const ids = third.rows.map((row) => row.to!.slice(1));
    assert.equal(new Set(ids).size, 4);
    const records = fake.records.of({ host: "github", id: third.rows.find((row) => row.id === "A-3")!.to!.slice(1) }).filter((line) => line.kind === "links");
    assert.equal(records.length, 1, "each link line once");
    // A fourth run writes no issue, parent or link again.
    const writes = () => fake.calls.filter((call) => !call.startsWith("GET") && !call.endsWith("/comments"));
    const before = writes().length;
    const fourth = await moveItems(options);
    assert.equal(fourth.failed, undefined);
    assert.deepEqual(writes().slice(before), []);
    assert.equal(fake.records.of({ host: "github", id: ids[0]! }).filter((line) => line.kind === "links").length <= 1, true);
  });

  test("a link to an Item that is not moved or is closed is left out and named; the rest is carried", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = githubHost(fake);
    const { from } = source();
    const all = [
      meta("A-1", { blockedBy: [m("A-2"), m("A-3"), m("A-9")], parent: m("A-2"), links: [{ type: "related", item: m("A-3") }] }),
      meta("A-2"), meta("A-3", { state: "done" }), meta("A-4"),
    ];
    const report = await moveItems({ kind: "github", items: [all[0]!, all[3]!], all, from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    assert.deepEqual(report.rows[0]!.skipped, ["parent A-2 (stays on the meta branch)", "blocked by A-2 (stays on the meta branch)", "blocked by A-3 (already closed, not moved)", "blocked by A-9 (not on the meta branch)", "related to A-3 (already closed, not moved)"]);
    assert.equal(report.rows[0]!.parent, undefined);
    assert.match(moveLines(report)[0]!, /left out: parent A-2 \(stays/);
    assert.equal(fake.issues.size, 3);
  });

  test("a parent loop and a blocker ring in the data do not stop the move: the edge that closes the ring is left out", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = githubHost(fake);
    const { from, closed } = source();
    const items = [
      meta("A-1", { parent: m("A-2") }), meta("A-2", { parent: m("A-1") }),
      meta("A-3", { blockedBy: [m("A-4")] }), meta("A-4", { blockedBy: [m("A-3")] }),
      meta("A-5", { parent: m("A-5"), blockedBy: [m("A-5")] }),
    ];
    const report = await moveItems({ kind: "github", items, all: items, from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    const row = (id: string) => report.rows.find((each) => each.id === id)!;
    assert.deepEqual([row("A-1").parent !== undefined, row("A-1").skipped], [true, undefined]);
    assert.deepEqual([row("A-2").parent, row("A-2").skipped], [undefined, ["parent A-1 (it would make a ring of waits)"]]);
    assert.deepEqual([row("A-3").links, row("A-4").links, row("A-4").skipped], [["blocked by #" + row("A-4").to!.slice(1)], undefined, ["blocked by A-3 (it would make a ring of waits)"]]);
    assert.deepEqual([row("A-5").parent, row("A-5").skipped], [undefined, undefined], "an Item that names itself has nothing to carry");
    assert.equal(closed.length, 5);
  });

  test("without records beside the new host the move is refused before it makes anything", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = createGitHubHost({ token: "ghp-synthetic", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true });
    await assert.rejects(moveItems({ kind: "github", items: tree(), from: source().from, to, by: "mira" }), /nowhere to keep its own records/);
    assert.equal(fake.issues.size, 1);
  });
});

const movedLine = (to: string, host = "github") => ({ at: AT, by: { who: "mira", agent: false }, kind: "moved", fields: { to, host } });
const G = (id: string) => ({ host: "github", kind: "work" as const, id });

describe("moveItems: what an earlier run moved, and what people changed meanwhile", () => {
  test("a person's other parent on the new issue stays, on every run, and is named; the rest is finished", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = githubHost(fake);
    const { from, closed } = source();
    const items = [meta("A-1"), meta("A-2", { parent: m("A-1") }), meta("A-3", { blockedBy: [m("A-1")] })];
    fake.fail((call) => /POST .*\/dependencies\/blocked_by$/.test(call), 403, { times: 1 });
    const first = await moveItems({ kind: "github", items, all: items, from, to, by: "mira" });
    assert.equal(first.failed === undefined, false);
    const child = first.rows[1]!.to!.slice(1);
    await to.write!.editWork!(G(child), { parent: G("100") });
    for (const run of [1, 2]) {
      const again = await moveItems({ kind: "github", items, all: items, from, to, by: "mira" });
      assert.equal(again.failed, undefined, `run ${run}: ${JSON.stringify(again.failed)}`);
      assert.match(again.rows[1]!.skipped?.join(" ") ?? "", /parent A-1 \(#\d+ is under #100 now, which was left as it is\)/);
    }
    assert.equal((await to.work!.getWork(G(child)))!.parent?.id, "100");
    assert.equal(closed.length >= 3, true);
  });

  test("a ring through an Item an earlier run moved is left out as in the first run, also when fewer Items are ticked", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = githubHost(fake);
    const { from } = source();
    const a1 = meta("A-1", { blockedBy: [m("A-2")] }), a2 = meta("A-2", { blockedBy: [m("A-1")] });
    const first = await moveItems({ kind: "github", items: [a1, a2], all: [a1, a2], from, to, by: "mira" });
    assert.deepEqual(first.rows.map((row) => row.skipped ?? []), [[], ["blocked by A-1 (it would make a ring of waits)"]]);
    const closedA1 = { ...a1, state: "abandoned" as const, log: [movedLine(first.rows[0]!.to!)] };
    const second = await moveItems({ kind: "github", items: [a2], all: [closedA1, a2], from, to, by: "mira" });
    assert.deepEqual(second.rows[0]!.skipped, ["blocked by A-1 (it would make a ring of waits)"]);
    assert.deepEqual((await to.work!.getWork(G(second.rows[0]!.to!.slice(1))))!.blockedBy, []);
  });

  test("an old `moved` line counts only for an Item closed on the meta branch whose named issue carries its marker on this host", async () => {
    const fake = fakeIssues("harbour/tides", [7]);
    Object.assign(fake.issues.get("7")!, { state: "closed", state_reason: "completed", body: "Old text.\n\nMoved from Scope Soup's meta branch: Item A-4." });
    const to = githubHost(fake);
    const { from } = source();
    const closed = (id: string, line: ReturnType<typeof movedLine>) => meta(id, { state: "abandoned", log: [line] });
    const all = [
      meta("A-1", { log: [movedLine("#7")] }), // open again: the move was undone
      closed("A-2", movedLine("#7", "jira")), // another host
      closed("A-3", movedLine("#7")), // #7 is not its issue: no marker
      closed("A-4", movedLine("#7")), // moved, and closed since
    ];
    const child = meta("A-9", { parent: m("A-4"), blockedBy: [m("A-1"), m("A-2"), m("A-3")], title: "Child" });
    const report = await moveItems({ kind: "github", items: [child], all: [...all, child], from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    assert.deepEqual(report.rows[0]!.skipped, ["blocked by A-1 (stays on the meta branch)", "blocked by A-2 (already closed, not moved)", "blocked by A-3 (already closed, not moved)"]);
    assert.equal(report.rows[0]!.parent?.to, "#7", "a confirmed Item's issue is the parent, closed or not");
    assert.equal((await to.work!.getWork(G(report.rows[0]!.to!.slice(1))))!.parent?.id, "7");
  });

  test("a child made without its parent (the link was refused) is put under it in the relationships round", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = githubHost(fake);
    const { from } = source();
    fake.fail((call) => /POST .*\/sub_issues$/.test(call), 403, { times: 1 });
    const items = [meta("A-1"), meta("A-2", { parent: m("A-1") })];
    const report = await moveItems({ kind: "github", items, all: items, from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    assert.deepEqual([report.rows[1]!.parent, report.rows[1]!.problem], [{ to: report.rows[0]!.to, kept: "host" }, undefined]);
    assert.equal((await to.work!.getWork(G(report.rows[1]!.to!.slice(1))))!.parent?.id, report.rows[0]!.to!.slice(1));
  });

  test("the new issue is read through the unfiltered look where there is one", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = githubHost(fake);
    const { from } = source();
    let reads = 0;
    const find = { ...to.work!, getWork: async (ref: Parameters<NonNullable<typeof to.work>["getWork"]>[0]) => (reads++, to.work!.getWork(ref)) };
    const items = [meta("A-1"), meta("A-2", { parent: m("A-1") })];
    const report = await moveItems({ kind: "github", items, all: items, from, to, find, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    assert.equal(reads > 0, true);
  });
});

describe("moveItems: which earlier Items are read", () => {
  test("many unrelated earlier Items cause no read, also when reading one of them would fail", async () => {
    const fake = fakeIssues("harbour/tides", [100]);
    const to = githubHost(fake);
    const { from } = source();
    const earlierItems = Array.from({ length: 40 }, (_, at) => meta(`B-${at + 1}`, { state: "abandoned", log: [movedLine(`#${200 + at}`)] }));
    const reads: string[] = [];
    const find = { ...to.work!, getWork: async (ref: Parameters<NonNullable<typeof to.work>["getWork"]>[0]) => (reads.push(ref.id), /^2[0-9][0-9]$/.test(ref.id) ? Promise.reject(new Error("the host is down")) : to.work!.getWork(ref)) };
    const items = [meta("A-1"), meta("A-2", { parent: m("A-1") })];
    const before = fake.calls.length;
    const report = await moveItems({ kind: "github", items, all: [...earlierItems, ...items], from, to, find: find as never, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    assert.equal(reads.some((id) => /^2\d\d$/.test(id)), false, "no earlier Item is looked at");
    assert.equal(fake.calls.slice(before).filter((call) => /\/issues\/2\d\d/.test(call)).length, 0);
  });

  test("a failing read of a needed earlier issue stops the move before anything is made, naming the issue; the rerun finishes", async () => {
    const fake = fakeIssues("harbour/tides", [7]);
    Object.assign(fake.issues.get("7")!, { state: "closed", state_reason: "completed", body: "Old.\n\nMoved from Scope Soup's meta branch: Item A-1." });
    const to = githubHost(fake);
    const { from } = source();
    let down = true;
    const find = { ...to.work!, listWork: async () => ({ ...(await to.work!.listWork()), items: [] }), getWork: async (ref: Parameters<NonNullable<typeof to.work>["getWork"]>[0]) => (down && ref.id === "7" ? Promise.reject(new Error("the host is down")) : to.work!.getWork(ref)) };
    const old = meta("A-1", { state: "abandoned", log: [movedLine("#7")] });
    const child = meta("A-2", { parent: m("A-1") });
    const options = { kind: "github" as const, items: [child], all: [old, child], from, find: find as never, to, by: "mira" };
    const stopped = await moveItems(options);
    assert.match(stopped.failed?.message ?? "", /#7 could not be read, to see whether A-1 moved there: the host is down/);
    assert.equal(fake.issues.size, 1, "nothing made");
    down = false;
    const done = await moveItems(options);
    assert.equal(done.failed, undefined, JSON.stringify(done.failed));
    assert.equal(done.rows[0]!.parent?.to, "#7");
  });
});

test("the history a move copies is the Item's own log: a GitHub Item's records on the page's Log are not copied as history (#456)", () => {
  const item: WorkItem = { ref: { host: "github", kind: "work", id: "7" }, title: "t", state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: "2026-12-01T00:00:00Z", hostRecord: { log: [{ at: "2026-12-01T00:00:00Z", by: { who: "scopesoup", agent: true }, kind: "merged", fields: { sha: "a" } }], rewriteRounds: 0, rewriteQuestions: [] } };
  assert.match(historyComment(item, "jira"), /\(no lines\)/);
});
