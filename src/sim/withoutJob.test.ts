// The measurement of #542 (`withoutJob.ts`) reads the world and changes nothing in it.

import assert from "node:assert/strict";
import { it } from "node:test";
import { optionsFor, play } from "./play.ts";
import type { Compared } from "./withoutJob.ts";
import { compareWithoutJobs } from "./withoutJob.ts";

it("a run goes the same with the comparison after every step, and it finds what is known to be kept only in the job", async () => {
  const options = optionsFor(3, false, 60);
  const plain = await play(3, options, undefined, []);
  const found: Compared[] = [];
  const looked = await play(3, { ...options, look: (world) => found.push(compareWithoutJobs(world)) }, undefined, []);
  assert.deepEqual(looked.actions, plain.actions);
  assert.deepEqual(looked.events, plain.events);
  assert.ok(found.some((each) => each.compared.length > 0), "no Item was compared");
  // A session is something local: its Item keeps its job.
  assert.ok(found.some((each) => (each.local.session ?? 0) > 0), "no Item with a session was left as it is");
  // What a triage read is in no line (the texts and main of its start).
  assert.ok(found.some((each) => each.differences.some((difference) => difference.kind === "job.triaged")), "job.triaged was not missed");
});
