import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ref, WorkItem } from "../model/types.ts";
import { WorkGone, WriteLater } from "../ports/host.ts";
import { foldLog, parseLog } from "../hosts/metaBranch/log.ts";
import { openStore } from "../store/store.ts";
import type { Context } from "./context.ts";
import { createLog } from "./context.ts";
import { flushOutbox, loadOutbox, owedJobLine, owedLines, withOutbox, writeLine } from "./outbox.ts";
import type { Job } from "./jobs.ts";
import { parkSet } from "./jobs.ts";
import type { Actions } from "./ports.ts";
import { readOnlyActions } from "./ports.ts";
import { restartedSince } from "./recover.ts";

const T0 = "2026-12-02T09:00:00.000Z";
const T1 = "2026-12-02T09:01:00.000Z";
const T2 = "2026-12-02T09:02:00.000Z";
const KEY = "metaBranch:work:1";
const ref = (id: string): Ref => ({ host: "metaBranch", kind: "work", id });
const work = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: ref(id), title: id, state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: T0, ...over });
const session = (id: string) => ({ role: "triage", outcome: "succeeded", summary: "Looked.", sessionId: id });
type Logged = NonNullable<WorkItem["log"]>[number];
/** No job here: the kinds these tests write are no park's. */
const JOBS = {};

/**
 * A meta branch in miniature for laptop-a: written lines land in `remote` at the time they name; a read back copies the Item's lines
 * into the store, unless `readFails`. `fails` makes the write of a kind throw.
 */
function setup() {
  const store = openStore(":memory:");
  store.put(work("1"), "sync", T0);
  const remote: (Logged & { item: string })[] = [];
  const state: { readFails: boolean; at: string; fails?: { kind: string; error: Error } } = { readFails: false, at: T0 };
  const actions: Actions = {
    ...readOnlyActions,
    keepsLog: { writer: "scopesoup@laptop-a" },
    async appendLog(item, kind, fields, at) {
      if (state.fails?.kind === kind) throw state.fails.error;
      remote.push({ item: item.id, at: at ?? state.at, by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind, fields });
    },
    async readBack(item) {
      if (state.readFails) throw new Error("the read timed out");
      sync(item.id);
    },
  };
  /** The store reads the remote's lines of the Item (another machine's too). */
  const sync = (id: string): void => {
    const log = remote.filter((each) => each.item === id).map(({ item: _item, ...line }) => line);
    store.put({ ...store.get<WorkItem>(ref(id))!, log }, "sync", state.at);
  };
  const ctx = (at: string): Context => {
    state.at = at;
    return { deps: { store, actions, runner: {} as never, config: {} as never, now: () => at }, config: {} as never, at, jobs: {}, ...createLog(store, at, () => null), act: async (_what, _subject, run) => void (await run()) };
  };
  const reasons = (kind: string) => store.eventsAfter(0, 1000).filter((event) => event.kind === kind).map((event) => (event.data as { reason: string }).reason);
  const owed = () => (loadOutbox(store)[KEY]?.lines ?? []).map((line) => `${line.kind}${line.sent ? " sent" : ""}`);
  return { store, remote, state, ctx, reasons, owed, sync };
}

test("a line that cannot be written is owed and counts at once; a later line of the Item waits behind it, in order (#337 step 3)", async () => {
  const s = setup();
  s.state.fails = { kind: "blocked", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  s.state.fails = undefined;
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  assert.equal(s.remote.length, 0, "the session line is not written ahead of the blocked line");
  assert.deepEqual(s.owed(), ["blocked", "session"]);
  assert.match(s.reasons("orchestrator.line_owed")[1] ?? "", /waits for the lines 1's log is owed before it/);
  // Folded in, the owed lines are the log's, with every fact folded from it: this machine reads 1 blocked by 2.
  const [read] = withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), JOBS);
  assert.deepEqual(read?.blockedBy.map((each) => each.id), ["2"]);
  assert.deepEqual(read?.log?.map((line) => `${line.kind} ${line.by.machine}`), ["blocked laptop-a", "session laptop-a"]);
  assert.deepEqual(read?.history?.map((line) => line.kind), ["blocked", "session"]);
  // The next flush writes them in the order they were owed, each at the time it was owed, and reads them back.
  await flushOutbox(s.ctx(T1));
  assert.deepEqual(s.remote.map((each) => each.kind), ["blocked", "session"]);
  assert.deepEqual(s.remote.map((each) => Date.parse(each.at) >= Date.parse(T0) && Date.parse(each.at) < Date.parse(T0) + 10), [true, true]);
  assert.notEqual(s.remote[0]!.at, s.remote[1]!.at, "two lines owed in one tick have times of their own");
  assert.deepEqual(loadOutbox(s.store), {});
  assert.equal(s.reasons("orchestrator.line_written").length, 2);
});

test("a line refused for good is dropped and said, and the next line still goes (#337 step 3)", async () => {
  const s = setup();
  s.state.fails = { kind: "blocked", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  s.state.fails = { kind: "blocked", error: new WorkGone("1 was moved") };
  await flushOutbox(s.ctx(T1));
  assert.deepEqual(s.remote.map((each) => each.kind), ["session"]);
  assert.deepEqual(loadOutbox(s.store), {});
  assert.deepEqual(s.reasons("orchestrator.line_dropped"), ["1's owed blocked line was refused for good: 1 was moved"]);
  assert.equal(s.reasons("orchestrator.host_write_failed").length, 1);
});

test("a line that fails again keeps the lines behind it from being written (#337 step 3)", async () => {
  const s = setup();
  s.state.fails = { kind: "blocked", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  await flushOutbox(s.ctx(T1));
  assert.equal(s.remote.length, 0);
  assert.deepEqual(s.owed(), ["blocked", "session"]);
});

test("a new blocked line replaces one not written yet (#337 step 3)", async () => {
  const s = setup();
  s.state.fails = { kind: "blocked", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  await writeLine(s.ctx(T1), ref("1"), "blocked", { on: ["3"], after: 0 }, "Found blocked again.");
  assert.deepEqual(loadOutbox(s.store)[KEY]?.lines.map((line) => line.fields.on), [["3"]]);
  s.state.fails = undefined;
  await flushOutbox(s.ctx(T2));
  assert.deepEqual(s.remote.map((each) => each.fields.on), [["3"]]);
});

test("a stale blocked line is dropped while not written, never once sent (#337 step 3)", async () => {
  const s = setup();
  const other = (after: number): Logged & { item: string } => ({ item: "1", at: T1, by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "blocked", fields: { on: [], after } });
  // Not written: another machine's line decided after reading as many blocked lines drops it, and the fold leaves it out.
  s.state.fails = { kind: "blocked", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  s.remote.push(other(0));
  s.sync("1");
  assert.deepEqual(owedLines(loadOutbox(s.store), s.store.get<WorkItem>(ref("1"))!, JOBS), []);
  s.state.fails = undefined;
  await flushOutbox(s.ctx(T1));
  assert.deepEqual(s.reasons("orchestrator.line_dropped"), ["1's owed blocked line is not written: a newer blocked line came meanwhile."]);
  assert.deepEqual(loadOutbox(s.store), {});
  // Sent and not read back: it is on the remote already, so it stays owed whatever came meanwhile.
  s.state.readFails = true;
  await writeLine(s.ctx(T1), ref("1"), "blocked", { on: ["2"], after: 1 }, "Found blocked.");
  assert.deepEqual(s.owed(), ["blocked sent"]);
  s.remote.push(other(1));
  s.state.readFails = false;
  s.remote.splice(s.remote.findIndex((each) => each.by.machine === "laptop-a"), 1);
  s.sync("1");
  assert.equal(owedLines(loadOutbox(s.store), s.store.get<WorkItem>(ref("1"))!, JOBS).length, 1);
  await flushOutbox(s.ctx(T2));
  assert.deepEqual(s.owed(), ["blocked sent"]);
});

test("a line written and not read back stays owed until the store has it from this machine, and is not written twice (#337 step 3)", async () => {
  const s = setup();
  s.state.readFails = true;
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  assert.equal(s.remote.length, 1);
  assert.deepEqual(s.owed(), ["session sent"]);
  // Another machine's line of that kind at that very time is not this one.
  s.state.readFails = false;
  const mine = s.remote.splice(0, 1)[0]!;
  s.remote.push({ ...mine, by: { who: "scopesoup", machine: "laptop-b", agent: true } });
  s.sync("1");
  await flushOutbox(s.ctx(T1));
  assert.equal(s.remote.length, 1, "a sent line is not written again");
  assert.deepEqual(s.owed(), ["session sent"]);
  // The next sync has this machine's line: owed no more.
  s.remote.push(mine);
  s.sync("1");
  await flushOutbox(s.ctx(T2));
  assert.deepEqual(loadOutbox(s.store), {});
  assert.equal(s.reasons("orchestrator.line_read_back").length, 1);
});

test("an Item closed meanwhile owes nothing, and nothing is owed where writes to the log are off (#337 step 3)", async () => {
  const s = setup();
  s.state.fails = { kind: "blocked", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  s.store.put(work("1", { state: "done" }), "sync", T0);
  s.state.fails = undefined;
  await flushOutbox(s.ctx(T1));
  assert.equal(s.remote.length, 0);
  assert.deepEqual(loadOutbox(s.store), {});
  assert.deepEqual(s.reasons("orchestrator.line_dropped"), ["1's owed lines are not written: it is closed."]);
  const off = s.ctx(T2);
  delete off.deps.actions.keepsLog;
  await writeLine(off, ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  assert.equal(s.remote.length, 0);
  assert.deepEqual(loadOutbox(s.store), {});
});

test("a second line of a kind in the same tick, after the first was written and read back, gets a time of its own and is written (#337 step 3)", async () => {
  const s = setup();
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  assert.deepEqual(loadOutbox(s.store), {}, "written and read back, the first has left the outbox");
  s.state.fails = { kind: "blocked", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: [], after: 1 }, "No blocker any more.");
  // Owed, and counted: not taken for the first line read back.
  assert.equal(owedLines(loadOutbox(s.store), s.store.get<WorkItem>(ref("1"))!, JOBS).length, 1);
  assert.deepEqual(withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), JOBS)[0]?.blockedBy, []);
  s.state.fails = undefined;
  await flushOutbox(s.ctx(T1));
  assert.deepEqual(s.remote.map((each) => each.fields.on), [["2"], []]);
  assert.notEqual(s.remote[0]!.at, s.remote[1]!.at);
  assert.deepEqual(loadOutbox(s.store), {});
});

test("an Item whose item.md is in conflict still waits for a person with a line owed; a malformed one stays waiting (#337 step 3)", async () => {
  const s = setup();
  const conflicted = work("1", { hostState: "todo; conflict: item.md was changed on two machines, the other version is in item.conflict-1.md", needsDecision: true });
  s.store.put(conflicted, "sync", T0);
  s.state.fails = { kind: "blocked", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  const [read] = withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), JOBS);
  assert.equal(read?.needsDecision, true);
  assert.deepEqual(read?.blockedBy.map((each) => each.id), ["2"]);
  // Malformed: its log is read, but it waits and its blockers are unknown, as the host reads it.
  s.store.put(work("1", { state: "waiting", hostState: "malformed: item.md is missing" }), "sync", T0);
  const [bad] = withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), JOBS);
  assert.deepEqual([bad?.state, bad?.blockedBy, bad?.headerBlockedBy, bad?.log?.length], ["waiting", [], undefined, 1]);
});

test("a machine renamed while lines are owed keeps those not written under its new name, and lets go of those sent (#337 step 3)", async () => {
  const s = setup();
  s.state.readFails = true;
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  s.state.readFails = false;
  s.state.fails = { kind: "blocked", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  assert.deepEqual(s.owed(), ["session sent", "blocked"]);
  // Renamed: laptop-a is laptop-c now.
  const renamed = s.ctx(T1);
  renamed.deps.actions.keepsLog = { writer: "scopesoup@laptop-c" };
  await flushOutbox(renamed);
  assert.equal(loadOutbox(s.store)[KEY]?.writer, "scopesoup@laptop-c");
  assert.deepEqual(s.owed(), ["blocked"]);
  assert.match(s.reasons("orchestrator.line_owed").at(-1) ?? "", /were owed by scopesoup@laptop-a, which is now scopesoup@laptop-c: 1 not written yet is owed under the new name, and those written already are not looked for/);
  // Folded in under the new name, and still counted while the remote is down.
  assert.deepEqual(withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), JOBS)[0]?.blockedBy.map((each) => each.id), ["2"]);
});

test("an owed session line is written at its owed time, and counts meanwhile: a restart from before it does not hold (#337 step 3)", async () => {
  const s = setup();
  // A person's restart on a board that had read no session line, before the line was owed.
  s.remote.push({ item: "1", at: "2026-12-02T08:59:00.000Z", by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: 0 } });
  s.sync("1");
  assert.equal(restartedSince(s.store.get<WorkItem>(ref("1"))!)?.to, "todo");
  s.state.fails = { kind: "session", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  assert.deepEqual(s.owed(), ["session"]);
  assert.equal(restartedSince(withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), JOBS)[0]!), undefined);
  s.state.fails = undefined;
  await flushOutbox(s.ctx(T2));
  assert.deepEqual(s.remote.filter((each) => each.kind === "session").map((each) => each.at), [T0]);
  assert.deepEqual(loadOutbox(s.store), {});
  assert.equal(restartedSince(s.store.get<WorkItem>(ref("1"))!), undefined);
});

test("an owed session line goes once a restart that had not read it came, and that restart holds (#337 step 3)", async () => {
  const s = setup();
  s.state.fails = { kind: "session", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  // After the line was owed, a board that could not have read it (it counts no session line) restarts the Item.
  s.remote.push({ item: "1", at: T1, by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: 0 } });
  s.sync("1");
  assert.deepEqual(owedLines(loadOutbox(s.store), s.store.get<WorkItem>(ref("1"))!, JOBS), []);
  assert.equal(restartedSince(withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), JOBS)[0]!)?.to, "todo");
  s.state.fails = undefined;
  await flushOutbox(s.ctx(T2));
  assert.equal(s.remote.filter((each) => each.kind === "session").length, 0);
  assert.deepEqual(s.reasons("orchestrator.line_dropped"), ["1's owed session line is not written: a person started the Item again since, on a board that had not counted it."]);
  assert.deepEqual(loadOutbox(s.store), {});
});

test("a line refused for good is returned to the writer, and not owed (#337 step 3)", async () => {
  const s = setup();
  s.state.fails = { kind: "session", error: new WorkGone("1 was moved") };
  const written = await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  assert.ok(written?.refused instanceof WorkGone);
  assert.deepEqual(loadOutbox(s.store), {});
  s.state.fails = undefined;
  assert.equal(await writeLine(s.ctx(T1), ref("1"), "session", session("s2"), "A session ended."), undefined);
});

test("a restart that did not count an owed session line drops it, whatever the board's clock says (#337 step 3)", async () => {
  const s = setup();
  s.state.fails = { kind: "session", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  // After the line was owed, a board whose clock is 2 minutes behind restarts the Item: its time is before the line's.
  s.remote.push({ item: "1", at: "2026-12-02T08:58:00.000Z", by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: 0 } });
  s.sync("1");
  assert.deepEqual(owedLines(loadOutbox(s.store), s.store.get<WorkItem>(ref("1"))!, JOBS), []);
  s.state.fails = undefined;
  await flushOutbox(s.ctx(T1));
  assert.equal(s.remote.filter((each) => each.kind === "session").length, 0);
  assert.match(s.reasons("orchestrator.line_dropped")[0] ?? "", /a person started the Item again since, on a board that had not counted it/);
});

test("an owed session line goes once another machine went on with the Item, and is written late otherwise (#337 step 3)", async () => {
  const other = (kind: string, fields: Record<string, unknown>, at = T1): Logged & { item: string } => ({ item: "1", at, by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind, fields });
  // Another machine's session line came after the line was owed.
  const s = setup();
  s.state.fails = { kind: "session", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  s.remote.push(other("session", session("b1")));
  s.sync("1");
  assert.deepEqual(owedLines(loadOutbox(s.store), s.store.get<WorkItem>(ref("1"))!, JOBS), []);
  s.state.fails = undefined;
  await flushOutbox(s.ctx(T2));
  assert.deepEqual(s.remote.filter((each) => each.by.machine === "laptop-a"), []);
  assert.match(s.reasons("orchestrator.line_dropped")[0] ?? "", /another machine's Scope Soup went on with the Item since/);
  // Another machine's live claim, read at a sync, 90 minutes on.
  const c = setup();
  c.state.fails = { kind: "session", error: new WriteLater("the remote did not answer") };
  await writeLine(c.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  c.store.put({ ...c.store.get<WorkItem>(ref("1"))!, holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: "2026-12-02T12:00:00.000Z" } }, "sync", T1);
  c.state.fails = undefined;
  await flushOutbox(c.ctx("2026-12-02T10:30:00.000Z"));
  assert.equal(c.remote.length, 0);
  assert.match(c.reasons("orchestrator.line_dropped")[0] ?? "", /scopesoup on laptop-b holds the Item now/);
  // This machine's own claim, renewed at 09:59 for two hours, then the remote went down (a laptop asleep); the line was owed at 11:00 and
  // the remote is back at 12:30. The claim ran out at 11:59: the line waits, still owed and counted, for the tick's renewal.
  const mineUntil = (until: string) => ({ actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until });
  const asleep = async () => {
    const t = setup();
    t.store.put({ ...t.store.get<WorkItem>(ref("1"))!, holder: mineUntil("2026-12-02T11:59:00.000Z") }, "sync", T0);
    t.state.fails = { kind: "session", error: new WriteLater("the remote did not answer") };
    await writeLine(t.ctx("2026-12-02T11:00:00.000Z"), ref("1"), "session", session("s1"), "A session ended.");
    await writeLine(t.ctx("2026-12-02T11:00:00.000Z"), ref("1"), "session", session("s2"), "Another session ended.");
    t.state.fails = undefined;
    await flushOutbox(t.ctx("2026-12-02T12:30:00.000Z"));
    assert.equal(t.remote.length, 0);
    assert.deepEqual(t.owed(), ["session", "session"], "held, the line behind it too");
    assert.equal(owedLines(loadOutbox(t.store), t.store.get<WorkItem>(ref("1"))!, JOBS).length, 2);
    return t;
  };
  // Nobody went on: the renewal wins the claim back, and the next flush writes both at their owed times.
  const won = await asleep();
  won.store.put({ ...won.store.get<WorkItem>(ref("1"))!, holder: mineUntil("2026-12-02T14:30:00.000Z") }, "sync", "2026-12-02T12:30:00.000Z");
  await flushOutbox(won.ctx("2026-12-02T12:31:00.000Z"));
  assert.deepEqual(won.remote.map((each) => [each.fields.sessionId, each.at]), [["s1", "2026-12-02T11:00:00.000Z"], ["s2", "2026-12-02T11:00:00.001Z"]]);
  assert.deepEqual(loadOutbox(won.store), {});
  // Another machine claimed meanwhile (read at the tick's sync): the next flush drops the lines.
  const lost = await asleep();
  lost.store.put({ ...lost.store.get<WorkItem>(ref("1"))!, holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: "2026-12-02T14:00:00.000Z" } }, "sync", "2026-12-02T12:30:00.000Z");
  await flushOutbox(lost.ctx("2026-12-02T12:31:00.000Z"));
  assert.equal(lost.remote.length, 0);
  assert.deepEqual(loadOutbox(lost.store), {});
  assert.match(lost.reasons("orchestrator.line_dropped")[0] ?? "", /scopesoup on laptop-b holds the Item now/);
  // Nobody went on: written however late, at its owed time.
  const late = setup();
  late.state.fails = { kind: "session", error: new WriteLater("the remote did not answer") };
  await writeLine(late.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  late.state.fails = undefined;
  await flushOutbox(late.ctx("2026-12-02T12:30:00.000Z"));
  assert.deepEqual(late.remote.map((each) => each.at), [T0]);
});

test("an owed question waits where a session line would go, never written late, and counts only while a job here waits on its park (decision 163)", async () => {
  const s = setup();
  const parked: Job = { item: ref("1"), workspace: "w1", branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: T0, parks: 1, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Metres?", at: T0 } } };
  const set = parkSet(parked);
  const ctx = (at: string, jobs: Context["jobs"]): Context => ({ ...s.ctx(at), jobs });
  s.state.fails = { kind: "question", error: new WriteLater("the remote did not answer") };
  await writeLine(ctx(T0, { [KEY]: parked }), ref("1"), "question", { question: "Metres?", options: [], parked: "needs-decision", set }, "1 asks a person.");
  // Owed, it is asked: the fold holds it open at its owed time.
  const owedAt = loadOutbox(s.store)[KEY]!.lines[0]!.since;
  const [read] = withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), { [KEY]: parked });
  assert.deepEqual(read?.openQuestions?.map((each) => [each.question, each.at, each.set]), [["Metres?", owedAt, set]]);
  // Another machine went on with the Item: the line waits, still owed and asked here, while the job is out of date.
  s.remote.push({ item: "1", at: T1, by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "session", fields: session("b1") });
  s.sync("1");
  s.state.fails = undefined;
  await flushOutbox(ctx(T2, { [KEY]: parked }));
  assert.deepEqual(s.remote.filter((each) => each.by.machine === "laptop-a"), []);
  assert.deepEqual(s.owed(), ["question"]);
  // The job here went: at once it asks nothing for any reader here, and the flush drops the line, not written.
  assert.equal(withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), {})[0]?.openQuestions, undefined);
  assert.equal(withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store), { [KEY]: { ...parked, parks: 2 } })[0]?.openQuestions, undefined, "nor once it parks on another set");
  await flushOutbox(ctx(T2, {}));
  assert.deepEqual(s.owed(), []);
  assert.deepEqual(s.remote.filter((each) => each.by.machine === "laptop-a"), []);
  assert.match(s.reasons("orchestrator.line_dropped")[0] ?? "", /1's owed question line is not written: no job here waits on the park that asked it any more/);
  // With the job still parked on it and nobody else on the Item, it is written at its owed time.
  const w = setup();
  w.state.fails = { kind: "question", error: new WriteLater("the remote did not answer") };
  await writeLine({ ...w.ctx(T0), jobs: { [KEY]: parked } }, ref("1"), "question", { question: "Metres?", options: [], parked: "needs-decision", set }, "1 asks a person.");
  const since = loadOutbox(w.store)[KEY]!.lines[0]!.since;
  w.state.fails = undefined;
  await flushOutbox({ ...w.ctx(T2), jobs: { [KEY]: parked } });
  assert.deepEqual(w.remote.map((each) => [each.kind, each.at]), [["question", since]]);
  assert.deepEqual(w.owed(), []);
});

test("an owed revision or review line keeps the job's claim, and goes once a restart that had not read it came (#337 step 3d)", async () => {
  const s = setup();
  s.state.fails = { kind: "revision", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "revision", { sha: "a".repeat(40), branch: "scopesoup/1" }, "A new revision.");
  await writeLine(s.ctx(T0), ref("1"), "review", { sha: "a".repeat(40), verdict: "pass", findings: [] }, "The review passed.");
  assert.deepEqual(s.owed(), ["revision", "review"]);
  assert.notEqual(owedJobLine(s.store, ref("1")), undefined, "the job keeps its claim to write them");
  // A board that had read neither restarts the Item: the work they name was set aside, so they are never written late.
  s.remote.push({ item: "1", at: T1, by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: 0 } });
  s.sync("1");
  s.state.fails = undefined;
  await flushOutbox(s.ctx(T2));
  assert.equal(s.remote.filter((each) => each.kind === "revision" || each.kind === "review").length, 0);
  assert.deepEqual(loadOutbox(s.store), {});
});

test("an owed merged or check line is written to a closed Item's log; the Item's other owed lines go (#337 step 3d)", async () => {
  const s = setup();
  s.state.fails = { kind: "session", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  await writeLine(s.ctx(T0), ref("1"), "check", { sha: "b".repeat(40), verdict: "pass", command: "check" }, "The check passed.");
  await writeLine(s.ctx(T0), ref("1"), "merged", { sha: "b".repeat(40), target: "main" }, "Merged.");
  assert.deepEqual(s.owed(), ["session", "check", "merged"]);
  assert.equal(owedJobLine(s.store, ref("1")) !== undefined, true);
  // The merge closed the Item, its close read before the lines went.
  s.store.put({ ...s.store.get<WorkItem>(ref("1"))!, state: "done" }, "sync", T1);
  await flushOutbox(s.ctx(T1));
  assert.deepEqual(s.remote.map((each) => each.kind), ["check", "merged"]);
  assert.deepEqual(s.reasons("orchestrator.line_dropped"), ["1's owed lines are not written: it is closed; what happened to its commits still is (check, merged)."]);
});

test("an owed revision that an owed merge names goes with the merge, in order, also once the Item closed or was restarted (#337 step 3d)", async () => {
  for (const after of ["closed", "restarted"] as const) {
    const s = setup();
    const sha = "c".repeat(40);
    s.state.fails = { kind: "revision", error: new WriteLater("the remote did not answer") };
    await writeLine(s.ctx(T0), ref("1"), "revision", { sha, branch: "scopesoup/1" }, "A new revision.");
    await writeLine(s.ctx(T0), ref("1"), "merged", { sha, target: "main" }, "Merged.");
    assert.deepEqual(s.owed(), ["revision", "merged"]);
    if (after === "closed") s.store.put({ ...s.store.get<WorkItem>(ref("1"))!, state: "done" }, "sync", T1);
    else {
      s.remote.push({ item: "1", at: T1, by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: 0 } });
      s.sync("1");
    }
    s.state.fails = undefined;
    await flushOutbox(s.ctx(T2));
    assert.deepEqual(s.remote.filter((each) => each.kind !== "edited").map((each) => each.kind), ["revision", "merged"], after);
    // The meta branch's fold reads the change merged: the merge names the newest revision.
    const lines = s.remote.map(({ item: _item, ...line }) => ({ at: line.at, by: line.by, kind: line.kind, ...line.fields }));
    assert.equal(foldLog(parseLog(lines.map((line) => JSON.stringify(line)).join(String.fromCharCode(10)))).merged?.sha, sha, after);
  }
});

test("a merge owed after its revision went stale still waits behind it, and both land in order; that revision keeps no claim (#337 step 3d)", async () => {
  const s = setup();
  const sha = "d".repeat(40);
  s.state.fails = { kind: "revision", error: new WriteLater("the remote did not answer") };
  await writeLine(s.ctx(T0), ref("1"), "revision", { sha, branch: "scopesoup/1" }, "A new revision.");
  // A restart the revision's board had not counted: the revision alone would go at the next flush.
  s.remote.push({ item: "1", at: T1, by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: 0 } });
  s.sync("1");
  s.state.fails = undefined;
  // Main is found to hold it (reviewedOnMain, a person's merge): the merge names that revision.
  await writeLine(s.ctx(T1), ref("1"), "merged", { sha, target: "main" }, "Merged.");
  assert.deepEqual(s.owed(), ["revision", "merged"], "the merge waits behind its revision");
  assert.equal(owedJobLine(s.store, ref("1")), undefined, "a revision that goes with a merge is a fact, not a job line");
  await flushOutbox(s.ctx(T2));
  assert.deepEqual(s.remote.filter((each) => each.kind !== "edited").map((each) => each.kind), ["revision", "merged"]);
});

test("job lines owed in one second, the later a millisecond on, are written under a claim written in that second (#485)", async () => {
  // A park's question and its session line owed in the tick that wrote the claim: the question at the whole second, the session line a
  // millisecond on (a time of its own). The claim names its second only, so it was written since both (multiplayer seed 402).
  const s = setup();
  const parked: Job = { item: ref("1"), workspace: "w1", branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: T0, parks: 1, at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: "Too large.", at: T0 } } };
  const ctx = (at: string): Context => {
    const base = s.ctx(at);
    return { ...base, jobs: { [KEY]: parked }, deps: { ...base.deps, actions: { ...base.deps.actions, claims: true, claimant: "scopesoup@laptop-a" } } };
  };
  s.state.fails = { kind: "question", error: new WriteLater("the remote did not answer") };
  await writeLine(ctx(T0), ref("1"), "question", { question: "Too large.", options: [], parked: "not-ready", set: parkSet(parked) }, "1 asks a person.");
  await writeLine(ctx(T0), ref("1"), "session", session("s1"), "A session ended.");
  assert.deepEqual(loadOutbox(s.store)[KEY]!.lines.map((line) => line.since), [T0, "2026-12-02T09:00:00.001Z"]);
  s.store.put({ ...s.store.get<WorkItem>(ref("1"))!, holder: { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: "2026-12-02T11:00:00.000Z" } }, "sync", T0);
  s.state.fails = undefined;
  await flushOutbox(ctx(T1));
  assert.deepEqual(s.remote.map((each) => each.kind).sort(), ["question", "session"]);
});
