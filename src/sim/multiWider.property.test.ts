// Seeds 241 to 360 of the multiplayer profile with 150 steps and the default settings, in a file of its own so they play in parallel with
// multi.property.test.ts and multiWide.property.test.ts (#299). Long run only (SCOPESOUP_LONG=1, `pnpm test:long`).

import { it } from "node:test";
import { checkMultiRuns, seedsFrom } from "./multiRuns.ts";

const LONG = process.env.SCOPESOUP_LONG === "1" && !process.env.SCOPESOUP_SIM_SEED;

it("multiplayer runs, seeds 241 to 360 with 150 steps, keep the rules apart from the known failures (long run only)", { skip: !LONG }, async (t) => {
  const runs = seedsFrom(241, 360).map((seed) => ({ seed, long: false, steps: 150 }));
  const { steps } = await checkMultiRuns(runs);
  t.diagnostic(`${runs.length} runs, ${steps} steps`);
});
