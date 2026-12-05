// Moving cards on the board (web/src/drag.ts, #222): which lanes take a card (the State menu's options), where a drop lands in
// an ordered lane, the board as it shows a move that waits, and the Alt+arrow moves.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CardView, LaneView } from "./core/views.ts";
import type { DragView } from "../web/src/drag.ts";
import { beforeKey, dropVerdict, laneDrag, shownBefore, shownCards, slotIndex, insertionIndex, keyMove, groupToast, keyMoves, laneState, placeText, stuckNote, rangeKeys, selectedInOrder, withShown } from "../web/src/drag.ts";
import type { MenuPage } from "../web/src/stateMenu.ts";
import { cardText } from "../web/src/cardText.ts";
import { currentState, stateOptions } from "../web/src/stateMenu.ts";
import { THEMES } from "../web/src/theme.ts";

const theme = THEMES.default.words;
const page = (fields: Partial<MenuPage> = {}, item: Partial<MenuPage["item"]> = {}): MenuPage => ({
  lane: "todo",
  canEdit: true,
  hold: { claim: {} },
  moves: { triage: { why: "in line for triage already" }, "in-review": { why: "nothing to review yet" }, "merge-queue": { why: "not reviewed yet" } },
  sessions: { live: [] },
  ...fields,
  item: { state: "todo", label: "A-2", ...item },
});
const verdict = (menu: MenuPage, lane: string) => dropVerdict(stateOptions(menu, theme), currentState(menu), lane);

test("drag: a lane takes the card when the State menu offers it, with the same steps", () => {
  const backlog = page({ lane: "backlog" });
  assert.deepEqual(verdict(backlog, "todo"), { ok: true, option: stateOptions(backlog, theme).find((option) => option.key === "todo") });
  const toTodo = verdict(backlog, "todo");
  assert.ok(toTodo.ok && toTodo.option);
  assert.deepEqual(toTodo.option.steps, [{ kind: "lane", lane: "todo" }]);
  // Its own lane: only the place changes.
  assert.deepEqual(verdict(backlog, "backlog"), { ok: true });
  // In progress is a claim; Done the state edit.
  const claim = verdict(page(), "in-progress");
  assert.ok(claim.ok && claim.option);
  assert.deepEqual(claim.option.steps, [{ kind: "claim" }]);
});

test("drag: a lane that does not take the card says why, as the State menu does", () => {
  assert.deepEqual(verdict(page(), "in-review"), { ok: false, why: "nothing to review yet" });
  assert.deepEqual(verdict(page({ canEdit: false }), "done"), { ok: false, why: "can't be changed here" });
  // Blocked asks for the blocker: that is picked on the Item page.
  assert.deepEqual(verdict(page(), "blocked"), { ok: false, why: "pick its blocker on its page" });
  // Below level 4 the merge queue is not offered.
  assert.deepEqual(verdict(page({ moves: { triage: {}, "in-review": { why: "x" } } }), "merge-queue"), { ok: false, why: "not offered here" });
});

test("drag: the board's lanes map onto the menu's states; the merge queue's lane is one", () => {
  assert.equal(laneState("queued"), "merge-queue");
  assert.equal(laneState("checking"), "merge-queue");
  assert.equal(laneState("merge-queue"), "merge-queue");
  assert.equal(laneState("todo"), "todo");
  assert.equal(laneState("your-turn"), undefined);
});

const card = (key: string, lane: CardView["lane"] = "todo", position?: number): CardView => ({ key, label: key, lane, ...(position !== undefined ? { position } : {}) }) as CardView;

test("drag: a drop lands above the card under the pointer, skipping cards outside To do's order", () => {
  assert.equal(insertionIndex([10, 30, 50], 5), 0);
  assert.equal(insertionIndex([10, 30, 50], 31), 2);
  assert.equal(insertionIndex([10, 30, 50], 99), 3);
  const todo = [card("a", "todo", 1), card("umbrella"), card("b", "todo", 2)];
  assert.equal(beforeKey(todo, 0), "a");
  assert.equal(beforeKey(todo, 1), "b");
  assert.equal(beforeKey(todo, 3), null);
  assert.equal(beforeKey([card("x", "backlog")], 0), "x");
  assert.equal(placeText(null, "To do"), "last in To do");
  assert.equal(placeText("A-5", "To do"), "above A-5");
});

const lane = (name: LaneView["lane"], cards: CardView[]): LaneView => ({ lane: name, title: name, total: cards.length, cards });

test("drag: a move that waits shows on the board already, and nothing else moves", () => {
  const lanes = [lane("backlog", [card("x", "backlog"), card("y", "backlog")]), lane("todo", [card("a", "todo", 1), card("b", "todo", 2)])];
  const moved = withShown(lanes, [{ key: "y", lane: "todo", before: "a" }]);
  assert.deepEqual(moved.map((each) => each.cards.map((one) => one.key)), [["x"], ["y", "a", "b"]]);
  assert.deepEqual(moved.map((each) => each.total), [1, 3]);
  assert.equal(moved[1]!.cards[0]!.lane, "todo");
  assert.equal(moved[1]!.cards[0]!.position, undefined);
  // Within a lane, last; to a lane without an order, first.
  assert.deepEqual(withShown(lanes, [{ key: "a", lane: "todo", before: null }])[1]!.cards.map((one) => one.key), ["b", "a"]);
  assert.deepEqual(withShown([...lanes, lane("done", [card("d", "done")])], [{ key: "a", lane: "done" }])[2]!.cards.map((one) => one.key), ["a", "d"]);
  // A lane the board does not draw this way (the merge queue's): nothing changes until it is sent.
  assert.deepEqual(withShown(lanes, [{ key: "a", lane: "merge-queue" }]), lanes);
  assert.equal(lanes[0]!.cards.length, 2, "the board it was given stays as it was");
});

test("drag: a card shown in its new lane drops the old lane's reason at once; a hold goes along (#313)", () => {
  const waiting = { ...card("y", "backlog"), actor: "nobody", tone: "waiting", reason: "in Backlog: waits for a person to move it to To do" } as CardView;
  const lanes = [lane("backlog", [waiting]), lane("todo", [card("a", "todo", 1)])];
  const moved = withShown(lanes, [{ key: "y", lane: "todo", before: null }])[1]!.cards[1]!;
  assert.equal(moved.lane, "todo");
  assert.deepEqual(cardText(moved, ""), { kind: "none" });
  const back = withShown([lane("backlog", []), lane("todo", [{ ...card("a", "todo", 1), actor: "agent", tone: "waiting", reason: "ready; waiting for a free agent slot" } as CardView])], [{ key: "a", lane: "backlog" }])[0]!.cards[0]!;
  assert.deepEqual(cardText(back, ""), { kind: "none" });
  const held = { ...card("h", "backlog"), actor: "nobody", tone: "waiting", heldBy: "ana", reason: "held by ana" } as CardView;
  assert.deepEqual(cardText(withShown([lane("backlog", [held]), lane("todo", [])], [{ key: "h", lane: "todo" }])[1]!.cards[0]!, ""), { kind: "held", name: "ana", mine: false });
});

test("drag: Alt and the arrow keys move a card one place in its lane, or to the lane beside", () => {
  const lanes = [lane("backlog", [card("x", "backlog")]), lane("todo", [card("a", "todo", 1), card("b", "todo", 2), card("c", "todo", 3)]), lane("in-progress", [])];
  assert.deepEqual(keyMove(lanes, "b", "up"), { lane: "todo", before: "a" });
  assert.deepEqual(keyMove(lanes, "b", "down"), { lane: "todo", before: null });
  assert.deepEqual(keyMove(lanes, "a", "down"), { lane: "todo", before: "c" });
  assert.equal(keyMove(lanes, "a", "up"), undefined);
  assert.equal(keyMove(lanes, "c", "down"), undefined);
  assert.deepEqual(keyMove(lanes, "a", "left"), { lane: "backlog" });
  assert.deepEqual(keyMove(lanes, "a", "right"), { lane: "in-progress" });
  assert.equal(keyMove(lanes, "x", "left"), undefined);
  // An umbrella in To do has no number: it has no place to move to.
  assert.equal(keyMove([lane("todo", [card("a", "todo", 1), card("u", "todo")])], "u", "up"), undefined);
  // A lane without an order: no up or down.
  assert.equal(keyMove([lane("in-progress", [card("p", "in-progress"), card("q", "in-progress")])], "q", "up"), undefined);
});

test("multi-select: the selection in board order, and Shift+click's range within one lane", () => {
  const lanes = [lane("backlog", [card("x", "backlog"), card("y", "backlog"), card("z", "backlog")]), lane("todo", [card("a", "todo", 1), card("b", "todo", 2)])];
  assert.deepEqual(selectedInOrder(lanes, ["b", "z", "x"]), ["x", "z", "b"]);
  assert.deepEqual(rangeKeys(lanes, "z", "x"), ["x", "y", "z"]);
  assert.deepEqual(rangeKeys(lanes, undefined, "y"), ["y"]);
  // The anchor is in another lane: just the card.
  assert.deepEqual(rangeKeys(lanes, "x", "b"), ["b"]);
});

test("multi-select: cards moved together land in their order above the same card", () => {
  const lanes = [lane("backlog", [card("x", "backlog"), card("y", "backlog"), card("z", "backlog")]), lane("todo", [card("a", "todo", 1), card("b", "todo", 2)])];
  const above = withShown(lanes, [{ key: "x", lane: "todo", before: "b" }, { key: "z", lane: "todo", before: "b" }]);
  assert.deepEqual(above.map((each) => each.cards.map((one) => one.key)), [["y"], ["a", "x", "z", "b"]]);
  const last = withShown(lanes, [{ key: "x", lane: "todo", before: null }, { key: "z", lane: "todo", before: null }]);
  assert.deepEqual(last[1]!.cards.map((one) => one.key), ["a", "b", "x", "z"]);
});

test("multi-select: Alt and the arrow keys move the selection together", () => {
  const lanes = [lane("backlog", [card("x", "backlog")]), lane("todo", [card("a", "todo", 1), card("b", "todo", 2), card("c", "todo", 3), card("d", "todo", 4)]), lane("in-progress", [])];
  assert.deepEqual(keyMoves(lanes, ["b"], "up"), [{ key: "b", lane: "todo", before: "a" }]);
  // Up: the block goes above the card that was above the first; at the top nothing moves.
  assert.deepEqual(keyMoves(lanes, ["b", "c"], "up"), [{ key: "b", lane: "todo", before: "a" }, { key: "c", lane: "todo", before: "a" }]);
  assert.deepEqual(keyMoves(lanes, ["a", "b"], "up"), []);
  // Down: below the card after the last one.
  assert.deepEqual(keyMoves(lanes, ["a", "b"], "down"), [{ key: "a", lane: "todo", before: "d" }, { key: "b", lane: "todo", before: "d" }]);
  assert.deepEqual(keyMoves(lanes, ["c", "d"], "down"), []);
  assert.deepEqual(keyMoves(lanes, ["b", "c"], "down"), [{ key: "b", lane: "todo", before: null }, { key: "c", lane: "todo", before: null }]);
  // Left and right: each to the lane beside its own; one at the edge stays.
  assert.deepEqual(keyMoves(lanes, ["x", "a"], "left"), [{ key: "a", lane: "backlog" }]);
  assert.deepEqual(keyMoves(lanes, ["x", "a"], "right"), [{ key: "x", lane: "todo" }, { key: "a", lane: "in-progress" }]);
});

test("multi-select: queued back to front, each above the one after it, the cards keep their order", () => {
  const lanes = [lane("backlog", [card("x", "backlog"), card("y", "backlog"), card("z", "backlog")]), lane("todo", [card("a", "todo", 1), card("b", "todo", 2)])];
  const chained = withShown(lanes, [{ key: "z", lane: "todo", before: "b" }, { key: "y", lane: "todo", before: "z" }, { key: "x", lane: "todo", before: "y" }]);
  assert.deepEqual(chained[1]!.cards.map((one) => one.key), ["a", "x", "y", "z", "b"]);
});

test("multi-select: one toast says who moved, where, and which stayed and why", () => {
  const stay = { label: "#44", why: "pick its blocker on its page", text: "#44 can't go to To do: pick its blocker on its page." };
  // Some move, some stay.
  assert.equal(groupToast(["#84", "#85"], [stay], "To do", "above #52"), "#84, #85 → To do · above #52 · #44 stayed: pick its blocker on its page");
  assert.equal(groupToast(["#84", "#85"], [stay, { ...stay, label: "#47", why: "not offered here" }], "In progress", ""), "#84, #85 → In progress · #44 stayed: pick its blocker on its page; #47 stayed: not offered here");
  // Many moved are counted; all moved has no stay part.
  assert.equal(groupToast(["#1", "#2", "#3", "#4"], [], "To do", "last in To do"), "4 cards → To do · last in To do");
  // None moved: a lone card keeps its own sentence.
  assert.equal(groupToast([], [stay], "To do", ""), stay.text);
  assert.equal(groupToast([], [stay, { ...stay, label: "#47", why: "x" }], "To do", ""), "None moved to To do. #44 stayed: pick its blocker on its page; #47 stayed: x.");
});

test("drag: a move the server took but the Item's page does not show is said, not left looking moved", () => {
  const names = (lane: string) => ({ "in-review": "In review", todo: "To do" })[lane] ?? lane;
  assert.equal(stuckNote("#63", "todo", "in-review", names), "#63 is still in In review, not To do: the server took the move, but the Item's page does not put it there.");
  assert.equal(stuckNote("#63", "todo", "todo", names), undefined);
  // The merge queue's lane is drawn from two lanes: not compared.
  assert.equal(stuckNote("#63", "merge-queue", "queued", names), undefined);
});

test("drag: dragging 41 one slot down in To do 52, 41, 46, 55 (umbrella) lands it below 46, drawn above 55", () => {
  const todo = [card("52", "todo", 1), card("41", "todo", 2), card("46", "todo", 3), card("55"), card("60", "todo", 4)];
  const lanes = [lane("todo", todo)];
  // With Alt and the arrow: the server gets the next numbered card, the board draws it above the umbrella.
  const move = keyMove(lanes, "41", "down");
  assert.deepEqual(move, { lane: "todo", before: "60", show: "55" });
  const shown = withShown(lanes, [{ key: "41", lane: "todo", before: move!.show }]);
  assert.deepEqual(shown[0]!.cards.map((each) => each.key), ["52", "46", "41", "55", "60"]);
  // As the pointer sees it: the gap is at slot 2 of the cards without 41.
  const rest = todo.filter((each) => each.key !== "41");
  assert.equal(shownBefore(rest, 2), "55");
  assert.equal(beforeKey(rest, 2), "60");
  assert.equal(shownBefore(rest, 4), null);
  // Umbrella last: the server gets null (last of the numbered), the board still draws it above the umbrella.
  const tail = [card("52", "todo", 1), card("41", "todo", 2), card("46", "todo", 3), card("55")];
  assert.deepEqual(keyMove([lane("todo", tail)], "41", "down"), { lane: "todo", before: null, show: "55" });
  // Where the two agree, no extra field.
  assert.deepEqual(keyMove([lane("todo", [card("a", "todo", 1), card("b", "todo", 2)])], "a", "down"), { lane: "todo", before: null });
});

test("drag: several cards moved down past an umbrella are drawn above it too", () => {
  const lanes = [lane("todo", [card("a", "todo", 1), card("b", "todo", 2), card("c", "todo", 3), card("u"), card("d", "todo", 4)])];
  assert.deepEqual(keyMoves(lanes, ["a", "b"], "down"), [
    { key: "a", lane: "todo", before: "d", show: "u" },
    { key: "b", lane: "todo", before: "d", show: "u" },
  ]);
});

const view = (fields: Partial<DragView> = {}): DragView => ({ keys: ["x"], from: "blocked", height: 40, over: { lane: "todo", index: 1 }, ...fields });

test("drag: before the Item's page has said, another lane under the pointer is only checking (no slot, no highlight, no banner)", () => {
  const drag = view();
  assert.deepEqual(laneDrag(drag, "todo"), { hidden: new Set(["x"]), height: 40, checking: true });
  // A lane the pointer is not over says nothing.
  assert.deepEqual(laneDrag(drag, "backlog"), { hidden: new Set(["x"]), height: 40 });
  assert.equal(laneDrag(null, "todo"), undefined);
  // The card's own lane shows its slot at once, whatever the page will say.
  const own = laneDrag(view({ from: "todo", over: { lane: "todo", index: 1 } }), "todo");
  assert.equal(own?.gapAt, 1);
  assert.equal(own?.checking, undefined);
  // Once the answer is in, checking is over.
  assert.equal(laneDrag(view({ verdicts: { todo: { ok: true } } }), "todo")?.checking, undefined);
});

test("drag: a verdict known says the same from the first draw: refused shows the banner, no slot", () => {
  const refused = laneDrag(view({ verdicts: { todo: { ok: false, why: "remove its blockers in Edit" } } }), "todo");
  assert.equal(refused?.refused, "remove its blockers in Edit");
  assert.equal(refused?.gapAt, undefined);
  // The verdict arriving later changes a neutral lane into the refused one, never a slot into a refusal.
  const taken = laneDrag(view({ verdicts: { todo: { ok: true } } }), "todo");
  assert.equal(taken?.gapAt, 1);
  assert.equal(taken?.takes, true);
});

test("drag: a lane without an order opens no gap: its own lane draws nothing and keeps the card, another is only highlighted", () => {
  const own = laneDrag(view({ over: { lane: "blocked", index: 0 } }), "blocked");
  assert.deepEqual(own, { hidden: new Set(), height: 40 });
  assert.equal(shownCards([card("x", "blocked"), card("y", "blocked")], own).length, 2);
  const other = laneDrag(view({ from: "todo", over: { lane: "blocked", index: 0 }, verdicts: { blocked: { ok: true } } }), "blocked");
  assert.equal(other?.gapAt, undefined);
  assert.equal(other?.takes, true);
  // An ordered lane: its own opens a gap right away (the card stays, only its place changes) and hides the carried card.
  const ordered = laneDrag(view({ from: "todo", over: { lane: "todo", index: 2 } }), "todo");
  assert.equal(ordered?.gapAt, 2);
  assert.equal(ordered?.takes, undefined);
  assert.ok(ordered?.hidden.has("x"));
});

test("drag: same lane, one slot down: the pointer's index among the cards without the carried one maps onto the right card", () => {
  // The lane draws 52, 46, 55, 60 (41 is carried, hidden); the pointer passes 46's middle (y 100) but not 55's (y 150).
  const rest = [card("52", "todo", 1), card("46", "todo", 3), card("55"), card("60", "todo", 4)];
  const middles = [50, 100, 150, 200];
  const index = insertionIndex(middles, 120);
  assert.equal(index, 2);
  assert.equal(rest[index - 1]!.key, "46");
  // Without the umbrella the drop is above 55's next neighbour as well as drawn there: no card is skipped by the index itself.
  const plain = [card("52", "todo", 1), card("46", "todo", 2), card("55", "todo", 3)];
  assert.equal(beforeKey(plain, insertionIndex([50, 100, 150], 120)), "55");
  // With the umbrella, the server gets the next numbered card, and the board draws the card where the pointer left it.
  assert.equal(beforeKey(rest, index), "60");
  assert.equal(shownBefore(rest, index), "55");
});

test("drag: a card gives way when the pointer enters its edge, going down by its top edge and going up by its bottom edge", () => {
  // Lane of four cards 40 high with 8 between; the gap (40 high) is at index 1: card A above it, B, C, D pushed down.
  const rects = [
    { top: 0, bottom: 40 }, // A
    { top: 96, bottom: 136 }, // B (gap at 48..88)
    { top: 144, bottom: 184 }, // C
    { top: 192, bottom: 232 }, // D
  ];
  // Moving down inside the gap or just above B: the gap stays.
  assert.equal(slotIndex(rects, 60, 1, "down"), 1);
  assert.equal(slotIndex(rects, 95, 1, "down"), 1);
  // The pointer touching B's top edge moves B out of the way: the gap is below B at once, not at B's middle (116).
  assert.equal(slotIndex(rects, 96, 1, "down"), 2);
  assert.equal(slotIndex(rects, 100, 1, "down"), 2);
  // The gap now sits where it will land: above C, below B.
  assert.equal(slotIndex(rects, 120, 2, "down"), 2);
  // Moving up: A gives way when the pointer is in its bottom edge (A ends at 40), not at its middle (20).
  assert.equal(slotIndex(rects, 41, 1, "up"), 1);
  assert.equal(slotIndex(rects, 40, 1, "up"), 0);
  assert.equal(slotIndex(rects, 30, 1, "up"), 0);
  // A card that has just moved under a still pointer does not move back: only the direction of the move counts.
  assert.equal(slotIndex(rects, 100, 2, "down"), 2);
  assert.equal(slotIndex([{ top: 0, bottom: 40 }, { top: 48, bottom: 88 }], 50, 1, "up"), 1);
  // A fast move passes several cards.
  assert.equal(slotIndex(rects, 200, 1, "down"), 4);
  assert.equal(slotIndex(rects, 5, 3, "up"), 0);
  // The pointer just came into the lane: no gap yet, the middles decide as before.
  assert.equal(slotIndex([{ top: 0, bottom: 40 }, { top: 48, bottom: 88 }], 30, undefined, "down"), 1);
  assert.equal(slotIndex([{ top: 0, bottom: 40 }, { top: 48, bottom: 88 }], 10, undefined, "down"), 0);
  assert.equal(slotIndex([], 10, undefined, "down"), 0);
});
