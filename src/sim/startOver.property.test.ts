// Random runs in which the person often presses Start over on an Item parked at its implement step, also while its implementor holds for a
// quick answer (`startsOver`, #629, #634). The other profiles hardly press it. One machine and several, with all rules.
//
// Three seeds by default, each with a Start over during a hold; seeds 1 to 60 with several machines and 1 to 40 with one under
// SCOPESOUP_LONG=1. SCOPESOUP_SIM_SEED=17 plays that seed alone on both; SCOPESOUP_SIM_TRACE=1 prints every step.

import assert from "node:assert/strict";
import { it } from "node:test";
import { multiOptionsFor, playMulti } from "./multi.ts";
import { seedsFrom } from "./multiRuns.ts";
import { optionsFor, play } from "./play.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";

interface Played {
  failures: readonly { rule: string }[];
  reports: ReadonlyMap<string, string>;
  seen: ReadonlyMap<string, number>;
}

/** Plays the seeds: every failure is `known` (a rule on a seed), every known one still fails, and Start over was pressed during a hold. */
async function check(seeds: readonly number[], playOne: (seed: number) => Promise<Played>, known: readonly string[] = []): Promise<void> {
  const failed = new Map<string, string>();
  const seen = { all: 0, inHold: 0 };
  for (const seed of seeds) {
    const result = await playOne(seed);
    for (const { rule } of result.failures) failed.set(`${rule} on seed ${seed}`, result.reports.get(rule) ?? "");
    seen.all += result.seen.get("start-over") ?? 0;
    seen.inHold += result.seen.get("start-over-in-hold") ?? 0;
  }
  assert.deepEqual([...failed.keys()].filter((each) => !known.includes(each)), [], [...failed].filter(([each]) => !known.includes(each)).map(([, report]) => report).join("\n\n"));
  if (ONE !== undefined) return;
  assert.deepEqual(known.filter((each) => !failed.has(each)), [], "these no longer fail: take them off the list");
  assert.ok(seen.inHold > 0, `Start over was pressed ${seen.all} times, ${seen.inHold} of them in a hold`);
}

it("Start over on one machine keeps the rules", async () => {
  await check(ONE !== undefined ? [ONE] : LONG ? seedsFrom(1, 40) : [12, 16], (seed) => play(seed, { ...optionsFor(seed, false, 150), startsOver: true, trace: TRACE }));
});

it("Start over with several machines keeps the rules", async () => {
  // A question asked after another machine blocked the Item (#640).
  await check(ONE !== undefined ? [ONE] : LONG ? seedsFrom(1, 60) : [33], (seed) => playMulti(seed, { ...multiOptionsFor(seed, false, 150), startsOver: true, trace: TRACE }), LONG && ONE === undefined ? ["M16 on seed 41"] : []);
});
