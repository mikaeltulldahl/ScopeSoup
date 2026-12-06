// Moving cards on the board (#222): by dragging, or with Alt and the arrow keys. Where a card may go is what the Item page's State
// menu offers (`stateOptions`, #154): this maps the board's lanes onto its options, and a drop sends the option's steps with the
// same Undo wait. To do and Backlog have an order: a drop there also places the card right above another one (`/api/item/place`).
// The drag itself is dragModel.ts. Pure (no DOM), so src/webDrag.test.ts can test it.

import type { CardView, DropView, LaneView } from "../../src/core/views.ts";
import { MERGE_LANE } from "./mergeLane.ts";
import type { StateKey, StateOption, Step } from "./stateMenu.ts";

/** The lanes with an order a person sets (by a vote, or a drop at a place). */
export const ORDERED_LANES: readonly string[] = ["todo", "backlog"];

/** The State menu's option for a lane of the board (the merge queue's lane is Queued and Checking drawn as one). */
export function laneState(lane: string): StateKey | undefined {
  if (lane === MERGE_LANE || lane === "queued" || lane === "checking") return "merge-queue";
  const keys: readonly string[] = ["backlog", "todo", "blocked", "in-progress", "in-review", "done"];
  return keys.includes(lane) ? (lane as StateKey) : undefined;
}

/**
 * What a drop on a lane does: nothing new (its own lane: only the place), the option's steps, or why it is refused. `band`: in a
 * lane with an order, the band of the planned order the card would be in there (`CardView.band`): it is placed only in that band.
 */
export type Verdict = { ok: true; option?: StateOption; band?: number } | { ok: false; why: string };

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

/**
 * The band a card would be in after a drop on `lane` (#372), from its drop view's `bands`, by what the drop's steps do: a release
 * step lets a person's hold go, a move to To do drops its work under way (and an agent's claim with it).
 */
export function droppedBand(bands: DropView["bands"], lane: string, steps: readonly Step[] = []): number | undefined {
  const release = steps.some((step) => step.kind === "release");
  const drop = steps.some((step) => step.kind === "move" && step.to === "todo");
  const pick = release ? (drop ? "both" : "release") : drop ? "drop" : "keep";
  return lane === "todo" || lane === "backlog" ? bands[pick][lane] : undefined;
}

/** A move waiting in the Undo wait that the board shows already: the card in `lane`, above `before` (null: last; absent: first). */
export interface Shown {
  key: string;
  lane: string;
  before?: string | null;
  /** Its band in the new lane, as the drop view said (`DropView.bands`), so the card shown there is ordered like the others. */
  band?: number;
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
    // No place: first, or in an ordered lane with its band known, last of its band, where the order puts it as it comes in.
    const later = move.band === undefined ? -1 : into.cards.findIndex((each) => each.band !== undefined && each.band > move.band!);
    const unplaced = move.band === undefined ? 0 : later < 0 ? into.cards.length : later;
    const at = move.before === undefined ? unplaced : move.before === null ? into.cards.length : Math.max(0, into.cards.findIndex((each) => each.key === move.before));
    // In another lane the server's reason is the old lane's ("in Backlog: ...") until it is sent: the card says nothing meanwhile,
    // except a person's hold, which goes along (#313).
    const held = card.heldBy !== undefined && card.reason === `held by ${card.heldBy}`;
    const placed: CardView = from === target ? card : { ...card, lane: target.lane, position: undefined, band: move.band, why: undefined, voteOff: undefined, ...(held ? {} : { reason: "", waits: undefined }) };
    const cards = [...into.cards.slice(0, at), placed, ...into.cards.slice(at)];
    result = result.map((lane) => (lane === into ? { ...lane, cards, total: lane.total + 1 } : lane));
  }
  return result;
}

/**
 * Moves sent that the board still shows where they were dropped (#372): from the moment one is due (`start`) until the first board
 * loaded after its send finished (`finish`, then `board` with each board drawn). Without it the card went back to its old place
 * while the requests ran and the refreshes came in (the children of an umbrella moving along), then to its new one.
 * The board's loads keep only the newest answer, so a board seen after `finish` was asked for after the send.
 */
export function inFlight<T>() {
  const flying = new Map<T, number | undefined>();
  let seen = 0;
  let last: object | undefined;
  return {
    start(change: T): void {
      flying.set(change, undefined);
    },
    finish(change: T): void {
      if (flying.has(change)) flying.set(change, seen);
    },
    board(board: object): void {
      if (board === last) return;
      last = board;
      seen++;
      for (const [change, at] of flying) if (at !== undefined && seen > at) flying.delete(change);
    },
    list: (): T[] => [...flying.keys()],
  };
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

type OrderCard = Pick<CardView, "key" | "band">;

/**
 * Alt and an arrow key on a focused card: up and down move it one place in an ordered lane, within its band of the planned order
 * (`CardView.band`: a vote moves it no further), as `before`: the card it lands above, null for last; undefined when it cannot
 * move. Left and right go to the lane beside (undefined at the edge).
 */
export function keyMove(lanes: readonly { lane: string; cards: readonly OrderCard[] }[], key: string, arrow: "up" | "down" | "left" | "right"): { lane: string; before?: string | null } | undefined {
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
  const same = (card: OrderCard | undefined): boolean => card !== undefined && card.band === cards[index]!.band;
  if (arrow === "up") return same(cards[index - 1]) ? { lane: lane.lane, before: cards[index - 1]!.key } : undefined;
  return same(cards[index + 1]) ? { lane: lane.lane, before: cards[index + 2]?.key ?? null } : undefined;
}

/**
 * A press of Vote up or Vote down on the board (#372): like Alt+arrow, one place within its band in the order as the board shows
 * it, sent as that place after the Undo wait. Undefined when the board shows no place for it there.
 */
export function votePick(lanes: readonly LaneView[], key: string, direction: "up" | "down"): { text: string; shown: Shown } | undefined {
  const move = keyMove(lanes, key, direction);
  const card = lanes.flatMap((lane) => lane.cards).find((each) => each.key === key);
  if (!move || move.before === undefined || !card) return undefined;
  return { text: `${card.label} voted ${direction}`, shown: { key, lane: move.lane, before: move.before, ...(card.band !== undefined ? { band: card.band } : {}) } };
}

/**
 * Whether the board's Vote up and Vote down are off for a card, read from the order as the board shows it (waiting moves in, #372):
 * a direction with no place in its band is off. The reason is the server's (`server`, from its order) when it is off there too,
 * else the board's own words. The server's order lags a move that waits, so its on/off alone would be stale.
 */
export function shownVoteOff(lanes: readonly LaneView[], key: string, server: { up?: string; down?: string } | undefined): { up?: string; down?: string } | undefined {
  const off = (direction: "up" | "down", edge: string): string | undefined => (votePick(lanes, key, direction) ? undefined : (server?.[direction] ?? `Already ${edge} in its group.`));
  const up = off("up", "first");
  const down = off("down", "last");
  return up || down ? { ...(up ? { up } : {}), ...(down ? { down } : {}) } : undefined;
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
}

/**
 * Alt and an arrow key with several cards selected: left and right take each to the lane beside it; up and down move the cards of
 * each ordered lane together, as one block, one place within the band of the first of them (above the card above the first one,
 * or below the one below the last one); selected cards of another band stay. With one card selected it is `keyMove`.
 */
/**
 * Of several cards dropped together at a place in an ordered lane, the ones that go there: those in the grabbed card's band in
 * that lane (`bandOf`), as Alt+arrow moves a group; the order would put the others elsewhere, so they stay. All of them when the
 * grabbed card's band is not known.
 */
export function bandMates(keys: readonly string[], grabbed: string | undefined, bandOf: (key: string) => number | undefined): string[] {
  const band = grabbed !== undefined && keys.length > 1 ? bandOf(grabbed) : undefined;
  return band === undefined ? [...keys] : keys.filter((key) => bandOf(key) === band);
}

/**
 * What each of several cards dropped together at a place in an ordered lane does: `place`, to the place (the grabbed card's band
 * there, `bandMates`); `lane`, the lane without a place, where the order puts it (another band, from another lane); `stay`
 * (another band, already in the lane: as Alt+arrow leaves it).
 */
export function groupPlaces(keys: readonly string[], grabbed: string | undefined, bandOf: (key: string) => number | undefined, inLane: (key: string) => boolean): Map<string, "place" | "lane" | "stay"> {
  const mates = bandMates(keys, grabbed, bandOf);
  return new Map(keys.map((key) => [key, mates.includes(key) ? "place" : inLane(key) ? "stay" : "lane"]));
}

export function keyMoves(lanes: readonly { lane: string; cards: readonly OrderCard[] }[], keys: readonly string[], arrow: "up" | "down" | "left" | "right"): GroupMove[] {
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
    const selected = lane.cards.filter((card) => keys.includes(card.key));
    if (selected.length === 0) continue;
    const band = selected[0]!.band;
    const mine = selected.filter((card) => card.band === band);
    const rest = lane.cards.filter((card) => !keys.includes(card.key));
    const first = lane.cards.indexOf(mine[0]!);
    const last = lane.cards.indexOf(mine[mine.length - 1]!);
    // The card passed: the one not selected right above the first, or right below the last; it must be in the band.
    const passed = arrow === "up" ? rest.filter((card) => lane.cards.indexOf(card) < first).at(-1) : rest.find((card) => lane.cards.indexOf(card) > last);
    if (!passed || passed.band !== band) continue;
    const before = arrow === "up" ? passed.key : (rest[rest.indexOf(passed) + 1]?.key ?? null);
    for (const card of mine) moves.push({ key: card.key, lane: lane.lane, before });
  }
  return moves;
}
