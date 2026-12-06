// The board's drag as a model (web/src/dragModel.ts, #372), played without a browser: the owner's cases first, then the rules
// (one rule up and down, no flip-flopping with cards of different heights, the landing place, the lanes, the waiting look).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { CardView, LaneView } from "./core/views.ts";
import { keyMove } from "../web/src/drag.ts";
import type { DragEvent, DragState, Effect, Measured, Verdicts } from "../web/src/dragModel.ts";
import { IDLE, laneLook, reduce, restLanes, SLOP, stepSlot, TURN } from "../web/src/dragModel.ts";

const GAP = 8;
const ORDERED = ["todo", "backlog"];

/** A lane as the board measures it: cards stacked from the top with GAP between. `[key, height, band]`. */
function lane(name: string, cards: readonly (readonly [string, number, number?])[]): Measured {
  let top = 0;
  const items = cards.map(([key, height, band]) => {
    const item = { key, top, height, ...(band !== undefined ? { band } : {}) };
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
  /** The pointer off the lanes altogether (the header, the page's margin). */
  outside(): this {
    return this.send({ type: "move", x: 5, y: -50, over: null, inLanes: false });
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
  test("reviewer's case: past a tall card and back up inside it, the tall card moves back before the one above it", () => {
    const layout = [lane("todo", [["x", 40], ["a", 40], ["b", 120], ["c", 40]])];
    const run = new Run().down(layout, "x", "todo", 20).at("todo", 20 + SLOP);
    // Rest: a 0-40, b 48-168, c 176-216. Down into b (at 96 with the slot above it): the slot goes below b; b is then at 48-168.
    assert.deepEqual(run.sweep("todo", 26, 130), [{ y: 48, before: "b" }, { y: 96, before: "c" }]);
    // Up inside b: once the pointer has turned TURN pixels, b moves back; then a, when the pointer is in it.
    assert.deepEqual(run.sweep("todo", 129, -10), [{ y: 130 - TURN, before: "b" }, { y: 39, before: "a" }]);
  });

  test("tall and short cards, carried tall or short, up and down: every slot is reached in turn, and a turn moves one place back", () => {
    const lanes: [string, number][][] = [
      [["a", 40], ["b", 120], ["c", 40], ["d", 40]],
      [["a", 120], ["b", 40], ["c", 120]],
      [["a", 40], ["b", 40], ["c", 200], ["d", 40], ["e", 72]],
    ];
    for (const cards of lanes) {
      for (const [carried] of cards) {
        const layout = [lane("todo", cards)];
        const keys = cards.map(([key]) => key).filter((key) => key !== carried);
        const indexOf = (before: string | null) => (before === null ? keys.length : keys.indexOf(before));
        const home = cards.findIndex(([key]) => key === carried);
        const top = cards.slice(0, home).reduce((sum, [, height]) => sum + height + GAP, 0);
        const start = top + cards[home]![1] / 2;
        const end = cards.reduce((sum, [, height]) => sum + height + GAP, 0) + 60;
        const name = `${cards.map(([key, height]) => `${key}${height}`).join(" ")}, ${carried} carried`;
        // Down to the end, up to the top, down again: one place at a time, every place.
        const run = new Run().down(layout, carried, "todo", start).at("todo", start + SLOP);
        const steps = (moves: { before: string | null }[], from: number, to: number, what: string) => {
          const seen = [from, ...moves.map((move) => indexOf(move.before))];
          const want = Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + Math.sign(to - from) * i);
          assert.deepEqual(seen, want, `${name}: ${what}`);
        };
        steps(run.sweep("todo", start + SLOP, end), home, keys.length, "down");
        steps(run.sweep("todo", end, -20), keys.length, 0, "up");
        steps(run.sweep("todo", -20, end), 0, keys.length, "down again");
        // Down to each place, then turn: the next place is the one just above. And up to each place, then turn: the one just below.
        for (let k = home + 1; k <= keys.length; k++) {
          const probe = new Run().down(layout, carried, "todo", start).at("todo", start + SLOP);
          const reached = probe.sweep("todo", start + SLOP, end).find((move) => indexOf(move.before) === k)!;
          const zig = new Run().down(layout, carried, "todo", start).at("todo", start + SLOP);
          zig.sweep("todo", start + SLOP, reached.y);
          const turned = zig.sweep("todo", reached.y, -20);
          assert.equal(indexOf(turned[0]!.before), k - 1, `${name}: down to ${k}, then up`);
        }
        for (let k = home - 1; k >= 0; k--) {
          const probe = new Run().down(layout, carried, "todo", start).at("todo", start - SLOP);
          const reached = probe.sweep("todo", start - SLOP, -20).find((move) => indexOf(move.before) === k)!;
          const zag = new Run().down(layout, carried, "todo", start).at("todo", start - SLOP);
          zag.sweep("todo", start - SLOP, reached.y);
          const turned = zag.sweep("todo", reached.y, end);
          assert.equal(indexOf(turned[0]!.before), k + 1, `${name}: up to ${k}, then down`);
        }
      }
    }
  });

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
    assert.equal(stepSlot(todo, 1, 40, 96, 150), 2, "moving down inside b, the card below the slot: entered");
    assert.equal(stepSlot(todo, 1, 40, 150, 140), 1, "moving up inside b: away from it, nothing entered");
    // Slot at 2 (a 0-40, b 48-148, slot 156-196, c 204-244): turning up inside b, the card above the slot, enters it.
    assert.equal(stepSlot(todo, 2, 40, 130, 129), 1);
    assert.equal(stepSlot(todo, 2, 40, 129, 130), 2, "moving down inside b, now above the slot: away from it");
    assert.equal(stepSlot(todo, 1, 40, null, 150, undefined, true), 1, "the drag's first move enters nothing");
    assert.equal(stepSlot(todo, 1, 40, null, 150), 2, "coming back into the lane inside b enters b");
    // Within a band: the slot stops at its edges.
    const banded = restLanes([lane("todo", [["a", 40, 1], ["b", 100, 1], ["c", 40, 5]])], new Set()).todo!;
    assert.equal(stepSlot(banded, 1, 40, 200, 230, 1), 2);
    assert.equal(stepSlot(banded, 1, 40, 200, 260, 1), 2);
    assert.equal(stepSlot(banded, 3, 40, 300, -3, 5), 2);
    // Bands drawn out of order: the slot stays among the cards of its own band, never where the lower bands' count would put it.
    const mixed = restLanes([lane("todo", [["a", 40, 3], ["b", 40, 1], ["c", 40, 3], ["d", 40, 9]])], new Set()).todo!;
    assert.equal(stepSlot(mixed, 0, 40, 10, 500, 3), 3);
    assert.equal(stepSlot(mixed, 3, 40, 500, -3, 3), 0);
    assert.equal(stepSlot(todo, 1, 40, 45, 39), 0);
    assert.equal(stepSlot(todo, 1, 40, 10, -3), 0);
    assert.equal(stepSlot(todo, 1, 40, 200, 260), 3);
    // A fast move into a card further away moves the slot past that card at once.
    assert.equal(stepSlot(todo, 0, 40, 10, 230), 3);
    assert.equal(stepSlot(restLanes([lane("todo", [])], new Set()).todo!, 0, 40, null, 50), 0);
  });
});

describe("drag model: landing and lanes", () => {
  /** To do as in the demo: 52, 41, 46 ready (band 1), the umbrella 55 and 66 held (band 5), then the not triaged 81 (band 7). */
  const demo = (): Measured[] => [lane("todo", [["52", 40, 1], ["41", 40, 1], ["46", 40, 1], ["55", 40, 5], ["66", 40, 5], ["81", 40, 7]]), lane("in-progress", [])];
  const todoView = (): LaneView[] => [
    { lane: "todo", title: "todo", total: 6, cards: [card("52", 1), card("41", 1), card("46", 1), card("55", 5), card("66", 5), card("81", 7)] },
  ];
  function card(key: string, band: number): CardView {
    return { key, label: key, lane: "todo", band } as CardView;
  }

  test("a card alone in its band in its own lane: the slot stays home wherever the pointer goes, and the drop changes nothing", () => {
    const layout = [lane("todo", [["a", 40, 11], ["u", 40, 15], ["x", 40, 39], ["y", 40, 39]])];
    const run = new Run().down(layout, "u", "todo", 60).at("todo", 60 + SLOP);
    assert.deepEqual([...run.sweep("todo", 66, -20), ...run.sweep("todo", -20, 250)], []);
    assert.equal(run.slot(), "todo:x");
    run.send({ type: "up" });
    assert.deepEqual(run.effects, [{ kind: "settle" }]);
  });

  test("owner's case A: the slot stays in the card's band, so the drop lands where it shows, the same place for the server", () => {
    // 41 (48-88) dragged down through 46 and on over the umbrella 55 and 66: the slot stops below 46, the end of the ready band.
    const run = new Run().down(demo(), "41", "todo", 60).at("todo", 66);
    assert.deepEqual(run.sweep("todo", 66, 300), [{ y: 96, before: "55" }]);
    assert.deepEqual(laneLook(run.state, "todo"), { hidden: new Set(["41"]), slot: { before: "55", height: 40, band: 1 } });
    run.send({ type: "up" });
    // The board draws it right above 55; the server, given 55 (outside the band), puts it last in the band: the same place.
    assert.deepEqual(run.effects, [{ kind: "move", keys: ["41"], lane: "todo", place: { before: "55" } }]);
    assert.deepEqual(keyMove(todoView(), "41", "down"), { lane: "todo", before: "55" });
    // To the top and to the end of its band.
    const top = new Run().down(demo(), "46", "todo", 100).at("todo", 106).at("todo", 30).send({ type: "up" });
    assert.deepEqual(top.effects[0], { kind: "move", keys: ["46"], lane: "todo", place: { before: "52" } });
  });

  test("owner's case B: after a vote down (52, 46, 41, 55, 66) the slot cannot go below the umbrella; the drop there settles back", () => {
    const voted = [lane("todo", [["52", 40, 1], ["46", 40, 1], ["41", 40, 1], ["55", 40, 5], ["66", 40, 5]])];
    const run = new Run().down(voted, "41", "todo", 110).at("todo", 116);
    assert.deepEqual(run.sweep("todo", 116, 240), []);
    run.send({ type: "up" });
    assert.deepEqual(run.effects, [{ kind: "settle" }]);
  });

  test("the umbrella moves among the held cards only; a not triaged card stays below the divider", () => {
    const umbrella = new Run().down(demo(), "55", "todo", 150).at("todo", 156);
    assert.deepEqual(umbrella.sweep("todo", 156, 0), []);
    assert.deepEqual(umbrella.sweep("todo", 0, 400), [{ y: 192, before: "81" }]);
    const below = new Run().down(demo(), "81", "todo", 250).at("todo", 256);
    assert.deepEqual(below.sweep("todo", 256, 0), []);
    // A card from Backlog lands in the band its page says it takes in To do (here the held one).
    const layout = [lane("backlog", [["90", 60], ["86", 40]]), ...demo()];
    const from = new Run().down(layout, "90", "backlog", 20).at("backlog", 30).send({ type: "verdicts", verdicts: { ...ok, todo: { ok: true, band: 5 } } }).at("todo", 10);
    assert.equal(from.slot(), "todo:55");
    from.at("todo", 280);
    assert.equal(from.slot(), "todo:81");
    from.send({ type: "up" });
    assert.deepEqual(from.effects, [{ kind: "move", keys: ["90"], lane: "todo", place: { before: "81" } }]);
    // Dropped there before the answer: the place is worked out in the band once the answer says which.
    const early = new Run().down(layout, "90", "backlog", 20).at("backlog", 30).at("todo", 10).send({ type: "up" }).send({ type: "verdicts", verdicts: { ...ok, todo: { ok: true, band: 5 } } });
    assert.deepEqual(early.effects, [{ kind: "move", keys: ["90"], lane: "todo", place: { before: "55" } }]);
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
    assert.deepEqual(run.effects, [{ kind: "move", keys: ["b"], lane: "backlog", place: { before: "y" } }]);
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
    assert.deepEqual(early.effects, [{ kind: "move", keys: ["b"], lane: "backlog", place: { before: "y" } }]);
    const refused = new Run().down(four(), "b", "todo", 60).at("todo", 66).at("in-review", 30).send({ type: "up" }).send({ type: "verdicts", verdicts: ok });
    assert.deepEqual(refused.effects, [{ kind: "settle", lane: "in-review", why: "nothing to review yet" }]);
    // A card moved within its own lane needs nothing from the server; several carried together wait for their pages.
    const own = new Run().down(four(), "b", "todo", 60).at("todo", 66).at("todo", 100).send({ type: "up" });
    assert.deepEqual(own.effects, [{ kind: "move", keys: ["b"], lane: "todo", place: { before: "d" } }]);
    const group = new Run().down(four(), "b", "todo", 60, ["a", "b"]).at("todo", 66).at("todo", 150).send({ type: "up" });
    assert.equal(group.phase, "waiting");
    group.send({ type: "verdicts", verdicts: ok });
    assert.deepEqual(group.effects, [{ kind: "move", keys: ["a", "b"], lane: "todo", place: { before: null } }]);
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

  test("coming back into its lane, the card the pointer is in counts as entered; a fast move into a gap passes the cards crossed", () => {
    const six = () => [lane("todo", [["a", 40], ["b", 40], ["c", 40], ["d", 40], ["e", 40], ["f", 40]]), lane("backlog", [["x", 40]])];
    // Out between the lanes and back three cards lower, inside e (192-232 with the slot at 1): e moves past the slot.
    const back = new Run().down(six(), "b", "todo", 60).at("todo", 60 + SLOP).at(null, 60).at("todo", 200);
    assert.equal(back.slot(), "todo:f");
    back.send({ type: "up" });
    assert.deepEqual(back.effects, [{ kind: "move", keys: ["b"], lane: "todo", place: { before: "f" } }]);
    // A fast move into the gap between e and f (232-240): c, d and e were crossed, the slot is below e.
    const gap = new Run().down(six(), "b", "todo", 60).at("todo", 60 + SLOP).at("todo", 236);
    assert.equal(gap.slot(), "todo:f");
  });

  test("coming back into its lane in a gap, the slot comes to the pointer and then follows it, up and down (review 45d967d)", () => {
    const seven = () => [lane("todo", [["x", 40], ["a", 40], ["b", 40], ["c", 40], ["d", 40], ["e", 40], ["f", 40]]), lane("backlog", [])];
    // x carried, slot first (a 48-88, b 96-136, c 144-184, d 192-232): out through the gutter, back in the gap between c and d.
    const up = new Run().down(seven(), "x", "todo", 20).at("todo", 27).at(null, 27).at("todo", 188);
    assert.equal(up.slot(), "todo:d");
    // Then up through c and b: each moves past the slot as the pointer enters it.
    assert.deepEqual(up.sweep("todo", 187, 60), [{ y: 135, before: "c" }, { y: 87, before: "b" }]);
    // The mirror: slot last, back in the gap between a and b, then down through b, c and d.
    const down = new Run().down(seven(), "x", "todo", 20).at("todo", 27);
    down.sweep("todo", 27, 330);
    assert.equal(down.slot(), "todo:");
    down.at(null, 330).at("todo", 44);
    assert.equal(down.slot(), "todo:b");
    assert.deepEqual(down.sweep("todo", 45, 200), [{ y: 96, before: "c" }, { y: 144, before: "d" }, { y: 192, before: "e" }]);
  });

  test("let go off the lanes altogether, the card settles home; between two lanes the drop keeps its target", () => {
    const off = new Run().down(four(), "b", "todo", 60).at("todo", 66).send({ type: "verdicts", verdicts: ok }).at("backlog", 10);
    assert.equal(off.slot(), "backlog:x");
    off.outside();
    assert.equal(off.slot(), "todo:c");
    off.send({ type: "up" });
    assert.deepEqual(off.effects, [{ kind: "settle" }]);
  });

  test("a card dropped before the answer goes back when the answer never comes (the board's timeout sends no verdicts)", () => {
    const run = new Run().down(four(), "b", "todo", 60).at("todo", 66).at("backlog", 30).send({ type: "up" });
    assert.equal(run.phase, "waiting");
    run.send({ type: "verdicts", verdicts: {} });
    assert.equal(run.phase, "idle");
    assert.deepEqual(run.effects, [{ kind: "settle", lane: "backlog", why: "the server did not answer" }]);
  });
});
