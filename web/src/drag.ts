// Moving cards on the board (#222): by dragging, or with Alt and the arrow keys. Where a card may go is what the Item page's State
// menu offers (`stateOptions`, #154): this maps the board's lanes onto its options, and a drop sends the option's steps with the
// same Undo wait. To do and Backlog have an order: a drop there also places the card right above another one (`/api/item/place`).
// A drag carries a list of cards, so moving several at once can come later. Pure (no DOM), so src/webDrag.test.ts can test it.

import type { CardView, LaneView } from "../../src/core/views.ts";
import { MERGE_LANE } from "./mergeLane.ts";
import type { StateKey, StateOption } from "./stateMenu.ts";

/** The lanes with an order a person sets (by a vote, or a drop at a place). */
export const ORDERED_LANES: readonly string[] = ["todo", "backlog"];

/** The State menu's option for a lane of the board (the merge queue's lane is Queued and Checking drawn as one). */
export function laneState(lane: string): StateKey | undefined {
  if (lane === MERGE_LANE || lane === "queued" || lane === "checking") return "merge-queue";
  const keys: readonly string[] = ["backlog", "todo", "blocked", "in-progress", "in-review", "done"];
  return keys.includes(lane) ? (lane as StateKey) : undefined;
}

/** What a drop on a lane does: nothing new (its own lane: only the place), the option's steps, or why it is refused. */
export type Verdict = { ok: true; option?: StateOption } | { ok: false; why: string };

/** The verdict for dropping on `lane`, from the State menu's options and the column the Item is in (`currentState`). */
export function dropVerdict(options: readonly StateOption[], current: StateKey, lane: string): Verdict {
  const target = laneState(lane);
  if (!target) return { ok: false, why: "not a lane a card goes to" };
  if (target === current || (current === "triage" && target === "todo")) return { ok: true };
  const option = options.find((each) => each.key === target);
  if (!option) return { ok: false, why: "not offered here" };
  if (option.why) return { ok: false, why: option.why };
  // Blocked asks which Item blocks it: that is picked on its page.
  if (option.steps.some((step) => step.kind === "block")) return { ok: false, why: "pick its blocker on its page" };
  return { ok: true, option };
}

/** Where among cards with these vertical middles a pointer at `y` goes: the index of the first card below it. */
export function insertionIndex(middles: readonly number[], y: number): number {
  const index = middles.findIndex((middle) => y < middle);
  return index < 0 ? middles.length : index;
}

/**
 * The gap's place among the lane's shown cards (without the carried ones) while a drag moves: a card gives way as soon as the
 * pointer enters its edge, not at its middle. `rects`: the shown cards as drawn now, with the gap in between (the cards after it are
 * pushed down); `gap`: where the gap is, undefined when the pointer has just come into this lane (no gap yet: the middles decide).
 * Moving down, the card below the gap goes above it once the pointer is in its top edge; moving up, the card above goes below it
 * once the pointer is in its bottom edge. Only the direction of the pointer's move counts, so a card that has just moved under the
 * pointer does not move back. The gap drawn is where the drop lands.
 */
export function slotIndex(rects: readonly { top: number; bottom: number }[], y: number, gap: number | undefined, direction: "down" | "up"): number {
  if (gap === undefined || gap > rects.length) return insertionIndex(rects.map((rect) => (rect.top + rect.bottom) / 2), y);
  let index = gap;
  if (direction === "down") while (index < rects.length && y >= rects[index]!.top) index++;
  else while (index > 0 && y <= rects[index - 1]!.bottom) index--;
  return index;
}

/**
 * The card a drop at `index` of the lane's shown cards (without the dragged ones) lands right above, for `/api/item/place`: the
 * first one at or after it that is in the order (in To do the numbered ones), or null for last.
 */
/** Whether the card has a place in its lane's order: in To do the numbered ones (an umbrella or a person's Item is not planned). */
export const inOrder = (card: Pick<CardView, "position" | "lane">): boolean => card.lane !== "todo" || card.position !== undefined;

export function beforeKey(cards: readonly Pick<CardView, "key" | "position" | "lane">[], index: number): string | null {
  return cards.slice(index).find(inOrder)?.key ?? null;
}

/**
 * Where a drop at `index` is drawn while it waits: right above the card at the gap, whether that one is in the order or not (null:
 * last). The server only knows the numbered cards (`beforeKey`), so a card dropped between a numbered card and an umbrella goes
 * above the next numbered one there; drawn at the gap it sits right below the numbered card above it, as it was dropped.
 */
export const shownBefore = (cards: readonly Pick<CardView, "key">[], index: number): string | null => cards[index]?.key ?? null;

/** The server's `before` for a drop at `index`, and where it is drawn (`show`, only when that is another card). */
function place(cards: readonly Pick<CardView, "key" | "position" | "lane">[], index: number): { before: string | null; show?: string | null } {
  const before = beforeKey(cards, index);
  const show = shownBefore(cards, index);
  return show === before ? { before } : { before, show };
}

/** A move waiting in the Undo wait that the board shows already: the card in `lane`, above `before` (null: last; absent: first). */
export interface Shown {
  key: string;
  lane: string;
  before?: string | null;
}

/**
 * The board's lanes as they will be once the moves waiting are sent: each card out of where it is and into its new lane and place,
 * so a drop settles at once and Undo puts it back. The merge queue's lane draws its own order, so a move there shows when it is sent.
 */
export function withShown(lanes: readonly LaneView[], shown: readonly Shown[]): LaneView[] {
  let result = lanes.map((lane) => ({ ...lane, cards: [...lane.cards] }));
  for (const move of shown) {
    const target = result.find((lane) => lane.lane === move.lane);
    const from = result.find((lane) => lane.cards.some((card) => card.key === move.key));
    const card = from?.cards.find((each) => each.key === move.key);
    if (!target || !from || !card) continue;
    result = result.map((lane) => (lane === from ? { ...lane, cards: lane.cards.filter((each) => each.key !== move.key), total: lane.total - 1 } : lane));
    const into = result.find((lane) => lane.lane === move.lane)!;
    const at = move.before === undefined ? 0 : move.before === null ? into.cards.length : Math.max(0, into.cards.findIndex((each) => each.key === move.before));
    // In another lane the server's reason is the old lane's ("in Backlog: ...") until it is sent: the card says nothing meanwhile,
    // except a person's hold, which goes along (#313).
    const held = card.heldBy !== undefined && card.reason === `held by ${card.heldBy}`;
    const placed: CardView = from === target ? card : { ...card, lane: target.lane, position: undefined, why: undefined, voteOff: undefined, ...(held ? {} : { reason: "", waits: undefined }) };
    const cards = [...into.cards.slice(0, at), placed, ...into.cards.slice(at)];
    result = result.map((lane) => (lane === into ? { ...lane, cards, total: lane.total + 1 } : lane));
  }
  return result;
}

/**
 * What a person is told when the server took a move (it answered 200) but the Item's page still puts it in another lane than the
 * one dropped on: the card goes back where it is, and the toast says so instead of leaving it looking moved. Undefined when it
 * is where it was dropped, or the lane is one the page does not name the same way (the merge queue's).
 */
export function stuckNote(label: string, wanted: string, actual: string, names: (lane: string) => string): string | undefined {
  if (laneState(wanted) === "merge-queue" || wanted === actual) return undefined;
  return `${label} is still in ${names(actual)}, not ${names(wanted)}: the server took the move, but the Item's page does not put it there.`;
}

/**
 * The one toast of cards moved together (#235): who moved and where, then which stayed and why ("#84, #85 → To do · above #52 ·
 * #44 stayed: not offered here"); when none moved, a note that says so (a lone card that stayed has its own sentence, `lone`).
 */
export function groupToast(moved: readonly string[], stays: readonly { label: string; why: string; text: string }[], laneName: string, where: string): string {
  const stayed = stays.map((stay) => `${stay.label} stayed: ${stay.why}`).join("; ");
  if (moved.length === 0) return stays.length === 1 ? stays[0]!.text : `None moved to ${laneName}. ${stayed}.`;
  const who = moved.length <= 3 ? moved.join(", ") : `${moved.length} cards`;
  return `${who} → ${laneName}${where ? ` · ${where}` : ""}${stayed ? ` · ${stayed}` : ""}`;
}

/** The toast's words for a move to a place: "A-2 → above A-5", "A-2 → last in To do". */
export function placeText(before: string | null, laneLabel: string): string {
  return before === null ? `last in ${laneLabel}` : `above ${before}`;
}

/**
 * Alt and an arrow key on a focused card: up and down move it one place in an ordered lane (the card it lands above, null for
 * last; undefined when it cannot move), left and right to the lane beside (undefined at the edge).
 */
export function keyMove(lanes: readonly { lane: string; cards: readonly Pick<CardView, "key" | "position" | "lane">[] }[], key: string, arrow: "up" | "down" | "left" | "right"): { lane: string; before?: string | null; show?: string | null } | undefined {
  const at = lanes.findIndex((lane) => lane.cards.some((card) => card.key === key));
  const lane = lanes[at];
  if (!lane) return undefined;
  if (arrow === "left" || arrow === "right") {
    const next = lanes[at + (arrow === "left" ? -1 : 1)];
    return next ? { lane: next.lane } : undefined;
  }
  if (!ORDERED_LANES.includes(lane.lane)) return undefined;
  const cards = lane.cards;
  const index = cards.findIndex((card) => card.key === key);
  if (!inOrder(cards[index]!)) return undefined;
  const rest = cards.filter((card) => card.key !== key);
  if (arrow === "up") {
    if (index === 0) return undefined;
    return { lane: lane.lane, ...place(rest, index - 1) };
  }
  if (index >= cards.length - 1) return undefined;
  return { lane: lane.lane, ...place(rest, index + 1) };
}

/** The selected cards among the lanes' shown cards, in board order (lanes left to right, cards top to bottom). */
export function selectedInOrder(lanes: readonly { cards: readonly Pick<CardView, "key">[] }[], selected: readonly string[]): string[] {
  return lanes.flatMap((lane) => lane.cards.map((card) => card.key)).filter((key) => selected.includes(key));
}

/**
 * The cards from `anchor` to `key` in the lane that shows both (Shift+click); just `key` when they are not in one lane.
 */
export function rangeKeys(lanes: readonly { cards: readonly Pick<CardView, "key">[] }[], anchor: string | undefined, key: string): string[] {
  const lane = lanes.find((each) => each.cards.some((card) => card.key === key));
  if (!lane || anchor === undefined) return [key];
  const from = lane.cards.findIndex((card) => card.key === anchor);
  const to = lane.cards.findIndex((card) => card.key === key);
  if (from < 0) return [key];
  return lane.cards.slice(Math.min(from, to), Math.max(from, to) + 1).map((card) => card.key);
}

/** One card's move from Alt and an arrow key on a selection. */
export interface GroupMove {
  key: string;
  lane: string;
  before?: string | null;
  /** Where the move is drawn while it waits (`shownBefore`); `before` when absent. */
  show?: string | null;
}

/**
 * Alt and an arrow key with several cards selected: left and right take each to the lane beside it; up and down move the cards of
 * each ordered lane together, as one block, one place (above the card that was above the first one, or below the last one).
 * With one card selected it is `keyMove`.
 */
export function keyMoves(lanes: readonly { lane: string; cards: readonly Pick<CardView, "key" | "position" | "lane">[] }[], keys: readonly string[], arrow: "up" | "down" | "left" | "right"): GroupMove[] {
  if (keys.length === 1) {
    const move = keyMove(lanes, keys[0]!, arrow);
    return move ? [{ key: keys[0]!, ...move }] : [];
  }
  const moves: GroupMove[] = [];
  if (arrow === "left" || arrow === "right") {
    for (const key of keys) {
      const move = keyMove(lanes, key, arrow);
      if (move) moves.push({ key, ...move });
    }
    return moves;
  }
  for (const lane of lanes) {
    if (!ORDERED_LANES.includes(lane.lane)) continue;
    const mine = lane.cards.filter((card) => keys.includes(card.key) && inOrder(card));
    if (mine.length === 0) continue;
    const rest = lane.cards.filter((card) => !keys.includes(card.key));
    const first = lane.cards.findIndex((card) => card.key === mine[0]!.key);
    const last = lane.cards.findIndex((card) => card.key === mine[mine.length - 1]!.key);
    const restBefore = lane.cards.slice(0, last).filter((card) => !keys.includes(card.key)).length;
    let at: number;
    if (arrow === "up") {
      const above = lane.cards.slice(0, first).filter((card) => !keys.includes(card.key)).length;
      if (above === 0) continue;
      at = above - 1;
    } else {
      if (restBefore >= rest.length) continue;
      at = restBefore + 1;
    }
    const where = place(rest, at);
    for (const card of mine) moves.push({ key: card.key, lane: lane.lane, ...where });
  }
  return moves;
}

/** A drag under way, as the lanes draw it. `keys`: the cards carried (the selection when the grabbed card is in it), in board order. */
export interface DragView {
  keys: string[];
  /** The lane the grabbed card is picked up from (the merge queue's lane for a card in Queued or Checking). */
  from: string;
  /** The carried cards' height together, for the gap that opens where they would land. */
  height: number;
  /** The lane and the place among its shown cards (without the carried ones) under the pointer. */
  over?: { lane: string; index: number };
  /** Per lane, whether it takes the card, once the Item's page has said (`dropVerdict`). Until then another lane under the pointer is drawn as checking. */
  verdicts?: Record<string, Verdict>;
}

/** What one lane draws of a drag: the carried cards left out, the gap where they would land, or why it does not take them. */
export interface LaneDrag {
  hidden: ReadonlySet<string>;
  gapAt?: number;
  height: number;
  refused?: string;
  takes?: boolean;
  /** The pointer is over this lane and the Item's page has not said yet whether it takes the card: grey outline and a spinner. */
  checking?: boolean;
}

/**
 * What lane `lane` draws of the drag. Nothing is promised before the verdict is known: another lane is only "checking" (grey, with a spinner) while the pointer is over it, until the Item's
 * page has said. A lane without an order opens no gap (a drop there puts the card last or first, it is not placed): its own lane
 * draws nothing at all and keeps the card in its place, another one that takes the card is only highlighted.
 */
export function laneDrag(drag: DragView | null, lane: string): LaneDrag | undefined {
  if (!drag) return undefined;
  const ordered = ORDERED_LANES.includes(lane);
  const own = drag.from === lane;
  const hidden = ordered ? new Set(drag.keys) : new Set<string>();
  const here = drag.over?.lane === lane;
  if (own && !ordered) return { hidden, height: drag.height };
  const verdict = own ? ({ ok: true } as const) : drag.verdicts?.[lane];
  if (!verdict) return { hidden, height: drag.height, ...(here ? { checking: true } : {}) };
  if (!verdict.ok) return { hidden, height: drag.height, ...(here ? { refused: verdict.why } : {}) };
  if (!here) return { hidden, height: drag.height };
  return { hidden, height: drag.height, ...(ordered ? { gapAt: drag.over!.index } : {}), ...(own ? {} : { takes: true }) };
}

/** The lane's cards as drawn during a drag: without the carried ones. */
export const shownCards = (cards: readonly CardView[], drag: LaneDrag | undefined): CardView[] => (drag ? cards.filter((card) => !drag.hidden.has(card.key)) : [...cards]);
