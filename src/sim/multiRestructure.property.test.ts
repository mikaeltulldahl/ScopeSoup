// Random runs of the multiplayer profile (src/sim/multi.ts) in which triage proposes restructurings (decision 179): two machines' persons
// accept the same one at once, one machine stops halfway or goes offline and another finishes or stops it (decision 183). Every rule is
// checked but what `judged` leaves out. Eight seeds that reach what the test asks for, with 100 random steps; seeds 1 to 60 with
// SCOPESOUP_LONG=1.
// SCOPESOUP_SIM_SEED=17 plays that seed alone, SCOPESOUP_SIM_STEPS=150 with that many steps, SCOPESOUP_SIM_TRACE=1 prints every step.

import assert from "node:assert/strict";
import { it } from "node:test";
import { multiOptionsFor, playMulti } from "./multi.ts";
import { seedsFrom } from "./multiRuns.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";
const STEPS = Number(process.env.SCOPESOUP_SIM_STEPS ?? 100);

/**
 * Not judged: B4, as in `restructure.property.test.ts`; and M1 where the only answers that differ are decisions on restructurings. The
 * machine one was made on has it twice (seed 2): the store keeps it under another question than the log's answer line is read with.
 */
const TWICE = /^the machines act on different answers on \S+: only \S+ has (\["\w+( and accepted)? the proposed restructuring.*"\]|\[\]), only \S+ (\["\w+( and accepted)? the proposed restructuring.*"\]|\[\])$/;
const judged = ({ rule, message }: { rule: string; message: string }): boolean => rule !== "B4" && !(rule === "M1" && TWICE.test(message));

it("with several machines, an accepted restructuring happens exactly once and can always be finished or stopped", async (t) => {
  const seen = new Map<string, number>();
  const failed = new Map<string, string>();
  for (const seed of ONE !== undefined ? [ONE] : LONG ? seedsFrom(1, 60) : [10, 15, 20, 31, 35, 42, 44, 55]) {
    const result = await playMulti(seed, { ...multiOptionsFor(seed, false, STEPS), restructures: true, trace: TRACE });
    for (const each of result.failures) if (judged(each) && !failed.has(each.rule)) failed.set(each.rule, result.reports.get(each.rule)!.replace("multi.property", "multiRestructure.property"));
    for (const [what, count] of result.seen) if (what.startsWith("restructure-")) seen.set(what, (seen.get(what) ?? 0) + count);
  }
  t.diagnostic([...seen].sort().map(([what, count]) => `${what} ${count}`).join(", "));
  assert.equal(failed.size, 0, [...failed.values()].join("\n\n"));
  if (ONE === undefined) for (const what of ["accept", "both", "by-rival", "finished"]) assert.ok(seen.get(`restructure-${what}`), `no restructure-${what} in the runs`);
});
