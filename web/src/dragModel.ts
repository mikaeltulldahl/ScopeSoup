// The board's drag as a model (#372): state and events, no DOM, so src/webDragModel.test.ts plays it without a browser. The
// board (boardMoves.ts) measures the lanes, feeds the pointer in, and only draws what `laneLook` says.
//
// Positions come from a steady layout: each lane's cards without the carried ones, with their heights and their tops as they
// would be without a slot (`restLanes`). Where the slot is and which card the pointer is in are worked out from that, never from
// the cards as drawn, which glide while the slot moves.
//
// The one rule, up and down: a card the pointer enters moves past the slot, and the slot takes its place. Entered means the pointer
// is in the card's box, or past it, in the layout with the slot where it is, while it moves towards it (down for the card below the
// slot, up for the one above); a fast move past several cards moves the slot past each. A card taller than the carried one is still
// under the pointer after it moved, so turning back inside it enters it again: a turn counts once the pointer has gone TURN pixels
// the other way (as far as it must go back over the gap with cards of one height), so a shaking hand does not flip it. Above the
// lane's first card the slot goes first, below its last one last. In To do and Backlog the slot stays within the carried card's
// band (`CardView.band`): a vote, and so a drop, cannot place it anywhere else.

import type { Verdict } from "./drag.ts";

/** Pixels a mouse moves before a press becomes a drag. */
export const SLOP = 5;
/** A finger that moves this far before it has held still `HOLD_MS` scrolls the page instead. */
export const TOUCH_SLOP = 8;
export const HOLD_MS = 350;
/** Pixels the pointer goes back before the drag counts a turn (the gap between cards). */
export const TURN = 8;
/** How long a card dropped before the server answered waits before it goes back, as refused. */
export const WAIT_MS = 8000;

/** One element in a lane's body as drawn, measured without any glide under way (`offsetTop`), relative to the body. */
export interface MeasuredItem {
  key: string;
  top: number;
  height: number;
  /** In To do and Backlog: the card's band of the planned order. */
  band?: number;
  /** The slot drawn during a drag (it has no key of its own). */
  slot?: boolean;
}

/** A lane as drawn. `closed`: its body is not shown (a folded lane on a phone): it takes a card as a whole. */
export interface Measured {
  lane: string;
  ordered: boolean;
  closed: boolean;
  /** The space between two elements of the body. */
  gap: number;
  items: readonly MeasuredItem[];
}

export interface ModelCard {
  key: string;
  top: number;
  height: number;
  band?: number;
}

/** A lane in the steady layout: its cards without the carried ones, their tops as without a slot. */
export interface LaneModel {
  lane: string;
  ordered: boolean;
  closed: boolean;
  gap: number;
  cards: readonly ModelCard[];
}

/** Where the slot is: in `lane`, right above the card `before` (null: last). */
export interface Slot {
  lane: string;
  before: string | null;
}

/** Where a drop lands: at the slot, or in a lane without an order (the lane lights up as a whole). */
export type Target = { kind: "slot"; slot: Slot } | { kind: "lane"; lane: string };

/** The lane under the pointer, and the pointer's height relative to the top of that lane's body. */
export interface Over {
  lane: string;
  y: number;
}

/** A place in an ordered lane: right above `before` (null: last), the same for the server and on the board. */
export interface Place {
  before: string | null;
}

export type Verdicts = Readonly<Record<string, Verdict>>;

/** What is carried: the cards (the selection when the grabbed card is in it), the lane it came from, its place there. */
export interface Carry {
  keys: readonly string[];
  grabbed: string;
  from: string;
  home: Slot;
  /** The grabbed card's band in its own lane. */
  band?: number;
  /** The slot's height: the carried cards with the gaps between them. */
  height: number;
  lanes: Readonly<Record<string, LaneModel>>;
}

interface Point {
  x: number;
  y: number;
}

/** The pointer in the lane it is over: where the slot last followed it, and which way it was going then (0: not yet). */
export interface Track {
  y: number;
  dir: -1 | 0 | 1;
}

export type DragState =
  | { phase: "idle" }
  | { phase: "pressed"; carry: Carry; start: Point; touch: boolean; verdicts: Verdicts | null }
  /** `moved`: the pointer has moved in a lane since the pick-up (the first move only records where it is). */
  | { phase: "dragging"; carry: Carry; target: Target; over: Over | null; track: Track | null; moved: boolean; verdicts: Verdicts | null }
  /** Dropped before the server answered: the card waits where it was let go (at `y` in `lane`) until `verdicts` arrive. */
  | { phase: "waiting"; carry: Carry; lane: string; y: number; place?: Place };

export type DragEvent =
  | { type: "down"; keys: readonly string[]; grabbed: string; from: string; x: number; y: number; touch: boolean; layout: readonly Measured[] }
  /** `over`: the lane under the pointer; null between lanes (`inLanes`) or off the lanes altogether. */
  | { type: "move"; x: number; y: number; over: Over | null; inLanes?: boolean }
  | { type: "hold" }
  | { type: "up" }
  | { type: "cancel" }
  | { type: "verdicts"; verdicts: Verdicts }
  | { type: "measured"; layout: readonly Measured[] };

/** What the board does after an event: the card settles back where it was (with the reason, when refused), or moves. */
export type Effect = { kind: "settle"; lane?: string; why?: string } | { kind: "move"; keys: readonly string[]; lane: string; place?: Place };

export interface Step {
  state: DragState;
  effect?: Effect;
}

export const IDLE: DragState = { phase: "idle" };

/** The lanes in the steady layout: the carried cards and the slot taken out, the cards after them moved up by their height and a gap. */
export function restLanes(layout: readonly Measured[], carried: ReadonlySet<string>): Record<string, LaneModel> {
  const lanes: Record<string, LaneModel> = {};
  for (const lane of layout) {
    let shift = 0;
    const cards: ModelCard[] = [];
    for (const item of lane.items) {
      if (item.slot || carried.has(item.key)) shift += item.height + lane.gap;
      else cards.push({ key: item.key, top: item.top - shift, height: item.height, ...(item.band !== undefined ? { band: item.band } : {}) });
    }
    lanes[lane.lane] = { lane: lane.lane, ordered: lane.ordered, closed: lane.closed, gap: lane.gap, cards };
  }
  return lanes;
}

const indexOf = (lane: LaneModel, before: string | null): number => {
  if (before === null) return lane.cards.length;
  const index = lane.cards.findIndex((card) => card.key === before);
  return index < 0 ? lane.cards.length : index;
};

/**
 * The slot places a card of `band` may take in the lane: from above the first card of its band to below the last one. With no
 * other card of its band there, the one place where its band starts: above the first card of a later band.
 */
export function bandRange(lane: LaneModel, band: number | undefined): [number, number] {
  if (band === undefined) return [0, lane.cards.length];
  const first = lane.cards.findIndex((card) => card.band === band);
  if (first >= 0) return [first, lane.cards.length - [...lane.cards].reverse().findIndex((card) => card.band === band)];
  const later = lane.cards.findIndex((card) => card.band !== undefined && card.band > band);
  const at = later < 0 ? lane.cards.length : later;
  return [at, at];
}
const clamp = (index: number, [low, high]: [number, number]): number => Math.min(high, Math.max(low, index));

/** The top of the slot at `index` of the lane's cards. */
function slotTop(lane: LaneModel, index: number): number {
  const { cards } = lane;
  if (index < cards.length) return cards[index]!.top;
  const last = cards[cards.length - 1];
  return last ? last.top + last.height + lane.gap : 0;
}

/** Card `j`'s top with the slot (`height` high) at `index`: the cards from the slot on are pushed down by it. */
const topWith = (lane: LaneModel, j: number, index: number, height: number): number => lane.cards[j]!.top + (j >= index ? height + lane.gap : 0);

/** The slot's place when the pointer comes into a lane: above the first card whose middle is below the pointer, within the band. */
export function entryIndex(lane: LaneModel, y: number, band?: number): number {
  return clamp(lane.cards.filter((card) => card.top + card.height / 2 < y).length, bandRange(lane, band));
}

/**
 * The slot's next place in its lane: `index` now, the pointer from `prevY` to `y`. `prevY` null: the pointer has just come
 * (back) into the lane, so the card it is in counts as entered; `still`: the drag's first move, which enters nothing.
 */
export function stepSlot(lane: LaneModel, index: number, height: number, prevY: number | null, y: number, band?: number, still = false): number {
  const { cards } = lane;
  const n = cards.length;
  const range = bandRange(lane, band);
  if (n === 0) return 0;
  if (y < cards[0]!.top) return clamp(0, range);
  const bottom = Math.max(topWith(lane, n - 1, index, height) + cards[n - 1]!.height, slotTop(lane, index) + height);
  if (y >= bottom) return clamp(n, range);
  if (still) return index;
  if (prevY === null) {
    const top = (j: number) => topWith(lane, j, index, height);
    let entered: number | undefined;
    for (let j = 0; j < n; j++) if (y >= top(j) && y < top(j) + cards[j]!.height) entered = j;
    if (entered !== undefined) return clamp(entered < index ? entered : entered + 1, range);
  }
  // Back in the lane between cards (the gap, or the slot): the slot comes to the pointer, past the cards between them either way.
  const back = prevY === null;
  let next = index;
  // Down: past each card below the slot whose top the pointer is at or below (with the slot above it).
  if (back || y > prevY) while (next < n && y >= topWith(lane, next, next, height)) next++;
  // Up: past each card above the slot whose bottom the pointer is above (with the slot below it).
  if (back || y < prevY) while (next > 0 && y < topWith(lane, next - 1, next, height) + cards[next - 1]!.height) next--;
  return next === index ? index : clamp(next, range);
}

/** The place for the server and the board of a slot at `index`. */
export const placeAt = (lane: LaneModel, index: number): Place => ({ before: lane.cards[index]?.key ?? null });

const verdictFor = (carry: Carry, verdicts: Verdicts | null, lane: string): Verdict | undefined => (lane === carry.from ? { ok: true, ...(carry.band !== undefined ? { band: carry.band } : {}) } : verdicts?.[lane]);
const bandOf = (verdict: Verdict | undefined): number | undefined => (verdict?.ok ? verdict.band : undefined);
const sameSlot = (a: Slot, b: Slot): boolean => a.lane === b.lane && a.before === b.before;
const homeTarget = (carry: Carry): Target => ({ kind: "slot", slot: carry.home });
/** Whether a drop in `lane` sets a place in its order. */
const placed = (lane: LaneModel): boolean => lane.ordered && !lane.closed;

type Dragging = Extract<DragState, { phase: "dragging" }>;

/**
 * Where the drop goes with the pointer at `over`. Between lanes nothing changes; off the lanes, or over a lane that refuses or
 * has not said yet: home.
 */
function aim(state: Dragging, over: Over | null, inLanes = true): Dragging {
  if (!over) return { ...state, over: null, track: null, ...(inLanes ? {} : { target: homeTarget(state.carry) }) };
  const { carry } = state;
  const lane = carry.lanes[over.lane];
  const verdict = verdictFor(carry, state.verdicts, over.lane);
  const fresh = { y: over.y, dir: 0 as const };
  if (!lane || !verdict?.ok) return { ...state, over, track: null, target: homeTarget(carry) };
  if (!placed(lane)) return { ...state, over, track: null, moved: true, target: over.lane === carry.from ? homeTarget(carry) : { kind: "lane", lane: over.lane } };
  const band = bandOf(verdict);
  // Alone in its band in its own lane: there is nowhere else to put it, so the slot stays home.
  if (over.lane === carry.from && band !== undefined && !lane.cards.some((card) => card.band === band)) return { ...state, over, track: fresh, moved: true, target: homeTarget(carry) };
  const here = state.target.kind === "slot" && state.target.slot.lane === over.lane;
  const track = state.over?.lane === over.lane ? state.track : null;
  const dir = Math.sign(over.y - (track?.y ?? over.y)) as -1 | 0 | 1;
  // Turning back: nothing until the pointer has gone TURN pixels the other way.
  if (here && track && state.moved && dir !== 0 && track.dir !== 0 && dir !== track.dir && Math.abs(over.y - track.y) < TURN) return { ...state, over };
  const index = here
    ? stepSlot(lane, indexOf(lane, (state.target as { slot: Slot }).slot.before), carry.height, track?.y ?? null, over.y, band, !state.moved)
    : entryIndex(lane, over.y, band);
  return { ...state, over, track: { y: over.y, dir: dir || (track?.dir ?? 0) }, moved: true, target: { kind: "slot", slot: { lane: over.lane, before: lane.cards[index]?.key ?? null } } };
}

function begin(state: Extract<DragState, { phase: "pressed" }>): Dragging {
  return { phase: "dragging", carry: state.carry, target: homeTarget(state.carry), over: null, track: null, moved: false, verdicts: state.verdicts };
}

/** The drop at the pointer's last place. */
function drop(state: Dragging): Step {
  const { carry, over, target, verdicts } = state;
  const overLane = over ? carry.lanes[over.lane] : undefined;
  const verdict = over ? verdictFor(carry, verdicts, over.lane) : undefined;
  // Over another lane that has not said yet: the card waits there for the answer.
  if (over && overLane && verdict === undefined) return { state: { phase: "waiting", carry, lane: over.lane, y: over.y } };
  if (over && verdict && !verdict.ok) return { state: IDLE, effect: { kind: "settle", lane: over.lane, why: verdict.why } };
  if (target.kind === "slot" && sameSlot(target.slot, carry.home)) return { state: IDLE, effect: { kind: "settle" } };
  const lane = target.kind === "slot" ? target.slot.lane : target.lane;
  const model = carry.lanes[lane];
  const place = target.kind === "slot" && model && placed(model) ? placeAt(model, indexOf(model, target.slot.before)) : undefined;
  // Its own lane with one card needs nothing from the server; anything else waits for the Item pages.
  if (verdicts === null && !(carry.keys.length === 1 && lane === carry.from)) return { state: { phase: "waiting", carry, lane, y: over?.y ?? 0, ...(place ? { place } : {}) } };
  return { state: IDLE, effect: { kind: "move", keys: carry.keys, lane, ...(place ? { place } : {}) } };
}

const sameLanes = (a: Readonly<Record<string, LaneModel>>, b: Readonly<Record<string, LaneModel>>): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The model's one step: the state after `event`, and what the board does. An event that changes nothing returns the same state. */
export function reduce(state: DragState, event: DragEvent): Step {
  switch (event.type) {
    case "down": {
      if (state.phase !== "idle") return { state };
      const carried = new Set(event.keys);
      const lanes = restLanes(event.layout, carried);
      const fromLane = event.layout.find((lane) => lane.lane === event.from);
      const items = fromLane?.items ?? [];
      const at = items.findIndex((item) => item.key === event.grabbed);
      const next = at < 0 ? undefined : items.slice(at + 1).find((item) => !item.slot && !carried.has(item.key));
      const sizes = event.layout.flatMap((lane) => lane.items.filter((item) => carried.has(item.key)).map((item) => item.height));
      const height = sizes.reduce((sum, each) => sum + each, 0) + Math.max(0, sizes.length - 1) * (fromLane?.gap ?? 0);
      const band = items[at]?.band;
      const carry: Carry = { keys: event.keys, grabbed: event.grabbed, from: event.from, home: { lane: event.from, before: next?.key ?? null }, ...(band !== undefined ? { band } : {}), height, lanes };
      return { state: { phase: "pressed", carry, start: { x: event.x, y: event.y }, touch: event.touch, verdicts: null } };
    }
    case "move": {
      if (state.phase === "pressed") {
        const far = Math.hypot(event.x - state.start.x, event.y - state.start.y);
        if (state.touch) return far > TOUCH_SLOP ? { state: IDLE } : { state };
        if (far < SLOP) return { state };
        return { state: aim(begin(state), event.over, event.inLanes ?? true) };
      }
      if (state.phase === "dragging") return { state: aim(state, event.over, event.inLanes ?? true) };
      return { state };
    }
    case "hold":
      return state.phase === "pressed" && state.touch ? { state: begin(state) } : { state };
    case "up":
      if (state.phase === "pressed") return { state: IDLE };
      if (state.phase === "dragging") return drop(state);
      return { state };
    case "cancel":
      if (state.phase === "pressed") return { state: IDLE };
      if (state.phase === "dragging") return { state: IDLE, effect: { kind: "settle" } };
      return { state };
    case "verdicts": {
      if (state.phase === "pressed") return { state: { ...state, verdicts: event.verdicts } };
      if (state.phase === "dragging") return { state: aim({ ...state, verdicts: event.verdicts }, state.over) };
      if (state.phase === "waiting") {
        const verdict = verdictFor(state.carry, event.verdicts, state.lane) ?? { ok: false, why: "the server did not answer" };
        if (!verdict.ok) return { state: IDLE, effect: { kind: "settle", lane: state.lane, why: verdict.why } };
        const lane = state.carry.lanes[state.lane];
        // Dropped on a lane before it answered: the place where it was let go, now that its band there is known.
        const place = state.place ?? (lane && placed(lane) ? placeAt(lane, entryIndex(lane, state.y, bandOf(verdict))) : undefined);
        return { state: IDLE, effect: { kind: "move", keys: state.carry.keys, lane: state.lane, ...(place ? { place } : {}) } };
      }
      return { state };
    }
    case "measured": {
      if (state.phase === "idle") return { state };
      const lanes = restLanes(event.layout, new Set(state.carry.keys));
      if (sameLanes(lanes, state.carry.lanes)) return { state };
      return { state: { ...state, carry: { ...state.carry, lanes } } };
    }
  }
}

/** What one lane draws of a drag: the carried cards left out, the slot (above `before`, null: last), and its outline. */
export interface LaneLook {
  hidden: ReadonlySet<string>;
  /** `band`: the carried card's band in this lane: at the edge between two bands the slot goes with its own (above or below a divider). */
  slot?: { before: string | null; height: number; band?: number };
  /** "takes": the drop goes to this lane; "checking": the server has not said yet (grey, with a spinner); "refused": it does not take it. */
  look?: "takes" | "checking" | "refused";
  why?: string;
}

export function laneLook(state: DragState, lane: string): LaneLook | undefined {
  if (state.phase === "idle" || state.phase === "pressed") return undefined;
  const { carry } = state;
  const hidden = new Set(carry.keys);
  const verdicts = state.phase === "dragging" ? state.verdicts : null;
  const band = bandOf(verdictFor(carry, verdicts, lane));
  const slotHere = (slot: Slot) => (slot.lane === lane ? { slot: { before: slot.before, height: carry.height, ...(band !== undefined ? { band } : {}) } } : {});
  if (state.phase === "waiting") return { hidden, ...slotHere(carry.home), ...(lane === state.lane && lane !== carry.from ? { look: "checking" as const } : {}) };
  const { target, over } = state;
  const slot = target.kind === "slot" ? slotHere(target.slot) : {};
  const targetLane = target.kind === "slot" ? target.slot.lane : target.lane;
  if (lane !== carry.from && over?.lane === lane) {
    const verdict = verdicts?.[lane];
    if (!verdict) return { hidden, ...slot, look: "checking" };
    if (!verdict.ok) return { hidden, ...slot, look: "refused", why: verdict.why };
  }
  return { hidden, ...slot, ...(lane !== carry.from && targetLane === lane ? { look: "takes" as const } : {}) };
}
