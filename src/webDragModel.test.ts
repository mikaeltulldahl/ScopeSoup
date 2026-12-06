// The board's drag as a model (web/src/dragModel.ts, #372), played without a browser: the owner's cases first, then the rules
// (one rule up and down, no flip-flopping with cards of different heights, the landing place, the lanes, the waiting look).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { CardView, LaneView } from "./core/views.ts";
import { keyMove } from "../web/src/drag.ts";
import type { DragEvent, DragState, Effect, Measured, Verdicts } from "../web/src/dragModel.ts";
import { IDLE, laneLook, reduce, restLanes, SLOP, stepSlot } from "../web/src/dragModel.ts";

const GAP = 8;
const ORDERED = ["todo", "backlog"];

/** A lane as the board measures it: cards stacked from the top with GAP between. `[key, height, inOrder]`. */
function lane(name: string, cards: readonly (readonly [string, number, boolean?])[]): Measured {
  let top = 0;
  const items = cards.map(([key, height, inOrder = true]) => {
    const item = { key, top, height, inOrder };
    top += height + GAP;
    return item;
  });
  return { lane: name, ordered: ORDERED.includes(name), closed: false, gap: GAP, items };
}

const X: Record<string, number> = { backlog: 100, todo: 400, "in-progress": 700, "in-review": 1000 };

/** A run of the model: events in, the state and every effect out. */
class Run {
  state: DragState = IDLE;
  effects: Effect[] = [];
  send(event: DragEvent): this {
    const step = reduce(this.state, event);
    this.state = step.state;
    if (step.effect) this.effects.push(step.effect);
    return this;
  }
  down(layout: readonly Measured[], grabbed: string, from: string, y: number, keys: readonly string[] = [grabbed], touch = false): this {
    return this.send({ type: "down", keys, grabbed, from, x: X[from]!, y, touch, layout });
  }
  /** The pointer at height `y` of `laneName`'s body (the bodies start at the window's top here). */
  at(laneName: string | null, y: number): this {
    return this.send({ type: "move", x: laneName ? X[laneName]! : 5, y, over: laneName ? { lane: laneName, y } : null });
  }
  /** The pointer moved one pixel at a time from `from` to `to` in a lane: the heights at which the slot moved, and where to. */
  sweep(laneName: string, from: number, to: number): { y: number; before: string | null }[] {
    const moves: { y: number; before: string | null }[] = [];
    const step = to >= from ? 1 : -1;
    for (let y = from; y !== to + step; y += step) {
      const was = this.slot();
      this.at(laneName, y);
      if (this.slot() !== was) moves.push({ y, before: this.slot()! === "none" ? null : this.slot()!.split(":")[1] === "" ? null : this.slot()!.split(":")[1]! });
    }
    return moves;
  }
  /** The slot as "lane:before" ("" before: last), "lane=" for a lane lit as a whole, "none". */
  slot(): string {
    if (this.state.phase !== "dragging") return "none";
    const target = this.state.target;
    return target.kind === "slot" ? `${target.slot.lane}:${target.slot.before ?? ""}` : `${target.lane}=`;
  }
  get phase(): DragState["phase"] {
    return this.state.phase;
  }
}

const ok: Verdicts = { backlog: { ok: true }, todo: { ok: true }, "in-progress": { ok: true }, "in-review": { ok: false, why: "nothing to review yet" } };
/** Four cards 40 high: a 0-40, b 48-88, c 96-136, d 144-184. */
const four = () => [lane("todo", [["a", 40], ["b", 40], ["c", 40], ["d", 40]]), lane("in-progress", [["p", 40]]), lane("backlog", [["x", 40], ["y", 40]]), lane("in-review", [])];

describe("drag model: the owner's cases", () => {
  test("starting a drag downwards the card does not jump: the slot stays where the card was until the pointer enters the next card", () => {
    const run = new Run().down(four(), "b", "todo", 60);
    // A few pixels: the drag starts, the slot is where b was (above c), nothing moved.
    run.at("todo", 60 + SLOP);
    assert.equal(run.phase, "dragging");
    assert.equal(run.slot(), "todo:c");
    // Down: c moves out of the way the moment the pointer enters it (c is at 96-136), not before; up: back when it enters c again
    // (now at 48-88); down again: at the same moment as the first time.
    assert.deepEqual(run.sweep("todo", 66, 110), [{ y: 96, before: "d" }]);
    assert.deepEqual(run.sweep("todo", 110, 60), [{ y: 87, before: "c" }]);
    assert.deepEqual(run.sweep("todo", 60, 110), [{ y: 96, before: "d" }]);
  });

  test("dragging upwards follows the same rule as downwards: one pixel into the neighbour's box moves it, from either side", () => {
    // c dragged up: b (48-88) moves when the pointer is one pixel into it from below, as c moved for b one pixel into it from above.
    const up = new Run().down(four(), "c", "todo", 120).at("todo", 114);
    assert.equal(up.slot(), "todo:d");
    assert.deepEqual(up.sweep("todo", 114, 20), [{ y: 87, before: "b" }, { y: 39, before: "a" }]);
    const down = new Run().down(four(), "b", "todo", 60).at("todo", 66);
    assert.deepEqual(down.sweep("todo", 66, 170), [{ y: 96, before: "d" }, { y: 144, before: null }]);
    // Mirror images: each move happens one pixel inside the card entered (b's bottom edge 88 going up, c's top edge 96 going down).
    assert.equal(88 - 87, 96 - 95);
  });

  test("the first drag after the board (re)loads never ends by itself: refreshes, re-measures and answers keep it going", () => {
    const run = new Run().down(four(), "b", "todo", 60).at("todo", 70);
    // The board is drawn again with the slot (what tore the old listeners down), a refresh adds a card above, the answers come.
    const drawn = [lane("todo", [["a", 40], ["slot", 40], ["c", 40], ["d", 40]]), lane("in-progress", [["p", 40]]), lane("backlog", [["x", 40], ["y", 40]]), lane("in-review", [])];
    drawn[0]!.items[1]!.slot = true;
    for (let i = 0; i < 5; i++) run.send({ type: "measured", layout: drawn });
    assert.equal(run.phase, "dragging");
    const refreshed = [lane("todo", [["new", 40], ["a", 40], ["slot", 40], ["c", 40], ["d", 40]]), drawn[1]!, drawn[2]!];
    refreshed[0]!.items[2]!.slot = true;
    run.send({ type: "measured", layout: refreshed }).send({ type: "verdicts", verdicts: ok });
    assert.equal(run.phase, "dragging");
    // The slot is still above c, and the rule goes on from the new layout (c is now at 144-184).
    assert.equal(run.slot(), "todo:c");
    assert.deepEqual(run.sweep("todo", 118, 150), [{ y: 144, before: "d" }]);
    // Only a release, Escape or the system's cancel ends it.
    run.at(null, 5).at("in-progress", 20).at("todo", 150);
    assert.equal(run.phase, "dragging");
    assert.deepEqual(run.effects, []);
  });

  test("the hook sets its listeners up once per lanes element, not on a dependency read during the render", () => {
    // The cause of the self-cancel: `[root.current]` is null on the first render and the element on the next, so the effect's
    // cleanup (which ended the drag) ran on the drag's own first render after a page load.
    const source = readFileSync(new URL("../web/src/boardMoves.ts", import.meta.url), "utf8");
    assert.equal(source.includes("}, [root.current]);"), false);
    assert.ok(source.includes("}, [element]);"));
  });

  test("a card dragged a few pixels up and let go over its own slot settles back in place, with no move", () => {
    const run = new Run().down(four(), "b", "todo", 60).at("todo", 54).at("todo", 53);
    assert.equal(run.slot(), "todo:c");
    run.send({ type: "up" });
    assert.equal(run.phase, "idle");
    assert.deepEqual(run.effects, [{ kind: "settle" }]);
    // The same before the answers came and after; and when let go off the lanes with the slot at home.
    const early = new Run().down(four(), "b", "todo", 60).at("todo", 54).send({ type: "verdicts", verdicts: ok }).send({ type: "up" });
    assert.deepEqual(early.effects, [{ kind: "settle" }]);
    const off = new Run().down(four(), "b", "todo", 60).at("todo", 54).at(null, 54).send({ type: "up" });
    assert.deepEqual(off.effects, [{ kind: "settle" }]);
  });
});

describe("drag model: one rule, no flip-flopping", () => {
  /** Cards of very different heights, the carried one short or tall. */
  const mixed = (): Measured[] => [lane("todo", [["s1", 30], ["tall", 160], ["s2", 30], ["mid", 80], ["s3", 30], ["big", 120]])];

  for (const carried of ["s1", "tall", "s3"]) {
    test(`carrying ${carried}: a sweep down only moves the slot down, a sweep up only up, and each card moves once per pass`, () => {
      const layout = mixed();
      const start = layout[0]!.items.find((item) => item.key === carried)!;
      const run = new Run().down(layout, carried, "todo", start.top + 5).at("todo", start.top + 5 + SLOP);
      const order = (before: string | null) => {
        const keys = restLanes(layout, new Set([carried])).todo!.cards.map((card) => card.key);
        return before === null ? keys.length : keys.indexOf(before);
      };
      const down = run.sweep("todo", start.top + 10, 600).map((move) => order(move.before));
      assert.deepEqual(down, [...down].sort((a, b) => a - b), `down: ${down}`);
      assert.equal(new Set(down).size, down.length);
      assert.equal(run.slot(), "todo:");
      const up = run.sweep("todo", 600, -10).map((move) => order(move.before));
      assert.deepEqual(up, [...up].sort((a, b) => b - a), `up: ${up}`);
      assert.equal(new Set(up).size, up.length);
      assert.equal(run.slot(), `todo:${layout[0]!.items.find((item) => item.key !== carried)!.key}`);
    });
  }

  test("a pointer that shakes by a pixel anywhere in the lane moves the slot at most once", () => {
    for (const carried of ["s1", "tall"]) {
      const layout = mixed();
      for (let y = -4; y < 560; y += 3) {
        const run = new Run().down(layout, carried, "todo", layout[0]!.items.find((item) => item.key === carried)!.top + 2);
        run.at("todo", y < 20 ? 300 : 0).at("todo", y);
        const seen = [run.slot()];
        for (let i = 0; i < 12; i++) {
          run.at("todo", y + (i % 2 === 0 ? 1 : 0));
          if (run.slot() !== seen[seen.length - 1]) seen.push(run.slot());
        }
        assert.ok(seen.length <= 2, `${carried} at ${y}: ${seen.join(" → ")}`);
      }
    }
  });

  test("the slot's rule in the steady layout: enter a card and it moves past the slot; above the first card first, below the last last", () => {
    const todo = restLanes([lane("todo", [["a", 40], ["b", 100], ["c", 40]])], new Set()).todo!;
    // Slot (40 high) at 1: a 0-40, slot 48-88, b 96-196, c 204-244.
    assert.equal(stepSlot(todo, 1, 40, 90, 96), 2);
    assert.equal(stepSlot(todo, 1, 40, 96, 150), 1, "inside b already: nothing new entered");
    assert.equal(stepSlot(todo, 1, 40, null, 150), 1, "no move in this lane yet");
    assert.equal(stepSlot(todo, 1, 40, 45, 39), 0);
    assert.equal(stepSlot(todo, 1, 40, 10, -3), 0);
    assert.equal(stepSlot(todo, 1, 40, 200, 260), 3);
    // A fast move into a card further away moves the slot past that card at once.
    assert.equal(stepSlot(todo, 0, 40, 10, 230), 3);
    assert.equal(stepSlot(restLanes([lane("todo", [])], new Set()).todo!, 0, 40, null, 50), 0);
  });
});

describe("drag model: landing and lanes", () => {
  const umbrella = (): Measured[] => [lane("todo", [["52", 40], ["41", 40], ["46", 40], ["55", 40, false], ["60", 40]]), lane("in-progress", [])];
  const todoView = (): LaneView[] => [
    { lane: "todo", title: "todo", total: 5, cards: [card("52", 1), card("41", 2), card("46", 3), card("55"), card("60", 4)] },
  ];
  function card(key: string, position?: number): CardView {
    return { key, label: key, lane: "todo", ...(position !== undefined ? { position } : {}) } as CardView;
  }

  test("the card lands exactly where the slot is: past an umbrella the server gets the next numbered card, the board the slot's place", () => {
    // 41 (48-88) dragged down into 46 (96-136): the slot goes below 46, above the umbrella 55; the same as Alt+Down.
    const run = new Run().down(umbrella(), "41", "todo", 60).at("todo", 66).at("todo", 100);
    assert.equal(run.slot(), "todo:55");
    run.send({ type: "up" });
    assert.deepEqual(run.effects, [{ kind: "move", keys: ["41"], lane: "todo", place: { before: "60", show: "55" } }]);
    assert.deepEqual(keyMove(todoView(), "41", "down"), { lane: "todo", before: "60", show: "55" });
    // To the top and to the end.
    const top = new Run().down(umbrella(), "46", "todo", 100).at("todo", 106).at("todo", 30).send({ type: "up" });
    assert.deepEqual(top.effects[0], { kind: "move", keys: ["46"], lane: "todo", place: { before: "52", show: "52" } });
    const end = new Run().down(umbrella(), "52", "todo", 10).at("todo", 16).at("todo", 300).send({ type: "up" });
    assert.deepEqual(end.effects[0], { kind: "move", keys: ["52"], lane: "todo", place: { before: null, show: null } });
  });

  test("its own lane shows the slot at once; another ordered lane opens it once the answer says it takes the card", () => {
    const run = new Run().down(four(), "b", "todo", 60).at("todo", 66);
    assert.deepEqual(laneLook(run.state, "todo"), { hidden: new Set(["b"]), slot: { before: "c", height: 40 } });
    // Backlog before the answer: grey and a spinner, the slot stays home.
    run.at("backlog", 30);
    assert.deepEqual(laneLook(run.state, "backlog"), { hidden: new Set(["b"]), look: "checking" });
    assert.equal(run.slot(), "todo:c");
    // The answer: the slot opens in Backlog where the pointer is (past x's middle: above y), and Backlog takes the card.
    run.send({ type: "verdicts", verdicts: ok });
    assert.equal(run.slot(), "backlog:y");
    assert.deepEqual(laneLook(run.state, "backlog"), { hidden: new Set(["b"]), slot: { before: "y", height: 40 }, look: "takes" });
    assert.deepEqual(laneLook(run.state, "todo"), { hidden: new Set(["b"]) });
    run.send({ type: "up" });
    assert.deepEqual(run.effects, [{ kind: "move", keys: ["b"], lane: "backlog", place: { before: "y", show: "y" } }]);
  });

  test("a lane without an order shows no slot and lights up as a whole; off the lanes the drop keeps going there", () => {
    const run = new Run().down(four(), "b", "todo", 60).at("todo", 66).send({ type: "verdicts", verdicts: ok }).at("in-progress", 10);
    assert.equal(run.slot(), "in-progress=");
    assert.deepEqual(laneLook(run.state, "in-progress"), { hidden: new Set(["b"]), look: "takes" });
    run.at(null, 10);
    assert.deepEqual(laneLook(run.state, "in-progress"), { hidden: new Set(["b"]), look: "takes" });
    run.send({ type: "up" });
    assert.deepEqual(run.effects, [{ kind: "move", keys: ["b"], lane: "in-progress" }]);
    // A card from a lane without an order keeps its slot there, and its own lane is not lit.
    const own = new Run().down(four(), "p", "in-progress", 10).at("in-progress", 20);
    assert.deepEqual(laneLook(own.state, "in-progress"), { hidden: new Set(["p"]), slot: { before: null, height: 40 } });
    own.send({ type: "up" });
    assert.deepEqual(own.effects, [{ kind: "settle" }]);
  });

  test("a lane that refuses says why; the slot goes home, and a drop there settles back with the reason", () => {
    const run = new Run().down(four(), "b", "todo", 60).at("todo", 66).send({ type: "verdicts", verdicts: ok }).at("backlog", 10).at("in-review", 10);
    assert.deepEqual(laneLook(run.state, "in-review"), { hidden: new Set(["b"]), look: "refused", why: "nothing to review yet" });
    assert.equal(run.slot(), "todo:c");
    run.send({ type: "up" });
    assert.deepEqual(run.effects, [{ kind: "settle", lane: "in-review", why: "nothing to review yet" }]);
  });

  test("dropped before the answer, the card waits where it was let go, then slides in or flies back with the reason", () => {
    const early = new Run().down(four(), "b", "todo", 60).at("todo", 66).at("backlog", 30).send({ type: "up" });
    assert.equal(early.phase, "waiting");
    assert.deepEqual(early.effects, []);
    // Meanwhile its old place keeps the slot and Backlog stays grey with its spinner.
    assert.deepEqual(laneLook(early.state, "todo"), { hidden: new Set(["b"]), slot: { before: "c", height: 40 } });
    assert.deepEqual(laneLook(early.state, "backlog"), { hidden: new Set(["b"]), look: "checking" });
    early.send({ type: "up" }).send({ type: "cancel" }).at("todo", 5);
    assert.equal(early.phase, "waiting", "nothing but the answer ends the wait");
    early.send({ type: "verdicts", verdicts: ok });
    assert.deepEqual(early.effects, [{ kind: "move", keys: ["b"], lane: "backlog", place: { before: "y", show: "y" } }]);
    const refused = new Run().down(four(), "b", "todo", 60).at("todo", 66).at("in-review", 30).send({ type: "up" }).send({ type: "verdicts", verdicts: ok });
    assert.deepEqual(refused.effects, [{ kind: "settle", lane: "in-review", why: "nothing to review yet" }]);
    // A card moved within its own lane needs nothing from the server; several carried together wait for their pages.
    const own = new Run().down(four(), "b", "todo", 60).at("todo", 66).at("todo", 100).send({ type: "up" });
    assert.deepEqual(own.effects, [{ kind: "move", keys: ["b"], lane: "todo", place: { before: "d", show: "d" } }]);
    const group = new Run().down(four(), "b", "todo", 60, ["a", "b"]).at("todo", 66).at("todo", 150).send({ type: "up" });
    assert.equal(group.phase, "waiting");
    group.send({ type: "verdicts", verdicts: ok });
    assert.deepEqual(group.effects, [{ kind: "move", keys: ["a", "b"], lane: "todo", place: { before: null, show: null } }]);
  });

  test("cards carried together: one slot as tall as all of them with the gaps between", () => {
    const run = new Run().down(four(), "b", "todo", 60, ["b", "c"]).at("todo", 66);
    assert.deepEqual(laneLook(run.state, "todo"), { hidden: new Set(["b", "c"]), slot: { before: "d", height: 88 } });
  });

  test("a press is not a drag until the pointer moves a few pixels; a finger holds still first, and a moving finger scrolls", () => {
    const click = new Run().down(four(), "b", "todo", 60).at("todo", 62).send({ type: "up" });
    assert.equal(click.phase, "idle");
    assert.deepEqual(click.effects, []);
    const finger = new Run().down(four(), "b", "todo", 60, ["b"], true).at("todo", 64);
    assert.equal(finger.phase, "pressed");
    finger.send({ type: "hold" }).at("todo", 400).at("todo", 60);
    assert.equal(finger.phase, "dragging");
    const scroll = new Run().down(four(), "b", "todo", 60, ["b"], true).at("todo", 80);
    assert.equal(scroll.phase, "idle");
    // Escape puts the card back.
    const escape = new Run().down(four(), "b", "todo", 60).at("todo", 66).at("todo", 140).send({ type: "cancel" });
    assert.deepEqual(escape.effects, [{ kind: "settle" }]);
  });

  test("owner's case: an umbrella dragged to To do goes there with no place: the lane lights as a whole, never a refusal", () => {
    const placeless: Verdicts = { ...ok, todo: { ok: true, unplaced: true } };
    const layout = [lane("backlog", [["90", 60], ["86", 40]]), lane("todo", [["81", 40], ["82", 40]]), lane("in-progress", [])];
    const run = new Run().down(layout, "90", "backlog", 20).at("backlog", 30).send({ type: "verdicts", verdicts: placeless }).at("todo", 50);
    assert.equal(run.slot(), "todo=");
    assert.deepEqual(laneLook(run.state, "todo"), { hidden: new Set(["90"]), look: "takes" });
    run.send({ type: "up" });
    assert.deepEqual(run.effects, [{ kind: "move", keys: ["90"], lane: "todo" }]);
    // Dropped before the answer: it waits, then goes with no place.
    const early = new Run().down(layout, "90", "backlog", 20).at("backlog", 30).at("todo", 50).send({ type: "up" }).send({ type: "verdicts", verdicts: placeless });
    assert.deepEqual(early.effects, [{ kind: "move", keys: ["90"], lane: "todo" }]);
    // An umbrella already in To do keeps its slot where it is: no place to move to there, and no refusal.
    const own = new Run().down(umbrella(), "55", "todo", 150).at("todo", 156);
    assert.equal(run.state.phase, "idle");
    own.sweep("todo", 156, 0);
    assert.equal(own.slot(), "todo:60");
    own.send({ type: "up" });
    assert.deepEqual(own.effects, [{ kind: "settle" }]);
  });
});
