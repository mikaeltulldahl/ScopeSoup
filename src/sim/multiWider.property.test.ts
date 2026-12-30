// Seeds 241 to 360 of the multiplayer profile with 150 steps and the default settings, in a file of its own so they play in parallel with
// multi.property.test.ts and multiWide.property.test.ts (#299). Long run only (SCOPESOUP_LONG=1, `pnpm test:long`). By default only the
// seeds below that pin what those runs found.

import { it } from "node:test";
import { checkMultiRuns, holds150, seedsFrom } from "./multiRuns.ts";

const LONG = process.env.SCOPESOUP_LONG === "1" && !process.env.SCOPESOUP_SIM_SEED;

it("multiplayer runs, seeds 241 to 360 with 150 steps, keep the rules apart from the known failures (long run only)", { skip: !LONG }, async (t) => {
  const runs = seedsFrom(241, 360).map((seed) => ({ seed, long: false, steps: 150 }));
  const { steps } = await checkMultiRuns(runs);
  t.diagnostic(`${runs.length} runs, ${steps} steps`);
});

// A triage's rewrite that changes nothing, parked on one link proposal; another board closed the linked Item, and the tick here withdrew
// the proposal and went on to implement, leaving the park's question line open in the Item's log (#485). A3 and B4 failed on seed 272.
it("seed 272: a withdrawn link proposal that leaves nothing to ask ends its question line (#485)", async () => {
  await holds150([272], ["A3", "B4"]);
});

// A claim in the tick read A-1 from the remote, where another machine had parked it on a question: one more Item waited for a person,
// but the tick's count, read before, did not have it, and the next new triage started over the cap (#485). D9 failed on seed 243.
it("seed 243: an Item a claim finds waiting for a person counts against the cap in the same tick (#485)", async () => {
  await holds150([243], ["D9"]);
});

// A rewrite parked on a question and a link proposal; a person answered the question by its index, then the linked Item was closed and
// the tick withdrew the proposal and parked the rewrite again as a new set, asking the answered question again (#489). Q1 failed on seed 321.
it("seed 321: a question answered under a park whose link proposal is withdrawn is not asked again (#489)", async () => {
  await holds150([321], ["Q1"]);
});

// A renewal that could not be shared, the remote moving at each push, was taken for a claim lost to another machine: the work here stopped
// and a person was asked, though nobody else had the Item (#565). A2 failed on seed 332, and M9 on seed 335.
it("seeds 332 and 335: a claim that could not be shared is tried again, not given up (#565)", async () => {
  await holds150([332, 335], ["A2", "M9"]);
});
