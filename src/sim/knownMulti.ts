// The multiplayer profile's known failures (`multi.ts`): a rule (across machines, of `multiRules.ts`, or a single-machine rule of
// `rules.ts` that fails only with several machines) on one seed of the long or the normal run, and one line. Kept apart from
// `known.ts` so the two lists are merged and shrunk on their own; matched as there, the rule and the seed together. An entry that no
// longer fails comes off. Each entry names its issue.

import type { Known } from "./known.ts";

// Long seed 1's A3 (#261, a question line folded as open while its asker's job had moved on, the log ordered by skewed
// clocks) is no longer reached since a wait for answers lets its claim go (#271): the run plays differently, the cause is not fixed,
// and #261 stays open.
export const KNOWN_MULTI: Known[] = [
  // Pre-existing (#285): two boards answer one park at once; the second's accept writes the description another machine's new rewrite
  // then equals, and that rewrite is still shown to accept. The race is on main too; #282's changes only make long seed 29 reach it.
  // Take this entry off when #285 is fixed.
  { rule: "B7", seed: 29, long: true, what: "a parked rewrite that another board's accept made equal to the description is still shown (#285)" },
];
