// More runs of the multiplayer profile, in a file of its own so they play in parallel with multi.property.test.ts (a test file is the
// unit that runs in parallel). With SCOPESOUP_LONG=1 (`pnpm test:long`): seeds 61 to 240 with 150 steps and the default settings
// (#284, #290: about as long as the long runs of multi.property.test.ts, which play beside it). By default only the seeds below that pin
// what those runs found.

import assert from "node:assert/strict";
import { it } from "node:test";
import { multiOptionsFor, playMulti } from "./multi.ts";
import { checkMultiRuns, holds150, seedsFrom } from "./multiRuns.ts";

const LONG = process.env.SCOPESOUP_LONG === "1" && !process.env.SCOPESOUP_SIM_SEED;

it("multiplayer runs, seeds 61 to 240 with 150 steps, keep the rules apart from the known failures (long run only)", { skip: !LONG }, async (t) => {
  const runs = seedsFrom(61, 240).map((seed) => ({ seed, long: false, steps: 150 }));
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

// A triage that ran while its claim ran out (the clock jumped): another machine took the Item and parked on a question; the session here
// then ended and posted its own question beside it (#290). A3 failed on seed 199; on seed 239 the stale triage posted its question on an
// Item another machine had closed, and it stayed open after a reopen.
it("seeds 199 and 239: a session whose claim ran out claims again before its result is taken, and goes when another machine took the Item (#290)", async () => {
  await holds150([199, 239], ["A3"]);
});

// A person moved the Item to Backlog on another board while its triage ran here; the triage then parked on a question and the job was
// dropped for the Backlog, its question left open (A3). Then a person's pick on another board, carried out at a fetch between a restart
// and the first tick, was taken for the restart's doing (G1, a rule that was too narrow; also seed 222). Seed 169.
it("seeds 169 and 222: a park dropped for a Backlog move elsewhere ends its question, and a pick read before the first tick is not the restart's (#290)", async () => {
  await holds150([169, 222], ["A3", "G1"]);
});

// A settled rewrite whose claim could not be written (the remote kept moving) waited, and the status line said only that another Item
// waited for a timer (#290). A6 failed on seed 145.
it("seed 145: the status line names an Item whose job could not claim it (#290)", async () => {
  await holds150([145], ["A6"]);
});

// A Triage move carried out while the Item's push was refused: the step after the triage waited a moment, and the card showed the push
// that fails, which comes before the timed waits' words (#271). A1 was too narrow (#293). Seed 82.
it("seed 82: a push that fails is said ahead of the pause before the next step (#293)", async () => {
  await holds150([82], ["A1"]);
});

// A stale job here on an Item another machine holds was dropped as the tick tried to start it, yet the tick's list of busy Items, read
// before, still held it: the next Item, linked to it, waited for it, while the board said it waited only for a slot (#293). A6 failed
// on seed 135.
it("seed 135: a job dropped for another machine earlier in the tick holds back no Item for the same files (#293)", async () => {
  await holds150([135], ["A6"]);
});

// A person closed an Item on another board while its change was in a batch the queue was checking here: the drain went on and pushed it
// after a reopen, and the Item's next change merged again (E5, #299). Then an answer on this board to another machine's park released
// the job here, parked on its own question, which stayed open (A3). And an Item closed and reopened elsewhere while this machine's job
// waited on a question, read by a fetch: the next tick settles it (A3 was too narrow). Seeds 342, 314 and 326.
it("seeds 342, 314 and 326: a change that left leaves the queue's batch, an answer to another park keeps the job, a reopen read by a fetch (#299)", async () => {
  await holds150([342], ["E5"]);
  await holds150([314, 326], ["A3"]);
});

// A job rebuilt from the log on a machine whose branch lacked the work (only on the machine that made it, its push refused) took the
// branch, still at main, for a person's merge and closed the Item as Done (A5, #299). Then a person's claim on a change the queue has: it
// stayed in the queue, which could merge it while the person worked on it; the next tick takes it out now (A1, #306), and its job waits
// for the drain under way (A5). And a session's merge read on a branch still at main, the work only on the machine that made it (A5,
// #306). Seed 29 with the long settings and 400 steps.
it("seed 29 (long settings): a branch without the work is no person's merge, and a claim takes a change out of the queue (#299, #306)", async () => {
  const result = await playMulti(29, { ...multiOptionsFor(29, true, 400) });
  // A3 (#296): an answer on this board while the implementor wrapped up, before its question's post went through, releases the job once
  // the hold ends, without waiting for the question line to be read back.
  const failed = result.failures.filter((failure) => failure.rule === "A5" || failure.rule === "A1" || failure.rule === "A3");
  assert.deepEqual(failed.map((failure) => `${failure.rule}: ${failure.message}`), [], failed[0] ? result.reports.get(failed[0].rule) : "");
});

// Another board accepted a rewrite and changed the description; this machine's park of other Items' questions, a rewrite that proposes no
// text, then refused every Accept as written over a changed description, and the person was asked again and again (#296). B7 failed on
// seed 264 with 150 steps.
it("seed 264: Accept of a rewrite that proposes no text writes none, so a description changed elsewhere does not refuse it (#296)", async () => {
  await holds150([264], ["B7", "M5"]);
});

// An Item held elsewhere counted as begun by a failed implement session line (no process backed it after a restart), while that
// machine's job still waited at its first implement step for this machine's Item: each waited for the other (#296). H1 failed on seed 178.
it("seed 178: two machines' Items that name the same files do not wait for each other (#296)", async () => {
  await holds150([178], ["H1"]);
});

// A machine that took over a review could not find the work on its branch and asked a person, without a claim, while the machine at
// work on the Item still held it by its own clock; and the work was only not brought there, as the Item was opened again since (#618).
// M9 failed on seed 104.
it("seed 104: a machine that takes a review over brings the pushed work, and asks a person only once it holds the Item (#618)", async () => {
  await holds150([104], ["M9"]);
});
