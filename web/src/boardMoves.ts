// The board's motion and moves (#222, rewritten in #372). `useFlip`: a card that changes place (a vote, an Undo, a drop, a
// refresh) glides there from where it was, all with the same movement (flip.ts); none with prefers-reduced-motion.
// `useBoardDrag`: the drag is the model in dragModel.ts; this measures the lanes, feeds it the pointer, draws the card carried
// (the ghost) and carries out what the model decides. Where a card may go is the State menu's (drag.ts); a drop goes into the
// same Undo wait (Pending.tsx). Alt with the arrow keys on a focused card moves it too.

import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { DropView, LaneView } from "./api.ts";
import { fetchDrop } from "./api.ts";
import type { GroupMove, Verdict } from "./drag.ts";
import { droppedBand, dropVerdict, groupPlaces, groupToast, keyMoves, laneState, ORDERED_LANES, placeText, rangeKeys, selectedInOrder } from "./drag.ts";
import type { Carry, DragEvent, DragState, Effect, LaneLook, Measured, Over, Verdicts } from "./dragModel.ts";
import { HOLD_MS, IDLE, laneLook, reduce, WAIT_MS } from "./dragModel.ts";
import type { Box } from "./flip.ts";
import { GLIDE_EASING, glideBetween, glideMs, liftCard, topCard } from "./flip.ts";
import { laneLabel } from "./format.ts";
import { MERGE_LANE } from "./mergeLane.ts";
import type { Change } from "./Pending.tsx";
import { queueChange, queueGroup, showNotice } from "./Pending.tsx";
import type { StateKey } from "./stateMenu.ts";
import { currentState, effectNote, stateOptions, toastText } from "./stateMenu.ts";
import { words } from "./theme.ts";

const reducedMotion = (): boolean => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

const pageBox = (element: Element): Box => {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + window.scrollX, y: rect.top + window.scrollY, w: rect.width, h: rect.height };
};
const cardsIn = (root: Element): HTMLElement[] => Array.from(root.querySelectorAll<HTMLElement>("[data-card]"));
const FLIP_ID = "card-flip";

/**
 * Each render measures where the cards under `root` are seen on the page (with any glide under way, so a new one starts from
 * there); after the commit each card that moved glides from there, the one moved by a person (`liftCard`) or else the one that
 * travels furthest on top. `from(key, box)` sets where a card comes from that is not on the board now (the card carried).
 */
export function useFlip(root: { readonly current: HTMLElement | null }): { from: (key: string, box: Box) => void } {
  const before = useRef(new Map<string, Box>());
  const extra = useRef(new Map<string, Box>());
  if (root.current) {
    const seen = new Map<string, Box>();
    for (const card of cardsIn(root.current)) seen.set(card.dataset.card!, pageBox(card));
    before.current = seen;
  }
  useLayoutEffect(() => {
    const old = new Map([...before.current, ...extra.current]);
    extra.current.clear();
    if (!root.current || reducedMotion()) return;
    const glides: { card: HTMLElement; dx: number; dy: number; key: string }[] = [];
    for (const card of cardsIn(root.current)) {
      for (const running of card.getAnimations?.() ?? []) if (running.id === FLIP_ID) running.cancel();
      card.classList.remove("card-gliding");
      const glide = glideBetween(card.dataset.card!, old.get(card.dataset.card!), card.isConnected ? pageBox(card) : undefined);
      if (glide) glides.push({ card, ...glide });
    }
    if (glides.length === 0) return;
    const duration = glideMs(glides);
    const top = topCard(glides);
    for (const { card, dx, dy, key } of glides) {
      const glide = card.animate?.([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration, easing: GLIDE_EASING });
      if (!glide) continue;
      glide.id = FLIP_ID;
      // The card that moves goes over the ones it passes (a card is drawn in page order otherwise, so the one above went under).
      // Only this glide's end takes the mark off: a glide cancelled by a new render does not fire it.
      if (key === top) {
        card.classList.add("card-gliding");
        glide.addEventListener("finish", () => card.classList.remove("card-gliding"));
      }
    }
  });
  return { from: (key, box) => void extra.current.set(key, box) };
}

/** What a drop is decided from: what the Item's drop view says (`/api/item/drop`), read when the card is picked up. */
interface Judged {
  page: DropView;
  verdict: (lane: string) => Verdict;
}

async function judge(key: string): Promise<Judged> {
  const page = await fetchDrop(key);
  const options = stateOptions(page, words());
  const current = currentState(page);
  return { page, verdict: (lane) => dropVerdict(options, current, lane) };
}

const laneName = (lane: string): string => (lane === MERGE_LANE ? words().mergeLane : laneLabel(lane));
const cardOf = (lanes: readonly LaneView[], key: string) => lanes.flatMap((lane) => lane.cards).find((card) => card.key === key);
/** The lane a card is drawn in: Queued and Checking are the merge queue's lane. */
const drawnLane = (lane: string): string => (laneState(lane) === "merge-queue" ? MERGE_LANE : lane);

/** Whether the card is drawn in `lane` now. */
function drawnIn(lanes: readonly LaneView[], key: string, lane: string): boolean {
  const at = cardOf(lanes, key)?.lane;
  return typeof at === "string" && drawnLane(at) === lane;
}

/** A move planned: the change to queue, or why the card stays (`text` is the sentence for a lone card). */
type Planned = { change: Omit<Change, "id" | "at">; label: string } | { stay: { label: string; why: string; text: string } } | undefined;

/**
 * Plans one card's move to `lane`. `before`: the card it lands right above in an ordered lane (null: last), the same for the
 * server and on the board. `judged` is missing for a card moved within its own lane when its page has not answered (or failed):
 * that needs nothing from the page.
 */
function planMove(judged: Judged | undefined, lanes: readonly LaneView[], key: string, lane: string, before: string | null | undefined, together = false): Planned {
  const theme = words();
  const card = cardOf(lanes, key);
  const label = judged?.page.item.label ?? card?.label ?? key;
  const own = drawnIn(lanes, key, lane);
  const verdict: Verdict = judged ? judged.verdict(lane) : own ? { ok: true } : { ok: false, why: "its page did not answer" };
  if (!verdict.ok) return { stay: { label, why: verdict.why, text: `${label} can't go to ${laneName(lane)}: ${verdict.why}.` } };
  const ordered = ORDERED_LANES.includes(lane) && before !== undefined;
  const labelOf = (other: string | null): string | null => (other === null ? null : (cardOf(lanes, other)?.label ?? other));
  const where = ordered ? placeText(labelOf(before!), laneName(lane)) : "";
  const band = own ? card?.band : judged ? droppedBand(judged.page.bands, lane, verdict.option?.steps) : undefined;
  const shown = { key, lane, ...(ordered ? { before } : {}), ...(band !== undefined ? { band } : {}) };
  const state: StateKey = judged ? currentState(judged.page) : (laneState(lane) ?? "todo");
  if (!verdict.option) {
    if (!ordered) return undefined;
    // Its own lane: only the place changes; a drop where it is does nothing. (Cards moved together are not compared: the others
    // carried are in the way of what this one is above.)
    const cards = lanes.find((each) => each.lane === lane)?.cards ?? [];
    const index = cards.findIndex((each) => each.key === key);
    if (!together && index >= 0 && (cards[index + 1]?.key ?? null) === before) return undefined;
    return { label, change: { itemKey: key, state, seen: judged?.page.item.stamp ?? "", steps: [], text: `${label} → ${where}`, shown, place: true } };
  }
  const option = verdict.option;
  const text = toastText(label, option.key, effectNote(option.key, judged!.page, theme), theme);
  return { label, change: { itemKey: key, state: option.key, seen: judged!.page.item.stamp, steps: option.steps, text: ordered ? `${text} · ${where}` : text, shown, place: ordered } };
}

/**
 * Moves the cards to `lane`, in their order, from what their pages said (an Error: the page did not answer, which only a move
 * within the card's own lane does without). Each is judged on its own, so one the lane does not take stays where it is and the
 * toast says which and why. Moves made together share one toast and one Undo.
 */
function moveCards(said: readonly (readonly [string, Judged | Error | undefined])[], lanes: readonly LaneView[], lane: string, before: string | null | undefined, grabbed?: string): void {
  const moves: { change: Omit<Change, "id" | "at">; label: string }[] = [];
  const stays: { label: string; why: string; text: string }[] = [];
  const inLane = (key: string): boolean => drawnIn(lanes, key, lane);
  // Several cards dropped at a place in an ordered lane: only those of the grabbed card's band there go to the place. The others,
  // already in the lane, stay where they are, as Alt+arrow leaves them; from another lane they come too, to where the order puts them.
  const bandIn = (key: string, judged: Judged | Error | undefined): number | undefined => {
    if (inLane(key)) return cardOf(lanes, key)?.band;
    if (!judged || judged instanceof Error) return undefined;
    const verdict = judged.verdict(lane);
    return verdict.ok ? droppedBand(judged.page.bands, lane, verdict.option?.steps) : undefined;
  };
  const bands = new Map(said.map(([key, judged]) => [key, bandIn(key, judged)]));
  const keys = said.map(([key]) => key);
  const what = ORDERED_LANES.includes(lane) && before !== undefined ? groupPlaces(keys, grabbed, (key) => bands.get(key), inLane) : new Map(keys.map((key) => [key, "place" as const]));
  for (const [key, judged] of said) {
    const card = cardOf(lanes, key);
    const own = inLane(key);
    if (what.get(key) === "stay") {
      const label = card?.label ?? key;
      const why = "the order puts it among other cards";
      stays.push({ label, why, text: `${label} stays: ${why}` });
      continue;
    }
    if (judged instanceof Error && !own) {
      const label = card?.label ?? key;
      stays.push({ label, why: judged.message, text: `${label}: ${judged.message}` });
      continue;
    }
    const planned = planMove(judged instanceof Error ? undefined : judged, lanes, key, lane, what.get(key) === "place" ? before : undefined, said.length > 1);
    if (!planned) continue;
    if ("stay" in planned) stays.push(planned.stay);
    else moves.push(planned);
  }
  const ordered = ORDERED_LANES.includes(lane) && before !== undefined;
  const labelOf = (other: string | null): string => cardOf(lanes, other ?? "")?.label ?? String(other);
  const text = groupToast(moves.map((move) => move.label), stays, laneName(lane), ordered ? placeText(before === null ? null : labelOf(before!), laneName(lane)) : "");
  if (moves.length === 0) {
    if (stays.length > 0) showNotice(text);
    return;
  }
  if (moves.length === 1 && stays.length === 0) return void queueChange(moves[0]!.change);
  // Queued back to front. In a lane with an order each card goes right above the one after it (the last above `before`), so
  // the cards keep their order; in a lane without an order each goes to the top, so the last queued ends up first.
  const queued = moves.map((move) => move.change).reverse();
  if (ordered) {
    let next = before!;
    for (const change of queued) {
      if (!change.place) continue;
      change.shown = { ...change.shown!, before: next };
      next = change.itemKey;
    }
  }
  queueGroup(queued, text);
}

/**
 * Per lane, whether it takes the cards: when it takes any of them; otherwise why the first is refused. In an ordered lane the
 * verdict carries the grabbed card's band there (the first page in `said`), so the slot offers only places in that band.
 */
function laneVerdicts(said: readonly (Judged | Error)[], lanes: readonly string[]): Verdicts {
  const pages = said.filter((each): each is Judged => !(each instanceof Error));
  const failed = said.find((each): each is Error => each instanceof Error);
  return Object.fromEntries(
    lanes.map((lane) => {
      if (pages.length === 0) return [lane, { ok: false, why: failed?.message ?? "no answer" }];
      const each = pages.map((page) => page.verdict(lane));
      const taken = each.find((verdict) => verdict.ok);
      if (!taken) return [lane, each[0]!];
      const first = each[0]!;
      const band = droppedBand(pages[0]!.page.bands, lane, first.ok ? first.option?.steps : undefined);
      return [lane, band === undefined ? taken : { ...taken, band }];
    }),
  );
}

/** The lanes as drawn under `root`: each card's and the slot's place in its lane's body, without any glide (`offsetTop`). */
function measure(root: HTMLElement, lanes: readonly LaneView[]): Measured[] {
  const bands = new Map(lanes.flatMap((lane) => lane.cards.map((card) => [card.key, card.band] as const)));
  return Array.from(root.querySelectorAll<HTMLElement>("[data-lane]")).map((section) => {
    const lane = section.dataset.lane!;
    const body = section.querySelector<HTMLElement>(".lane-body");
    const closed = !body || body.getClientRects().length === 0;
    const gap = body ? parseFloat(getComputedStyle(body).rowGap) || 0 : 0;
    const items = closed
      ? []
      : Array.from(body!.querySelectorAll<HTMLElement>(":scope > [data-card], :scope > [data-slot]")).map((element) =>
          element.dataset.card === undefined
            ? { key: "", top: element.offsetTop, height: element.offsetHeight, slot: true }
            : { key: element.dataset.card, top: element.offsetTop, height: element.offsetHeight, ...(bands.get(element.dataset.card) !== undefined ? { band: bands.get(element.dataset.card)! } : {}) },
        );
    return { lane, ordered: ORDERED_LANES.includes(lane), closed, gap, items };
  });
}

/** The lane under a point of the window, with the point's height relative to the top of the lane's body. */
function overAt(root: HTMLElement, x: number, y: number): Over | null {
  const section = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-lane]");
  if (!section || !root.contains(section)) return null;
  const body = section.querySelector<HTMLElement>(".lane-body");
  const top = body && body.getClientRects().length > 0 ? body.getBoundingClientRect().top : section.getBoundingClientRect().top;
  return { lane: section.dataset.lane!, y: y - top };
}

const ARROWS: Record<string, "up" | "down" | "left" | "right"> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
/** Near the top or bottom of the window the page scrolls during a drag. */
const EDGE = 48;

/** The cards selected with Ctrl and Shift+click (#235); dragging one of them, or Alt and an arrow on it, moves them all. */
export interface Selection {
  keys: readonly string[];
  set: (keys: string[]) => void;
}

/** The board's lanes as drawn (waiting moves shown), while the board is on screen: a vote's place is read from them (`boardLanes`). */
let drawnLanes: readonly LaneView[] | undefined;
export const boardLanes = (): readonly LaneView[] | undefined => drawnLanes;

/**
 * Drags the cards (elements with `data-card`) under the element given `ref` to its lanes (elements with `data-lane`, the cards
 * in their `.lane-body`). `lanes`: the lanes' data as drawn. `look` says what each lane draws of the drag.
 */
export function useBoardDrag(lanes: readonly LaneView[], selection: Selection): { ref: (element: HTMLElement | null) => void; look: (lane: string) => LaneLook | undefined } {
  const root = useRef<HTMLElement | null>(null);
  // The lanes' element as state: the listeners are set up when it is there (the board may first draw without lanes).
  const [element, setElement] = useState<HTMLElement | null>(null);
  const ref = useRef((at: HTMLElement | null) => {
    root.current = at;
    setElement(at);
  }).current;
  const flip = useFlip(root);
  const [state, setState] = useState<DragState>(IDLE);
  const stateNow = useRef<DragState>(IDLE);
  const dispatchNow = useRef<(event: DragEvent) => void>(() => undefined);
  const lanesNow = useRef(lanes);
  lanesNow.current = lanes;
  drawnLanes = lanes;
  useEffect(() => () => void (drawnLanes = undefined), []);
  const selectionNow = useRef(selection);
  selectionNow.current = selection;

  // The selected cards are marked in the DOM after each render (the card's own class is left to Card).
  useLayoutEffect(() => {
    if (!root.current) return;
    for (const card of cardsIn(root.current)) {
      const on = selection.keys.includes(card.dataset.card!);
      card.classList.toggle("card-selected", on);
      if (on) card.setAttribute("aria-current", "true");
      else card.removeAttribute("aria-current");
    }
  });
  // During a drag the lanes are measured after each render: a refresh that adds or removes cards updates the model's layout.
  useLayoutEffect(() => {
    if (stateNow.current.phase !== "idle" && root.current) dispatchNow.current({ type: "measured", layout: measure(root.current, lanesNow.current) });
  });
  const focusAfter = useRef<string | null>(null);
  useEffect(() => {
    if (!focusAfter.current || !root.current) return;
    const card = root.current.querySelector<HTMLElement>(`[data-card="${CSS.escape(focusAfter.current)}"]`);
    if (card) {
      card.focus();
      focusAfter.current = null;
    }
  });

  // Set up once per lanes element: the listeners read the board through refs. (The old code listed `root.current` as its
  // dependency, read during the render: null on the first one, the element on the next, so the first render after a page load,
  // which the drag itself caused by drawing its slot, tore the listeners down and ended the drag.)
  useEffect(() => {
    if (!element) return;
    let justDragged = false;
    // The new selection counts at once, before the board has drawn it (clicks can come faster than a render).
    const setKeys = (keys: string[]) => {
      selectionNow.current = { ...selectionNow.current, keys };
      selection.set(keys);
    };

    // One drag's pointer, its page answers and its ghost.
    let pointerId = -1;
    let last = { x: 0, y: 0 };
    let hold = 0;
    let scroll = 0;
    let token = 0;
    let answers = new Map<string, Judged | Error>();
    let ghost: HTMLElement | null = null;
    let ghostAt = { left: 0, top: 0, dx: 0, dy: 0 };
    let offset = { x: 0, y: 0 };

    const placeGhost = () => {
      if (!ghost) return;
      ghostAt = { ...ghostAt, dx: last.x - offset.x - ghostAt.left, dy: last.y - offset.y - ghostAt.top };
      ghost.style.transform = `translate(${ghostAt.dx}px, ${ghostAt.dy}px)`;
    };
    const pickUp = (carry: Carry) => {
      document.body.classList.add("card-dragging");
      window.getSelection()?.removeAllRanges();
      const card = element.querySelector<HTMLElement>(`[data-card="${CSS.escape(carry.grabbed)}"]`);
      if (!card) return;
      const rect = card.getBoundingClientRect();
      ghost = card.cloneNode(true) as HTMLElement;
      ghost.removeAttribute("data-card");
      ghost.classList.remove("card-gliding", "card-selected");
      ghost.classList.add("card-ghost");
      ghostAt = { left: rect.left, top: rect.top, dx: 0, dy: 0 };
      Object.assign(ghost.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px` });
      offset = { x: last.x - rect.left, y: last.y - rect.top };
      if (carry.keys.length > 1) {
        ghost.classList.add("card-ghost-group");
        ghost.dataset.count = String(carry.keys.length);
      }
      document.body.appendChild(ghost);
    };
    const ghostWaits = () => {
      if (!ghost) return;
      ghost.classList.add("card-ghost-waiting");
      ghost.appendChild(Object.assign(document.createElement("span"), { className: "spinner", role: "status", ariaLabel: "checking" }));
    };
    // The card carried goes back on the board: each card carried glides from where the ghost is to its place (home or new).
    const putDown = (carry: Carry) => {
      document.body.classList.remove("card-dragging");
      if (ghost) {
        const box: Box = { x: ghostAt.left + ghostAt.dx + window.scrollX, y: ghostAt.top + ghostAt.dy + window.scrollY, w: ghost.offsetWidth, h: ghost.offsetHeight };
        for (const key of carry.keys) flip.from(key, box);
        ghost.remove();
        ghost = null;
      }
      liftCard(carry.grabbed);
    };
    const perform = (effect: Effect, carry: Carry) => {
      const shownNow = lanesNow.current;
      if (effect.kind === "settle") {
        if (effect.why === undefined || effect.lane === undefined) return;
        const who = carry.keys.map((key) => cardOf(shownNow, key)?.label ?? key);
        showNotice(`${who.length <= 3 ? who.join(", ") : `${who.length} cards`} can't go to ${laneName(effect.lane)}: ${effect.why}.`);
        return;
      }
      moveCards(effect.keys.map((key) => [key, answers.get(key)] as const), shownNow, effect.lane, effect.place?.before, carry.grabbed);
    };

    const dispatch = (event: DragEvent) => {
      const before = stateNow.current;
      const { state: after, effect } = reduce(before, event);
      if (after === before && !effect) return;
      stateNow.current = after;
      if (before.phase === "pressed" && after.phase === "dragging") pickUp(after.carry);
      if (after.phase === "waiting" && before.phase === "dragging") {
        ghostWaits();
        // An answer that never comes counts as a refusal: the card goes back and the board takes drags again.
        const mine = token;
        window.setTimeout(() => mine === token && dispatch({ type: "verdicts", verdicts: {} }), WAIT_MS);
      }
      if (after.phase !== "pressed" && after.phase !== "dragging") stopListening();
      if (after.phase === "idle" && (before.phase === "dragging" || before.phase === "waiting")) putDown(before.carry);
      if (effect && before.phase !== "idle") perform(effect, before.carry);
      setState(after);
    };
    dispatchNow.current = dispatch;

    const feed = () => {
      // Between two lanes (in the lanes' box) nothing changes; off the lanes the card would go home.
      const box = element.getBoundingClientRect();
      const inLanes = last.x >= box.left && last.x <= box.right && last.y >= box.top && last.y <= box.bottom;
      dispatch({ type: "move", x: last.x, y: last.y, over: overAt(element, last.x, last.y), inLanes });
      placeGhost();
      if (stateNow.current.phase === "dragging" && !scroll) scroll = window.requestAnimationFrame(autoScroll);
    };
    const autoScroll = () => {
      scroll = 0;
      if (stateNow.current.phase !== "dragging") return;
      const speed = last.y < EDGE ? -(EDGE - last.y) / 3 : last.y > window.innerHeight - EDGE ? (last.y - (window.innerHeight - EDGE)) / 3 : 0;
      if (speed === 0) return;
      window.scrollBy(0, speed);
      feed();
    };
    const move = (moved: PointerEvent) => {
      if (moved.pointerId !== pointerId) return;
      last = { x: moved.clientX, y: moved.clientY };
      if (stateNow.current.phase === "dragging") moved.preventDefault();
      feed();
    };
    const up = (released: PointerEvent) => {
      if (released.pointerId !== pointerId) return;
      if (stateNow.current.phase === "dragging") {
        justDragged = true;
        window.setTimeout(() => (justDragged = false), 0);
      }
      dispatch({ type: "up" });
    };
    const cancel = (cancelled: PointerEvent) => cancelled.pointerId === pointerId && dispatch({ type: "cancel" });
    const escape = (pressed: KeyboardEvent) => {
      if (pressed.key !== "Escape" || stateNow.current.phase !== "dragging") return;
      pressed.preventDefault();
      pressed.stopPropagation();
      dispatch({ type: "cancel" });
    };
    // Once a finger has picked a card up, the page does not scroll under it.
    const still = (moved: TouchEvent) => stateNow.current.phase === "dragging" && moved.cancelable && moved.preventDefault();
    function stopListening() {
      window.clearTimeout(hold);
      window.cancelAnimationFrame(scroll);
      hold = 0;
      scroll = 0;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("touchmove", still);
    }

    const pointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || stateNow.current.phase !== "idle") return;
      const target = event.target as Element;
      if (target.closest("button, input, select, textarea, summary")) return;
      const card = target.closest<HTMLElement>("[data-card]");
      if (!card || !element.contains(card)) return;
      const key = card.dataset.card!;
      const lane = lanesNow.current.find((each) => each.cards.some((one) => one.key === key))?.lane;
      if (!lane) return;
      // The selection goes along when the grabbed card is in it; a card that is not selected is dragged alone and clears it.
      const keys = selectionNow.current.keys.includes(key) ? selectedInOrder(lanesNow.current, selectionNow.current.keys) : [key];
      if (keys.length === 1 && selectionNow.current.keys.length > 0 && !selectionNow.current.keys.includes(key)) setKeys([]);
      pointerId = event.pointerId;
      last = { x: event.clientX, y: event.clientY };
      const touch = event.pointerType === "touch";
      dispatch({ type: "down", keys, grabbed: key, from: drawnLane(lane), x: last.x, y: last.y, touch, layout: measure(element, lanesNow.current) });
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("keydown", escape, true);
      window.addEventListener("touchmove", still, { passive: false });
      if (touch) hold = window.setTimeout(() => dispatch({ type: "hold" }), HOLD_MS);
      // Ask where the cards may go at once; the answer reaches the model whenever it comes (before or after the drop).
      const mine = ++token;
      const said = new Map<string, Judged | Error>();
      answers = said;
      void Promise.all(keys.map((each) => judge(each).then((judged) => void said.set(each, judged), (problem: unknown) => void said.set(each, problem instanceof Error ? problem : new Error(String(problem)))))).then(() => {
        if (mine !== token) return;
        dispatch({ type: "verdicts", verdicts: laneVerdicts([key, ...keys.filter((each) => each !== key)].map((each) => said.get(each)!), [...lanesNow.current.map((each) => drawnLane(each.lane)), MERGE_LANE]) });
      });
    };

    // The click that ends a drag does not open the Item. Ctrl+click adds a card to the selection or takes it out, Shift+click
    // selects the cards from the last one clicked to this one within a lane (with Ctrl as well, added to the selection).
    let anchor: string | undefined;
    const click = (event: MouseEvent) => {
      if (justDragged) {
        event.preventDefault();
        event.stopPropagation();
        justDragged = false;
        return;
      }
      if (!(event.ctrlKey || event.metaKey || event.shiftKey) || event.altKey) return;
      const target = event.target as Element;
      const card = target.closest<HTMLElement>("[data-card]");
      if (!card || !element.contains(card) || target.closest("button, input, select, textarea, summary")) return;
      event.preventDefault();
      event.stopPropagation();
      window.getSelection()?.removeAllRanges();
      const key = card.dataset.card!;
      const now = selectionNow.current.keys;
      if (event.shiftKey) {
        const range = rangeKeys(lanesNow.current, anchor, key);
        setKeys(event.ctrlKey || event.metaKey ? [...now, ...range.filter((each) => !now.includes(each))] : range);
        if (anchor === undefined || !range.includes(anchor)) anchor = key;
      } else {
        setKeys(now.includes(key) ? now.filter((each) => each !== key) : [...now, key]);
        anchor = key;
      }
    };
    // Shift or Ctrl on a card does not start a text selection.
    const mouseDown = (event: MouseEvent) => {
      if ((event.shiftKey || event.ctrlKey || event.metaKey) && (event.target as Element).closest?.("[data-card]")) event.preventDefault();
    };
    // A click elsewhere (a plain click, on a card or on the empty board) or Escape clears the selection.
    const clear = (event: MouseEvent) => {
      if (selectionNow.current.keys.length === 0 || (event.target as Element).closest?.(".toasts")) return;
      setKeys([]);
      anchor = undefined;
    };
    const unselect = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || selectionNow.current.keys.length === 0 || stateNow.current.phase !== "idle") return;
      setKeys([]);
      anchor = undefined;
    };
    // A finger held on a card picks it up rather than opening the link's menu.
    const menu = (event: Event) => {
      if (document.body.classList.contains("card-dragging") || ((event.target as Element).closest?.("[data-card]") && (event as PointerEvent).pointerType === "touch")) event.preventDefault();
    };

    const keyDown = (event: KeyboardEvent) => {
      const arrow = ARROWS[event.key];
      if (!arrow || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const card = (event.target as Element).closest?.<HTMLElement>("[data-card]");
      if (!card || !element.contains(card)) return;
      event.preventDefault();
      const key = card.dataset.card!;
      const shownNow = lanesNow.current;
      const keys = selectionNow.current.keys.includes(key) ? selectedInOrder(shownNow, selectionNow.current.keys) : [key];
      const moves = keyMoves(shownNow, keys, arrow);
      if (moves.length === 0) return;
      focusAfter.current = key;
      // Cards that go to the same lane and place move together; the rest (up and down in two lanes, say) are moved as their own groups.
      const groups = new Map<string, GroupMove[]>();
      for (const one of moves) {
        const id = `${one.lane}|${one.before === undefined ? "" : String(one.before)}`;
        groups.set(id, [...(groups.get(id) ?? []), one]);
      }
      for (const group of groups.values()) {
        void Promise.allSettled(group.map((one) => judge(one.key))).then((settled) => {
          liftCard(key);
          const said = settled.map((result, at) => [group[at]!.key, result.status === "fulfilled" ? result.value : result.reason instanceof Error ? result.reason : new Error(String(result.reason))] as const);
          moveCards(said, shownNow, group[0]!.lane, group[0]!.before);
        });
      }
    };

    element.addEventListener("pointerdown", pointerDown);
    element.addEventListener("click", click, true);
    element.addEventListener("mousedown", mouseDown);
    document.addEventListener("click", clear);
    window.addEventListener("keydown", unselect);
    element.addEventListener("contextmenu", menu);
    element.addEventListener("keydown", keyDown);
    return () => {
      stopListening();
      ghost?.remove();
      document.body.classList.remove("card-dragging");
      element.removeEventListener("pointerdown", pointerDown);
      element.removeEventListener("click", click, true);
      element.removeEventListener("mousedown", mouseDown);
      document.removeEventListener("click", clear);
      window.removeEventListener("keydown", unselect);
      element.removeEventListener("contextmenu", menu);
      element.removeEventListener("keydown", keyDown);
    };
  }, [element]);

  return { ref, look: (lane) => laneLook(state, lane) };
}
