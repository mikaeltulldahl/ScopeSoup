import assert from "node:assert/strict";
import { test } from "node:test";
import { KEYS } from "../store/keys.ts";
import { openStore } from "../store/store.ts";
import { loadSnapshot } from "./snapshot.ts";
import type { LogRecord, WorkItem } from "../model/types.ts";
import { atStep, saveJobs } from "../orchestrator/jobs.ts";
import type { Job } from "../orchestrator/jobs.ts";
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

test("an Item triaged first waits for no other's files, also while its triage line is still to be written (#663)", () => {
  const now = "2026-11-29T12:00:00.000Z";
  const triaged = (machine: string, at: string): LogRecord => ({ at, by: { who: "scopesoup", machine, agent: true }, kind: "session", fields: { role: "triage", ready: true, paths: ["src/a.ts"] } });
  const item = (id: string, machine: string, log: LogRecord[]): WorkItem => ({ ref: { host: "metaBranch", kind: "work", id }, title: id, state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: now, log,
    holder: { actor: { id: `scopesoup@${machine}`, name: `scopesoup on ${machine}`, bot: true }, until: "2026-11-29T14:00:00.000Z" } });
  // laptop-b's A-2 was triaged at `mine`, and laptop-a's A-1 at ten; both name src/a.ts, and neither has begun.
  const waits = (mine: string, owed: boolean) => {
    const store = openStore(":memory:");
    const line = triaged("laptop-b", mine);
    const [a, b] = [item("A-1", "laptop-a", [triaged("laptop-a", "2026-11-29T10:00:00.000Z")]), item("A-2", "laptop-b", owed ? [] : [line])];
    for (const each of [a, b]) store.put(each, "test", now);
    const job: Job = { item: b.ref, workspace: "w", branch: "scopesoup/A-2", failures: 0, fixRounds: 0, startedAt: now, at: atStep("implement"), triage: { ready: true, size: "small", paths: ["src/a.ts"] } as Job["triage"] };
    saveJobs(store, { "metaBranch:work:A-2": job });
    if (owed) store.setValue("orchestrator.outbox", JSON.stringify({ "metaBranch:work:A-2": { item: b.ref, writer: "scopesoup@laptop-b", lines: [{ kind: line.kind, fields: line.fields, since: line.at }] } }));
    const found = loadSnapshot(store, now, "scopesoup@laptop-b").sameFiles?.map((each) => [each.subject.id, ...each.waitsFor.map((ref) => ref.id)]);
    store.close();
    return found;
  };
  for (const owed of [false, true]) {
    assert.equal(waits("2026-11-29T09:00:00.000Z", owed), undefined, `triaged first, owed: ${owed}`);
    assert.deepEqual(waits("2026-11-29T11:00:00.000Z", owed), [["A-2", "A-1"]], `triaged second, owed: ${owed}`);
  }
});
