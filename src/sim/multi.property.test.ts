// Random runs of the multiplayer profile (src/sim/multi.ts): two or three machines on one meta remote, each with its own store,
// server, tick and clock, with the single-machine rules checked per machine and the rules across machines (multiRules.ts) after
// every step and at the end. A rule that fails is a bug, unless it is known: on the single-machine list (known.ts) for a rule of
// rules.ts, or on the multiplayer list (knownMulti.ts), which may only shrink.
//
// Seeds 1 to 3 with 60 random steps by default. With SCOPESOUP_LONG=1 (`pnpm test:long`): seeds 1 to 40 with 400 steps, where triages
// age and days pass on the shared clock (#264), and then seeds 1 to 60 with 150 steps and the default settings, which reach cases the
// long settings miss (#282). The same seeds each time. SCOPESOUP_SIM_SEED=17 plays that seed alone (with the long settings under
// SCOPESOUP_LONG=1), SCOPESOUP_SIM_STEPS=150 with that many steps; SCOPESOUP_SIM_TRACE=1 prints every step.

import assert from "node:assert/strict";
import { it } from "node:test";
import { isKnown } from "./known.ts";
import { KNOWN_MULTI } from "./knownMulti.ts";
import type { MultiResult } from "./multi.ts";
import { multiOptionsFor, playMulti } from "./multi.ts";
import { MULTI_RULE_IDS } from "./multiRules.ts";
import { RULE_IDS } from "./rules.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";
const STEPS = process.env.SCOPESOUP_SIM_STEPS ? Number(process.env.SCOPESOUP_SIM_STEPS) : undefined;
const seedsTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);
/** The runs to play: each a seed, whether with the long settings, and its steps. */
const RUNS: { seed: number; long: boolean; steps: number }[] = ONE !== undefined ? [{ seed: ONE, long: LONG, steps: STEPS ?? (LONG ? 400 : 60) }]
  : LONG ? [...seedsTo(40).map((seed) => ({ seed, long: true, steps: 400 })), ...seedsTo(60).map((seed) => ({ seed, long: false, steps: 150 }))]
  : seedsTo(3).map((seed) => ({ seed, long: false, steps: 60 }));

it("multiplayer runs converge and keep the rules across machines, apart from the known failures", async (t) => {
  // The first failure not on the known list, per rule; and every failure as rule and seed, for the list's entries.
  const first = new Map<string, MultiResult>();
  const failed = new Set<string>();
  const seen = new Map<string, number>();
  let steps = 0;
  for (const run of RUNS) {
    const { seed, long } = run;
    const result = await playMulti(seed, { ...multiOptionsFor(seed, long, run.steps), trace: TRACE });
    for (const failure of result.failures) {
      failed.add(`${failure.rule}|${seed}|${long}`);
      if (!isKnown(KNOWN_MULTI, failure.rule, seed, long) && !first.has(failure.rule)) first.set(failure.rule, result);
    }
    for (const [what, n] of result.seen) seen.set(what, (seen.get(what) ?? 0) + n);
    steps += result.steps;
  }
  t.diagnostic(`${RUNS.length} runs, ${steps} steps, ${[...seen].sort().map(([what, n]) => `${what} ${n}`).join(", ")}`);

  // Matched exactly, a rule on a seed of this run (#268); the single-machine list's seeds are another profile's.
  const unknown = [...first.keys()];
  assert.deepEqual(unknown, [], `failures that are not on the known list (a rule on a seed):\n\n${unknown.map((rule) => first.get(rule)!.reports.get(rule)!).join("\n\n")}`);
  if (ONE === undefined) {
    const fixed = KNOWN_MULTI.filter((each) => RUNS.some((run) => run.seed === each.seed && run.long === each.long) && !failed.has(`${each.rule}|${each.seed}|${each.long}`)).map((each) => `${each.rule} on seed ${each.seed}`);
    assert.deepEqual(fixed, [], "these no longer fail: take them off the list in src/sim/knownMulti.ts");
  }
  for (const each of KNOWN_MULTI) assert.ok(MULTI_RULE_IDS.includes(each.rule) || RULE_IDS.includes(each.rule), `the multiplayer known list names ${each.rule}, which is not a rule`);

  // The runs reach what the rules are about.
  if (ONE === undefined) {
    for (const what of ["fetch", "race", "offline", "restart", "answered"]) assert.ok((seen.get(what) ?? 0) > 0, `no ${what} in the runs`);
    if (LONG) assert.ok((seen.get("pick-requested") ?? 0) > 0, "no pick was requested of another machine");
    // Holds for a quick answer (#5): one that ran out and wrapped up; in the long run also a wrap-up that could not be had, and a restart
    // while one held.
    for (const what of ["hold-timeout", ...(LONG ? ["wrap-up-fallback", "restart-mid-hold", "push-failed", "push-refused", "push-shown", "answer-in-hold", "answer-in-wrap-up", "drop-in-hold"] : [])]) assert.ok((seen.get(what) ?? 0) > 0, `no ${what} in the runs`);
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

/** Plays each seed with 150 steps and the default settings, and asserts that none of `rules` failed there. */
async function holds150(seeds: number[], rules: string[]): Promise<void> {
  for (const seed of seeds) {
    const result = await playMulti(seed, { ...multiOptionsFor(seed, false, 150) });
    const failed = result.failures.filter((failure) => rules.includes(failure.rule));
    assert.deepEqual(failed.map((failure) => `${failure.rule} on seed ${seed}: ${failure.message}`), [], failed[0] ? result.reports.get(failed[0].rule) : "");
  }
}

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
