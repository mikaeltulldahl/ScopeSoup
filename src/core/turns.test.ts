import assert from "node:assert/strict";
import { test } from "node:test";
import type { Restructuring } from "../model/restructure.ts";
import type { Change, Parked, ParkedAsk } from "../model/types.ts";
import type { Snapshot } from "./snapshot.ts";
import type { Run } from "./phase.ts";
import { itemTextHash } from "./answerReuse.ts";
import { laneOf, situate } from "./lanes.ts";
import { buildIndex } from "./snapshot.ts";
import { at, batch, change, member, passed, queued, ref, run, session, snapshot, T0, verdict, work } from "./testing.ts";
import { assess, assessAll, computeUnblocks, turnContext, waitingQueue, yourTurn } from "./turns.ts";

const now = new Date(T0);

function turnOf(snap: Snapshot, id: number) {
  const item = snap.works.find((each) => each.ref.id === String(id))!;
  const index = buildIndex(snap);
  return assess(situate(item, index), turnContext(index, now)).turn;
}

test("unblocks counts everything transitively behind an item, once, and survives cycles", () => {
  const works = [
    work(1),
    work(2, { blockedBy: [ref("work", 1)] }),
    work(3, { blockedBy: [ref("work", 2), ref("work", 1)] }),
    work(4, { blockedBy: [ref("work", 3)], state: "done" }),
    work(5, { blockedBy: [ref("work", 6)] }),
    work(6, { blockedBy: [ref("work", 5)] }),
  ];
  const unblocks = computeUnblocks(works);
  assert.equal(unblocks.get("demo:work:1"), 2);
  assert.equal(unblocks.get("demo:work:2"), 1);
  assert.equal(unblocks.get("demo:work:3"), 0);
  assert.equal(unblocks.get("demo:work:5"), 1);
});

test("a card says what it waits for, and when that is a decision for anyone", () => {
  const base = snapshot({ works: [work(1, { needsDecision: true }), work(2, { blockedBy: [ref("work", 1)] })] });
  assert.equal(turnOf(base, 2).reason, "blocked by #1 (needs your decision)");
});

test("To do reasons: blocked, sub-items, paused, usage limit, ready", () => {
  const works = [work(1), work(2, { blockedBy: [ref("work", 1), ref("work", 9)] }), work(3, { openChildren: 2 }), work(4, { blockedBy: [ref("work", 5)] }), work(5, { state: "done" })];
  const base = snapshot({ works });
  assert.deepEqual([turnOf(base, 1).actor, turnOf(base, 1).reason], ["agent", "ready; waiting for a free agent slot"]);
  assert.deepEqual([turnOf(base, 2).actor, turnOf(base, 2).reason], ["nobody", "blocked by #1"]);
  assert.equal(turnOf(base, 1).unblocks, 1);
  assert.deepEqual([turnOf(base, 3).actor, turnOf(base, 3).reason], ["nobody", "waits for its 2 open children"]);
  assert.equal(turnOf(base, 4).actor, "agent");
  assert.equal(turnOf({ ...base, paused: true }, 1).reason, "ready, but agents are paused (press Resume all)");
  const limited = { ...base, usage: { at: T0, status: "rejected", windows: [{ kind: "five_hour" as const, resetsAt: at(42) }] } };
  assert.equal(turnOf(limited, 1).reason, "ready, but the usage limit is reached; the window resets in 42 min");
});

test("an Item that waits for a paused triage says so, not that it waits for a slot", () => {
  const snap = snapshot({ works: [work(1), work(2)] });
  const paused = { ...snap, triage: "paused" as const };
  const turnWith = (s: Snapshot, id: number, notTriaged: string[]) => {
    const item = s.works.find((each) => each.ref.id === String(id))!;
    const index = buildIndex(s);
    return assess(situate(item, index), turnContext(index, now, new Set(notTriaged))).turn;
  };
  assert.equal(turnWith(paused, 1, ["demo:work:1"]).reason, "triage next, but triage is paused (Resume on To do)");
  // One that is already triaged waits for a slot, as does any Item while triage runs.
  assert.equal(turnWith(paused, 2, ["demo:work:1"]).reason, "ready; waiting for a free agent slot");
  assert.equal(turnWith(snap, 1, ["demo:work:1"]).reason, "triage next; waiting for a free agent slot");
});

const implementNext = (id: number, over: Partial<NonNullable<Snapshot["jobs"]>[number]> = {}): NonNullable<Snapshot["jobs"]>[number] => ({ subject: ref("work", id), stage: "start", step: "implement", phase: { at: "implement", run: { is: "waiting" }, why: "first" }, ...over });

test("a To do card whose next step is the triage says so, and only one whose implement step is next is \"ready\" (#517)", () => {
  // Where Scope Soup runs, an Item with no job starts with its triage, but for one that states its size from level 2.
  const snap = snapshot({ level: 4, works: [work(1), work(2, { labels: ["size:small"] }), work(3), work(4)], jobs: [implementNext(3), { subject: ref("work", 4), stage: "start", step: "triage", phase: { at: "triage", run: { is: "waiting" }, why: "again" } }] });
  assert.deepEqual([turnOf(snap, 1).actor, turnOf(snap, 1).reason], ["agent", "triage next; waiting for a free agent slot"]);
  assert.equal(turnOf(snap, 2).reason, "ready; waiting for a free agent slot");
  assert.equal(turnOf({ ...snap, level: 1 }, 2).reason, "triage next; waiting for a free agent slot");
  assert.equal(turnOf(snap, 3).reason, "ready; waiting for a free agent slot");
  assert.equal(turnOf(snap, 4).reason, "triage next; waiting for a free agent slot");
  assert.equal(turnOf({ ...snap, paused: true }, 1).reason, "triage next, but agents are paused (press Resume all)");
  assert.equal(turnOf({ ...snap, triage: "paused" }, 1).reason, "triage next, but triage is paused (Resume on To do)");
  // At level 0 nothing runs: the card says only what would be next.
  assert.deepEqual([turnOf({ ...snap, level: 0 }, 1).actor, turnOf({ ...snap, level: 0 }, 1).reason], ["nobody", "triage next"]);
});

test("a card held by a cap on what waits for a person says so, not that it waits for a free slot (#526)", () => {
  const snap = snapshot({ level: 4, waiting: { count: 2, caps: { triage: 2, work: 5 } }, works: [work(1), work(2), work(3), work(4, { state: "doing" })], jobs: [implementNext(2), { subject: ref("work", 3), stage: "start", step: "triage", phase: { at: "triage", run: { is: "waiting" }, why: "again" } }] });
  // New triage, of an Item with no job, as the status line has it; nobody's turn on this Item.
  assert.deepEqual([turnOf(snap, 1).actor, turnOf(snap, 1).reason], ["nobody", "triage next; new triage waits: 2 things wait for you (it starts below 2)"]);
  assert.equal(turnOf(snap, 4).reason, "marked In progress; new triage waits: 2 things wait for you (it starts below 2)");
  // Below the cap, and with no count (before the first tick), it waits for a slot.
  assert.equal(turnOf({ ...snap, waiting: { count: 1, caps: { triage: 2, work: 5 } } }, 1).reason, "triage next; waiting for a free agent slot");
  assert.equal(turnOf({ ...snap, waiting: undefined }, 1).reason, "triage next; waiting for a free agent slot");
  // New work has its own cap; the triage of an Item that has its job is not new triage; a person's pick is held by neither.
  assert.equal(turnOf(snap, 2).reason, "ready; waiting for a free agent slot");
  const full = { ...snap, waiting: { count: 5, caps: { triage: 9, work: 5 } } };
  assert.deepEqual([turnOf(full, 2).actor, turnOf(full, 2).reason], ["nobody", "ready; new work waits: 5 things wait for you (it starts below 5)"]);
  assert.equal(turnOf({ ...full, jobs: [implementNext(2, { picked: true })] }, 2).reason, "ready; waiting for a free agent slot");
  assert.equal(turnOf(snap, 3).reason, "triage next; waiting for a free agent slot");
  // Usage pacing comes before the cap (#211's order).
  assert.equal(turnOf({ ...snap, paced: { resumeAt: at(30), window: "five_hour" } as Snapshot["paced"] }, 1).reason, "triage next; held back by usage pacing (5-hour window); goes on in 30 min");
});

test("a step under way that a switch, the level or usage holds back says so in every lane, not that it waits for a slot (#542)", () => {
  const subject = ref("work", 1);
  const fixing = snapshot({ level: 4, works: [work(1)], jobs: [{ subject, stage: "implement", step: "implement", phase: { at: "implement", run: { is: "waiting" }, why: "again" } }] });
  const reviewing = snapshot({ level: 4, works: [work(1)], changes: [change(10, [1])], jobs: [{ subject, stage: "review", step: "review", phase: { at: "review", run: { is: "waiting" } } }] });
  const words = (snap: Snapshot): string => turnOf(snap, 1).reason;
  assert.equal(words(fixing), "its implement step waits for a free agent slot");
  assert.equal(words({ ...fixing, implement: "paused" }), "its implement step is next, but implementors are paused (Resume on In progress)");
  assert.equal(words({ ...fixing, level: 1 }), "its implement step is next, and at level 1 nothing is built or merged (raise the level to go on)");
  // The switch the level does not show is not named.
  assert.equal(words({ ...fixing, level: 1, implement: "paused" }), "its implement step is next, and at level 1 nothing is built or merged (raise the level to go on)");
  const limited = { usage: { at: T0, status: "rejected", windows: [{ kind: "five_hour" as const, resetsAt: at(42) }] } };
  assert.equal(words({ ...fixing, ...limited }), "its implement step is next, but the usage limit is reached; the window resets in 42 min");
  assert.equal(words({ ...reviewing, ...limited }), "its review is next, but the usage limit is reached; the window resets in 42 min");
  // A budget the tick stops at, per role, until its time has passed.
  assert.equal(words({ ...reviewing, budgetHeld: { review: { resumeAt: at(30) } } }), "its review is next, but the usage budget is reached; goes on in 30 min");
  assert.equal(words({ ...reviewing, budgetHeld: { implement: { resumeAt: at(30) } } }), "waiting for a reviewer session");
  assert.equal(words({ ...reviewing, budgetHeld: { review: { resumeAt: at(-1) } } }), "waiting for a reviewer session");
  // The order of #211: the switch comes before the usage limit, as the tick has it.
  assert.equal(words({ ...reviewing, ...limited, review: "paused" }), "its review is next, but review is paused (Resume on In review)");
});

test("where Scope Soup runs, an Item with a change of its own from before and no job says its triage is next, not what the old change waits for (#542)", () => {
  const own = change(1, [1], { ref: { ...ref("change", 1) }, verdicts: [verdict("review", "fail")] });
  const snap = snapshot({ level: 4, works: [work(1)], changes: [own] });
  assert.equal(turnOf(snap, 1).reason, "triage next; waiting for a free agent slot");
  // On a board of the host alone, and for someone else's change, the change says it.
  assert.match(turnOf({ ...snap, level: undefined }, 1).reason, /^the review verdict is a fail/);
  assert.match(turnOf({ ...snap, changes: [{ ...own, ref: ref("change", 9) }] }, 1).reason, /^the review verdict is a fail/);
});

test("a ready Item whose next step is implement says only \"ready\" when no implementor takes it (paused, or below level 2)", () => {
  const snap = snapshot({ works: [work(1), work(2)] });
  const paused = { ...snap, implement: "paused" as const };
  const turnWith = (s: Snapshot, id: number, notTriaged: string[]) => {
    const item = s.works.find((each) => each.ref.id === String(id))!;
    const index = buildIndex(s);
    const found = assess(situate(item, index), turnContext(index, now, new Set(notTriaged)));
    return { ...found.turn, tone: found.tone };
  };
  const words = "ready";
  const triaged = turnWith(paused, 2, ["demo:work:1"]);
  assert.equal(triaged.reason, words);
  assert.equal(triaged.tone, "waiting");
  assert.equal(triaged.actor, "nobody");
  // One still to triage waits for triage, which runs; implementors do not matter yet.
  assert.equal(turnWith(paused, 1, ["demo:work:1"]).reason, "triage next; waiting for a free agent slot");
  assert.equal(turnWith(snap, 2, ["demo:work:1"]).reason, "ready; waiting for a free agent slot");
});

test("a parent waits in Blocked on its open children, named when the store has them, then is ready like any Item (#386)", () => {
  const children = [work(2, { parent: ref("work", 1) }), work(3, { parent: ref("work", 1), state: "done" }), work(4, { parent: ref("work", 1) })];
  const snap = snapshot({ works: [work(1, { openChildren: 2, children: 3 }), ...children] });
  const index = buildIndex(snap);
  assert.equal(situate(snap.works[0]!, index).lane, "blocked");
  assert.deepEqual([turnOf(snap, 1).actor, turnOf(snap, 1).reason], ["nobody", "waits for its 2 open children (#2, #4)"]);
  assert.equal(turnOf(snap, 2).unblocks, 1, "a child unblocks its parent");
  // A blocker and a child together; a child the store does not have counts by the host's number.
  const both = snapshot({ works: [work(1, { openChildren: 1, children: 1, blockedBy: [ref("work", 5)] }), work(5)] });
  assert.equal(turnOf(both, 1).reason, "blocked by #5; waits for its 1 open child");
  // All done: ready, nothing for a person to close.
  const done = snapshot({ works: [work(1, { openChildren: 0, children: 2 }), work(2, { parent: ref("work", 1), state: "done" }), work(3, { parent: ref("work", 1), state: "done" })] });
  assert.equal(situate(done.works[0]!, buildIndex(done)).lane, "todo");
  assert.deepEqual([turnOf(done, 1).actor, turnOf(done, 1).reason], ["agent", "ready; waiting for a free agent slot"]);
  // The store has all the children, and reads a close the parent's own count has not caught up with yet.
  const stale = snapshot({ works: [work(1, { openChildren: 1, children: 1 }), work(2, { parent: ref("work", 1), state: "done" })] });
  assert.equal(situate(stale.works[0]!, buildIndex(stale)).lane, "todo");
});

test("a decision is everyone's turn wherever the item is", () => {
  const snap = snapshot({ works: [work(1, { needsDecision: true }), work(2, { needsDecision: true, state: "done" })] });
  assert.deepEqual([turnOf(snap, 1).actor, turnOf(snap, 1).reason], ["anyone", "Answer the question: the item needs a decision"]);
  assert.equal(turnOf(snap, 2).actor, "nobody");
});

test("an open question in the item's record does not take the turn from a session working on it", () => {
  const snap = snapshot({ works: [work(1, { needsDecision: true })], sessions: [session("a", ref("work", 1), { startedAt: at(-14), model: "opus", lastAction: "writing tests" })] });
  const item = snap.works[0]!;
  const situation = situate(item, buildIndex(snap));
  assert.equal(situation.lane, "in-progress");
  assert.equal(turnOf(snap, 1).actor, "agent");
  assert.doesNotMatch(turnOf(snap, 1).reason, /Answer the question/);
});

test("sessions: running says what it does, stalled and limit say so", () => {
  const snap = snapshot({
    works: [work(1), work(2), work(3)],
    sessions: [
      session("a", ref("work", 1), { startedAt: at(-14), model: "opus", lastAction: "writing tests" }),
      session("b", ref("work", 2), { status: "stalled", startedAt: at(-40), lastEventAt: at(-12) }),
      session("c", ref("work", 3), { status: "limit", startedAt: at(-40) }),
    ],
    usage: { at: T0, windows: [{ kind: "five_hour", resetsAt: at(30) }] },
  });
  assert.deepEqual([turnOf(snap, 1).actor, turnOf(snap, 1).reason], ["agent", "implement session running for 14 min (opus): writing tests"]);
  assert.equal(turnOf(snap, 2).reason, "the implement session has stalled: no activity for 12 min");
  assert.deepEqual([turnOf(snap, 3).actor, turnOf(snap, 3).reason], ["nobody", "the implement session stopped at the usage limit and resumes on its own; the window resets in 30 min"]);
});

test("a held Item whose triage session runs says that a session runs, not that none does", () => {
  const holder = { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true } };
  const snap = snapshot({ works: [work(1, { holder }), work(2, { holder })], sessions: [session("t", ref("work", 1), { role: "triage", startedAt: at(-2) })] });
  assert.match(turnOf(snap, 1).reason, /^triage session running for 2 min/);
  assert.match(turnOf(snap, 2).reason, /^held by scopesoup on laptop-a; no session is running here$/);
});

test("between two steps the card of an Item this machine holds says the next step; another machine's claim says who holds it (#527)", () => {
  const holder = { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true } };
  const snap = snapshot({ works: [work(1, { holder })], changes: [change(11, [1])], jobs: [{ subject: ref("work", 1), stage: "review", step: "review", phase: { at: "review", run: { is: "waiting" } } }] });
  assert.equal(turnOf({ ...snap, claimant: "scopesoup@laptop-a" }, 1).reason, "waiting for a reviewer session");
  assert.equal(turnOf({ ...snap, claimant: "scopesoup@laptop-b" }, 1).reason, "held by scopesoup on laptop-a; no session is running here");
});

test("in progress without a session: a held item, an expired claim, marked by a person", () => {
  const holder = { actor: { id: "w", name: "worker-2", bot: true } };
  const snap = snapshot({
    works: [work(1, { state: "doing", holder }), work(2, { state: "doing", holder: { ...holder, until: at(-30) } }), work(3, { state: "doing" })],
  });
  assert.match(turnOf(snap, 1).reason, /^held by worker-2; no session/);
  assert.match(turnOf(snap, 2).reason, /claim ran out 30 min ago/);
  assert.match(turnOf(snap, 3).reason, /marked In progress; waiting for a free agent slot, ahead of To do/);
  // With an open blocker it says what blocks it.
  const blocked = snapshot({ works: [work(1), work(2, { state: "doing", blockedBy: [ref("work", 1)] })] });
  assert.match(turnOf(blocked, 2).reason, /^blocked by/);
});

test("review reasons: waiting for a reviewer, findings, failed checks, a new revision", () => {
  const snap = snapshot({
    works: [work(1), work(2), work(3), work(5)],
    changes: [
      change(10, [1]),
      change(20, [2], { verdicts: [verdict("review", "fail")] }),
      change(30, [3], { verdicts: [verdict("review", "pass"), verdict("ci", "fail")] }),
      change(50, [5], { verdicts: [verdict("review", "pass", { stale: true })] }),
    ],
  });
  assert.deepEqual([turnOf(snap, 1).actor, turnOf(snap, 1).reason], ["agent", "waiting for a reviewer session"]);
  assert.match(turnOf(snap, 2).reason, /review verdict is a fail/);
  assert.match(turnOf(snap, 3).reason, /checks failed/);
  assert.match(turnOf(snap, 5).reason, /new revision since the last review/);
});

test("a change not merged below level 3 waits for its implementor, and no reason names a switch hidden at the level", () => {
  const snap = snapshot({ works: [work(1)], changes: [change(10, [1])] });
  const paused = { review: "paused", implement: "paused", triage: "paused", mergeQueue: "paused" } as const;
  // Level 2, everything paused after a start-up (the sandbox's A-1): the implementors' switch, shown on In progress.
  const two = turnOf({ ...snap, ...paused, level: 2 }, 1);
  assert.deepEqual([two.actor, two.reason], ["agent", "its change is not merged; nobody reviews at level 2: its implementor merges it, but implementors are paused (Resume on In progress)"]);
  assert.equal(turnOf({ ...snap, level: 2 }, 1).reason, "its change is not merged; nobody reviews at level 2: its implementor merges it");
  assert.equal(turnOf({ ...snap, ...paused, level: 1 }, 1).reason, "its change is not merged, and at level 1 nothing is built or merged (raise the level to go on)");
  // From level 3 the review switch is shown, and named when paused.
  assert.equal(turnOf({ ...snap, ...paused, level: 3 }, 1).reason, "its review is next, but review is paused (Resume on In review)");
  for (const level of [0, 1, 2]) assert.doesNotMatch(turnOf({ ...snap, ...paused, level }, 1).reason, /review is paused|In review|queue/);
  // An approved change below level 4 is not in a queue: Scope Soup merges nothing itself there.
  const approved = snapshot({ works: [work(2)], changes: [change(20, [2], { verdicts: [verdict("review", "pass")] })] });
  assert.equal(turnOf({ ...approved, ...paused, paused: true, level: 3 }, 2).reason, "approved; at level 3 Scope Soup merges nothing itself: its implementor or a person merges it");
  assert.doesNotMatch(turnOf({ ...approved, ...paused, paused: true, level: 3 }, 2).reason, /queue/);
  // A step of its job that waits for a timer is still to come, also while pacing or usage, which come first, hold it (#542).
  const retry = { ...approved, level: 3, jobs: [{ subject: ref("work", 2), stage: "review" as const, step: "review" as const, phase: { at: "review" as const, run: { is: "waiting" as const, timer: { time: at(30), failures: 1, limit: false } } } }] };
  assert.equal(turnOf(retry, 2).reason, "the review step failed once; it tries again in 30 min");
  assert.match(turnOf({ ...retry, paced: { window: "five_hour" } } as Snapshot, 2).reason, /held back by usage pacing/);
  // At level 4 it is in the queue once its job is (#230).
  const queued = { ...approved, jobs: [{ subject: ref("work", 2), stage: "queue" as const, step: "review" as const, phase: { at: "queued" as const } }], parked: [{ subject: ref("work", 2), as: "queued" as const, reason: "Reviewed.", at: T0 }] };
  assert.equal(turnOf({ ...queued, ...paused, paused: true, level: 4 }, 2).reason, "approved, but the merge queue is paused (Resume on Merge queue)");
  assert.equal(turnOf({ ...queued, mergeQueue: "paused", level: 4 }, 2).reason, "approved, but the merge queue is paused (Resume on Merge queue)");
  // With the agents paused (after a start-up, say) the merge queue's own switch decides: started, it goes on.
  assert.equal(turnOf({ ...queued, ...paused, mergeQueue: "started", paused: true, level: 4 }, 2).reason, "approved; waiting in the queue (position 1 of 1)");
  assert.equal(turnOf({ ...queued, mergeQueue: "stopped", paused: true, level: 4 }, 2).reason, "approved, but the merge queue is stopped (Resume on Merge queue)");
});

test("an approved change whose hand-over to the paused merge queue is owed waits in Queued for the merge queue, not for a reviewer (#507)", () => {
  const subject = ref("work", 2);
  const owed = snapshot({
    works: [work(2)],
    changes: [change(20, [2], { verdicts: [verdict("review", "pass")] })],
    jobs: [{ subject, stage: "review", step: "review", phase: { at: "hand-over" } }],
  });
  const paused = { ...owed, mergeQueue: "paused" as const, level: 4 };
  assert.equal(laneOf(paused.works[0]!, buildIndex(paused)), "queued");
  assert.deepEqual([turnOf(paused, 2).actor, turnOf(paused, 2).reason], ["queue", "waits to be handed to the merge queue, which is paused (Resume on Merge queue)"]);
  assert.equal(turnOf({ ...paused, review: "paused", paused: true }, 2).reason, "waits to be handed to the merge queue, which is paused (Resume on Merge queue)");
  // The merge queue on, the hand-over waits for the tick (a free clone, its claim): it is not in the queue yet.
  assert.equal(turnOf({ ...owed, level: 4 }, 2).reason, "waits to be handed to the merge queue");
  // The remote cannot be read (#619): the card says so, and nobody is asked.
  const unread = turnOf({ ...owed, level: 4, jobs: [{ ...owed.jobs![0]!, remoteUnread: { since: at(-3), why: "origin could not be read" } }] }, 2);
  assert.deepEqual([unread.actor, unread.reason], ["nobody", "waits until the git remote can be read again, to look for its work there; it tries again by itself (origin could not be read)"]);
  // Below level 4 there is no merge queue: the hand-over is to a person, and the Item stays in review.
  assert.equal(laneOf(owed.works[0]!, buildIndex({ ...owed, level: 3 })), "in-review");
});

test("an owed hand-over below level 4 says it waits for the level or the implementors, not for a claim or a written description", () => {
  const holder = { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: at(60) };
  const item = work(2, { holder, body: "Old text." });
  const text = { from: itemTextHash(item), at: at(-1) };
  const owed = snapshot({
    works: [item],
    changes: [change(20, [2], { verdicts: [verdict("review", "pass")] })],
    jobs: [{ subject: ref("work", 2), stage: "review", step: "review", phase: { at: "hand-over" } }],
  });
  assert.deepEqual([turnOf({ ...owed, level: 1 }, 2).actor, turnOf({ ...owed, level: 1 }, 2).reason], ["nobody", "its change is not merged, and at level 1 nothing is built or merged (raise the level to go on)"]);
  for (const level of [2, 3]) assert.equal(turnOf({ ...owed, level, implement: "paused" }, 2).reason, "its change is not merged, and implementors are paused (Resume on In progress)");
  assert.equal(turnOf({ ...owed, works: [{ ...item, holder: undefined }], level: 3 }, 2).reason, "Scope Soup looks next whether its change is merged");
  const away = { ...owed, level: 1, jobs: [{ ...owed.jobs![0]!, elsewhere: { head: "1234567890", since: at(-9) } }] };
  assert.match(turnOf(away, 2).reason, /^its work \(revision 1234567\) is on another machine and not pushed yet/);
  // The step that follows it does wait for the text.
  const next = { ...owed, level: 3, jobs: [{ ...owed.jobs![0]!, phase: { at: "review" as const, run: { is: "waiting" as const, text } } }] };
  assert.match(turnOf(next, 2).reason, /^waits until the description written at a person's Accept is read back/);
});

test("a pull request Scope Soup will not review says who it waits for", () => {
  const person = { id: "ada", name: "ada" };
  const snap = snapshot({
    works: [work(1), work(2), work(3), work(4)],
    changes: [
      change(10, [1], { branch: "feature/x", author: person }),
      change(20, [2], { branch: "feature/y", author: person, labels: ["scopesoup:review"] }),
      change(30, [3], { branch: "scopesoup/3", author: person }),
      change(40, [4], { author: person }),
    ],
  });
  assert.deepEqual([turnOf(snap, 1).actor, turnOf(snap, 1).reason], ["nobody", "open pull request by ada; Scope Soup does not review it"]);
  // In Backlog too: a move to To do would start nothing, as the pull request covers the Item.
  const inBacklog = { ...snap, works: [work(1, { backlog: true })] };
  assert.equal(turnOf(inBacklog, 1).reason, "open pull request by ada; Scope Soup does not review it");
  assert.equal(turnOf(snap, 2).reason, "waiting for a reviewer session");
  // Scope Soup's own, with no job: no reviewer comes (#655).
  assert.deepEqual([turnOf(snap, 3).actor, turnOf(snap, 3).reason], ["nobody", "its pull request is open and no agent works on it; to start it again, move it to Backlog and back to To do"]);
  assert.equal(turnOf(snap, 4).reason, "waiting for a reviewer session");
  // A person started them again.
  const restarted = { hostRecord: { log: [{ at: at(-5), by: { who: "ada", agent: false }, kind: "edited", fields: { changed: ["work"], restart: "todo", after: 0 } }], rewriteRounds: 0, rewriteQuestions: [] } };
  const again = { ...snap, level: 3, works: [work(1, restarted), work(3, restarted)] };
  assert.equal(turnOf(again, 1).reason, "open pull request by ada; Scope Soup does not review it, and starts the Item again once it is closed");
  // One that states its size needs no triage.
  assert.match(turnOf({ ...again, works: [work(3, { ...restarted, labels: ["size:small"] })] }, 3).reason, /^a person started it again: its implement step is next/);
  // In Backlog closing it starts nothing.
  assert.equal(turnOf({ ...again, works: [work(1, { ...restarted, backlog: true })] }, 1).reason, "open pull request by ada; Scope Soup does not review it");
  assert.deepEqual([turnOf(again, 3).actor, turnOf(again, 3).reason], ["agent", "a person started it again: triage next; waiting for a free agent slot"]);
  assert.equal(turnOf({ ...again, triage: "paused" }, 3).reason, "a person started it again: triage next, but triage is paused (Resume on To do)");
  assert.match(turnOf({ ...again, level: 0 }, 3).reason, /^a person started it again: triage next.*level 0/);
  // A person's pull request beside Scope Soup's own holds the Item.
  const both = change(50, [3], { branch: "ada/other", author: person });
  assert.match(turnOf({ ...again, changes: [...snap.changes, both] }, 3).reason, /^open pull request by ada; .*, and starts the Item again once it is closed$/);
});

test("an approved change its implementor still works on, or that is reviewed again, is not in the queue; the next one is first in line (#530)", () => {
  const approved = { verdicts: [verdict("review", "pass")] };
  const running = { is: "running" as const, session: "s1" };
  const base = snapshot({ works: [work(1, { state: "doing" }), work(2, { state: "doing" })], changes: [change(10, [1], { ...approved, updatedAt: at(-9) }), change(20, [2], { ...approved, updatedAt: at(-5) })] });
  const queued = { subject: ref("work", 2), stage: "queue" as const, step: "review" as const, phase: { at: "queued" as const } };
  const listed = (phase: NonNullable<typeof base.jobs>[number]["phase"]) => {
    const snap = { ...base, level: 4, mergeQueue: "started" as const, jobs: [{ subject: ref("work", 1), stage: phase.at === "queued" ? "queue" as const : "review" as const, step: "implement" as const, phase }, queued] };
    return [waitingQueue(buildIndex(snap)).map((each) => each.ref.id), turnOf(snap, 2).reason];
  };
  const alone = [["20"], "approved; waiting in the queue (position 1 of 1)"];
  assert.deepEqual(listed({ at: "implement", why: "again", run: running }), alone);
  assert.deepEqual(listed({ at: "implement", why: "again", run: { is: "waiting" } }), alone);
  assert.deepEqual(listed({ at: "review", run: running }), alone);
  // Owed to the queue, it is next in line; given to it, it is in it.
  assert.deepEqual(listed({ at: "hand-over" })[0], ["10", "20"]);
  assert.deepEqual(listed({ at: "queued" }), [["10", "20"], "approved; waiting in the queue (position 2 of 2)"]);
  // Closed by a person while the queue has it: its card is in Done until the next tick drops the job.
  const closed = { ...base, level: 4, works: [work(1, { state: "done", hostState: "closed" }), base.works[1]!], jobs: [{ ...queued, subject: ref("work", 1) }, queued] };
  assert.deepEqual(waitingQueue(buildIndex(closed)).map((each) => each.ref.id), ["20"]);
  // Another machine's work, with no job here: its card is not in the queue's lane, and it is not in the list either.
  assert.deepEqual(waitingQueue(buildIndex({ ...base, level: 4, jobs: [queued] })).map((each) => each.ref.id), ["20"]);
});

test("queue reasons: position, paused, forming, cannot merge", () => {
  const approved = { verdicts: [verdict("review", "pass")] };
  const snap = snapshot({
    works: [work(1), work(2), work(3), work(4)],
    changes: [
      change(10, [1], { ...approved, updatedAt: at(-5) }),
      change(20, [2], { ...approved, updatedAt: at(-9) }),
      change(30, [3], approved),
      change(40, [4], { ...approved, mergeable: false, blockers: ["conflicts with main"] }),
    ],
    batches: [batch(7, [queued(3, "waiting")], { status: "forming" })],
  });
  assert.deepEqual(waitingQueue(buildIndex(snap)).map((each) => each.ref.id), ["20", "10", "40"]);
  assert.deepEqual([turnOf(snap, 1).actor, turnOf(snap, 1).reason], ["queue", "approved; waiting in the queue (position 2 of 3)"]);
  assert.equal(turnOf(snap, 3).reason, "in batch 7, which is being prepared for its check");
  assert.deepEqual([turnOf(snap, 4).actor, turnOf(snap, 4).reason], ["agent", "approved, but it cannot merge: conflicts with main; the branch needs a rebase on main"]);
  assert.equal(turnOf({ ...snap, paused: true }, 1).reason, "approved, but the queue is paused");
});

test("checking: the runner's turn with progress, waiting for a runner, a bisect and its suspect, a culprit", () => {
  const approved = { verdicts: [verdict("review", "pass")] };
  const running = run("r1", { status: "running", startedAt: at(-4) });
  const queuedRun = run("r2", { status: "queued", createdAt: at(-3) });
  const snap = snapshot({
    works: [1, 2, 3, 4, 5].map((id) => work(id)),
    changes: [1, 2, 3, 4, 5].map((id) => change(id * 10, [id], approved)),
    runs: [running, queuedRun, passed("h", 8, at(-60))],
    batches: [
      batch(6, [queued(1)], { runs: [running.ref] }),
      batch(7, [queued(2)], { runs: [queuedRun.ref] }),
      batch(5, [queued(3), queued(4)], { status: "bisecting", suspect: ref("work", 4) }),
      batch(4, [queued(5, "culprit", 50)], { status: "failed", finishedAt: at(-20) }),
    ],
    runners: [{ id: "r", name: "laptop", online: false, busy: false, labels: [] }],
  });
  assert.deepEqual([turnOf(snap, 1).actor, turnOf(snap, 1).reason], ["runner", "in batch 6, checking: 4 min of ~8 min"]);
  assert.equal(turnOf(snap, 2).reason, "in batch 7, waiting for a runner: none is online");
  assert.equal(turnOf({ ...snap, runners: [] }, 2).reason, "in batch 7, waiting for a runner (3 min)");
  assert.deepEqual([turnOf(snap, 3).actor, turnOf(snap, 3).reason], ["queue", "batch 5 failed; a bisect is finding which change broke it"]);
  assert.match(turnOf(snap, 4).reason, /this change is the suspect/);
  assert.deepEqual([turnOf(snap, 5).actor, turnOf(snap, 5).reason], ["agent", "it broke batch 4 and was taken out; waiting for an implementor session"]);
});

test("the your-turn list: everyone's turns only, most unblocking first, then oldest", () => {
  const snap = snapshot({
    works: [
      work(1, { needsDecision: true, updatedAt: at(-10) }),
      work(2, { needsDecision: true, updatedAt: at(-90) }),
      work(3, { needsDecision: true, updatedAt: at(-50) }),
      work(4, { blockedBy: [ref("work", 3)] }),
      work(5, { blockedBy: [ref("work", 4)] }),
      work(6),
    ],
  });
  const list = yourTurn(assessAll(buildIndex(snap), now));
  assert.deepEqual(list.map((each) => [each.turn.subject.id, each.turn.unblocks]), [["3", 2], ["2", 0], ["1", 0]]);
});

test("every kind of parked Item for people starts with what to do, and nothing a person cannot act on is in Your turn", () => {
  const base = { subject: ref("work", 1), reason: "Because.", at: T0 };
  const deciding = (ask: ParkedAsk): Parked => ({ ...base, as: "needs-decision", ask });
  const handedOver: Parked = { ...base, as: "handed-over" };
  const [notReady, escalated] = (["not-ready", "escalated"] as const).map((as): Parked => ({ ...base, as, ask: { is: "text" } })) as [Parked, Parked];
  const reasonOf = (r: Parked, changes: Change[] = []) => turnOf(snapshot({ works: [work(1)], changes, parked: [r] }), 1).reason;
  const option = { label: "A", description: "a" };
  const decision = { question: "Which?", options: [option], recommendation: "A" };
  assert.match(reasonOf(deciding({ is: "question", decision })), /^Pick an option: Which\?/);
  // An implementor holding the Item for a quick answer (#338): how long its session still waits for one.
  const holdUntil = new Date(Date.parse(T0) + 42 * 60_000).toISOString();
  assert.equal(reasonOf(deciding({ is: "question", decision, holdUntil })), "Pick an option: Which? (its session waits 42 min more for a quick answer, then sums up and stops)");
  assert.match(reasonOf(deciding({ is: "question", decision, holdUntil: T0 })), /^Pick an option: Which\? \(its session's wait for a quick answer is over/);
  // Several open questions: how many are still open, and the first of those.
  const questions = [{ ...decision, question: "First?", answer: "a" }, { ...decision, question: "Second?" }, { ...decision, question: "Third?" }];
  assert.match(reasonOf(deciding({ is: "questions", list: questions })), /^Answer 2 of 3 questions: Second\?/);
  assert.match(reasonOf(deciding({ is: "question", decision: { ...decision, options: [] } })), /^Answer the question: Which\?/);
  const proposal: Restructuring = { id: "5eed0001", reason: "Too large.", ops: [{ op: "create", item: "new-1", title: "One", description: "", verification: "" }] };
  assert.match(reasonOf(deciding({ is: "restructuring", proposal })), /^Accept, edit or reject the proposed restructuring: Too large./);
  assert.match(reasonOf(handedOver), /^Merge branch scopesoup\/1: /);
  assert.match(reasonOf(handedOver, [change(77, [1])]), /^Merge pull request 77: /);
  assert.match(reasonOf(notReady), /^Answer or edit the item/);
  assert.match(reasonOf(escalated), /^Look at it and decide/);

  // The your-turn list says only what waits and how many, not the text of the question.
  const waitsOf = (r: Parked, changes: Change[] = []) => turnOf(snapshot({ works: [work(1)], changes, parked: [r] }), 1).waits;
  assert.equal(waitsOf(deciding({ is: "questions", list: questions })), "2 questions");
  assert.equal(waitsOf(deciding({ is: "question", decision })), "1 question");
  assert.equal(waitsOf(deciding({ is: "restructuring", proposal })), "a restructuring to accept");
  assert.deepEqual([waitsOf(handedOver), waitsOf(notReady), waitsOf(escalated)], ["to merge", "not ready", "escalated"]);

  const mixed = snapshot({ works: [work(1), work(2, { needsDecision: true }), work(3)], parked: [escalated] });
  const listed = yourTurn(assessAll(buildIndex(mixed), now));
  assert.deepEqual(listed.map((each) => each.turn.subject.id).sort(), ["1", "2"]);
  for (const each of listed) assert.match(each.turn.reason, /^[A-Z]/);
});


// --- each person's own turn, and no stall timer for people ---

const alice = { id: "alice@laptop-a", name: "alice on laptop-a" };
const bob = { id: "bob@laptop-b", name: "bob on laptop-b" };
const far = "2036-03-02T10:00:00.000Z";

test("a person's hold is their turn and has no stall timer: a passed until or a quiet week never makes it stuck or free", () => {
  const snap = snapshot({
    works: [
      work(1, { holder: { actor: alice, until: far }, log: [{ at: at(-10), by: { who: "alice", machine: "laptop-a", agent: false }, kind: "claimed", fields: { until: far } }] }),
      work(2, { state: "doing", holder: { actor: bob, until: at(-60 * 24 * 7) }, updatedAt: at(-60 * 24 * 7) }),
    ],
  });
  const one = turnOf(snap, 1);
  assert.deepEqual([one.actor, one.person?.id], ["person", "alice@laptop-a"]);
  assert.equal(one.reason, "held by alice on laptop-a; Scope Soup leaves it alone until they hand it back or release it");
  assert.equal(one.since, at(-10));
  const two = turnOf(snap, 2);
  assert.equal(two.actor, "person");
  assert.doesNotMatch(two.reason, /ran out|stalled|stuck/);
  assert.match(two.reason, /Quiet: nothing written for 7 d$/);
  const tones = assessAll(buildIndex(snap), now).map((each) => each.tone);
  assert.deepEqual(tones, ["yours", "yours"]);
});

test("an Item parked after a person handed it back is that person's turn; other parked Items are everyone's", () => {
  const handback = { at: at(-30), by: { who: "alice", machine: "laptop-a", agent: false }, kind: "revision", fields: { sha: "a".repeat(40), branch: "scopesoup/3", handback: true } };
  const parked: Parked[] = [
    { subject: ref("work", 3), as: "handed-over", reason: "Level 2: merge it.", at: at(-5) },
    { subject: ref("work", 4), as: "needs-decision", reason: "Which parser?", at: at(-4), ask: { is: "text" } },
    { subject: ref("work", 5), as: "escalated", reason: "The fix did not converge.", at: at(-3), ask: { is: "text" } },
    { subject: ref("work", 6), as: "escalated", reason: "Gave up.", at: at(-2), ask: { is: "text" } },
  ];
  const later = { ...handback, at: at(-20), by: { who: "scopesoup", machine: "laptop-a", agent: true }, fields: { sha: "b".repeat(40), branch: "scopesoup/6" } };
  const snap = snapshot({
    works: [work(3, { log: [handback] }), work(4), work(5), work(6, { log: [handback, later] })],
    changes: [change(50, [5], { labels: ["scopesoup:review"], branch: "pr-branch", author: { id: "bob", name: "bob" } })],
    parked,
  });
  assert.deepEqual([turnOf(snap, 3).actor, turnOf(snap, 3).person?.id], ["person", "alice@laptop-a"]);
  assert.equal(turnOf(snap, 4).actor, "anyone");
  assert.deepEqual([turnOf(snap, 5).actor, turnOf(snap, 5).person?.id], ["person", "bob"]);
  // Scope Soup's own later revision supersedes the hand-back: the Item is everyone's again.
  assert.equal(turnOf(snap, 6).actor, "anyone");
});

test("Your turn per person: everyone's turns and their own, not another person's; a board with no person shows all", () => {
  const snap = snapshot({
    works: [work(1, { holder: { actor: alice, until: far } }), work(2, { holder: { actor: bob, until: far } }), work(3, { needsDecision: true })],
  });
  const all = assessAll(buildIndex(snap), now);
  const ids = (self?: { person?: string; machine?: string }) => yourTurn(all, self).map((each) => each.situation.item.ref.id).sort();
  assert.deepEqual(ids({ person: "alice", machine: "laptop-a" }), ["1", "3"]);
  assert.deepEqual(ids({ person: "bob", machine: "laptop-b" }), ["2", "3"]);
  // A person is not tied to a machine: Alice's hold from laptop-a is hers on the board of laptop-c too.
  assert.deepEqual(ids({ person: "alice", machine: "laptop-c" }), ["1", "3"]);
  assert.deepEqual(ids({ person: "carol" }), ["3"]);
  assert.deepEqual(ids(undefined), ["1", "2", "3"]);
  assert.deepEqual(ids({ machine: "laptop-a" }), ["1", "2", "3"]);
});

test("a question is in every person's Your turn until someone answers it, even on an item a person holds or handed back", () => {
  const handback = { at: at(-30), by: { who: "alice", machine: "laptop-a", agent: false }, kind: "revision", fields: { sha: "a".repeat(40), branch: "scopesoup/2", handback: true } };
  const asked = (id: number): Parked => ({ subject: ref("work", id), as: "needs-decision", reason: "Which parser?", at: at(-4), ask: { is: "text" } });
  const waiting = snapshot({ works: [work(1), work(2, { log: [handback] }), work(3, { holder: { actor: bob, until: far } })], parked: [asked(1), asked(2)] });
  const all = assessAll(buildIndex(waiting), now);
  const ids = (person?: string) => yourTurn(all, person ? { person } : undefined).map((each) => each.situation.item.ref.id).sort();
  assert.deepEqual([turnOf(waiting, 1).actor, turnOf(waiting, 2).actor], ["anyone", "anyone"]);
  for (const person of ["alice", "bob", "carol"]) assert.deepEqual(ids(person).filter((id) => id !== "3"), ["1", "2"], person);
  assert.deepEqual(ids("bob"), ["1", "2", "3"]);
  // Answered: the Item is no longer parked, and the question leaves every list at once.
  const answered = snapshot({ works: [work(1), work(2, { log: [handback] }), work(3, { holder: { actor: bob, until: far } })] });
  const after = assessAll(buildIndex(answered), now);
  for (const person of ["alice", "bob", "carol"]) assert.deepEqual(yourTurn(after, { person }).map((each) => each.situation.item.ref.id).filter((id) => id !== "3"), [], person);
});

test("below level 2 a triaged Item is only \"ready\", never waiting for a slot", () => {
  const snap = snapshot({ works: [work(1)], jobs: [implementNext(1)] });
  for (const level of [0, 1]) assert.equal(turnOf({ ...snap, level }, 1).reason, "ready");
  assert.equal(turnOf({ ...snap, level: 2 }, 1).reason, "ready; waiting for a free agent slot");
});

test("a triaged Item whose paths overlap an Item in progress waits for it, and says so instead of waiting for a slot", () => {
  const snap = { ...snapshot({ works: [work(1), work(2)] }), sameFiles: [{ subject: ref("work", 2), waitsFor: [ref("work", 1)] }] };
  const turn = turnOf(snap, 2);
  assert.deepEqual([turn.actor, turn.reason], ["nobody", "waits for #1, which changes the same files"]);
  assert.equal(turnOf(snap, 1).reason, "ready; waiting for a free agent slot");
});

test("a same-files wait shows on the card over Scope Soup's own leftover hold, not over a person's", () => {
  const sameFiles = [{ subject: ref("work", 1), waitsFor: [ref("work", 2)], mayConflict: [] }];
  const bot = { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true } };
  const alice = { actor: { id: "alice", name: "Alice" } };
  const held = (holder: typeof bot | typeof alice) => turnOf(snapshot({ works: [work(1, { holder }), work(2, { state: "doing" })], sameFiles }), 1).reason;
  assert.match(held(bot), /^waits for /);
  assert.match(held(alice), /^held by Alice/);
});

test("a close that waits for the remote says so, and asks nobody (#424)", () => {
  const subject = ref("work", 1);
  const waiting = turnOf(snapshot({ works: [work(1)], jobs: [{ subject, stage: "review", step: "review", closeWaits: "origin could not be read", phase: { at: "review", run: { is: "waiting" } } }] }), 1);
  assert.equal(waiting.actor, "nobody");
  assert.match(waiting.reason, /nothing is left to do, and it is closed as done once the remote can be read.*origin could not be read/);
});

test("with a job, the lane and the reason follow what the Item waits for (#211, #230)", () => {
  const laneOf = (s: Snapshot, id: number) => situate(s.works.find((each) => each.ref.id === String(id))!, buildIndex(s)).lane;
  const subject = ref("work", 1);
  // A review runs before the store has read the change: In review.
  const reviewing = snapshot({ works: [work(1)], sessions: [session(1, subject, { role: "review" })], jobs: [{ subject, stage: "implement", step: "review", phase: { at: "review", run: { is: "waiting" } } }] });
  assert.equal(laneOf(reviewing, 1), "in-review");
  // A question at implement, with a commit and no change read yet: In progress, never Queued.
  const asked = snapshot({ works: [work(1)], parked: [{ subject, as: "needs-decision", reason: "Which?", at: T0, ask: { is: "text" } }], jobs: [{ subject, stage: "implement", step: "implement", phase: { at: "asked", from: "implement", ask: { is: "question" }, posting: false } }] });
  assert.equal(laneOf(asked, 1), "in-progress");
  // Before any change: To do.
  assert.equal(laneOf({ ...asked, jobs: [{ subject, stage: "start", step: "triage", phase: { at: "asked", from: "triage", ask: { is: "question" }, posting: false } }] }, 1), "todo");
  // The two timed waits say so, the written text first.
  const timed = (run: Omit<Extract<Run, { is: "waiting" }>, "is">) => turnOf(snapshot({ works: [work(1)], jobs: [{ subject, stage: "start", step: "implement", phase: { at: "implement", run: { is: "waiting", ...run }, why: "first" } }] }), 1).reason;
  const timer = (time: string, failures = 0) => ({ timer: { time, failures, limit: false } });
  assert.equal(timed(timer(at(3), 2)), "the implement step failed 2 times; it tries again in 3 min");
  assert.equal(timed(timer(at(1))), "its implement step starts in 1 min");
  assert.match(timed({ text: { from: itemTextHash(work(1)), at: at(-10) }, ...timer(at(1)) }), /read back from demo \(at most 20 min more\)/);
  // Past their moment they say nothing; nor does a text read back already.
  assert.equal(timed(timer(at(-1))), "ready; waiting for a free agent slot");
  assert.equal(timed({ text: { from: "another text", at: at(-10) } }), "ready; waiting for a free agent slot");
  // A step a person picked runs whatever the switches below the level that shows its switch (#156): its timer is said, not
  // that agents are paused (#268). At the level that shows the switch, the switch holds it.
  const picked = (level: number) => turnOf({ ...snapshot({ works: [work(1)], jobs: [{ subject, stage: "start", step: "implement", picked: true, phase: { at: "implement", run: { is: "waiting", ...timer(at(1)) }, why: "first" } }] }), paused: true, implement: "paused", level }, 1).reason;
  assert.equal(picked(1), "its implement step starts in 1 min");
  assert.equal(picked(2), "ready, but agents are paused (press Resume all)");
  // Stop holds the pick too, as the tick does (#482).
  const stopped = turnOf({ ...snapshot({ works: [work(1)], jobs: [{ subject, stage: "start", step: "implement", picked: true, phase: { at: "implement", run: { is: "waiting", ...timer(at(1)) }, why: "first" } }] }), paused: true, agents: "stopped", triage: "stopped", implement: "stopped", review: "stopped", mergeQueue: "stopped", level: 1 }, 1).reason;
  assert.equal(stopped, "ready, but agents are paused (press Resume all)");
  // An answer wrote the description; until it is read back the store reads the Item as before, its open question too: the card says
  // it waits for the text, not that the question needs an answer (#268). Read back, an open question takes the turn again.
  const answered = work(1, { needsDecision: true });
  const written = (from: string) => turnOf(snapshot({ works: [answered], jobs: [{ subject, stage: "start", step: "implement", phase: { at: "implement", run: { is: "waiting", text: { from, at: at(-1) } }, why: "first" } }] }), 1).reason;
  assert.match(written(itemTextHash(answered)), /read back from demo/);
  assert.equal(written("another text"), "Answer the question: the item needs a decision");
  // The store still reads the question of park 2, which the job settled (it rejected a rewrite, say): it asks nothing now (#268). The
  // question of a park the job waits on, or one with no park, still does.
  const q = (set?: string) => work(1, { needsDecision: true, openQuestions: [{ at: at(-5), by: { who: "scopesoup", agent: true }, question: "Accept the rewrite?", options: [], ...(set ? { set } : {}) }] });
  const going = (item: ReturnType<typeof q>, parks: number) => turnOf(snapshot({ works: [item], jobs: [{ subject, stage: "start", step: "implement", parks, phase: { at: "implement", run: { is: "waiting" }, why: "first" } }] }), 1).reason;
  assert.equal(going(q(`2@${at(-5)}`), 2), "ready; waiting for a free agent slot");
  assert.equal(going(q(`3@${at(-5)}`), 2), "Answer the question: the item needs a decision");
  assert.equal(going(q(), 2), "Answer the question: the item needs a decision");
  // Put in Backlog with its change still open and no job: whichever lane the change keeps it in, no tick goes on with it.
  for (const opened of [change(1, [1]), { ...change(1, [1]), ref: subject }]) {
    assert.deepEqual([turnOf(snapshot({ works: [work(1, { backlog: true })], changes: [opened] }), 1)].map((turn) => [turn.actor, turn.reason]), [["nobody", "in Backlog: waits for a person to move it to To do"]]);
  }
  // In Backlog, a person's one-off triage that waits for the text their Accept wrote says so too (#268).
  const inBacklog = work(1, { backlog: true });
  const backlogTriage = turnOf(snapshot({ works: [inBacklog], jobs: [{ subject, stage: "start", step: "triage", phase: { at: "triage", run: { is: "waiting", text: { from: itemTextHash(inBacklog), at: at(-1) } }, why: "first" } }] }), 1).reason;
  assert.match(backlogTriage, /read back from demo/);
});

// A person's Triage pick runs on a blocked Item (#156), also while it waits for its retry after a session that hit a limit: the
// card is in To do with the retry's words, not in Blocked (the long simulator's seed 2, A1).
test("a picked triage that waits for its retry is not held in Blocked by the Item's blockers", () => {
  const blocked = work(2, { blockedBy: [ref("work", 1)] });
  const triage = (picked: boolean) => snapshot({ works: [work(1), blocked], jobs: [{ subject: ref("work", 2), stage: "start", step: "triage", ...(picked ? { picked: true as const } : {}), phase: { at: "triage", run: { is: "waiting", timer: { time: at(1), failures: 0, limit: false } }, why: "first" } }] });
  const index = buildIndex(triage(true));
  assert.equal(laneOf(index.snapshot.works[1]!, index), "todo");
  assert.equal(turnOf(triage(true), 2).reason, "its triage step starts in 1 min");
  const held = buildIndex(triage(false));
  assert.equal(laneOf(held.snapshot.works[1]!, held), "blocked");
  assert.equal(turnOf(triage(false), 2).reason, "blocked by #1");
});

test("usage pacing that holds every start back is said on the card of an Item that waits for a session, with when it goes on", () => {
  const snap = snapshot({ works: [work(1)] });
  const held = (paced: Snapshot["paced"]) => ({ ...snap, paced });
  const resumeAt = at(150);
  assert.equal(turnOf(held({ window: "seven_day", resumeAt }), 1).reason, "ready; held back by usage pacing (weekly window); goes on in 2 h 30 min");
  // Sessions running: no time told.
  assert.equal(turnOf(held({ window: "five_hour" }), 1).reason, "ready; held back by usage pacing (5-hour window)");
  // The time has passed: the next tick starts it, so the card says what it said before.
  assert.equal(turnOf(held({ window: "seven_day", resumeAt: at(-1) }), 1).reason, "ready; waiting for a free agent slot");
  // A free slot missing (nothing held): as before.
  assert.equal(turnOf(snap, 1).reason, "ready; waiting for a free agent slot");
  // A switch that is off still says its own words, not pacing's.
  assert.equal(turnOf({ ...held({ window: "seven_day", resumeAt }), paused: true }, 1).reason, "ready, but agents are paused (press Resume all)");
});

test("a change in the queue held by Scope Soup's own claim says what it waits for, not that no session runs", () => {
  const holder = { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: at(60) };
  const approved = { verdicts: [verdict("review", "pass")] };
  const job = (phase: "queued" | "merged") => [{ subject: ref("work", 1), stage: "queue" as const, step: "review" as const, phase: phase === "queued" ? { at: "queued" as const } : { at: "merged" as const, sha: "m", closeOwed: false } }];
  const waiting = snapshot({ works: [work(1, { holder, state: "doing" })], changes: [change(10, [1], approved)], jobs: job("queued"), level: 4 });
  assert.equal(turnOf(waiting, 1).reason, "approved; waiting in the queue (position 1 of 1)");
  const testing = snapshot({ ...waiting, batches: [batch(7, [queued(1)], { startedAt: at(-1) })], runs: [run("r1", { status: "running", startedAt: at(-4) }), passed("h", 8, at(-60))] });
  // The queue names the Item, also when it has a change: it is checking, and says so.
  assert.equal(situate(testing.works[0]!, buildIndex(testing)).lane, "checking");
  assert.match(turnOf(testing, 1).reason, /^in batch 7, checking: /);
  // On GitHub the work may have no pull request: the queue's member is the work itself.
  const bare = snapshot({ ...waiting, changes: [] });
  assert.equal(turnOf(bare, 1).reason, "approved; waiting in the queue");
  const bareTesting = snapshot({ ...bare, batches: [batch(7, [queued(1)], { startedAt: at(-1) })] });
  const index = buildIndex(bareTesting);
  assert.equal(situate(bareTesting.works[0]!, index).lane, "checking");
  assert.match(turnOf(bareTesting, 1).reason, /^in batch 7, checking: /);
});
