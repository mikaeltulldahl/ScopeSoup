// Random runs of the multiplayer profile (src/sim/multi.ts): two or three machines on one meta remote, each with its own store,
// server, tick and clock, with the single-machine rules checked per machine and the rules across machines (multiRules.ts) after
// every step and at the end. A rule that fails is a bug, unless it is known: on the single-machine list (known.ts) for a rule of
// rules.ts, or on the multiplayer list (knownMulti.ts), which may only shrink.
//
// Seeds 1 to 3 with 60 random steps by default. With SCOPESOUP_LONG=1 (`pnpm test:long`): seeds 1 to 40 with 400 steps, where triages
// age and days pass on the shared clock (#264), and then seeds 1 to 60 with 150 steps and the default settings, which reach cases the
// long settings miss (#282); seeds 61 to 240 with 150 steps are played by multiWide.property.test.ts, 241 to 360 by
// multiWider.property.test.ts and 361 to 480 by multiWidest.property.test.ts, in parallel with this file
// (#284, #290). The same seeds each time. SCOPESOUP_SIM_SEED=17 plays that seed alone (with the long settings under SCOPESOUP_LONG=1),
// SCOPESOUP_SIM_STEPS=150 with that many steps; SCOPESOUP_SIM_TRACE=1 prints every step.

import assert from "node:assert/strict";
import { it } from "node:test";
import { multiOptionsFor, playMulti } from "./multi.ts";
import type { MultiAction } from "./multi.ts";
import type { MultiRun } from "./multiRuns.ts";
import { checkMultiRuns, holds150, seedsFrom } from "./multiRuns.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";
const STEPS = process.env.SCOPESOUP_SIM_STEPS ? Number(process.env.SCOPESOUP_SIM_STEPS) : undefined;
/** The runs to play: each a seed, whether with the long settings, and its steps. */
const RUNS: MultiRun[] = ONE !== undefined ? [{ seed: ONE, long: LONG, steps: STEPS ?? (LONG ? 400 : 60) }]
  : LONG ? [...seedsFrom(1, 40).map((seed) => ({ seed, long: true, steps: 400 })), ...seedsFrom(1, 60).map((seed) => ({ seed, long: false, steps: 150 }))]
  : seedsFrom(1, 3).map((seed) => ({ seed, long: false, steps: 60 }));

it("multiplayer runs converge and keep the rules across machines, apart from the known failures", async (t) => {
  const { seen, steps } = await checkMultiRuns(RUNS, { trace: TRACE, one: ONE !== undefined });
  t.diagnostic(`${RUNS.length} runs, ${steps} steps, ${[...seen].sort().map(([what, n]) => `${what} ${n}`).join(", ")}`);
  // The runs reach what the rules are about.
  if (ONE === undefined) {
    for (const what of ["fetch", "race", "offline", "restart", "answered"]) assert.ok((seen.get(what) ?? 0) > 0, `no ${what} in the runs`);
    if (LONG) assert.ok((seen.get("pick-requested") ?? 0) > 0, "no pick was requested of another machine");
    // Holds for a quick answer (#5): one that ran out and wrapped up; in the long run also a wrap-up that could not be had, and a restart
    // while one held.
    for (const what of ["hold-timeout", ...(LONG ? ["wrap-up-fallback", "restart-mid-hold", "push-failed", "push-refused", "push-shown", "answer-in-hold", "answer-in-wrap-up", "drop-in-hold", "branch-delete", "branch-keep"] : [])]) assert.ok((seen.get(what) ?? 0) > 0, `no ${what} in the runs`);
  }
});

// A To do move on one machine, then another machine reads the Item's log again (its claim on it let go) and rebuilds the job: it starts
// from To do, not at the step the last session named (#277). With 150 steps, seed 26 reached it on 900b939 and seed 35 reaches it now
// (M11 fails there when recovery ignores the restart line); the runs play differently as the code changes, so both are kept.
it("seeds 26 and 35: a To do move, then another machine rebuilding the job from the log, starts from To do (#277)", async () => {
  for (const seed of [26, 35]) {
    const result = await playMulti(seed, { ...multiOptionsFor(seed, false, 150) });
    const m11 = result.failures.filter((failure) => failure.rule === "M11");
    assert.deepEqual(m11.map((failure) => failure.message), [], result.reports.get("M11"));
  }
});

// A board whose own job on an Item is stale (its claim ran out and another machine took the Item) applied a person's move to that job,
// and the machine doing the work never got it (#281). With 150 steps M12 failed on seeds 27 and 52 (a To do move and an Abandoned).
it("seeds 27 and 52: a move on an Item another machine's agent holds goes to that machine, even with a stale job here (#281)", async () => {
  await holds150([27, 52], ["M12", "A3"]);
});

// This machine's claim ran out, another machine took the Item, asked a person and let it go; the renewal here won the claim back and
// went on with the out-of-date job beside the question (#282). With 150 steps A1 failed on seed 11.
it("seed 11: a renewal that wins back a claim another machine used meanwhile drops the out-of-date job (#282)", async () => {
  await holds150([11], ["A1"]);
});

// A machine that took the Item over started its next session in the worktree it held, without the work the machine whose claim had run
// out pushed meanwhile (#282). With 150 steps M10 failed on seeds 13 and 31.
it("seeds 13 and 31: a session started in a worktree held from before has the work another machine pushed meanwhile (#282)", async () => {
  await holds150([13, 31], ["M10"]);
});

// A job a person put back in To do whose push the remote refused was dropped as out of date by its own restart line, its work never
// pushed, and another machine started the Item without it (#291). With 150 steps M10 failed on seed 240.
it("seed 240: a To do drop whose push fails keeps the job until the work is pushed (#291)", async () => {
  await holds150([240], ["M10"]);
});

// Scope Soup's own blockers were kept in each machine's store: one machine kept an Item blocked while another, whose triage found no
// blocker, went on with it (#298). With 150 steps M14 failed on seed 6 before the blockers went into the Item's log.
it("seed 6: every machine reads the same blockers, from the Item's log (#298)", async () => {
  await holds150([6], ["M14"]);
});

// The same-files wait counts the Items another machine's agent holds (#296). The checker took an implement step retried after a failed
// attempt for a first one, which waits for the same files; the product does not. With 150 steps A1 failed on seed 14 (and wide seed 356).
it("seed 14: an implement step retried after a failed attempt waits for no same files, here or elsewhere (#296)", async () => {
  await holds150([14], ["A1"]);
});

// A job rebuilt from the log took the newest open question's line by its time alone: a not-ready park answered in the same second as a
// park of two questions was read for it, so one question waited here while two were open (#296). A3 failed on seed 11 (long settings).
it("seed 11 (long settings): a job rebuilt from the log waits on the park its open questions belong to (#296)", async () => {
  const result = await playMulti(11, { ...multiOptionsFor(11, true, 400) });
  const failed = result.failures.filter((failure) => failure.rule === "A3");
  assert.deepEqual(failed.map((failure) => failure.message), [], result.reports.get("A3"));
});

// A machine's work was only there, its store was lost, and another machine took the Item before its first tick: the work stayed there, and
// nothing said so (#672). The random runs of several machines lose no store, so the steps are kept.
it("a store lost after another machine took the Item: the work found only here is owed (#672)", async () => {
  const steps: MultiAction[] = [
    {"m":1,"kind":"act","a":{"kind":"tick"}},
    {"m":1,"kind":"act","a":{"kind":"end","item":"A-1","v":740436}},
    {"m":1,"kind":"act","a":{"kind":"tick"}},
    {"m":1,"kind":"act","a":{"kind":"end","item":"A-2","v":286165}},
    {"m":1,"kind":"act","a":{"kind":"tick"}},
    {"m":1,"kind":"act","a":{"kind":"answer","item":"A-2","v":312723}},
    {"m":1,"kind":"act","a":{"kind":"tick"}},
    {"m":1,"kind":"act","a":{"kind":"clock","ms":1000}},
    {"m":0,"kind":"act","a":{"kind":"lose-store"}},
    {"m":1,"kind":"act","a":{"kind":"tick"}},
    {"m":1,"kind":"act","a":{"kind":"end","item":"A-2","v":729637}},
    {"m":1,"kind":"act","a":{"kind":"clock","ms":10800000}},
    {"m":1,"kind":"act","a":{"kind":"lose-store"}},
    {"m":0,"kind":"act","a":{"kind":"fair"}},
    {"m":0,"kind":"act","a":{"kind":"tick"}},
    {"m":1,"kind":"act","a":{"kind":"sync"}},
    {"m":1,"kind":"act","a":{"kind":"tick"}},
  ];
  const result = await playMulti(34, { ...multiOptionsFor(34, false, 150) }, undefined, steps, "H6");
  assert.deepEqual(result.failures.map((failure) => failure.message), [], result.reports.get("H6"));
});

// Another machine set an Item abandoned, and a request on this machine's board read that during a tick. The job, which owed a push, ends at
// the next tick, as it should. H6 failed because it wanted the job gone after the tick that was running (#670).
it("seed 500: a close read within the tick ends the job at the next tick (#670)", async () => {
  await holds150([500], ["H6"]);
});

// An escalation parked while log writes failed never had its question read back; a person answered it by its set while its push
// failed, so the answer waited. Once pushed, the claim was kept for the answer (`answeredInLog`) but `followLog` knew only one-question
// and not-ready parks, so the job never went on and the person was asked again and again (#337 step 1). H6, M9 and B7 failed on 664.
it("seed 664: a park answered in the log goes on once its work is pushed, whatever kind of park (#337)", async () => {
  await holds150([664], ["H6", "M9", "B7"]);
});

// An implementor committed nothing, and the review, which read main's own commit, had findings. Another machine rebuilt the job from the log,
// found that commit on main and closed the Item as merged. With 150 steps M9, A5 and C1 failed on seed 703.
it("seed 703: a review of nothing committed is no merge for a machine that rebuilds the job (#668)", async () => {
  await holds150([703], ["M9", "A5", "C1"]);
});

// Laptop-b took A-1 once laptop-a's claim had run out by its clock, while laptop-a's triage settled with a blocker and let it go. Nothing
// counted laptop-a's newer session and blocked lines against laptop-b's start, so a second triage ran, and after a restart laptop-b held a
// triage job hidden by the blocker, with the claim, for about 65 steps (#337 step 2). G1 and A1 failed on 611.
it("seed 611: a start whose claim read-back finds another machine's newer session or blocked line does not start (#337)", async () => {
  await holds150([611], ["G1", "A1"]);
});

// Laptop-b closed A-2 as a duplicate on a person's answer; laptop-a, with no job for it, cleared its copy of the branch as any abandoned
// Item's. A person's duplicate answer is a person's close, whose work goes on every machine, the job's close too (#337). I4 failed on
// seed 32 with the long settings.
it("seed 32 (long settings): a person's close as a duplicate throws the Item's branch away on every machine (#337)", async () => {
  const result = await playMulti(32, { ...multiOptionsFor(32, true, 400) });
  const failed = result.failures.filter((failure) => failure.rule === "I4");
  assert.deepEqual(failed.map((failure) => failure.message), [], result.reports.get("I4"));
});

// A person answered while a wrap-up ran, and a restart lost the wrap-up: the first tick ends the hold and goes on here with the answer,
// pushed or not (#337 step 4). G1 failed on seeds 644 (the push refused) and 52 (pushed).
it("seeds 644 and 52: an answer given while a wrap-up ran goes on here at the first tick after a restart, pushed or not (#337)", async () => {
  await holds150([644, 52], ["G1"]);
});

// A lane edit to Backlog dropped laptop-a's job without writing a restart to the log, so laptop-b rebuilt A-1 as owing its hand-over, on
// a machine without the branch, and the person was asked again and again (#337). B7 failed on seed 40.
it("seed 40: a lane edit to Backlog writes its restart, so no other machine rebuilds the job at its hand-over (#337)", async () => {
  await holds150([40], ["B7"]);
});

// A failed hand-over rebuilt from the log, answered while its push was owed, was tried again before any claim, on an Item another
// machine had taken over: it took that machine's work for merged (#337 step 4). A5 failed on seed 299 when the answer did not wait for
// the push.
it("seed 299: a failed hand-over answered while its push is owed waits for the push (#337)", async () => {
  await holds150([299], ["A5"]);
});

// A session line owed while its machine was offline for hours, written once it came back, back-dated to when it was owed: another
// machine had taken the Item over meanwhile, parked and been answered at its implement step, and the late line made that job out of date,
// so the answer went to a triage (#337 step 3). B8 failed on seed 107 when an owed session line waited for longer than a claim lasts.
it("seed 107: a session line owed for longer than a claim lasts is dropped, not written late over another machine's work (#337)", async () => {
  await holds150([107], ["B8"]);
});

// An implementor's question answered on laptop-c was asked again by laptop-a, which had the answer from the log without the Item's text
// it was given on, so it did not reuse it; and boards asked what they had read as answered elsewhere until their next tick (#390). B7
// failed on seed 161.
it("seed 161: a question answered on another machine's board is not asked again (#390)", async () => {
  await holds150([161], ["B7", "A2"]);
});

// Two machines each wrote one link of a ring of waits, the second before it had read the first (#390). H2 failed on seed 120.
it("seed 120: a link is planned on what the other machines shared, so two machines make no ring of waits (#390)", async () => {
  await holds150([120], ["H2", "H1"]);
});

// A smaller size set on a board without the parked job left the question open (seed 16), an answered question of the implement step
// started again at triage on a machine without the job (17), and so did one whose out-of-date job was dropped in the same tick (31, #437).
it("seeds 16, 17 and 31: a smaller size or an answered question is taken over by a machine without the job (#437)", async () => {
  await holds150([16, 17, 31], ["M16"]);
});

// A job made from the log had another triage's small size, as the clocks differed, and ended a question no person had decided (#437).
it("seed 191: only a person's size ends another machine's question about a split (#437)", async () => {
  await holds150([191], ["M9"]);
});

// Laptop-b's B-6 waited for a person's review with work not pushed; laptop-a then pushed its own work on the branch, and laptop-b's push
// conflicted with it. The answered review waited for a person to merge by hand, whom nobody asked, so B-6 still waited after the fair
// tail (#490). Now an answer that goes on with the implementor here goes on, and the implementor merges. H1 failed on seed 39 with the
// long settings.
it("seed 39 (long settings): an answered person's review goes back to the implementor when the branch push conflicts (#490)", async () => {
  const result = await playMulti(39, { ...multiOptionsFor(39, true, 400) });
  const failed = result.failures.filter((failure) => failure.rule === "H1");
  assert.deepEqual(failed.map((failure) => failure.message), [], result.reports.get("H1"));
});

// Shrunk from seed 10: a job that holds for a quick answer owes no push yet, so Start over forgot it with its commits only on that machine.
it("Start over on an implementor's question it still holds for pushes its work before the job goes (#629)", async () => {
  const on = (m: number, a: Extract<MultiAction, { kind: "act" }>["a"]): MultiAction => ({ m, kind: "act", a });
  const actions = [
    on(1, { kind: "tick" }), on(0, { kind: "tick" }), on(0, { kind: "end", item: "A-2", v: 548337 }), on(0, { kind: "tick" }),
    on(1, { kind: "clock", ms: 1000 }), on(0, { kind: "tick" }), on(0, { kind: "end", item: "A-2", v: 252475 }), on(0, { kind: "tick" }),
    on(0, { kind: "start-over", item: "A-2" }), on(0, { kind: "tick" }), on(0, { kind: "tick" }),
  ];
  const result = await playMulti(10, { machines: 2, items: 3, level: 2, slots: 1, steps: 80, profile: "calm" }, undefined, actions, "H6");
  assert.equal(result.seen.get("start-over"), 1);
  assert.deepEqual(result.failures.map((f) => f.message), []);
});

// Shrunk from seed 7043: a triage ran on past its claim, a person put the Item back in To do on the other board, and the first machine
// took the triage's result and went on to implement.
it("put back in To do on one machine while the other's session runs: that session's result is not taken (#651)", async () => {
  const on = (m: number, a: Extract<MultiAction, { kind: "act" }>["a"]): MultiAction => ({ m, kind: "act", a });
  const actions = [
    on(0, { kind: "tick" }), on(1, { kind: "tick" }), on(0, { kind: "clock", ms: 10800000 }), on(0, { kind: "close", item: "A-1", state: "abandoned" }), on(0, { kind: "tick" }),
    on(0, { kind: "clock", ms: 10800000 }), on(1, { kind: "move", item: "A-2", v: 525741 }), on(0, { kind: "end", item: "A-2", v: 559363 }), on(0, { kind: "tick" }),
    on(0, { kind: "clock", ms: 1000 }), on(0, { kind: "tick" }),
  ];
  const result = await playMulti(7043, { machines: 2, items: 5, level: 4, slots: 1, steps: 150, profile: "normal", long: false, reviewers: "parallel" }, undefined, actions, "M11");
  assert.deepEqual(result.failures.map((f) => f.message), []);
});

it("put back in To do on one machine while the other's implementor merges untold: a person is told of the merge (#651, shrunk from seed 444)", async () => {
  const on = (m: number, a: Extract<MultiAction, { kind: "act" }>["a"]): MultiAction => ({ m, kind: "act", a });
  const actions = [
    on(0, { kind: "tick" }), on(1, { kind: "tick" }), on(1, { kind: "end", item: "A-3", v: 873977 }), on(1, { kind: "tick" }), on(0, { kind: "restart" }),
    on(1, { kind: "end", item: "A-5", v: 717466 }), on(0, { kind: "switch", to: "resume" }), on(1, { kind: "tick" }), on(0, { kind: "sync" }),
    on(0, { kind: "clock", ms: 10800000 }), on(0, { kind: "tick" }), on(1, { kind: "move", item: "A-5", v: 621442 }), on(0, { kind: "sync" }),
    on(0, { kind: "end", item: "A-5", v: 924253 }), on(0, { kind: "tick" }), on(0, { kind: "tick" }), on(0, { kind: "tick" }),
  ];
  const result = await playMulti(444, { machines: 2, items: 5, level: 4, slots: 2, steps: 150, profile: "rough", long: false, reviewers: "serial" }, undefined, actions, "E4");
  assert.deepEqual(result.failures.filter((f) => f.rule === "E4").map((f) => f.message), []);
});
