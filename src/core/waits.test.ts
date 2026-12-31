import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Phase } from "./phase.ts";
import type { WaitFacts, WaitWorld } from "./waits.ts";
import { waitsFor, WRITING_WAIT_MS } from "./waits.ts";

const now = "2026-01-01T12:00:00.000Z";
const facts: WaitFacts = { closed: false, heldByPerson: false, answered: false, backlog: false, blockers: [], textHash: "h" };
const world: WaitWorld = { now };
const w = (phase: Phase, more: Partial<WaitFacts> = {}, inWorld: Partial<WaitWorld> = {}, pick?: Parameters<typeof waitsFor>[0]["pick"]) => waitsFor({ phase, facts: { ...facts, ...more }, world: { ...world, ...inWorld }, ...(pick ? { pick } : {}) });
const waiting = (why: "first" | "again" = "first"): Phase => ({ at: "implement", run: { is: "waiting" }, why });

describe("waitsFor: one W from the phase, the Item and the world", { concurrency: 4 }, () => {
  it("closed or merged waits for nothing; a person's hold comes before the job", () => {
    assert.deepEqual(w(waiting(), { closed: true }), { kind: "nothing" });
    assert.deepEqual(w({ at: "merged", sha: "m", closeOwed: false }, { heldByPerson: true }), { kind: "nothing" });
    assert.deepEqual(w({ at: "review", run: { is: "running", session: "s" } }, { heldByPerson: true }), { kind: "person", why: "holds" });
  });

  it("a running step is its session; parked phases wait for a person or the queue", () => {
    assert.deepEqual(w({ at: "review", run: { is: "running", session: "s" } }), { kind: "session", role: "review" });
    assert.deepEqual(w({ at: "asked", from: "triage", ask: { is: "questions", n: 3, answered: 1 }, posting: false }), { kind: "person", why: "answer", n: 2 });
    assert.deepEqual(w({ at: "asked", from: "triage", ask: { is: "rewrite" }, posting: false }), { kind: "person", why: "rewrite" });
    assert.deepEqual(w({ at: "asked", from: "triage", ask: { is: "rewrite" }, posting: true }), { kind: "posting" });
    assert.deepEqual(w({ at: "stuck", from: "hand-over" }), { kind: "person", why: "escalated" });
    assert.deepEqual(w({ at: "asked", from: "triage", ask: { is: "questions", n: 3, answered: 2 }, posting: false }, { answered: true }), { kind: "answered" });
    assert.deepEqual(w({ at: "stuck", from: "hand-over" }, { answered: true, heldByPerson: true }), { kind: "person", why: "holds" });
    assert.deepEqual(w({ at: "with-person" }), { kind: "person", why: "merge" });
    assert.deepEqual(w({ at: "queued" }), { kind: "queue" });
    assert.deepEqual(w({ at: "hand-over" }), { kind: "start", role: "hand-over", cause: "next" });
  });

  it("a chat and a draft hold a step not started, after a person's hold; with no job a question or someone else's change holds it", () => {
    assert.deepEqual(w(waiting(), { chat: true, blockers: ["b"] }), { kind: "person", why: "chat" });
    assert.deepEqual(w(waiting(), { chat: true, heldByPerson: true }), { kind: "person", why: "holds" });
    assert.deepEqual(w(waiting(), { draft: true }), { kind: "person", why: "draft" });
    assert.deepEqual(w({ at: "queued" }, { draft: true }), { kind: "queue" });
    const none = (more: Partial<WaitFacts>) => waitsFor({ facts: { ...facts, ...more }, world });
    assert.deepEqual(none({ draft: true, backlog: true }), { kind: "person", why: "draft" });
    assert.deepEqual(none({ asks: true, change: "open" }), { kind: "person", why: "answer" });
    assert.deepEqual(none({ change: "open", blockers: ["b"] }), { kind: "change" });
    assert.deepEqual(none({ change: "merged" }), { kind: "nothing" });
  });

  it("a step not started: blockers, a drop, Backlog, text, same files, switch, level, usage, pace, timer, claim, cap, slot", () => {
    assert.deepEqual(w(waiting(), { blockers: ["b"] }), { kind: "blocker", on: ["b"] });
    assert.deepEqual(w({ at: "triage", run: { is: "waiting" }, why: "first" }, { blockers: ["b"] }, {}, { by: "p", to: "triage" }), { kind: "start", role: "triage", cause: "slot" });
    assert.deepEqual(w(waiting(), {}, {}, { by: "p", to: "drop" }), { kind: "not-started" });
    assert.deepEqual(w(waiting(), { backlog: true }), { kind: "start", role: "implement", cause: "backlog" });
    assert.deepEqual(w(waiting("again"), { backlog: true }), { kind: "start", role: "implement", cause: "slot" });
    const text: Phase = { at: "implement", run: { is: "waiting", text: { from: "h", at: now } }, why: "first" };
    assert.deepEqual(w(text), { kind: "start", role: "implement", cause: "text" });
    assert.deepEqual(w(text, { textHash: "other" }), { kind: "start", role: "implement", cause: "slot" });
    assert.deepEqual(w(text, {}, { now: new Date(Date.parse(now) + WRITING_WAIT_MS).toISOString() }), { kind: "start", role: "implement", cause: "slot" });
    assert.deepEqual(w(waiting(), {}, { sameFiles: ["x"] }), { kind: "start", role: "implement", cause: "same-files" });
    assert.deepEqual(w(waiting("again"), {}, { sameFiles: ["x"] }), { kind: "start", role: "implement", cause: "slot" });
    assert.deepEqual(w(waiting(), {}, { switches: { triage: "started", implement: "paused", review: "started" }, level: 2 }), { kind: "start", role: "implement", cause: "switch" });
    assert.deepEqual(w(waiting(), {}, { level: 1 }), { kind: "start", role: "implement", cause: "level" });
    assert.deepEqual(w(waiting(), {}, { level: 1 }, { by: "p", to: "implement" }), { kind: "start", role: "implement", cause: "slot" });
    // Below the switch's level a pick runs while a switch is paused, but not after Stop, as the tick does (\`switchOnFor\`, #482).
    assert.deepEqual(w(waiting(), {}, { level: 1, switches: { triage: "started", implement: "paused", review: "stopped" } }, { by: "p", to: "implement" }), { kind: "start", role: "implement", cause: "slot" });
    assert.deepEqual(w(waiting(), {}, { level: 1, switches: { triage: "stopped", implement: "stopped", review: "stopped" } }, { by: "p", to: "implement" }), { kind: "start", role: "implement", cause: "switch" });
    assert.deepEqual(w(waiting(), {}, { usageHolds: () => true }), { kind: "start", role: "implement", cause: "usage" });
    assert.deepEqual(w(waiting(), {}, { paceHolds: () => true }), { kind: "start", role: "implement", cause: "pace" });
    const timer: Phase = { at: "review", run: { is: "waiting", timer: { time: "2026-01-01T13:00:00.000Z", failures: 1, limit: false } } };
    assert.deepEqual(w(timer), { kind: "start", role: "review", cause: "timer" });
    assert.deepEqual(w(waiting(), {}, { claimedElsewhere: true }), { kind: "start", role: "implement", cause: "claim" });
    // Another machine has it: that is said before anything that holds this machine's own starts back (#595).
    for (const held of [{ usageHolds: () => true }, { paceHolds: () => true }, { level: 1 }, { sameFiles: ["x"] }, { switches: { triage: "paused", implement: "paused", review: "paused" } }]) {
      assert.deepEqual(w(waiting(), {}, { ...held, claimedElsewhere: true }), { kind: "start", role: "implement", cause: "claim" });
    }
    const capped = { waiting: { count: 2, caps: { triage: 3, work: 2 } } };
    assert.deepEqual(w(waiting(), {}, capped), { kind: "start", role: "implement", cause: "cap" });
    assert.deepEqual(w(waiting("again"), {}, capped), { kind: "start", role: "implement", cause: "slot" });
    assert.deepEqual(w(waiting(), {}, capped, { by: "p", to: "implement" }), { kind: "start", role: "implement", cause: "slot" });
    assert.deepEqual(w(waiting(), {}, { waiting: { count: 1, caps: { triage: 3, work: 2 } } }), { kind: "start", role: "implement", cause: "slot" });
  });

  it("an Item with no job: its triage is next, or its implement step when it states its size from level 2 (#517)", () => {
    const none = (more: Partial<WaitFacts> = {}, inWorld: Partial<WaitWorld> = {}) => waitsFor({ facts: { ...facts, ...more }, world: { ...world, ...inWorld } });
    assert.deepEqual(none(), { kind: "start", role: "triage", cause: "slot" });
    assert.deepEqual(none({ skipsTriage: true }, { level: 2 }), { kind: "start", role: "implement", cause: "slot" });
    assert.deepEqual(none({ skipsTriage: true }, { level: 1 }), { kind: "start", role: "triage", cause: "slot" });
    assert.deepEqual(none({ closed: true }), { kind: "nothing" });
    assert.deepEqual(none({ heldByPerson: true, backlog: true }), { kind: "person", why: "holds" });
    // Nothing starts in Backlog, blocked or not (#221).
    assert.deepEqual(none({ backlog: true, blockers: ["b"] }), { kind: "not-started" });
    assert.deepEqual(none({ blockers: ["b"] }), { kind: "blocker", on: ["b"] });
    assert.deepEqual(none({}, { level: 0 }), { kind: "start", role: "triage", cause: "level" });
    assert.deepEqual(none({}, { level: 4, switches: { triage: "paused", implement: "started", review: "started" } }), { kind: "start", role: "triage", cause: "switch" });
    assert.deepEqual(none({}, { claimedElsewhere: true }), { kind: "start", role: "triage", cause: "claim" });
  });

  it("the cap on new triage holds the triage of an Item with no job, not one that has its job (#526)", () => {
    const capped = { waiting: { count: 2, caps: { triage: 2, work: 5 } } };
    assert.deepEqual(waitsFor({ facts, world: { ...world, ...capped } }), { kind: "start", role: "triage", cause: "cap" });
    assert.deepEqual(waitsFor({ facts, world: { ...world, waiting: { count: 1, caps: { triage: 2, work: 5 } } } }), { kind: "start", role: "triage", cause: "slot" });
    // A triage of work under way (after an answer, a retry) is not new triage.
    assert.deepEqual(w({ at: "triage", run: { is: "waiting" }, why: "first" }, {}, capped), { kind: "start", role: "triage", cause: "slot" });
    // With no job, a stated size makes its first step new work: the cap on new work, not the one on new triage.
    assert.deepEqual(waitsFor({ facts: { ...facts, skipsTriage: true }, world: { ...world, level: 2, ...capped } }), { kind: "start", role: "implement", cause: "slot" });
    assert.deepEqual(waitsFor({ facts: { ...facts, skipsTriage: true }, world: { ...world, level: 2, waiting: { count: 5, caps: { triage: 9, work: 5 } } } }), { kind: "start", role: "implement", cause: "cap" });
    // The causes before it in #211's order come first.
    assert.deepEqual(waitsFor({ facts, world: { ...world, ...capped, usageHolds: () => true } }), { kind: "start", role: "triage", cause: "usage" });
  });
});
