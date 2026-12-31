// The measurement of #542 (`withoutJob.ts`) must not change the run it looks at.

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
  // An Item with an agent at work must keep its job.
  assert.ok(found.some((each) => (each.local.session ?? 0) > 0), "no Item with a session was left as it is");
  // Known to be only in the job: which text and which commit of main a triage has read.
  assert.ok(found.some((each) => each.differences.some((difference) => difference.kind === "job.triaged")), "job.triaged was not missed");
});
