// Random runs with the Items on a fake GitHub (`on: "github"`): the real GitHub adapter over a fake of GitHub's REST interface, people
// who reply, edit, close, reopen, delete comments, label and link there as well as on the board, and a network that fails before or
// after a write took effect, rate-limits, answers from before a write, or polls late. Every rule of githubRules.ts is checked after
// every step, with a fair tail at the end. A rule that fails is a bug, unless it is on the known list (knownGithub.ts).
//
// Seeds 1 to 8 with 80 random steps; 1 to 60 with SCOPESOUP_LONG=1, also with 80 steps and the normal run's worlds. Every third seed
// plays at level 4 with 120 steps instead, where the merge queue and a person's review come in (#486). Runs of 300 steps in the long
// run's worlds (more Items, a lost store, ageing triages) still fail on causes not yet sorted out. SCOPESOUP_SIM_SEED=17 plays that seed
// alone; SCOPESOUP_SIM_TRACE=1 prints every step. SCOPESOUP_SIM_LEVEL=4 and SCOPESOUP_SIM_STEPS=120 play every seed at that level and
// length, to look for failures beyond the known list (which is then not checked for entries that no longer fail).

import assert from "node:assert/strict";
import { it } from "node:test";
import { GITHUB_RULES } from "./githubRules.ts";
import { isKnown } from "./known.ts";
import { KNOWN_GITHUB } from "./knownGithub.ts";
import type { RunResult } from "./play.ts";
import { optionsFor, pasteable, play, shrink } from "./play.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";
const SEEDS = LONG ? 60 : 8;
const STEPS = 80;
/** Every third seed: level 4 with longer runs (#486). */
const DEEP = { level: 4, steps: 120 };
const LEVEL = process.env.SCOPESOUP_SIM_LEVEL ? Number(process.env.SCOPESOUP_SIM_LEVEL) : undefined;
const LENGTH = process.env.SCOPESOUP_SIM_STEPS ? Number(process.env.SCOPESOUP_SIM_STEPS) : undefined;
const OVERRIDDEN = LEVEL !== undefined || LENGTH !== undefined;

// What people do on GitHub and what the network does, as the world counts it: each is reached in the normal run, and more in the long one.
const WANTED = [
  "github-reply-named", "github-describe", "github-close", "github-reopen", "github-delete-comment", "github-comment", "github-link-blocker", "github-link-parent",
  "net-lost", "net-lost-502", "net-busy", "net-limit", "net-read-behind", "net-unsent", "refused-but-landed", "records-down", "foreign-claim",
];
const WANTED_LONG = ["github-reply-quoted", "github-reply-quoted-above", "github-reply-twice", "github-reply-stranger|github-reply-reader|github-reply-bot", "github-reply-bare", "github-edit-own-comment", "github-edit-scopesoup-comment", "github-delete-question", "github-label-scopesoup:needs-decision"];

async function run(seed: number): Promise<RunResult> {
  const deep = seed % 3 === 0;
  const level = LEVEL ?? (deep ? DEEP.level : undefined);
  return play(seed, { ...optionsFor(seed, false, LENGTH ?? (deep ? DEEP.steps : STEPS)), ...(level !== undefined ? { level } : {}), on: "github", trace: TRACE });
}

it("random runs on GitHub keep the rules, apart from the known failures, and reach what people and the network do there", async (t) => {
  const seeds = ONE !== undefined ? [ONE] : Array.from({ length: SEEDS }, (_, i) => i + 1);
  const first = new Map<string, RunResult>();
  const failed = new Set<string>();
  const seen = new Map<string, number>();
  let steps = 0;
  for (const seed of seeds) {
    const result = await run(seed);
    steps += result.steps;
    for (const failure of result.failures) {
      failed.add(`${failure.rule}|${seed}`);
      if (!isKnown(KNOWN_GITHUB, failure.rule, seed, LONG) && !first.has(failure.rule)) first.set(failure.rule, result);
    }
    for (const [what, count] of result.seen) seen.set(what, (seen.get(what) ?? 0) + count);
  }
  t.diagnostic(`${seeds.length} seeds, ${steps} steps; ${[...seen].filter(([what]) => what.startsWith("github-") || what.startsWith("net-")).sort().map(([what, count]) => `${what} ${count}`).join(", ")}`);

  const unknown = [...first.keys()];
  if (unknown.length > 0) {
    const parts: string[] = [];
    for (const rule of unknown) {
      const result = first.get(rule)!;
      parts.push(result.reports.get(rule)!);
      if (ONE === undefined || !TRACE) parts.push(`shrunk, to paste into src/sim/githubRules.test.ts:\n${pasteable(result, rule, await shrink(result, rule))}`);
    }
    assert.fail(`failures that are not on the known list (a rule on a seed):\n\n${parts.join("\n\n")}`);
  }
  if (ONE === undefined && !OVERRIDDEN) {
    const fixed = KNOWN_GITHUB.filter((each) => each.long === LONG && !failed.has(`${each.rule}|${each.seed}`)).map((each) => `${each.rule} on seed ${each.seed}`);
    assert.deepEqual(fixed, [], "these no longer fail: take them off the known list in src/sim/knownGithub.ts");
  }
  const ids = GITHUB_RULES.map((rule) => rule.id);
  for (const each of KNOWN_GITHUB) assert.ok(ids.includes(each.rule), `the known list names ${each.rule}, which is not a rule on GitHub`);

  // The runs reach what the rules are about.
  if (ONE === undefined) {
    for (const what of WANTED) assert.ok((seen.get(what) ?? 0) > 0, `the runs never reached ${what}`);
    // Alternatives with "|": a reply from someone without push rights is one of three (decision 221).
    if (LONG) for (const what of WANTED_LONG) assert.ok(what.split("|").some((each) => (seen.get(each) ?? 0) > 0), `the long runs never reached ${what}`);
  }
});

it("a run on GitHub replays the same: seed 1 played twice writes the same events", async () => {
  const a = await run(1);
  const b = await run(1);
  assert.deepEqual(a.events, b.events);
  assert.deepEqual(a.failures, b.failures);
});
