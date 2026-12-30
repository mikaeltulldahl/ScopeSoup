// Random runs with the Items on a fake GitHub, of two machines (`multi.ts` with `on: "github"`): each has its own store, clock, network
// and GitHub adapter, and they share the fake of GitHub's REST interface and the records beside it, so a claim on one comes from the
// other's real tick. People reply, edit, close, reopen, delete comments, label and link there as well as on either board, and the
// network fails before or after a write took effect, rate-limits, answers from before a write, or polls late. Every rule of
// githubRules.ts is checked per machine after its steps, and those of multiRules.ts across the two, with a fair tail at the end. A rule
// that fails is a bug, unless it is on the known list (knownGithub.ts).
//
// Seeds 2 to 6 with 80 random steps (seed 1 reaches nothing that they do not); 1 to 60 with SCOPESOUP_LONG=1, also with 80 steps and the
// normal run's worlds. Every third seed plays at level 4 with 120 steps instead, where the merge queue and a person's review come in
// (#486). SCOPESOUP_SIM_SEED=17 plays that seed alone; SCOPESOUP_SIM_TRACE=1 prints every step. SCOPESOUP_SIM_LEVEL=4 and
// SCOPESOUP_SIM_STEPS=150 play every seed at that level and length, to look for failures beyond the known list (which is then not
// checked for entries that no longer fail).

import assert from "node:assert/strict";
import { it } from "node:test";
import { GITHUB_RULES } from "./githubRules.ts";
import { isKnown } from "./known.ts";
import { KNOWN_GITHUB } from "./knownGithub.ts";
import type { MultiOptions, MultiResult } from "./multi.ts";
import { multiGithubOptionsFor, pasteableMulti, playMulti, shrinkMulti } from "./multi.ts";
import { MULTI_RULE_IDS } from "./multiRules.ts";
import { seedsFrom } from "./multiRuns.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";
const SEEDS = LONG ? seedsFrom(1, 60) : seedsFrom(2, 6);
const STEPS = 80;
/** Every third seed: level 4 with longer runs (#486). */
const DEEP = { level: 4, steps: 120 };
const LEVEL = process.env.SCOPESOUP_SIM_LEVEL ? Number(process.env.SCOPESOUP_SIM_LEVEL) : undefined;
const LENGTH = process.env.SCOPESOUP_SIM_STEPS ? Number(process.env.SCOPESOUP_SIM_STEPS) : undefined;
const OVERRIDDEN = LEVEL !== undefined || LENGTH !== undefined;

// What people do on GitHub and what the network does, as the worlds count it: each is reached in the normal run, and more in the long
// one. Of names with "|" between them, one is enough.
const WANTED = [
  "github-reply-named", "github-describe", "github-close", "github-reopen", "github-delete-comment|github-delete-question", "github-comment", "github-link-blocker", "github-link-parent",
  "net-lost", "net-lost-502", "net-busy", "net-limit", "net-read-behind", "net-unsent", "refused-but-landed", "records-down", "fetch", "offline",
];
const WANTED_LONG = ["github-reply-quoted", "github-reply-quoted-above", "github-reply-twice", "github-reply-stranger|github-reply-reader|github-reply-bot", "github-reply-bare", "github-edit-own-comment", "github-edit-scopesoup-comment", "github-delete-comment", "github-delete-question", "github-label-scopesoup:needs-decision", "pick-requested"];

function optionsOf(seed: number): MultiOptions {
  const deep = seed % 3 === 0;
  return { ...multiGithubOptionsFor(seed, LENGTH ?? (deep ? DEEP.steps : STEPS), LEVEL ?? (deep ? DEEP.level : undefined)), trace: TRACE };
}

it("random runs of two machines on GitHub keep the rules, apart from the known failures, and reach what people and the network do there", async (t) => {
  const seeds = ONE !== undefined ? [ONE] : SEEDS;
  const first = new Map<string, MultiResult>();
  const failed = new Set<string>();
  const seen = new Map<string, number>();
  let steps = 0;
  for (const seed of seeds) {
    const result = await playMulti(seed, optionsOf(seed));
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
      if (ONE === undefined || !TRACE) parts.push(`shrunk, to paste into src/sim/githubRules.test.ts:\n${pasteableMulti(result, rule, await shrinkMulti(result, rule))}`);
    }
    assert.fail(`failures that are not on the known list (a rule on a seed):\n\n${parts.join("\n\n")}`);
  }
  if (ONE === undefined && !OVERRIDDEN) {
    const fixed = KNOWN_GITHUB.filter((each) => each.long === LONG && !failed.has(`${each.rule}|${each.seed}`)).map((each) => `${each.rule} on seed ${each.seed}`);
    assert.deepEqual(fixed, [], "these no longer fail: take them off the known list in src/sim/knownGithub.ts");
  }
  const ids = [...GITHUB_RULES.map((rule) => rule.id), ...MULTI_RULE_IDS];
  for (const each of KNOWN_GITHUB) assert.ok(ids.includes(each.rule), `the known list names ${each.rule}, which is not a rule on GitHub`);

  // The runs reach what the rules are about.
  if (ONE === undefined) {
    for (const what of [...WANTED, ...(LONG ? WANTED_LONG : [])]) assert.ok(what.split("|").some((each) => (seen.get(each) ?? 0) > 0), `the runs never reached ${what}`);
  }
});

it("a run of two machines on GitHub replays the same: the steps drawn for seed 5, given again, fail and reach the same", async () => {
  const drawn = await playMulti(5, { ...optionsOf(5), trace: false });
  const again = await playMulti(5, { ...optionsOf(5), trace: false }, undefined, drawn.actions);
  assert.deepEqual(again.failures, drawn.failures);
  assert.deepEqual(again.seen, drawn.seen);
});
