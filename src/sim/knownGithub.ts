// The GitHub profile's known failures (`github.property.test.ts`): a rule of `githubRules.ts` on one seed of the long or the normal
// run, and one line. Matched as in `known.ts`, the rule and the seed together; an entry that no longer fails comes off.

import type { Known } from "./known.ts";

export const KNOWN_GITHUB: Known[] = [
  // Another machine's Scope Soup claims a blocked Item: GitHub reads an agent's claim as under way, so the board shows it In progress,
  // while W puts the blocker first (decision 3). Which one is right is a choice to make (#486: also on seeds 22 and 40 at level 4).
  { rule: "A1", seed: 4, long: false, what: "a blocked Item another machine claimed shows In progress while W says blocked" },
  { rule: "A1", seed: 4, long: true, what: "as in the normal run" },
  { rule: "A1", seed: 31, long: true, what: "as seed 4" },
  { rule: "A1", seed: 60, long: true, what: "as seed 4, at level 4 with 120 steps" },
];
