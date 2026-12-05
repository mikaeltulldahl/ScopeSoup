// How the board's cards glide (web/src/flip.ts): a voted card passes on top of the one it overtakes, and slowly.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { GLIDE_MS, glideTime, liftCard, resetLift, topCard, VOTE_GLIDE_MS } from "../web/src/flip.ts";

beforeEach(() => resetLift());

test("flip: the card voted on is drawn on top, even when the other one travels as far", () => {
  const glides = [{ key: "a", dx: 0, dy: 80 }, { key: "b", dx: 0, dy: -80 }];
  liftCard("b", 1000);
  assert.equal(topCard(glides, 1001), "b");
  liftCard("a", 1000);
  assert.equal(topCard(glides, 1001), "a");
});

test("flip: without a vote the card that travels furthest is on top; a stale lift is forgotten", () => {
  const glides = [{ key: "a", dx: 0, dy: 40 }, { key: "b", dx: 0, dy: -120 }];
  assert.equal(topCard(glides, 1), "b");
  liftCard("a", 1000);
  assert.equal(topCard(glides, 1000 + 10_000), "b");
  assert.equal(topCard([], 1), undefined);
});

test("flip: a vote's glide is slow, any other is quick", () => {
  const glides = [{ key: "a", dx: 0, dy: 40 }];
  assert.equal(glideTime(glides, 1), GLIDE_MS);
  liftCard("a", 1);
  assert.equal(glideTime(glides, 2), VOTE_GLIDE_MS);
  // Once used it is spent.
  assert.equal(glideTime(glides, 3), GLIDE_MS);
  assert.ok(VOTE_GLIDE_MS >= 500 && VOTE_GLIDE_MS > GLIDE_MS * 2);
});
