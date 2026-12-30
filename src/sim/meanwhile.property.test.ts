// Random runs in which a person often acts during a tick, at any of its awaits (the runner's calls and the host's), not only while a
// session starts (#451): a move, a lane, a close, an answer, a switch, mostly on an Item whose job the tick is about to move or moves.
// And the other way round: a poll and a tick inside a person's decision on a triage's rewrite, between its writes to the host (#525).
// Every rule is checked after every step; B5 is about these. A profile of its own (`meanwhile`), so the other runs play as they did.
// Seeds 1 to 25 with 80 random steps. With SCOPESOUP_LONG=1: seeds 1 to 110 with 80 steps, then 1 to 40 with the long settings and 600
// steps, and 1 to 40 with restructurings and 300. SCOPESOUP_SIM_SEED=17 plays that seed alone, in each of them.
// On the code before #451, 34 of the long run's 190 runs broke B5, A3 or A6.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { RunOptions, RunResult } from "./play.ts";
import { optionsFor, pasteable, play, shrink } from "./play.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";

const RUNS: { to: number; options: (seed: number) => RunOptions }[] = [
  { to: LONG ? 110 : 25, options: (seed) => optionsFor(seed, false, 80) },
  ...(LONG ? [
    { to: 40, options: (seed: number) => optionsFor(seed, true, 600) },
    { to: 40, options: (seed: number) => ({ ...optionsFor(seed, true, 300), restructures: true as const }) },
  ] : []),
];

it("a person's change at any await of a tick stands, and the tick goes on from it", async (t) => {
  const seen = new Map<string, number>();
  const failed = new Map<string, RunResult>();
  for (const { to, options } of RUNS) {
    for (const seed of ONE !== undefined ? [ONE] : Array.from({ length: to }, (_, i) => i + 1)) {
      const result = await play(seed, { ...options(seed), meanwhile: true, trace: TRACE });
      for (const each of result.failures) if (!failed.has(each.rule)) failed.set(each.rule, result);
      for (const [what, count] of result.seen) if (what.startsWith("meanwhile-")) seen.set(what, (seen.get(what) ?? 0) + count);
    }
  }
  t.diagnostic([...seen].sort().map(([what, count]) => `${what} ${count}`).join(", "));
  if (failed.size > 0) {
    const parts: string[] = [];
    for (const [rule, result] of failed) parts.push(result.reports.get(rule)!.replace("lifecycle.property", "meanwhile.property"), pasteable(result, rule, await shrink(result, rule)));
    assert.fail(parts.join("\n\n"));
  }
  // The runs reach what the rule is about: these acts, while these calls of the tick are awaited.
  if (ONE === undefined) for (const what of ["move", "lane", "close", "answer", "switch", "in-fetchMain", "in-claim", "in-appendLog", "in-takeWorkspace", "in-request"]) assert.ok(seen.get(`meanwhile-${what}`), `no meanwhile-${what} in the runs`);
});
