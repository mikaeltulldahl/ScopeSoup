import assert from "node:assert/strict";
import { test } from "node:test";
import type { Batch, Change, Ref, Run, Runner, WorkItem } from "../model/types.ts";
import { AskGone, type Host, type HostEvent, NotPermitted, type Page } from "../ports/host.ts";
import type { ProjectConfig } from "../config/types.ts";
import { buildBoard } from "../core/board.ts";
import { openStore } from "../store/store.ts";
import { loadSnapshot } from "../server/snapshot.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { REWRITES_A_POLL } from "../hosts/rewriteLooks.ts";
import { createHostActions } from "../orchestrator/hostActions.ts";
import { createSync } from "./sync.ts";
import { storeRead } from "./storeRead.ts";
import { cursorKey, lastOkKey, runnersKey, syncHost } from "./syncHost.ts";

const ref = (kind: Ref["kind"], id: string): Ref => ({ host: "fake", kind, id });

const work = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({
  ref: ref("work", id),
  title: `Item ${id}`,
  state: "todo",
  hostState: "open",
  labels: [],
  blockedBy: [],
  openChildren: 0,
  updatedAt: "2026-11-16T09:00:00Z",
  ...over,
});

const change = (id: string, over: Partial<Change> = {}): Change => ({
  ref: ref("change", id),
  title: `Change ${id}`,
  author: { id: "robin", name: "robin" },
  state: "open",
  draft: false,
  target: "main",
  revisions: [{ id: "s", sha: "s", createdAt: "2026-11-16T09:00:00Z" }],
  verdicts: [],
  labels: [],
  works: [],
  updatedAt: "2026-11-16T09:00:00Z",
  ...over,
});

const run = (id: string, status: Run["status"], over: Partial<Run> = {}): Run => ({ ref: ref("run", id), pipeline: "Full suite", sha: `sha${id}`, status, ...over });

const batch = (id: string): Batch => ({ ref: ref("batch", id), status: "testing", base: "b", members: [], runs: [], probes: [] });

/** A host whose answers the test sets, and which records what it was asked. */
function fakeHost() {
  const state = {
    workPages: [] as Page<WorkItem>[],
    work: new Map<string, WorkItem>(),
    changePages: [] as Page<Change>[],
    changes: new Map<string, Change>(),
    active: [] as Run[],
    bySha: new Map<string, Run[]>(),
    recent: new Map<string, Run[]>(),
    runners: [] as Runner[],
    batches: [] as Batch[],
    asked: [] as string[],
    failWork: null as string | null,
    failRuns: null as Error | null,
    failRunners: null as Error | null,
    onWatch: null as ((event: HostEvent) => void) | null,
    unwatched: 0,
    gate: null as Promise<void> | null,
  };
  const host: Host = {
    info: { id: "fake", capabilities: new Set(["work", "changes", "ci", "runners", "batches"]), whoami: async () => ({ id: "me", name: "me" }) },
    work: {
      async listWork(since) {
        state.asked.push(`listWork ${since ?? "-"}`);
        if (state.gate) await state.gate;
        if (state.failWork) throw new Error(state.failWork);
        return state.workPages.shift() ?? { items: [], cursor: since ?? "c0", unchanged: true };
      },
      async getWork(itemRef) {
        state.asked.push(`getWork ${itemRef.id}`);
        return state.work.get(itemRef.id) ?? null;
      },
    },
    changes: {
      async listChanges(since) {
        state.asked.push(`listChanges ${since ?? "-"}`);
        return state.changePages.shift() ?? { items: [], cursor: since ?? "c0", unchanged: true };
      },
      getChange: async (changeRef) => state.changes.get(changeRef.id) ?? null,
    },
    ci: {
      runsFor: async (sha) => {
        state.asked.push(`runsFor ${sha}`);
        return state.bySha.get(sha) ?? [];
      },
      recentRuns: async (pipeline, limit) => {
        state.asked.push(`recentRuns ${pipeline} ${limit}`);
        return state.recent.get(pipeline) ?? [];
      },
      activeRuns: async () => {
        if (state.failRuns) throw state.failRuns;
        return state.active;
      },
      runners: async () => {
        if (state.failRunners) throw state.failRunners;
        return state.runners;
      },
    },
    batches: { listBatches: async (limit) => state.batches.slice(0, limit) },
    watch: {
      async watch(onEvent) {
        state.onWatch = onEvent;
        return () => void state.unwatched++;
      },
    },
  };
  return { host, state };
}

function setup(over: Partial<Parameters<typeof createSync>[0]> = {}) {
  const store = openStore(":memory:");
  const fake = fakeHost();
  let clock = Date.parse("2026-11-16T10:00:00Z");
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const sync = createSync({
    store,
    hosts: [fake.host],
    intervalMs: 1000,
    now: () => new Date((clock += 1000)),
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return () => void (timer.cancelled = true);
    },
    recentLimit: 5,
    ...over,
  });
  const kinds = (after = 0) => store.eventsAfter(after, 1000).map((event) => event.kind);
  return { store, sync, timers, kinds, ...fake };
}

test("a cycle pulls work, changes, runs, runners and batches into the store, as actor sync", async () => {
  const t = setup({ pipelines: ["Light check"] });
  t.state.workPages.push({ items: [work("1"), work("2")], cursor: "w1" });
  t.state.changePages.push({ items: [change("7")], cursor: "c1" });
  t.state.active = [run("31", "running")];
  t.state.recent.set("Full suite", [run("30", "passed"), run("29", "failed")]);
  t.state.runners = [{ id: "b", name: "box-2", online: false, busy: false, labels: [] }, { id: "a", name: "box-1", online: true, busy: true, labels: [] }];
  t.state.batches = [batch("4"), batch("3")];
  await t.sync.refreshNow();

  assert.deepEqual(t.store.list<WorkItem>("work", "fake").map((item) => item.ref.id), ["1", "2"]);
  assert.deepEqual(t.store.get<Change>(ref("change", "7"))?.title, "Change 7");
  assert.deepEqual(t.store.list<Run>("run").map((stored) => stored.ref.id), ["29", "30", "31"]);
  assert.deepEqual(t.store.list<Batch>("batch").map((stored) => stored.ref.id), ["3", "4"]);
  assert.equal(t.store.getValue(cursorKey("fake", "work")), "w1");
  assert.equal(t.store.getValue(cursorKey("fake", "changes")), "c1");
  assert.ok(t.store.getValue(lastOkKey("fake")));
  assert.deepEqual((JSON.parse(t.store.getValue(runnersKey("fake")) ?? "[]") as Runner[]).map((runner) => runner.id), ["a", "b"]);
  assert.ok(t.state.asked.includes("recentRuns Light check 5") && t.state.asked.includes("recentRuns Full suite 5"));
  const events = t.store.eventsAfter(0, 100);
  assert.ok(events.every((event) => event.actor === "sync"));
  assert.equal(events.filter((event) => event.kind === "runner.updated").length, 1);
  assert.ok(!t.kinds().includes("sync.failed"));
});

test("the next cycle passes the cursors on, and an unchanged host writes no events", async () => {
  const t = setup();
  t.state.workPages.push({ items: [work("1")], cursor: "w1" });
  t.state.runners = [{ id: "a", name: "box-1", online: true, busy: false, labels: [] }];
  await t.sync.refreshNow();
  const seq = t.store.lastSeq();
  t.state.asked.length = 0;
  await t.sync.refreshNow();
  assert.deepEqual(t.state.asked.slice(0, 2), ["listWork w1", "listChanges c0"]);
  assert.equal(t.store.lastSeq(), seq);

  t.state.runners = [{ id: "a", name: "box-1", online: true, busy: true, labels: [] }];
  await t.sync.refreshNow();
  assert.deepEqual(t.kinds(seq), ["runner.updated"]);
});

test("removes what the host says is gone", async () => {
  const t = setup();
  t.state.workPages.push({ items: [work("1"), work("2")], cursor: "w1" });
  t.state.changePages.push({ items: [change("7"), change("8")], cursor: "c1" });
  t.state.batches = [batch("4"), batch("3")];
  await t.sync.refreshNow();

  t.state.workPages.push({ items: [work("2", { state: "done" })], cursor: "w2", removed: [ref("work", "1")] });
  t.state.changePages.push({ items: [], cursor: "c2", removed: [ref("change", "8")] });
  t.state.batches = [batch("5"), batch("4")];
  const seq = t.store.lastSeq();
  await t.sync.refreshNow();
  assert.deepEqual(t.store.list<WorkItem>("work").map((item) => [item.ref.id, item.state]), [["2", "done"]]);
  assert.deepEqual(t.store.list<Change>("change").map((stored) => stored.ref.id), ["7"]);
  assert.deepEqual(t.store.list<Batch>("batch").map((stored) => stored.ref.id), ["4", "5"]);
  assert.deepEqual(t.kinds(seq).sort(), ["batch.created", "batch.removed", "change.removed", "work.removed", "work.updated"]);
});

test("a run that is no longer active gets its final state, and history beyond the window goes", async () => {
  const t = setup();
  t.state.active = [run("31", "running"), run("32", "queued")];
  t.state.recent.set("Full suite", [run("30", "passed"), run("29", "passed")]);
  await t.sync.refreshNow();

  t.state.active = [];
  t.state.bySha.set("sha31", [run("31", "failed")]);
  t.state.recent.set("Full suite", [run("31", "failed"), run("30", "passed")]);
  await t.sync.refreshNow();
  assert.ok(t.state.asked.includes("runsFor sha31") && t.state.asked.includes("runsFor sha32"));
  // 32 vanished at the host; 29 fell out of the recent window.
  assert.deepEqual(t.store.list<Run>("run").map((stored) => [stored.ref.id, stored.status]), [
    ["30", "passed"],
    ["31", "failed"],
  ]);
});

test("a full pass ignores the cursor and checks open objects the listing did not return; it lists from the cursor too, for closed ones (#486)", async () => {
  const t = setup({ fullEvery: 2 });
  t.state.workPages.push({ items: [work("1"), work("2"), work("3", { state: "done" })], cursor: "w1" });
  await t.sync.refreshNow();
  await t.sync.refreshNow();
  t.state.asked.length = 0;
  // The open ones; then what changed since the cursor, a closed one among them, which the open listing cannot have.
  t.state.workPages.push({ items: [work("1")], cursor: "w3" });
  t.state.workPages.push({ items: [work("3", { state: "done", labels: ["late"] }), work("1")], cursor: "w3" });
  await t.sync.refreshNow();
  assert.deepEqual(t.state.asked.filter((asked) => asked.includes("Work")), ["listWork -", "listWork w1", "getWork 2"]);
  assert.deepEqual(t.store.list<WorkItem>("work").map((item) => item.ref.id), ["1", "3"]);
  assert.deepEqual(t.store.get<WorkItem>(ref("work", "3"))?.labels, ["late"]);
  assert.equal(t.store.getValue(cursorKey("fake", "work")), "w3");
});

test("a failing part is recorded, the other parts still run, and the loop backs off", async () => {
  const t = setup({ maxBackoffMs: 3000 });
  t.state.failWork = "GitHub 502 on /issues: bad gateway";
  t.state.changePages.push({ items: [change("7")], cursor: "c1" });
  t.sync.start();
  await t.sync.refreshNow();

  const failed = t.store.eventsAfter(0, 100).filter((event) => event.kind === "sync.failed");
  assert.deepEqual(failed[0]?.data, { host: "fake", part: "work", error: "GitHub 502 on /issues: bad gateway" });
  assert.equal(t.store.list<Change>("change").length, 1);
  assert.equal(t.store.getValue(lastOkKey("fake")), null);
  assert.equal(t.store.getValue(cursorKey("fake", "work")), null);

  const delays: number[] = [];
  for (let round = 0; round < 3; round++) {
    const timer = t.timers.filter((candidate) => !candidate.cancelled).at(-1);
    assert.ok(timer);
    delays.push(timer.ms);
    timer.cancelled = true;
    timer.fn();
    await t.sync.refreshNow();
  }
  assert.deepEqual(delays, [3000, 3000, 3000]);
  // The same failure again is not written at each poll (this clock moves a second per reading, so the 3 s wait passes now and then).
  assert.ok(failed.length < 5, `${failed.length}`);

  t.state.failWork = null;
  await t.sync.refreshNow();
  assert.equal(t.sync.nextDelayMs(), 1000);
  t.sync.stop();
});

test("the wait doubles per failed cycle", async () => {
  const t = setup();
  t.state.failWork = "down";
  const delays: number[] = [];
  for (let round = 0; round < 3; round++) {
    await t.sync.refreshNow();
    delays.push(t.sync.nextDelayMs());
  }
  assert.deepEqual(delays, [2000, 4000, 8000]);
});

test("refreshNow coalesces: callers during a cycle share the one that follows", async () => {
  const t = setup();
  let open: () => void = () => {};
  t.state.gate = new Promise<void>((resolve) => (open = resolve));
  const first = t.sync.refreshNow();
  const second = t.sync.refreshNow();
  const third = t.sync.refreshNow();
  assert.equal(second, third);
  assert.notEqual(first, second);
  open();
  t.state.gate = null;
  await Promise.all([first, second, third]);
  assert.equal(t.state.asked.filter((asked) => asked.startsWith("listWork")).length, 2);
});

test("start runs at once and then on the timer; a watch event refreshes; stop ends both", async () => {
  const t = setup();
  t.sync.start();
  await t.sync.refreshNow();
  const count = () => t.state.asked.filter((asked) => asked.startsWith("listWork")).length;
  const before = count();
  const timer = t.timers.filter((candidate) => !candidate.cancelled).at(-1);
  assert.equal(timer?.ms, 1000);
  timer?.fn();
  await t.sync.refreshNow();
  assert.ok(count() > before);

  const watched = count();
  t.state.onWatch?.({ at: "2026-11-16T10:00:00Z", hint: "work" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(count(), watched + 1);

  t.sync.stop();
  assert.equal(t.state.unwatched, 1);
  assert.equal(t.timers.filter((candidate) => !candidate.cancelled).length, 0);
});

test("each cycle writes what the board reads: the runners as one list and how the sync went", async () => {
  const t = setup();
  t.state.runners = [{ id: "a", name: "box-1", online: true, busy: false, labels: [] }];
  await t.sync.refreshNow();
  assert.deepEqual(loadSnapshot(t.store, new Date().toISOString()).runners.map((runner) => runner.name), ["box-1"]);
  const good = loadSnapshot(t.store, new Date().toISOString()).sync;
  assert.ok(good.lastAt);
  assert.equal(good.error, undefined);

  t.state.failWork = "host is down";
  await t.sync.refreshNow();
  assert.deepEqual(loadSnapshot(t.store, new Date().toISOString()).sync, { lastAt: good.lastAt, error: "fake work: host is down" });
  t.sync.stop();
});

test("a host named in fullFirst gets a full pass at the first cycle: what it no longer lists leaves the store at start", async () => {
  for (const first of [true, false]) {
    const t = setup({ fullEvery: 0, ...(first ? { fullFirst: ["fake"] } : {}) });
    for (const id of ["1", "2"]) t.store.put(work(id), "sync", "2026-11-16T09:00:00Z");
    t.store.setValue(cursorKey("fake", "work"), "w0");
    t.state.workPages.push({ items: [work("1")], cursor: "w1" });
    await t.sync.refreshNow();
    // A full pass lists from the cursor as well (#486).
    assert.deepEqual(t.state.asked.filter((asked) => asked.includes("Work")), first ? ["listWork -", "listWork w0", "getWork 2"] : ["listWork w0"]);
    assert.deepEqual(t.store.list<WorkItem>("work").map((item) => item.ref.id), first ? ["1"] : ["1", "2"]);
  }
});

test("a part that keeps failing the same way is logged once, again when it changes or after the longest wait, and when it comes back and fails again", async () => {
  let at = Date.parse("2026-11-16T10:00:00Z");
  const t = setup({ maxBackoffMs: 60_000, now: () => new Date(at) });
  const failed = () => t.store.eventsAfter(0, 1000).filter((event) => event.kind === "sync.failed");
  t.state.failRuns = new Error("GitHub 500 on /actions/runs: boom");
  for (let round = 0; round < 5; round++) {
    at += 20_000;
    await t.sync.refreshNow();
  }
  // Polls at 20 s: written at the first, and again once a minute has passed.
  assert.equal(failed().length, 2);
  assert.equal(loadSnapshot(t.store, new Date(at).toISOString()).sync.error, "fake runs: GitHub 500 on /actions/runs: boom");

  t.state.failRuns = new Error("offline");
  await t.sync.refreshNow();
  assert.equal(failed().length, 3);
  at += 20_000;
  await t.sync.refreshNow();
  assert.equal(failed().length, 3);

  t.state.failRuns = null;
  await t.sync.refreshNow();
  t.state.failRuns = new Error("offline");
  await t.sync.refreshNow();
  assert.equal(failed().length, 4);
});

test("a part the host does not permit is no failure: no event, a good sync, Items and the polls as before, and the part stays empty", async () => {
  const t = setup();
  t.state.workPages.push({ items: [work("1")], cursor: "w1" });
  t.state.failRuns = new NotPermitted('CI runs are not shown: the token cannot read GitHub Actions. Give it the "Actions" repository permission (read-only) to show them.');
  t.state.failRunners = new NotPermitted("Runners are not shown: needs Administration.");
  t.sync.start();
  for (let round = 0; round < 3; round++) await t.sync.refreshNow();
  assert.ok(!t.kinds().includes("sync.failed"));
  assert.deepEqual(t.store.list<WorkItem>("work", "fake").map((item) => item.ref.id), ["1"]);
  assert.ok(t.store.getValue(lastOkKey("fake")));
  assert.equal(t.sync.nextDelayMs(), 1000);
  const state = loadSnapshot(t.store, new Date().toISOString()).sync;
  assert.ok(state.lastAt);
  assert.equal(state.error, undefined);
  assert.equal(buildBoard(loadSnapshot(t.store, new Date().toISOString()), new Date()).status.alerts.length, 0);

  // Granted while Scope Soup runs: the next poll reads, and the note is gone.
  t.state.failRuns = null;
  t.state.failRunners = null;
  t.state.active = [run("31", "running")];
  await t.sync.refreshNow();
  assert.deepEqual(t.store.list<Run>("run").map((stored) => stored.ref.id), ["31"]);
  assert.equal(loadSnapshot(t.store, new Date().toISOString()).sync.error, undefined);

  // Taken away again: what was read while permitted does not stay as if current.
  t.state.failRuns = new NotPermitted("no");
  await t.sync.refreshNow();
  assert.deepEqual(t.store.list<Run>("run"), []);
  t.sync.stop();
});

/** Issue 1 with an open question of Scope Soup's, on the fake GitHub, synced three times. */
async function onGitHub() {
  const fake = fakeIssues("harbour/tides", [1]);
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: (url, init) => fake.fetch(url, init), allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot", now: () => Date.parse(fake.clock) });
  const store = openStore(":memory:");
  const one: Ref = { host: "github", kind: "work", id: "1" };
  const asked = await host.write!.askQuestions!(one, [{ question: "Metric?", options: [{ label: "Yes", description: "Metres." }, { label: "No", description: "Feet." }], parked: "needs-decision", step: "triage" }]);
  const sync = (full = false) => syncHost(store, host, { full, pipelines: [], recentLimit: 5, batchLimit: 5 }, () => fake.clock);
  for (let n = 0; n < 3; n++) assert.deepEqual((await sync()).filter((failure) => failure.part === "work"), []);
  return { fake, host, store, one, question: asked!.ids[0]!, sync, stored: () => store.get<WorkItem>(one)! };
}

test("GitHub: a poll answered 304 by a copy that is behind does not put the old issue over a newer one (#543)", async () => {
  const { fake, host, store, one, sync, stored } = await onGitHub();
  const before = structuredClone(fake.state());
  await host.write!.editWork!(one, { body: "Show the tides in metres." });
  store.put((await host.work.getWork(one))!, "sync", fake.clock);
  fake.behind = before;
  await sync();
  assert.equal(stored().body, "Show the tides in metres.");
  await sync();
  assert.equal(stored().body, "Show the tides in metres.");
});

test("GitHub: a deleted question comment is seen after a poll that failed once it had read the deletion (#543)", async () => {
  const { fake, question, sync, stored } = await onGitHub();
  assert.equal(stored().openQuestions?.length, 1);
  fake.deleteComment(Number(question));
  fake.fail((call) => call.startsWith("GET ") && call.endsWith("/issues/1"), 502);
  assert.ok((await sync()).some((failure) => failure.part === "work"));
  await sync();
  assert.equal(stored().openQuestions, undefined);
});

test("GitHub: an old read of one issue does not put it over a newer one, in a poll or after a write, and the next poll has it (#543)", async () => {
  const { fake, host, store, one, sync, stored } = await onGitHub();
  const before = structuredClone(fake.state());
  await host.write!.editWork!(one, { lane: "todo" });
  store.put((await host.work.getWork(one))!, "sync", fake.clock);
  assert.equal(stored().backlog, undefined);
  // A comment changed, so the poll reads the issue itself, from the copy that is behind.
  fake.reply(1, "robin", "OWNER", "A1: Yes");
  const real = fake.fetch;
  fake.fetch = (url, init) => {
    if (/\/issues\?|\/issues\/1$/.test(url)) fake.behind = structuredClone(before);
    return real(url, init);
  };
  await sync();
  assert.equal(stored().backlog, undefined, "not back in Backlog");
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => ({}) as ProjectConfig, store, now: () => fake.clock });
  assert.equal(await actions.rewriteThere!(one, "1"), null, "an old read does not say what is there");
  assert.equal(stored().backlog, undefined);
  fake.fetch = real;
  await sync();
  assert.equal(stored().backlog, undefined);
  assert.equal(stored().answers?.[0]?.answer, "Yes");
});

test("GitHub: an issue whose time went back for good is stored again some seconds later, by a full pass and by a direct read (#543)", async () => {
  // The project moved to another repository, whose issue of that number is older, or the host's data was put back.
  for (const by of ["full pass", "direct read"]) {
    const { fake, host, store, one, sync, stored } = await onGitHub();
    const later = (ms: number): void => void (fake.clock = new Date(Date.parse(fake.clock) + ms).toISOString());
    const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => ({}) as ProjectConfig, store, now: () => fake.clock });
    const read = (): Promise<unknown> => (by === "full pass" ? sync(true) : actions.rewriteThere!(one, "1"));
    later(60_000);
    fake.reply(1, "robin", "OWNER", "A1: Yes");
    await sync();
    Object.assign(fake.issues.get("1")!, { title: "Another issue", updated_at: new Date(Date.parse(stored().updatedAt) - 86_400_000).toISOString() });
    later(3000);
    await read();
    assert.notEqual(stored().title, "Another issue", "it can be a copy that is behind");
    later(10_000);
    await read();
    assert.equal(stored().title, "Another issue", by);
  }
});

test("GitHub: after the project's repository changed, a full pass brings the new one's older issue of the same number (#543)", async () => {
  const { fake, store, one, stored } = await onGitHub();
  const other = fakeIssues("harbour/lights", [1]);
  Object.assign(other.issues.get("1")!, { title: "Another repository's issue", updated_at: "2026-11-01T09:00:00Z" });
  assert.ok(Date.parse(stored().updatedAt) > Date.parse("2026-11-01T09:00:00Z"));
  const host = createGitHubHost({ token: "t", repo: "harbour/lights", apiUrl: ISSUES_API, fetchImpl: other.fetch, conventions: true, now: () => Date.parse(fake.clock) });
  const at = new Date(Date.parse(fake.clock) + 60_000).toISOString();
  await syncHost(store, host, { full: true, pipelines: [], recentLimit: 5, batchLimit: 5 }, () => at);
  assert.equal(store.get<WorkItem>(one)?.title, "Another repository's issue");
});

test("an older read of an Item with a log on GitHub is refused too, and one of a meta branch Item is not (#543)", () => {
  for (const [host, refused] of [["github", true], ["jira", true], ["meta", false]] as const) {
    const store = openStore(":memory:");
    const item = (updatedAt: string): WorkItem => ({ ref: { host, kind: "work", id: "1" }, title: updatedAt, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt, log: [] });
    storeRead(store, item("2026-11-22T09:00:05Z"), "2026-11-22T09:00:06Z");
    assert.equal(storeRead(store, item("2026-11-22T09:00:01Z"), "2026-11-22T09:00:07Z"), !refused, host);
    assert.equal(storeRead(store, item("2026-11-22T09:00:01Z"), "2026-11-22T09:00:16Z"), true, host);
  }
});

test("GitHub: comments from an old copy beside a fresh issue do not keep the open question out of the store until the next full pass (#543)", async () => {
  const { fake, host, store, one, sync, stored } = await onGitHub();
  const open = (): string[] => (stored().openQuestions ?? []).map((each) => each.question);
  assert.deepEqual(open(), ["Metric?"]);
  // A direct read: the issue is fresh, its comments come from a copy from before the question was posted.
  const before = structuredClone(fake.state());
  before.comments.set("1", []);
  const real = fake.fetch;
  fake.fetch = (url, init) => {
    if (url.includes("/issues/1/comments")) fake.behind = structuredClone(before);
    return real(url, init);
  };
  store.put((await host.work.getWork(one))!, "sync", fake.clock);
  fake.fetch = real;
  for (let n = 0; n < 3; n++) await sync();
  assert.deepEqual(open(), ["Metric?"]);
});

test("GitHub: a waiting rewrite with no question, whose comment is deleted, leaves the store at the next poll, not at the next full pass (#543)", async () => {
  const { fake, host, one, question, sync, stored } = await onGitHub();
  await host.write!.answerQuestion!(one, question, { answer: "Yes", by: "Ada" });
  const posted = await host.write!.postRewrite!(one, { round: 1, text: "Show the tides in metres.", original: "Show the tides." });
  for (let n = 0; n < 3; n++) await sync();
  assert.equal(stored().hostRecord?.rewrite?.id, posted!.id);
  assert.deepEqual(stored().openQuestions ?? [], []);
  fake.deleteComment(Number(posted!.id));
  await sync();
  assert.equal(stored().hostRecord?.rewrite, undefined);
});

test("GitHub: a quiet poll looks at two of 30 waiting rewrites, in turn, at none of a closed Item, and at once at one whose answer was refused (#543)", async () => {
  const ids = Array.from({ length: 30 }, (_, n) => n + 1);
  const fake = fakeIssues("harbour/tides", ids);
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: (url, init) => fake.fetch(url, init), allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot", now: () => Date.parse(fake.clock) });
  const store = openStore(":memory:");
  const refs = ids.map((id): Ref => ({ host: "github", kind: "work", id: String(id) }));
  const rewrites: string[] = [];
  for (const ref of refs) rewrites.push((await host.write!.postRewrite!(ref, { round: 1, text: "Show the tides in metres.", original: "Show the tides." }))!.id);
  /** One poll, and the issues whose comments it listed. */
  const poll = async (): Promise<string[]> => {
    fake.clear();
    assert.deepEqual((await syncHost(store, host, { full: false, pipelines: [], recentLimit: 5, batchLimit: 5 }, () => fake.clock)).filter((failure) => failure.part === "work"), []);
    return fake.calls.flatMap((call) => /\/issues\/(\d+)\/comments/.exec(call)?.[1] ?? []);
  };
  const shown = (at: number): string | undefined => store.get<WorkItem>(refs[at]!)?.hostRecord?.rewrite?.id;
  for (let n = 0; n < 3; n++) await poll();
  const turns: string[] = [];
  for (let n = 0; n < 15; n++) {
    const looked = await poll();
    assert.equal(looked.length, REWRITES_A_POLL);
    turns.push(...looked);
  }
  assert.equal(new Set(turns).size, 30);
  // Not one of the two whose turn is next.
  const last = Number(turns.at(-1)) - 1;
  fake.deleteComment(Number(rewrites[last]));
  await poll();
  assert.equal(shown(last), rewrites[last]);
  await assert.rejects(host.write!.checkRewrite!(refs[last]!, rewrites[last]!), AskGone);
  await poll();
  assert.equal(shown(last), undefined);
  // Seen first by a read that is not stored, then by a poll that reads a copy from before it: the poll after that finds it.
  const old = (last + 15) % 30;
  const before = structuredClone(fake.state());
  fake.deleteComment(Number(rewrites[old]));
  await host.work.getWork(refs[old]!);
  const real = fake.fetch;
  fake.fetch = (url, init) => {
    if (url.includes(`/issues/${refs[old]!.id}/comments`)) fake.behind = structuredClone(before);
    return real(url, init);
  };
  await poll();
  fake.fetch = real;
  assert.equal(shown(old), rewrites[old]);
  await poll();
  assert.equal(shown(old), undefined);
  for (const ref of refs) await host.write!.closeWork!(ref, "Not needed.");
  for (let n = 0; n < 3; n++) await poll();
  assert.deepEqual(await poll(), []);
});

test("GitHub: a deleted rewrite that a read outside the polls saw first leaves the board at the next poll, though that read was not stored (#543)", async () => {
  const { fake, host, one, question, sync, stored } = await onGitHub();
  await host.write!.answerQuestion!(one, question, { answer: "Yes", by: "Ada" });
  const posted = await host.write!.postRewrite!(one, { round: 1, text: "Show the tides in metres.", original: "Show the tides." });
  for (let n = 0; n < 3; n++) await sync();
  fake.deleteComment(Number(posted!.id));
  await host.work.getWork(one);
  assert.equal(stored().hostRecord?.rewrite?.id, posted!.id);
  await sync();
  assert.equal(stored().hostRecord?.rewrite, undefined);
});

test("GitHub: a deleted rewrite leaves the board though a read that was not stored saw it first while a poll ran (#543)", async () => {
  const { fake, host, one, question, sync, stored } = await onGitHub();
  await host.write!.answerQuestion!(one, question, { answer: "Yes", by: "Ada" });
  const posted = await host.write!.postRewrite!(one, { round: 1, text: "Show the tides in metres.", original: "Show the tides." });
  for (let n = 0; n < 3; n++) await sync();
  // The poll has its page, with a person's edit, and has not stored it yet.
  Object.assign(fake.issues.get("1")!, { title: "Tide table", updated_at: fake.clock });
  const { work } = host;
  const real = work.listWork.bind(work);
  work.listWork = async (since) => {
    const page = await real(since);
    fake.deleteComment(Number(posted!.id));
    await work.getWork(one);
    return page;
  };
  await sync();
  work.listWork = real;
  await sync();
  assert.equal(stored().hostRecord?.rewrite, undefined);
});
