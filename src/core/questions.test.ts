import assert from "node:assert/strict";
import { test } from "node:test";
import { earlierPark } from "./questions.ts";

// #337 step 5: pinned before `Job.parks` is derived. `earlierPark` compares the park number of a question's set (`<n>@<time>`) with the
// job's count, and only the number: a repeated number with another time is the same park to it. So the count must only ever grow.
test("an earlier park is told by its set's number alone, below the job's count, or equal once the job no longer waits", () => {
  const T1 = "2026-11-18T10:00:00.000Z";
  const T2 = "2026-11-18T11:00:00.000Z";
  assert.equal(earlierPark({ set: `2@${T1}` }, 3), true);
  assert.equal(earlierPark({ set: `3@${T1}` }, 3), false, "the park the job waits on");
  assert.equal(earlierPark({ set: `3@${T1}` }, 3, false), true, "the job's last park, settled");
  assert.equal(earlierPark({ set: `3@${T2}` }, 3, false), true, "the time is not read: another park with the same number counts as settled too");
  assert.equal(earlierPark({ set: `4@${T1}` }, 3, false), false, "a newer park (another machine's) still asks");
  assert.equal(earlierPark({}, 3), false, "a line with no set");
  assert.equal(earlierPark({ set: `1@${T1}` }, undefined), false, "a job that never parked here");
});
