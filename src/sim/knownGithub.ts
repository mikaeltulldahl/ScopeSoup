// The GitHub profile's known failures (`github.property.test.ts`, two machines): a rule of `githubRules.ts` or `multiRules.ts` on one
// seed of the long or the normal run, and one line. Matched as in `known.ts`, the rule and the seed together; an entry that no longer
// fails comes off. Found when the second machine became a real one (#543); its next step sorts them.

import type { Known } from "./known.ts";

export const KNOWN_GITHUB: Known[] = [
  // The lane of a claim that ran out by this machine's clock is not worked out again until GitHub is read.
  { rule: "A1", seed: 3, long: false, what: "as seed 4" },
  { rule: "A1", seed: 3, long: true, what: "as seed 4" },
  { rule: "A1", seed: 4, long: false, what: "a blocked Item stays In progress after another machine's claim on it ran out, until the next read" },
  { rule: "A1", seed: 4, long: true, what: "a blocked Item stays In progress after another machine's claim on it ran out, until the next read" },
  { rule: "A1", seed: 10, long: true, what: "as seed 4" },
  { rule: "A1", seed: 12, long: true, what: "as seed 4" },
  { rule: "A1", seed: 15, long: true, what: "as seed 4" },
  { rule: "A1", seed: 31, long: true, what: "as seed 4" },
  { rule: "A1", seed: 51, long: true, what: "as seed 4" },
  { rule: "A1", seed: 58, long: true, what: "as seed 4" },
  // A question another machine's triage asks about an Item does not stop a job between two steps here.
  { rule: "A1", seed: 20, long: true, what: "the job here goes on to its next step beside another machine's open question on the Item, and the card asks for the answer" },
  { rule: "A1", seed: 53, long: true, what: "as seed 20" },
  // A park that is not a question is only a comment in words there: no other machine reads from it that the Item waits for a person.
  { rule: "M9", seed: 6, long: false, what: "an implementor's escalation on one machine lets its claim go, and the other machine starts the Item again from triage" },
  { rule: "M9", seed: 6, long: true, what: "an implementor's escalation on one machine lets its claim go, and the other machine starts the Item again from triage" },
  { rule: "M9", seed: 14, long: true, what: "as seed 6" },
  { rule: "M9", seed: 22, long: true, what: "as seed 6" },
  { rule: "M9", seed: 33, long: true, what: "as seed 6" },
  { rule: "M9", seed: 41, long: true, what: "as seed 6" },
  { rule: "M9", seed: 42, long: true, what: "as seed 6" },
  { rule: "M9", seed: 48, long: true, what: "as seed 6" },
  { rule: "M9", seed: 53, long: true, what: "as seed 6" },
  { rule: "M9", seed: 59, long: true, what: "as seed 6" },
  { rule: "M9", seed: 12, long: true, what: "as seed 6, with a triage that said not ready" },
  { rule: "M9", seed: 60, long: true, what: "as seed 12" },
  { rule: "M9", seed: 21, long: true, what: "as seed 6, with a question whose needs-decision label GitHub did not take" },
  { rule: "M9", seed: 15, long: true, what: "a person assigned on GitHub during a triage: the machine's own claim stays in the record while the Item waits for answers" },
  // A job that another machine's work or answer has overtaken stays where it was.
  { rule: "A7", seed: 2, long: false, what: "the job stays parked though everything it asked is answered or deleted, while the other machine holds the Item" },
  { rule: "A7", seed: 2, long: true, what: "the job stays parked though everything it asked is answered or deleted, while the other machine holds the Item" },
  { rule: "A7", seed: 14, long: true, what: "as seed 2" },
  { rule: "P7", seed: 38, long: true, what: "the job stays parked on a rewrite that a newer question or rewrite of the other machine has replaced" },
  { rule: "P7", seed: 42, long: true, what: "as seed 38" },
  { rule: "P7", seed: 11, long: true, what: "a triage taken again on one machine says not ready, and its older rewrite stays on the issue with no job to decide it" },
  { rule: "H1", seed: 11, long: true, what: "the rewrite of P7 on this seed keeps the Item waiting for ever" },
  { rule: "J2", seed: 14, long: true, what: "a machine's claim takes an Item in Backlog out of that lane on the board: here the step after an accepted rewrite" },
  { rule: "J2", seed: 21, long: true, what: "as seed 14" },
  { rule: "J2", seed: 39, long: true, what: "as seed 14, with a triage a person picked, which says that the Item stays in Backlog" },
  { rule: "M11", seed: 7, long: true, what: "a person's move back to To do is not in the record: another machine rebuilds the job and implements with no new triage" },
  { rule: "M13", seed: 53, long: true, what: "a rewrite made from the old description is posted after a person changed it on GitHub, and Accept writes over the change" },
  { rule: "A6", seed: 35, long: true, what: "the tick that settles a rewrite accepted on the other board says that nothing is ready; the next tick starts the Item" },
  { rule: "A6", seed: 27, long: true, what: "as seed 35" },
  { rule: "G1", seed: 42, long: true, what: "a refused answer brought the other board's answers just before a restart, and the first tick follows them; a sync there does the same" },
];
