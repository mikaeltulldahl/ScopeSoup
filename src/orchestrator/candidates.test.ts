import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogRecord, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { busyElsewhere, busyItems, readyItems, sameFilesWait } from "./candidates.ts";
import type { Job, Jobs } from "./jobs.ts";
import { atStep } from "./jobs.ts";
import { workingWhy } from "./aboutOthers.ts";
import { jobFromLog } from "./recover.ts";

const NOW = "2026-11-29T12:00:00.000Z";
const triage: LogRecord = { at: "2026-11-29T10:00:00.000Z", by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind: "session", fields: { role: "triage", ready: true, paths: ["src/a.ts"] } };
const agent = (machine: string, until = "2026-11-29T14:00:00.000Z") => ({ actor: { id: `scopesoup@${machine}`, name: `Scope Soup on ${machine}`, bot: true }, until });

function item(id: string, over: Partial<WorkItem> = {}): WorkItem {
  return { ref: { host: "metaBranch", kind: "work", id }, title: `Item ${id}`, body: "", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: NOW, log: [triage], holder: agent("laptop-b"), ...over };
}

test("busyElsewhere counts only open Items another machine's agent holds with a live claim and no job here (#296)", () => {
  const items = [
    item("A-1"),
    item("A-2"), // a job here: its busyness is this machine's own
    item("A-3", { holder: agent("laptop-a") }), // this machine's own claim
    item("A-4", { holder: agent("laptop-b", "2026-11-29T11:00:00.000Z") }), // the claim ran out
    item("A-5", { holder: { actor: { id: "ada", name: "Ada" } } }), // a person's hold
    item("A-6", { state: "done" }),
    item("A-7", { state: "abandoned" }),
    item("A-8", { log: [] }), // no triage line: names nothing
  ];
  const jobs: Jobs = { [refKey(items[1]!.ref)]: { item: items[1]!.ref } as Job };
  const busy = busyElsewhere(items, jobs, NOW, "scopesoup@laptop-a");
  assert.deepEqual(busy, [{ item: items[0]!.ref, paths: ["src/a.ts"], triagedAt: triage.at }]);
});

test("busyElsewhere leaves out an Item that waits on an open blocker or child until its work has begun (#390)", () => {
  const begun: LogRecord = { ...triage, at: "2026-11-29T11:00:00.000Z", kind: "revision", fields: { sha: "a1" } };
  const free = { holder: undefined };
  const open = item("B-1", free);
  const done = item("B-2", { ...free, state: "done" });
  const items = [
    open, done,
    item("A-1", { blockedBy: [open.ref] }),
    item("A-2", { blockedBy: [done.ref] }),
    item("A-3", { blockedBy: [open.ref], log: [triage, begun] }), // its change exists: busy until that is on main
    item("A-4"),
    item("B-3", { ...free, parent: { host: "metaBranch", kind: "work", id: "A-4" } }),
    // An agent that claimed it itself, not a machine's Scope Soup: no blocker holds it, and it may be working.
    item("A-5", { blockedBy: [open.ref], holder: { actor: { id: "helper[bot]", name: "helper[bot]", bot: true } } }),
  ];
  assert.deepEqual(busyElsewhere(items, {}, NOW, "scopesoup@laptop-a").map((each) => each.item.id), ["A-2", "A-3", "A-5"]);
});

test("a job rebuilt from the log before its first implement step holds nothing back, and waits for busy Items like any other (#390)", () => {
  const ready = { ...triage, fields: { ...triage.fields, outcome: "succeeded", next: "implement" } };
  const rebuilt = jobFromLog(item("A-1", { log: [ready] }))!;
  assert.deepEqual(busyItems({ [refKey(rebuilt.item)]: rebuilt }), []);
  const other = item("A-2").ref;
  assert.deepEqual(sameFilesWait(rebuilt, [{ item: other, paths: [] }], [other], [ready]), { waitsFor: [], mayConflict: [other] });
  // The files its triage named are in the log: it waits for an Item that works on them.
  const runs: Job = { ...jobFromLog(item("A-2", { log: [ready] }))!, at: { kind: "implement", run: { is: "running", session: "s1" } } };
  const busy = busyItems({ [refKey(rebuilt.item)]: rebuilt, [refKey(other)]: runs });
  assert.deepEqual(sameFilesWait(rebuilt, busy, [], [ready])?.waitsFor, [other]);
});

test("busyElsewhere reads Scope Soup's log on an issue host, where the Item has no meta branch log (#369)", () => {
  const scope: LogRecord = { at: "2026-11-29T10:30:00.000Z", by: { who: "scopesoup", agent: true }, kind: "scope", fields: { size: "small", paths: ["web/b.ts"], person: "ines" } };
  const issue = item("7", { ref: { host: "github", kind: "work", id: "7" }, log: undefined, hostRecord: { log: [triage, scope] } as WorkItem["hostRecord"] });
  assert.deepEqual(busyElsewhere([issue], {}, NOW, "scopesoup@laptop-a"), [{ item: issue.ref, paths: ["web/b.ts"], triagedAt: triage.at }]);
});

test("a parent waits on its open children as on blockers, then is ready like any Item; nothing waits for a person to close it (#386)", () => {
  const free = { holder: undefined };
  const parent = item("A-1", free);
  const child = item("A-2", { ...free, parent: parent.ref });
  const done = item("A-3", { ...free, parent: parent.ref, state: "done" });
  const waiting = readyItems([parent, child, done], [], {}, NOW);
  assert.deepEqual(waiting.ready.map((each) => each.ref.id), ["A-2"]);
  assert.deepEqual(waiting.held.map((each) => [each.item.ref.id, each.reason]), [["A-1", "waits for its 1 open child (A-2)"]]);
  const after = readyItems([parent, { ...child, state: "done" }, done], [], {}, NOW);
  assert.deepEqual(after.ready.map((each) => each.ref.id), ["A-1"]);
});

test("an Item's work is not free to take while its change is in review, also once a person put it back and the tick has not dropped it (#542)", () => {
  const each = item("A-9", { holder: undefined });
  const reviewing: Job = { item: each.ref, workspace: "w9", branch: "scopesoup/A-9", failures: 0, fixRounds: 0, startedAt: NOW, head: "abc", at: atStep("review") };
  assert.equal(workingWhy({ at: NOW }, each, reviewing), "its change is in review");
  assert.equal(workingWhy({ at: NOW }, each, { ...reviewing, pick: { by: "Ada", to: "todo" } }), "its change is in review");
  assert.equal(workingWhy({ at: NOW }, each, undefined), null);
});
