import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ref, WorkItem } from "../model/types.ts";
import { WriteLater } from "../ports/host.ts";
import { openStore } from "../store/store.ts";
import type { Context } from "./context.ts";
import { createLog } from "./context.ts";
import { flushOutbox, loadOutbox, withOutbox, writeLine } from "./outbox.ts";
import type { Actions } from "./ports.ts";
import { readOnlyActions } from "./ports.ts";

const T0 = "2026-12-02T09:00:00.000Z";
const ref = (id: string): Ref => ({ host: "metaBranch", kind: "work", id });
const work = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: ref(id), title: id, state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: T0, ...over });

/** A meta branch in miniature: written lines land in `remote`; a read back copies them into the store, unless `readFails`. */
function setup() {
  const store = openStore(":memory:");
  store.put(work("1"), "sync", T0);
  store.put(work("2"), "sync", T0);
  const remote: { item: string; kind: string; fields: Record<string, unknown>; at: string }[] = [];
  const state = { down: false, readFails: false, at: T0 };
  const actions: Actions = {
    ...readOnlyActions,
    keepsLog: true,
    async appendLog(item, kind, fields) {
      if (state.down) throw new WriteLater("the remote did not answer");
      remote.push({ item: item.id, kind, fields, at: state.at });
    },
    async readBack(item) {
      if (state.readFails) throw new Error("the read timed out");
      const log = remote.filter((each) => each.item === item.id).map((each) => ({ at: each.at, by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind: each.kind, fields: each.fields }));
      store.put({ ...store.get<WorkItem>(item)!, log }, "sync", state.at);
    },
  };
  const ctx = (at: string): Context => {
    state.at = at;
    return { deps: { store, actions, runner: {} as never, config: {} as never, now: () => at }, config: {} as never, at, jobs: {}, ...createLog(store, at, () => null), act: async (_what, _subject, run) => void (await run()) };
  };
  const reasons = (kind: string) => store.eventsAfter(0, 1000).filter((event) => event.kind === kind).map((event) => (event.data as { reason: string }).reason);
  return { store, remote, state, ctx, reasons };
}

test("a line that cannot be written is owed and counts at once; later lines of the Item wait behind it, in order (#337 step 3)", async () => {
  const s = setup();
  s.state.down = true;
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  await writeLine(s.ctx(T0), ref("1"), "note", { text: "second" }, "A second line.");
  assert.equal(s.remote.length, 0);
  assert.deepEqual(loadOutbox(s.store)["metaBranch:work:1"]?.lines.map((line) => line.kind), ["blocked", "note"]);
  assert.match(s.reasons("orchestrator.line_owed")[1] ?? "", /waits for the lines 1's log is owed before it/);
  // Folded in, the owed lines are the log's: this machine reads 1 blocked by 2.
  const [read] = withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store));
  assert.deepEqual(read?.blockedBy.map((each) => each.id), ["2"]);
  assert.deepEqual(read?.log?.map((line) => line.kind), ["blocked", "note"]);
  // The remote answers again: the next flush writes them in the order they were owed, and the outbox is empty once they are read back.
  s.state.down = false;
  await flushOutbox(s.ctx("2026-12-02T09:01:00.000Z"));
  assert.deepEqual(s.remote.map((each) => each.kind), ["blocked", "note"]);
  assert.deepEqual(loadOutbox(s.store), {});
  assert.equal(s.reasons("orchestrator.line_written").length, 2);
});

test("a line written and not read back stays owed until the store has it, and is not written twice (#337 step 3)", async () => {
  const s = setup();
  s.state.readFails = true;
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  assert.equal(s.remote.length, 1);
  assert.equal(loadOutbox(s.store)["metaBranch:work:1"]?.lines[0]?.sent, T0);
  assert.deepEqual(withOutbox([s.store.get<WorkItem>(ref("1"))!], loadOutbox(s.store))[0]?.blockedBy.map((each) => each.id), ["2"]);
  await flushOutbox(s.ctx("2026-12-02T09:01:00.000Z"));
  assert.equal(s.remote.length, 1, "a sent line is not written again");
  // The next sync (here: a read back that works) has it: the line is owed no more.
  s.state.readFails = false;
  await s.ctx("2026-12-02T09:02:00.000Z").deps.actions.readBack!(ref("1"));
  await flushOutbox(s.ctx("2026-12-02T09:02:00.000Z"));
  assert.deepEqual(loadOutbox(s.store), {});
  assert.equal(s.reasons("orchestrator.line_read_back").length, 1);
  // A blocked line written after it counts the one read back.
  await writeLine(s.ctx("2026-12-02T09:03:00.000Z"), ref("1"), "blocked", { on: [], after: 1 }, "No blocker any more.");
  assert.deepEqual(s.store.get<WorkItem>(ref("1"))?.log?.map((line) => line.fields.after), [0, 1]);
});

test("an Item closed meanwhile owes nothing: its lines are dropped (#337 step 3)", async () => {
  const s = setup();
  s.state.down = true;
  await writeLine(s.ctx(T0), ref("1"), "blocked", { on: ["2"], after: 0 }, "Found blocked.");
  s.store.put(work("1", { state: "done" }), "sync", T0);
  s.state.down = false;
  await flushOutbox(s.ctx("2026-12-02T09:01:00.000Z"));
  assert.deepEqual(s.remote, []);
  assert.deepEqual(loadOutbox(s.store), {});
  assert.deepEqual(s.reasons("orchestrator.line_dropped"), ["1's owed lines are not written: it is closed."]);
});
