// Moving cards on the board (web/src/drag.ts, #222): which lanes take a card (the State menu's options), where a drop lands in
// an ordered lane, the board as it shows a move that waits, and the Alt+arrow moves.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CardView, LaneView } from "./core/views.ts";
import { bandMates, droppedBand, dropVerdict, groupPlaces, inFlight, keyMove, groupToast, keyMoves, laneState, placeText, shownVoteOff, stuckNote, rangeKeys, selectedInOrder, withShown } from "../web/src/drag.ts";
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
  // In progress is the state doing, no claim (decision 169).
  const started = verdict(page(), "in-progress");
  assert.ok(started.ok && started.option);
  assert.deepEqual(started.option.steps, [{ kind: "state", state: "doing" }]);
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

test("drag: the toast's words for a place", () => {
  assert.equal(placeText(null, "To do"), "last in To do");
  assert.equal(placeText("A-5", "To do"), "above A-5");
});

const lane = (name: LaneView["lane"], cards: CardView[]): LaneView => ({ lane: name, title: name, total: cards.length, cards });
/** A To do card in a band of the planned order (`CardView.band`). */
const banded = (key: string, band: number, position?: number): CardView => ({ ...card(key, "todo", position), band });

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

test("drag: a card shown in another lane during the Undo wait has its band there, so Alt+arrow and a new drag order it (#372)", () => {
  const lanes = [lane("in-progress", [card("w", "in-progress")]), lane("todo", [banded("a", 3, 1), banded("b", 3, 2), banded("c", 39, 3)])];
  const moved = withShown(lanes, [{ key: "w", lane: "todo", before: "b", band: 3 }]);
  assert.deepEqual(moved[1]!.cards.map((one) => [one.key, one.band]), [["a", 3], ["w", 3], ["b", 3], ["c", 39]]);
  assert.deepEqual(keyMove(moved, "w", "up"), { lane: "todo", before: "a" });
});

test("drag: of several cards dropped together in an ordered lane, only those of the grabbed card's band go, as Alt+arrow does", () => {
  const bands: Record<string, number | undefined> = { a: 3, b: 39, c: 3 };
  assert.deepEqual(bandMates(["a", "b", "c"], "c", (key) => bands[key]), ["a", "c"]);
  assert.deepEqual(bandMates(["a", "b", "c"], "b", (key) => bands[key]), ["b"]);
  assert.deepEqual(bandMates(["a", "b"], undefined, (key) => bands[key]), ["a", "b"], "the grabbed card's band unknown: all go");
  assert.deepEqual(bandMates(["b"], "b", () => undefined), ["b"]);
});

test("drag: a group dropped at a place: other-band cards from another lane come without a place; in the lane they stay (#372)", () => {
  const bands: Record<string, number | undefined> = { a: 3, b: 39, c: 3, d: 39 };
  const inTodo = new Set(["c", "d"]);
  const what = groupPlaces(["a", "b", "c", "d"], "a", (key) => bands[key], (key) => inTodo.has(key));
  assert.deepEqual([...what], [["a", "place"], ["b", "lane"], ["c", "place"], ["d", "stay"]]);
  // Shown during the Undo wait without a place: last of its band, where the order puts it as it comes in.
  const lanes = [lane("in-progress", [card("b", "in-progress")]), lane("todo", [banded("x", 3, 1), banded("y", 39, 2), banded("z", 47, 3)])];
  assert.deepEqual(withShown(lanes, [{ key: "b", lane: "todo", band: 39 }])[1]!.cards.map((one) => one.key), ["x", "y", "b", "z"]);
});

test("drag: the band after a drop follows what its steps do to the hold and the work (#372)", () => {
  const bands = { keep: { todo: 11 }, release: { todo: 7 }, drop: { todo: 3 }, both: { todo: 1, backlog: 9 } };
  assert.equal(droppedBand(bands, "todo"), 11);
  assert.equal(droppedBand(bands, "todo", [{ kind: "lane", lane: "todo" }]), 11);
  assert.equal(droppedBand(bands, "todo", [{ kind: "release" }, { kind: "lane", lane: "todo" }]), 7);
  assert.equal(droppedBand(bands, "todo", [{ kind: "move", to: "todo" }]), 3);
  assert.equal(droppedBand(bands, "backlog", [{ kind: "release" }, { kind: "move", to: "todo" }, { kind: "lane", lane: "backlog" }]), 9);
  assert.equal(droppedBand(bands, "in-progress", [{ kind: "release" }]), undefined);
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

test("drag: the board's Vote up and Vote down are on or off as the board shows the order, waiting moves in (#372)", () => {
  const lanes = [lane("todo", [banded("a", 0), banded("b", 0), banded("c", 0), banded("u", 5)])];
  const server = { down: "Already last among the Items triaged." };
  assert.equal(shownVoteOff(lanes, "b", undefined), undefined);
  assert.deepEqual(shownVoteOff(lanes, "a", undefined), { up: "Already first in its group." });
  assert.deepEqual(shownVoteOff(lanes, "c", server), server, "off on the board too: the server's reason");
  // A vote down on b waits: the board shows a, c, b. b's ▼ is off (the server, a step behind, has it on); c's is on again.
  const voted = withShown(lanes, [{ key: "b", lane: "todo", before: "u", band: 0 }]);
  assert.deepEqual(shownVoteOff(voted, "b", undefined), { down: "Already last in its group." });
  assert.equal(shownVoteOff(voted, "c", server), undefined, "the server's off is stale: c has a place below it now");
  // Then a drop of a to last of its band waits too: b's ▼ is on again, a's ▲ on and ▼ off.
  const dropped = withShown(voted, [{ key: "a", lane: "todo", before: "u", band: 0 }]);
  assert.deepEqual(dropped[0]!.cards.map((each) => each.key), ["c", "b", "a", "u"]);
  assert.deepEqual(shownVoteOff(dropped, "b", undefined), undefined);
  assert.deepEqual(shownVoteOff(dropped, "a", undefined), { down: "Already last in its group." });
  assert.deepEqual(shownVoteOff(dropped, "c", undefined), { up: "Already first in its group." });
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
  // A card moves only within its band of the planned order: an umbrella (held) does not pass a ready card.
  assert.equal(keyMove([lane("todo", [banded("a", 1), banded("u", 5)])], "u", "up"), undefined);
  assert.equal(keyMove([lane("todo", [banded("a", 1), banded("u", 5)])], "a", "down"), undefined);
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

test("owner's case B: Alt+Down past the end of a band stops there: one place, the same for the server and on the board", () => {
  // 52, 41, 46 are ready (band 1); the umbrella 55 and 66 are held (band 5): a vote cannot put 41 below 55.
  const todo = [banded("52", 1, 1), banded("41", 1, 2), banded("46", 1, 3), banded("55", 5), banded("66", 5, 4)];
  const lanes = [lane("todo", todo)];
  // Down: below 46, which is above 55: the server gets 55, outside the band, so last in it; the board draws it there too.
  assert.deepEqual(keyMove(lanes, "41", "down"), { lane: "todo", before: "55" });
  assert.deepEqual(withShown(lanes, [{ key: "41", lane: "todo", before: "55" }])[0]!.cards.map((each) => each.key), ["52", "46", "41", "55", "66"]);
  // From there, no further: 55 is in the next band.
  assert.equal(keyMove([lane("todo", [banded("52", 1), banded("46", 1), banded("41", 1), banded("55", 5), banded("66", 5)])], "41", "down"), undefined);
  // The umbrella moves among the held cards.
  assert.deepEqual(keyMove(lanes, "55", "down"), { lane: "todo", before: null });
  assert.equal(keyMove(lanes, "55", "up"), undefined);
});

test("drag: several cards moved together stay in the band of the first", () => {
  const lanes = [lane("todo", [banded("a", 1), banded("b", 1), banded("c", 1), banded("u", 5), banded("d", 5)])];
  assert.deepEqual(keyMoves(lanes, ["a", "b"], "down"), [
    { key: "a", lane: "todo", before: "u" },
    { key: "b", lane: "todo", before: "u" },
  ]);
  assert.deepEqual(keyMoves(lanes, ["b", "c"], "down"), []);
  // A selected card of another band stays.
  assert.deepEqual(keyMoves(lanes, ["b", "c", "d"], "up"), [{ key: "b", lane: "todo", before: "a" }, { key: "c", lane: "todo", before: "a" }]);
});

test("owner's case: #90 (an umbrella, child #94) to To do settles once: no hop back while it is sent and its child moves along", () => {
  const backlog = (cards: CardView[]) => lane("backlog", cards);
  const todo = (cards: CardView[]) => lane("todo", cards);
  const b90 = card("90", "backlog");
  const b94 = card("94", "backlog");
  // Dropped as the first of the held band (above 82): the slot offered only that band.
  const move = { key: "90", lane: "todo", before: "82" };
  // The boards as they come in: before the send, after the pick moved #90, after the place and its child #94 coming along, then
  // the reload after the send.
  const boards = [
    [backlog([b90, b94]), todo([banded("81", 1, 1), banded("82", 5)])],
    [backlog([b94]), todo([banded("81", 1, 1), banded("82", 5), banded("90", 5)])],
    [backlog([]), todo([banded("81", 1, 1), banded("90", 5), banded("82", 5), banded("94", 5)])],
    [backlog([]), todo([banded("81", 1, 1), banded("90", 5), banded("82", 5), banded("94", 5)])],
  ];
  const flying = inFlight<typeof move>();
  const drawn: string[] = [];
  const draw = (board: LaneView[]) => {
    flying.board(board);
    drawn.push(withShown(board, flying.list()).map((each) => `${each.lane}:${each.cards.map((one) => one.key).join(",")}`).join(" "));
  };
  // It is due and sent.
  flying.start(move);
  draw(boards[0]!);
  draw(boards[1]!);
  draw(boards[2]!);
  flying.finish(move);
  draw(boards[2]!);
  draw(boards[3]!);
  assert.deepEqual(drawn, [
    "backlog:94 todo:81,90,82",
    "backlog:94 todo:81,90,82",
    "backlog: todo:81,90,82,94",
    "backlog: todo:81,90,82,94",
    "backlog: todo:81,90,82,94",
  ]);
  assert.ok(drawn.every((line) => !line.startsWith("backlog:90")), "never back in Backlog");
  assert.deepEqual(flying.list(), []);
  // The board drawn again is not a new one: the move stays shown until one loaded after the send.
  const placed = { key: "90", lane: "todo", before: "82" };
  const other = inFlight<typeof placed>();
  other.start(placed);
  other.board(boards[1]!);
  other.finish(placed);
  other.board(boards[1]!);
  assert.equal(other.list().length, 1, "the board drawn again is not a new one");
  other.board(boards[3]!);
  assert.deepEqual(other.list(), []);
});
