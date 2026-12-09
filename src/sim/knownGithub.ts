// The GitHub profile's known failures (`github.property.test.ts`): a rule of `githubRules.ts` on one seed of the long or the normal
// run, and one line. Matched as in `known.ts`, the rule and the seed together; an entry that no longer fails comes off.

import type { Known } from "./known.ts";

export const KNOWN_GITHUB: Known[] = [
  // Another machine's Scope Soup claims a blocked Item: GitHub reads an agent's claim as under way, so the board shows it In progress,
  // while W puts the blocker first (decision 3). Which one is right is a choice to make.
  { rule: "A1", seed: 4, long: false, what: "a blocked Item another machine claimed shows In progress while W says blocked" },
  { rule: "A1", seed: 4, long: true, what: "as in the normal run" },
  { rule: "A1", seed: 31, long: true, what: "as seed 4" },
  { rule: "A1", seed: 60, long: true, what: "as seed 4" },
  // A person deletes the answer comment the board posted for them: the question reads open again on GitHub, while the work went on from
  // the answer, which lives in that comment only. Whether to ask again, post the answer again or hold the work is a choice to make.
  { rule: "A3", seed: 26, long: true, what: "an answer comment deleted on GitHub opens its question again after the work went on" },
  // A question post answered 502 though it was made, and the retry's check of the comments was answered from before it: the questions
  // are posted twice. Whether GitHub's comment list lags a write like that, and how long a retry should wait for it, is not settled.
  { rule: "P2", seed: 28, long: true, what: "questions posted twice after a 502 whose post landed and a stale read of the comments" },
  { rule: "P3", seed: 28, long: true, what: "as P2" },
  { rule: "A3", seed: 28, long: true, what: "the second set of questions, from P2, is open with no job asking it" },
];
