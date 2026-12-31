// Plays random runs and counts what a machine would forget without its own notes on an Item, the job (`withoutJob.ts`, #542):
//
//   node src/sim/withoutJobRuns.ts one|several|github <first seed> <last seed> [steps]
//
// prints one JSON object with, for each kind of difference, the runs it was seen in, how often it began, and one example. Look at `stays`
// first: how often it was still there after a tick with everything of the Item read, so forgotten for good. The program keeps the job today,
// so this is no bug in it. The others may only be a machine not up to date.

import { pathToFileURL } from "node:url";
import { multiActionText, multiGithubOptionsFor, multiOptionsFor, playMulti } from "./multi.ts";
import { actionText, optionsFor, play } from "./play.ts";
import type { Difference } from "./withoutJob.ts";
import { compareWithoutJobs } from "./withoutJob.ts";
import type { SimWorld } from "./world.ts";

interface Example extends Difference {
  seed: number;
  step: number;
  machine: string;
  after: string;
}

export interface Kind {
  /** The seeds of the runs it was seen in, and in `staysRuns` of those it stayed in. */
  runs: number[];
  times: number;
  stays: number;
  staysRuns: number[];
  example: Example;
}

export interface Tally {
  runs: number;
  /** How many Items had their job taken away, added up over all steps. */
  compared: number;
  /** The same for Items that kept their job, by what is only on the machine. */
  local: Record<string, number>;
  /** Each step at which the comparison itself failed, with the error. Its differences are not counted. */
  threw: string[];
  kinds: Record<string, Kind>;
}

/** No rule has this name, so `playMulti` checks none: a broken rule must not end a run that is only measured. */
const NO_RULE = "none";

export type Profile = "one" | "several" | "github";

export async function measure(profile: Profile, seeds: readonly number[], steps: number): Promise<Tally> {
  const tally: Tally = { runs: 0, compared: 0, local: {}, threw: [], kinds: {} };
  for (const seed of seeds) {
    /** The differences there now, by machine, Item and kind: whether each was there with everything read, and was counted as one that stays. */
    let open = new Map<string, { read: boolean; stays: boolean }>();
    const note = (world: SimWorld, tick: boolean, after: string): void => {
      let found: ReturnType<typeof compareWithoutJobs>;
      try {
        found = compareWithoutJobs(world);
      } catch (error) {
        tally.threw.push(`seed ${seed}, step ${world.step}: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      tally.compared += found.compared.length;
      for (const [why, n] of Object.entries(found.local)) tally.local[why] = (tally.local[why] ?? 0) + n;
      const next = new Map([...open].filter(([key]) => !key.startsWith(`${world.machine}|`)));
      for (const each of found.differences) {
        const key = `${world.machine}|${each.item}|${each.kind}`;
        const example = { ...each, seed, step: world.step, machine: world.machine, after };
        const kind = (tally.kinds[each.kind] ??= { runs: [], times: 0, stays: 0, staysRuns: [], example });
        if (!open.has(key)) kind.times++;
        if (!kind.runs.includes(seed)) kind.runs.push(seed);
        const was = open.get(key);
        const stays = was?.stays === true || (tick && (!each.unread || was?.read === true));
        if (stays && !was?.stays) {
          if (kind.stays++ === 0) kind.example = example;
          if (!kind.staysRuns.includes(seed)) kind.staysRuns.push(seed);
        }
        next.set(key, { read: was?.read === true || !each.unread, stays });
      }
      open = next;
    };
    if (profile === "one") {
      await play(seed, { ...optionsFor(seed, false, steps), look: (world, action) => note(world, action.kind === "tick", actionText(action)) }, undefined, []);
    } else {
      const options = profile === "github" ? multiGithubOptionsFor(seed, steps) : multiOptionsFor(seed, false, steps);
      await playMulti(seed, { ...options, inspect: (world, step) => note(world.machines[step.m]!.world, step.kind === "act" && step.a.kind === "tick", multiActionText(world, step)) }, undefined, undefined, NO_RULE);
    }
    tally.runs++;
  }
  return tally;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [profile, first, last, steps] = process.argv.slice(2);
  const [from, to] = [Number(first), Number(last)];
  if (!["one", "several", "github"].includes(profile ?? "") || !(to >= from)) {
    console.error("usage: node src/sim/withoutJobRuns.ts one|several|github <first seed> <last seed> [steps]");
    process.exit(2);
  }
  console.log(JSON.stringify(await measure(profile as Profile, Array.from({ length: to - from + 1 }, (_, i) => from + i), Number(steps ?? 150)), null, 1));
}
