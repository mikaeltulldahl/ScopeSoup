// How the board's cards glide (web/src/flip.ts, #372): one movement for a vote, an Undo, a drop and a refresh; the card a
// person moved on top; nothing glides from or to a box that was never measured.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { GLIDE_MS, glideBetween, liftCard, measured, resetLift, topCard } from "../web/src/flip.ts";

beforeEach(() => resetLift());

const box = (x: number, y: number) => ({ x, y, w: 200, h: 60 });

test("flip: the card a person moved (a vote, a drop, an Undo) is drawn on top, even when the other one travels as far", () => {
  const glides = [{ key: "a", dx: 0, dy: 80 }, { key: "b", dx: 0, dy: -80 }];
  liftCard("b", 1000);
  assert.equal(topCard(glides, 1001), "b");
  liftCard("a", 1000);
  assert.equal(topCard(glides, 1001), "a");
});

test("flip: without a lift the card that travels furthest is on top; a stale lift is forgotten, a used one lasts its glide", () => {
  const glides = [{ key: "a", dx: 0, dy: 40 }, { key: "b", dx: 0, dy: -120 }];
  assert.equal(topCard(glides, 1), "b");
  liftCard("a", 1000);
  assert.equal(topCard(glides, 1000 + 10_000), "b");
  liftCard("a", 1000);
  assert.equal(topCard(glides, 1001), "a");
  // A render that restarts the glides keeps it on top while it glides (each restart glides GLIDE_MS again); then it is spent.
  assert.equal(topCard(glides, 1100), "a");
  assert.equal(topCard(glides, 1100 + GLIDE_MS + 1), "b");
  assert.equal(topCard([], 1), undefined);
  // A lift waits through glides that do not move its card (the drag's own, say) until the one that does.
  liftCard("c", 1000);
  assert.equal(topCard(glides, 1001), "b");
  assert.equal(topCard([{ key: "c", dx: 0, dy: 5 }, ...glides], 1002), "c");
});

test("owner's case: Undo animates as a vote does: one duration for every glide, whatever moved the card", () => {
  // There is one duration and nothing to pick it from: a vote, an Undo, a drop and a refresh all glide GLIDE_MS.
  assert.ok(GLIDE_MS >= 300 && GLIDE_MS <= 400);
  const vote = glideBetween("a", box(0, 0), box(0, 70));
  const undo = glideBetween("a", box(0, 70), box(0, 0));
  assert.deepEqual([vote, undo], [{ key: "a", dx: 0, dy: -70 }, { key: "a", dx: 0, dy: 70 }]);
});

test("owner's case: nothing glides from or to a box that was never measured (the card that flew to the top-left corner)", () => {
  // A detached or hidden element measures 0 × 0 at the window's corner: no glide starts from it or ends at it.
  const nowhere = { x: 0, y: 0, w: 0, h: 0 };
  assert.equal(measured(nowhere), false);
  assert.equal(measured(undefined), false);
  assert.equal(glideBetween("a", nowhere, box(300, 400)), undefined);
  assert.equal(glideBetween("a", box(300, 400), nowhere), undefined);
  assert.equal(glideBetween("a", undefined, box(300, 400)), undefined);
  assert.equal(glideBetween("a", box(300, 400), { x: Number.NaN, y: 0, w: 10, h: 10 }), undefined);
  // A card that has not moved does not glide; one that has glides from its old place.
  assert.equal(glideBetween("a", box(300, 400), box(300.5, 400)), undefined);
  assert.deepEqual(glideBetween("a", box(300, 396), box(300, 400)), { key: "a", dx: 0, dy: -4 });
});
