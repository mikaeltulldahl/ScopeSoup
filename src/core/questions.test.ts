import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ref } from "../model/types.ts";
import { asksWords, earlierPark, linkAsked, linkQuestion } from "./questions.ts";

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

test("a triage's link proposal is read back from its words, whatever the title says; another question is none", () => {
  const ref = (id: string): Ref => ({ host: "metaBranch", kind: "work", id });
  for (const type of ["blockedBy", "blocks", "related", "duplicateOf", "conflictsWith"] as const) assert.deepEqual(linkAsked(ref("A-1"), linkQuestion("A-1", type, "A-2", 'Split "A-3 blocks A-4 "')), { type, item: ref("A-2") });
  assert.equal(linkAsked(ref("A-1"), 'Is A-1 blocked by A-2 "Tide table"?'), null);
});

test("what a rewrite asks is told apart: its questions, and the links it proposes (#538)", () => {
  const link = linkQuestion("A-1", "conflictsWith", "A-2", "Tide table");
  assert.deepEqual([["a?", "b?", link, link], ["a?"], [link], []].map(asksWords), ["asks 2 questions and proposes 2 links", "asks a question", "proposes a link", ""]);
});
