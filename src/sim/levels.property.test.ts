// Random runs in which a person raises the level to 4 while a finished change waits on its failed hand-over, then answers it or picks a
// move for it, and lowers the level again later (#591): R6 is about these. A profile of its own (`raises`), so the other runs play as
// they did. Seeds 1 to 10 with 4 Items and 250 random steps, 1 to 80 with SCOPESOUP_LONG=1. SCOPESOUP_SIM_SEED=17 plays that seed alone.
// On the code before #591, seeds 5, 8, 9, 12 and 16 broke R6.
// The other profile (`intrudes`) has commits come to a branch while its reviewer works (#612); before that fix, seeds 6, 7 and 11 broke R6.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { RunResult } from "./play.ts";
import { optionsFor, pasteable, play, shrink } from "./play.ts";

const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";
const SEEDS = process.env.SCOPESOUP_LONG === "1" ? 80 : 10;

it("a commit made while a reviewer works is reviewed before it is merged (#612)", async (t) => {
  const failed = new Map<string, RunResult>();
  let commits = 0;
  for (const seed of ONE !== undefined ? [ONE] : Array.from({ length: SEEDS }, (_, i) => i + 1)) {
    // No person's review (#462): it would stop most of these changes before the queue.
    const { personReviews: _none, ...options } = optionsFor(seed, false, 250);
    const result = await play(seed, { ...options, items: 4, slots: 3, profile: "calm", level: 4, intrudes: true, trace: TRACE });
    for (const each of result.failures) if (!failed.has(each.rule)) failed.set(each.rule, result);
    commits += result.seen.get("commit-during-review") ?? 0;
  }
  t.diagnostic(`${commits} commits during a review`);
  for (const [rule, result] of failed) assert.fail(`${result.reports.get(rule)!.replace("lifecycle.property", "levels.property")}\n\n${pasteable(result, rule, await shrink(result, rule))}`);
  if (ONE === undefined) assert.ok(commits >= SEEDS / 2, `only ${commits} commits during a review`);
});

it("a level raised over a change that waits on its hand-over keeps every rule", async (t) => {
  const failed = new Map<string, RunResult>();
  let raised = 0;
  for (const seed of ONE !== undefined ? [ONE] : Array.from({ length: SEEDS }, (_, i) => i + 1)) {
    const result = await play(seed, { ...optionsFor(seed, false, 250), items: 4, slots: 3, level: 2, raises: true, trace: TRACE });
    for (const each of result.failures) if (!failed.has(each.rule)) failed.set(each.rule, result);
    raised += result.seen.get("answer-after-raise") ?? 0;
  }
  t.diagnostic(`${raised} answers and picks after a raise`);
  if (failed.size > 0) {
    const parts: string[] = [];
    for (const [rule, result] of failed) parts.push(result.reports.get(rule)!.replace("lifecycle.property", "levels.property"), pasteable(result, rule, await shrink(result, rule)));
    assert.fail(parts.join("\n\n"));
  }
  if (ONE === undefined) assert.ok(raised >= SEEDS / 2, `only ${raised} answers and picks after a raise`);
});
