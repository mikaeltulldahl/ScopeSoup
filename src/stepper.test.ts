// The Item page shows questions and implementors' decisions one at a time (web/src/stepper.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { clampStep, firstOpen, keyStep, nextOpen, step, stepsOnLeave, stepsOnPick, stepTitle } from "../web/src/stepper.ts";

test("the arrows step back and on and stop at the ends; a shorter list keeps the index inside it", () => {
  assert.equal(step(0, 4, 1), 1);
  assert.equal(step(3, 4, 1), 3);
  assert.equal(step(0, 4, -1), 0);
  assert.equal(step(2, 4, -1), 1);
  assert.equal(step(7, 4, -1), 2);
  assert.equal(clampStep(5, 2), 1);
  assert.equal(clampStep(-1, 2), 0);
  assert.equal(clampStep(3, 0), 0);
  assert.equal(step(0, 1, 1), 0);
});

test("the panel opens at the first one not answered, or the first when all are", () => {
  assert.equal(firstOpen([true, false, false]), 1);
  assert.equal(firstOpen([true, true]), 0);
  assert.equal(firstOpen([]), 0);
});

test("left and right keys step, but not in a text box or with a modifier held", () => {
  const button = { tagName: "BUTTON" };
  assert.equal(keyStep("ArrowLeft", button, false), -1);
  assert.equal(keyStep("ArrowRight", button, false), 1);
  assert.equal(keyStep("ArrowUp", button, false), 0);
  assert.equal(keyStep("ArrowRight", { tagName: "textarea" }, false), 0);
  assert.equal(keyStep("ArrowRight", { tagName: "INPUT" }, false), 0);
  assert.equal(keyStep("ArrowRight", { tagName: "DIV", isContentEditable: true }, false), 0);
  assert.equal(keyStep("ArrowRight", button, true), 0);
  assert.equal(keyStep("ArrowRight", null, false), 1);
});

test("the counter names the position, and only the noun when there is one", () => {
  assert.equal(stepTitle("Question", 1, 4), "Question 2 of 4");
  assert.equal(stepTitle("Decision", 0, 1), "Decision");
  assert.equal(stepTitle("Question", 9, 3), "Question 3 of 3");
});

test("once one is answered the next not answered shows: on after it, then back before it, none when all are", () => {
  assert.equal(nextOpen([true, false, false], 0), 1);
  assert.equal(nextOpen([true, true, false], 1), 2);
  assert.equal(nextOpen([false, true, true], 2), 0);
  // The one just answered is skipped whatever the list says of it yet (the pick is saved before the page shows it).
  assert.equal(nextOpen([false, false, false], 0), 1);
  assert.equal(nextOpen([true, true, false], 2), null);
  assert.equal(nextOpen([false], 0), null);
});

test("a pick steps on only for a single-choice question not answered before; leaving Other needs words", () => {
  assert.equal(stepsOnPick(false, false), true);
  assert.equal(stepsOnPick(false, true), false);
  assert.equal(stepsOnPick(true, false), false);
  assert.equal(stepsOnLeave(false, false, "my words"), true);
  assert.equal(stepsOnLeave(false, false, "  "), false);
  assert.equal(stepsOnLeave(false, true, "words"), false);
  assert.equal(stepsOnLeave(true, false, "words"), false);
});
