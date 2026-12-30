import assert from "node:assert/strict";
import { test } from "node:test";
import { KEYS } from "../store/keys.ts";
import { openStore } from "../store/store.ts";
import { loadSnapshot } from "./snapshot.ts";
import type { WorkItem } from "../model/types.ts";
import { writePacing } from "../orchestrator/pacing.ts";

test("the snapshot carries the orchestrator's idle reason, and has none when it is empty", () => {
  const store = openStore(":memory:");
  assert.equal("idle" in loadSnapshot(store, new Date().toISOString()), false);
  store.setValue(KEYS.idle, "Nothing would be started because the queue is empty");
  assert.equal(loadSnapshot(store, new Date().toISOString()).idle, "Nothing would be started because the queue is empty");
  store.setValue(KEYS.idle, "");
  assert.equal("idle" in loadSnapshot(store, new Date().toISOString()), false);
  store.close();
});

test("the snapshot carries what waits for a person, counted now, with the caps of the orchestrator's last tick (#526)", () => {
  const store = openStore(":memory:");
  const item = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: { host: "demo", kind: "work", id }, title: id, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: "2026-01-01T00:00:00.000Z", ...over });
  const put = (...items: WorkItem[]): void => items.forEach((each) => void store.put(each, "test", "2026-01-01T00:00:00.000Z"));
  put(item("1", { needsDecision: true }), item("2"));
  // Before the first tick no caps are known: the cards say nothing of them.
  assert.equal("waiting" in loadSnapshot(store, new Date().toISOString()), false);
  writePacing(store, { at: "2026-01-01T00:00:00.000Z", running: { triage: 0, implement: 0, review: 0 }, ceiling: 2, cap: 2, why: "", waiting: 0, caps: { triage: 2, work: 5 }, waits: [] });
  assert.deepEqual(loadSnapshot(store, new Date().toISOString()).waiting, { count: 1, caps: { triage: 2, work: 5 } });
  // The count is the store's now, not the last tick's: a second Item that asks, and a draft.
  put(item("2", { needsDecision: true }), item("3", { draft: true }));
  assert.equal(loadSnapshot(store, new Date().toISOString()).waiting?.count, 3);
  store.close();
});
