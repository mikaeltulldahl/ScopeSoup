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
