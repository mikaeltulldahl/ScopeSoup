// The check of the multiplayer property tests (`multi.property.test.ts`, `multiWide.property.test.ts`): plays runs of the multiplayer
// profile and asserts that no rule failed on a seed apart from the known list (knownMulti.ts), which may only shrink.

import assert from "node:assert/strict";
import { isKnown } from "./known.ts";
import { KNOWN_MULTI } from "./knownMulti.ts";
import type { MultiResult } from "./multi.ts";
import { multiOptionsFor, playMulti } from "./multi.ts";
import { MULTI_RULE_IDS } from "./multiRules.ts";
import { RULE_IDS } from "./rules.ts";

/** A run to play: its seed, whether with the long settings, and its steps. */
export interface MultiRun {
  seed: number;
  long: boolean;
  steps: number;
}

export const seedsFrom = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * Plays the runs and asserts that every failure is on the known list, and (unless one seed is played alone, `one`) that every entry of
 * the list for these runs still fails. Returns what the runs reached, by name, and their steps.
 */
export async function checkMultiRuns(runs: readonly MultiRun[], options: { trace?: boolean; one?: boolean } = {}): Promise<{ seen: Map<string, number>; steps: number }> {
  // The first failure not on the known list, per rule; and every failure as rule and seed, for the list's entries.
  const first = new Map<string, MultiResult>();
  const failed = new Set<string>();
  const seen = new Map<string, number>();
  let steps = 0;
  for (const run of runs) {
    const { seed, long } = run;
    const result = await playMulti(seed, { ...multiOptionsFor(seed, long, run.steps), trace: options.trace === true });
    for (const failure of result.failures) {
      failed.add(`${failure.rule}|${seed}|${long}`);
      if (!isKnown(KNOWN_MULTI, failure.rule, seed, long) && !first.has(failure.rule)) first.set(failure.rule, result);
    }
    for (const [what, n] of result.seen) seen.set(what, (seen.get(what) ?? 0) + n);
    steps += result.steps;
  }
  // Matched exactly, a rule on a seed of this run (#268); the single-machine list's seeds are another profile's.
  const unknown = [...first.keys()];
  assert.deepEqual(unknown, [], `failures that are not on the known list (a rule on a seed):\n\n${unknown.map((rule) => first.get(rule)!.reports.get(rule)!).join("\n\n")}`);
  if (!options.one) {
    const fixed = KNOWN_MULTI.filter((each) => runs.some((run) => run.seed === each.seed && run.long === each.long) && !failed.has(`${each.rule}|${each.seed}|${each.long}`)).map((each) => `${each.rule} on seed ${each.seed}`);
    assert.deepEqual(fixed, [], "these no longer fail: take them off the list in src/sim/knownMulti.ts");
  }
  for (const each of KNOWN_MULTI) assert.ok(MULTI_RULE_IDS.includes(each.rule) || RULE_IDS.includes(each.rule), `the multiplayer known list names ${each.rule}, which is not a rule`);
  return { seen, steps };
}

/** Plays each seed with 150 steps and the default settings, and asserts that none of `rules` failed there. */
export async function holds150(seeds: number[], rules: string[]): Promise<void> {
  for (const seed of seeds) {
    const result = await playMulti(seed, { ...multiOptionsFor(seed, false, 150) });
    const failed = result.failures.filter((failure) => rules.includes(failure.rule));
    assert.deepEqual(failed.map((failure) => `${failure.rule} on seed ${seed}: ${failure.message}`), [], failed[0] ? result.reports.get(failed[0].rule) : "");
  }
}
