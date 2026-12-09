// Seeds 361 to 480 of the multiplayer profile with 150 steps and the default settings, in a file of its own so they play in parallel with
// the other multiplayer files (#304). Long run only (SCOPESOUP_LONG=1, `pnpm test:long`). By default only the seeds below that pin what
// those runs found.

import { it } from "node:test";
import { checkMultiRuns, holds150, seedsFrom } from "./multiRuns.ts";

const LONG = process.env.SCOPESOUP_LONG === "1" && !process.env.SCOPESOUP_SIM_SEED;

it("multiplayer runs, seeds 361 to 480 with 150 steps, keep the rules apart from the known failures (long run only)", { skip: !LONG }, async (t) => {
  const runs = seedsFrom(361, 480).map((seed) => ({ seed, long: false, steps: 150 }));
  const { steps } = await checkMultiRuns(runs);
  t.diagnostic(`${runs.length} runs, ${steps} steps`);
});

// A hand-over whose push had failed, merged by a person: the Item closed as done with its job still owing the push of work that was on
// main already (#304). H6 failed on seed 403.
it("seed 403: a merge by a person ends the push its job owed (#304)", async () => {
  await holds150([403], ["H6"]);
});

// A triage's blocker read at a sync between two ticks, and closed by a person before the next one (#304). F1 failed on seed 387.
it("seed 387: a wait for a blocker that began and ended between two ticks needs no word from the tick (#304)", async () => {
  await holds150([387], ["F1"]);
});

// A park appended after another board's close, which its triage had not read: open again after a reopen, with no job waiting on it
// (#304). A3 failed on seed 436.
it("seed 436: a question appended after a close is ended by it (#304)", async () => {
  await holds150([436], ["A3"]);
});

// A release of a person's hold (seed 445) and a reopen (seed 453) on another board, read at a fetch between a restart and its first tick:
// G1 took them for the restart's doing (#304).
it("seeds 445 and 453: what another board changed, read before the first tick after a restart, is not the restart's (#304)", async () => {
  await holds150([445, 453], ["G1"]);
});

// An implementor told to commit and stop merged anyway, its session over before a person's Triage pick on another board reached it: the
// pick dropped its result and with it the escalation of the merge (#485). E4 failed on seed 384.
it("seed 384: an untold merge is escalated though a Triage pick dropped the session's result (#485)", async () => {
  await holds150([384], ["E4"]);
});

// A park's question and its session line owed in the second the claim was written, the session line a millisecond on: the flush took the
// claim for older than that line and held both back, the claim kept for good on a wait for a person (#485). M9 failed on seed 402.
it("seed 402: lines owed in the second of the claim are written under it (#485)", async () => {
  await holds150([402], ["M9"]);
});

// Laptop-b read A-3's log while its question about a split was answered and no size was set: a triage to propose the split came next.
// A person's medium size read later did not make it read the log again, and it started that triage (#485). M16 failed on seed 453.
it("seed 453: a person's size read after the log was read takes an answered split question to implement (#485)", async () => {
  await holds150([453], ["M16"]);
});
