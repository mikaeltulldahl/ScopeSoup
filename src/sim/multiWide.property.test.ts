// More runs of the multiplayer profile, in a file of its own so they play in parallel with multi.property.test.ts (a test file is the
// unit that runs in parallel). With SCOPESOUP_LONG=1 (`pnpm test:long`): seeds 61 to 120 with 150 steps and the default settings
// (#284). By default only the seeds below that pin what those runs found.

import { it } from "node:test";
import { checkMultiRuns, holds150, seedsFrom } from "./multiRuns.ts";

const LONG = process.env.SCOPESOUP_LONG === "1" && !process.env.SCOPESOUP_SIM_SEED;

it("multiplayer runs, seeds 61 to 120 with 150 steps, keep the rules apart from the known failures (long run only)", { skip: !LONG }, async (t) => {
  const runs = seedsFrom(61, 120).map((seed) => ({ seed, long: false, steps: 150 }));
  const { steps } = await checkMultiRuns(runs);
  t.diagnostic(`${runs.length} runs, ${steps} steps`);
});

// A person's Triage pick over work an implementor began, and the triage after it found the Item blocked: the job went with its worktree
// and claim without pushing, and another machine started on main without that work (#284). M10 failed on seed 63.
it("seed 63: a triage that finds the Item blocked pushes the work only here before the job goes (#284)", async () => {
  await holds150([63], ["M10"]);
});

// A session cut off and resumed while another machine, whose claim had run out, pushed its work: the resume went on without it (#284).
// M10 failed on seed 84.
it("seed 84: a resumed session is brought up to the work another machine pushed meanwhile (#284)", async () => {
  await holds150([84], ["M10"]);
});

// A park answered on another board, its next park in the same second answered there too: A3 took the second answer for the first,
// matching answers by time and text rather than by set (#284). A3 failed on seed 78.
it("seed 78: an answer to the second park of one instant on another board is told from the first (#284)", async () => {
  await holds150([78], ["A3"]);
});

// A question that could not be posted while the remote was down; another machine took the Item meanwhile and asked a person; the post
// went through later as a second machine's question on the same input (#284). M9 failed on seed 107.
it("seed 107: a park whose question is still to be posted is dropped once another machine went on with the Item (#284)", async () => {
  await holds150([107], ["M9"]);
});

// Another machine's person closed an Item while this machine's tick asked a duplicate question naming it, and wrote other Items' questions
// on it (#284). B4 and A3 failed on seed 112.
it("seed 112: a duplicate question about an Item closed elsewhere is withdrawn, and nothing is written on a closed Item (#284)", async () => {
  await holds150([112], ["B4", "A3"]);
});
