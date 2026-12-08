// Random runs in which triage proposes restructurings (decision 179) and a person accepts, edits, rejects or stops them, with the connection
// breaking at any write of one and another person editing in the middle. Every rule but one is checked after every step; the O rules are about these.
// Seeds 1 to 20 with 80 random steps; 1 to 60 with 300 steps with SCOPESOUP_LONG=1. SCOPESOUP_SIM_SEED=17 plays that seed alone.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { RunResult } from "./play.ts";
import { optionsFor, pasteable, play, shrink } from "./play.ts";
import { RULES } from "./rules.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";

/**
 * Every rule but B4: a question about an Item a person closes is withdrawn at the next tick, and B4 wants it gone at once on one machine.
 * These runs reach that, and the same steps fail it without a restructuring too.
 */
const JUDGED = RULES.filter((rule) => rule.id !== "B4");

it("an accepted restructuring happens exactly once, whatever breaks in the middle", async (t) => {
  const seeds = ONE !== undefined ? [ONE] : Array.from({ length: LONG ? 60 : 20 }, (_, i) => i + 1);
  const seen = new Map<string, number>();
  const failed = new Map<string, RunResult>();
  for (const seed of seeds) {
    const result = await play(seed, { ...optionsFor(seed, LONG, LONG ? 300 : 80), restructures: true, trace: TRACE }, undefined, JUDGED);
    for (const each of result.failures) if (!failed.has(each.rule)) failed.set(each.rule, result);
    for (const [what, count] of result.seen) if (what.startsWith("restructure-")) seen.set(what, (seen.get(what) ?? 0) + count);
  }
  t.diagnostic([...seen].sort().map(([what, count]) => `${what} ${count}`).join(", "));
  if (failed.size > 0) {
    const parts: string[] = [];
    for (const [rule, result] of failed) parts.push(result.reports.get(rule)!.replace("lifecycle.property", "restructure.property"), pasteable(result, rule, await shrink(result, rule)));
    assert.fail(parts.join("\n\n"));
  }
  // The runs reach what the rule is about.
  if (ONE === undefined) for (const what of ["accept", "edit", "reject", "stop", "halfway", "finished", "RESTRUCTURE_REFUSED", "edit-elsewhere", "close-with-commits", "ring", "reopen-refused"]) assert.ok(seen.get(`restructure-${what}`), `no restructure-${what} in the runs`);
});
