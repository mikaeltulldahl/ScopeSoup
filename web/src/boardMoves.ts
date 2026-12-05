// The board's motion and moves (#222). `useFlip`: a card that changes place, by a drop or on its own (an agent started, a merge),
// glides from where it was (the FLIP technique) instead of jumping; none with prefers-reduced-motion. `useCardDrag`: dragging a card
// with pointer events, and Alt with the arrow keys on a focused card. Where it may go is the State menu's (drag.ts); a drop goes
// into the same Undo wait (Pending.tsx).

import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CardView, DropView, LaneView } from "./api.ts";
import { fetchDrop } from "./api.ts";
import type { DragView, GroupMove, Verdict } from "./drag.ts";
import { beforeKey, dropVerdict, groupToast, inOrder, keyMoves, laneState, ORDERED_LANES, placeText, rangeKeys, selectedInOrder, shownBefore, slotIndex } from "./drag.ts";
import { glideTime, topCard } from "./flip.ts";
import { laneLabel } from "./format.ts";
import { MERGE_LANE } from "./mergeLane.ts";
import type { Change } from "./Pending.tsx";
import { queueChange, queueGroup, showNotice } from "./Pending.tsx";
import { currentState, effectNote, stateOptions, toastText } from "./stateMenu.ts";
import { words } from "./theme.ts";

const reducedMotion = (): boolean => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

type Box = { x: number; y: number };
const pageBox = (element: Element): Box => {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + window.scrollX, y: rect.top + window.scrollY };
};
const cardsIn = (root: Element): HTMLElement[] => Array.from(root.querySelectorAll<HTMLElement>("[data-card]"));
const FLIP_ID = "card-flip";

/**
 * Each render measures where the cards under `root` are on the page (with any glide under way, so a new one starts from what is
 * seen); after the commit each card that moved glides from there. `from(key, element)` sets where a card comes from that is not
 * on the board now (the dragged card's ghost).
 */
export function useFlip(root: RefObject<HTMLElement>): { from: (key: string, element: Element) => void } {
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
    const glides: { card: HTMLElement; dx: number; dy: number }[] = [];
    for (const card of cardsIn(root.current)) {
      const was = old.get(card.dataset.card!);
      if (!was) continue;
      for (const running of card.getAnimations?.() ?? []) if (running.id === FLIP_ID) running.cancel();
      const now = pageBox(card);
      const dx = was.x - now.x;
      const dy = was.y - now.y;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      glides.push({ card, dx, dy });
    }
    const list = glides.map((glide) => ({ key: glide.card.dataset.card!, dx: glide.dx, dy: glide.dy }));
    const top = topCard(list);
    const duration = glideTime(list);
    for (const { card, dx, dy } of glides) {
      const glide = card.animate?.([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
      if (!glide) continue;
      glide.id = FLIP_ID;
      // The card that jumps goes over the ones it passes (a moving card is drawn in page order otherwise, so the one above went under).
      if (card.dataset.card === top && glides.length > 1) {
        card.classList.add("card-gliding");
        const done = () => card.classList.remove("card-gliding");
        glide.addEventListener("finish", done);
        glide.addEventListener("cancel", done);
      }
    }
  });
  return { from: (key, element) => void extra.current.set(key, pageBox(element)) };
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

/** A move planned: the change to queue, or why the card stays (`text` is the sentence for a lone card). */
type Planned = { change: Omit<Change, "id" | "at">; label: string } | { stay: { label: string; why: string; text: string } } | undefined;

/** Plans one card's move to `lane`. `before`: the card it lands above, in an ordered lane. */
function planMove(judged: Judged, lanes: readonly LaneView[], key: string, lane: string, before: string | null | undefined, together = false, show: string | null | undefined = before): Planned {
  const { page } = judged;
  const theme = words();
  const verdict = judged.verdict(lane);
  const label = page.item.label;
  const laneName = lane === MERGE_LANE ? theme.mergeLane : laneLabel(lane);
  if (!verdict.ok) return { stay: { label, why: verdict.why, text: `${label} can't go to ${laneName}: ${verdict.why}.` } };
  const ordered = ORDERED_LANES.includes(lane) && before !== undefined;
  const labelOf = (other: string | null): string | null => (other === null ? null : lanes.flatMap((each) => each.cards).find((card) => card.key === other)?.label ?? other);
  const where = ordered ? placeText(labelOf(before!), laneName) : "";
  const shown = { key, lane, ...(ordered ? { before: show } : {}) };
  if (!verdict.option) {
    if (!ordered) return undefined;
    // Its own lane: only the place changes; a drop where it is does nothing.
    const cards = lanes.find((each) => each.lane === lane)?.cards ?? [];
    const index = cards.findIndex((card) => card.key === key);
    if (index >= 0 && !inOrder(cards[index]!)) {
      const why = "an umbrella or an Item a person holds is not planned";
      return { stay: { label, why: `no place in ${laneName}'s order: ${why}`, text: `${label} has no place in ${laneName}'s order: ${why}.` } };
    }
    // (Cards moved together are not compared: the others carried are in the way of what this one is above.)
    if (!together && index >= 0 && beforeKey(cards.filter((card) => card.key !== key), index) === before) return undefined;
    return { label, change: { itemKey: key, state: currentState(page), seen: page.item.stamp, steps: [], text: `${label} → ${where}`, shown, place: true } };
  }
  const option = verdict.option;
  const text = toastText(label, option.key, effectNote(option.key, page, theme), theme);
  return { label, change: { itemKey: key, state: option.key, seen: page.item.stamp, steps: option.steps, text: ordered ? `${text} · ${where}` : text, shown, place: ordered } };
}

/** Puts a move in the Undo wait, or says why the lane does not take it. */
function makeMove(judged: Judged, lanes: readonly LaneView[], key: string, lane: string, before: string | null | undefined, show?: string | null): void {
  const planned = planMove(judged, lanes, key, lane, before, false, show);
  if (!planned) return;
  if ("stay" in planned) return showNotice(planned.stay.text);
  queueChange(planned.change);
}

/**
 * Moves the selected cards together to `lane` (#235), in their order: each is judged on its own, so one the lane does not take
 * stays where it is and the toast says which and why. The moves share one toast and one Undo.
 */
function moveGroup(judges: readonly (readonly [string, Promise<Judged>])[], lanes: readonly LaneView[], lane: string, before: string | null | undefined, show: string | null | undefined = before, onSettled?: (moved: boolean) => void): void {
  void Promise.allSettled(judges.map(([, judged]) => judged)).then((settled) => {
    const moves: { change: Omit<Change, "id" | "at">; label: string }[] = [];
    const stays: { label: string; why: string; text: string }[] = [];
    settled.forEach((result, at) => {
      const key = judges[at]![0];
      if (result.status === "rejected") {
        const why = result.reason instanceof Error ? result.reason.message : String(result.reason);
        return void stays.push({ label: key, why, text: `${key}: ${why}` });
      }
      const planned = planMove(result.value, lanes, key, lane, before, judges.length > 1, show);
      if (!planned) return;
      if ("stay" in planned) stays.push(planned.stay);
      else moves.push(planned);
    });
    const ordered = ORDERED_LANES.includes(lane) && before !== undefined;
    const labelOf = (other: string | null): string => lanes.flatMap((each) => each.cards).find((card) => card.key === other)?.label ?? String(other);
    const laneName = lane === MERGE_LANE ? words().mergeLane : laneLabel(lane);
    const text = groupToast(moves.map((move) => move.label), stays, laneName, ordered ? placeText(before === null ? null : labelOf(before!), laneName) : "");
    onSettled?.(moves.length > 0);
    if (moves.length === 0) {
      if (stays.length > 0) showNotice(text);
      return;
    }
    if (moves.length === 1 && stays.length === 0) return queueChange(moves[0]!.change);
    // Queued back to front. In a lane with an order each card goes right above the one after it (the last above `before`), so
    // the cards keep their order even when `before` is out of their group's reach and the server lands the first at the edge;
    // in a lane without an order each goes to the top, so the last queued ends up first.
    const queued = moves.map((move) => move.change).reverse();
    if (ordered) {
      let next = show!;
      for (const change of queued) {
        change.shown = { ...change.shown!, before: next };
        next = change.itemKey;
      }
    }
    queueGroup(queued, text);
  });
}

/** A card that was refused, back to its place: the ghost glides to where the card is, then goes. */
function flyBack(ghost: HTMLElement, card: Element): void {
  const to = card.getBoundingClientRect();
  const dx = to.left - parseFloat(ghost.style.left);
  const dy = to.top - parseFloat(ghost.style.top);
  ghost.classList.remove("card-ghost-waiting");
  ghost.querySelector(".spinner")?.remove();
  const flying = reducedMotion() ? undefined : ghost.animate?.([{ transform: ghost.style.transform }, { transform: `translate(${dx}px, ${dy}px)` }], { duration: 280, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
  if (flying) flying.onfinish = () => ghost.remove();
  else ghost.remove();
}

const ARROWS: Record<string, "up" | "down" | "left" | "right"> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
/** Pixels a mouse moves before a press becomes a drag; a finger holds still this long instead (so it can still scroll). */
const SLOP = 5;
const HOLD_MS = 350;
const EDGE = 48;

/**
 * Drags the cards under `root` (elements with `data-card`) to the lanes (elements with `data-lane`). `lanes`: the lanes as drawn,
 * in their order on the board. `flip` sets where a dropped card glides from. `selection` (#235): the cards selected with Ctrl and
 * Shift+click; dragging one of them, or Alt and an arrow on it, moves them all.
 */
export interface Selection {
  keys: readonly string[];
  set: (keys: string[]) => void;
}

export function useCardDrag(root: RefObject<HTMLElement>, lanes: readonly LaneView[], flip: { from: (key: string, element: Element) => void }, selection: Selection): DragView | null {
  const [drag, setDrag] = useState<DragView | null>(null);
  const lanesNow = useRef(lanes);
  lanesNow.current = lanes;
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
  const focusAfter = useRef<string | null>(null);
  useEffect(() => {
    if (!focusAfter.current || !root.current) return;
    const card = root.current.querySelector<HTMLElement>(`[data-card="${CSS.escape(focusAfter.current)}"]`);
    if (card) {
      card.focus();
      focusAfter.current = null;
    }
  });

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    let justDragged = false;
    // The new selection counts at once, before the board has drawn it (clicks can come faster than a render).
    const setKeys = (keys: string[]) => {
      selectionNow.current = { ...selectionNow.current, keys };
      selection.set(keys);
    };
    let cleanup: (() => void) | null = null;
    const laneOf = (key: string): string | undefined => lanesNow.current.find((lane) => lane.cards.some((card) => card.key === key))?.lane;

    const pointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || cleanup) return;
      const target = event.target as Element;
      if (target.closest("button, input, select, textarea, summary")) return;
      const card = target.closest<HTMLElement>("[data-card]");
      if (!card || !element.contains(card)) return;
      const key = card.dataset.card!;
      const from = laneOf(key);
      if (!from) return;
      // The selection goes along when the grabbed card is in it; a card that is not selected is dragged alone and clears it.
      const picked = selectionNow.current.keys.includes(key) ? selectedInOrder(lanesNow.current, selectionNow.current.keys) : [key];
      if (picked.length === 1 && selectionNow.current.keys.length > 0 && !selectionNow.current.keys.includes(key)) setKeys([]);
      const start = { x: event.clientX, y: event.clientY };
      const touch = event.pointerType === "touch";
      const judges = picked.map((each) => [each, judge(each)] as const);
      for (const [, each] of judges) each.catch(() => undefined);
      // Whether the Item pages have all answered (or failed): a drop before that waits for them with the card where it was let go.
      let answered = false;
      void Promise.allSettled(judges.map(([, each]) => each)).then(() => (answered = true));
      let direction: "down" | "up" = "down";
      let ghost: HTMLElement | null = null;
      let offset = { x: 0, y: 0 };
      let over: DragView["over"];
      let scroll = 0;
      let last = start;
      let hold = touch ? window.setTimeout(() => begin(), HOLD_MS) : 0;

      const begin = () => {
        hold = 0;
        const rect = card.getBoundingClientRect();
        ghost = card.cloneNode(true) as HTMLElement;
        ghost.removeAttribute("data-card");
        ghost.classList.add("card-ghost");
        Object.assign(ghost.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px` });
        offset = { x: last.x - rect.left, y: last.y - rect.top };
        document.body.appendChild(ghost);
        document.body.classList.add("card-dragging");
        window.getSelection()?.removeAllRanges();
        const here = lanesNow.current.find((lane) => lane.lane === from)?.cards ?? [];
        const index = here.filter((each) => each.key === key || !picked.includes(each.key)).findIndex((each) => each.key === key);
        over = { lane: from, index: Math.max(0, index) };
        // The gap is as tall as the cards together, and the cards carried are drawn as one ghost with their number.
        const height = picked.length === 1 ? rect.height : picked.reduce((sum, each) => sum + (element.querySelector(`[data-card="${CSS.escape(each)}"]`)?.getBoundingClientRect().height ?? 0), 0) + (picked.length - 1) * 8;
        if (picked.length > 1) {
          ghost.classList.add("card-ghost-group");
          ghost.dataset.count = String(picked.length);
        }
        setDrag({ keys: picked, from: laneState(from) === "merge-queue" ? MERGE_LANE : from, height, over });
        void Promise.allSettled(judges.map(([, each]) => each)).then((settled) => {
          const said = settled.flatMap((each) => (each.status === "fulfilled" ? [each.value] : []));
          if (said.length === 0) return;
          // A lane takes the cards when it takes any of them; otherwise it says why the first is refused.
          const verdicts = Object.fromEntries([...lanesNow.current.map((lane) => lane.lane), MERGE_LANE].map((lane) => {
            const each = said.map((one) => one.verdict(lane));
            return [lane, each.find((verdict) => verdict.ok) ?? each[0]!];
          }));
          setDrag((now) => (now && now.keys[0] === picked[0] ? { ...now, verdicts } : now));
        });
      };

      const place = () => {
        if (!ghost) return;
        ghost.style.transform = `translate(${last.x - offset.x - parseFloat(ghost.style.left)}px, ${last.y - offset.y - parseFloat(ghost.style.top)}px)`;
        const under = document.elementFromPoint(last.x, last.y);
        const laneElement = under?.closest<HTMLElement>("[data-lane]");
        let next: DragView["over"];
        if (laneElement && element.contains(laneElement)) {
          const lane = laneElement.dataset.lane!;
          const closed = laneElement.classList.contains("lane-closed");
          // The cards give way when the pointer enters their edge (`slotIndex`); the gap is in this lane already when the pointer was in it.
          const rects = closed ? [] : cardsIn(laneElement).map((each) => each.getBoundingClientRect());
          next = { lane, index: closed ? 0 : slotIndex(rects, last.y, over?.lane === lane ? over.index : undefined, direction) };
        }
        if (next?.lane !== over?.lane || next?.index !== over?.index) {
          over = next;
          setDrag((now) => (now ? { ...now, over } : now));
        }
      };

      // Near the top or bottom of the window the page scrolls, so a lane out of sight can be reached.
      const autoScroll = () => {
        scroll = 0;
        if (!ghost) return;
        const speed = last.y < EDGE ? -(EDGE - last.y) / 3 : last.y > window.innerHeight - EDGE ? (last.y - (window.innerHeight - EDGE)) / 3 : 0;
        if (speed === 0) return;
        window.scrollBy(0, speed);
        place();
        scroll = window.requestAnimationFrame(autoScroll);
      };

      const move = (moved: PointerEvent) => {
        if (moved.pointerId !== event.pointerId) return;
        if (moved.clientY !== last.y) direction = moved.clientY > last.y ? "down" : "up";
        last = { x: moved.clientX, y: moved.clientY };
        const far = Math.hypot(last.x - start.x, last.y - start.y);
        if (!ghost) {
          if (touch) {
            if (far > 8) end(false);
            return;
          }
          if (far < SLOP) return;
          begin();
        }
        moved.preventDefault();
        place();
        if (!scroll) scroll = window.requestAnimationFrame(autoScroll);
      };

      const end = (drop: boolean) => {
        window.clearTimeout(hold);
        window.cancelAnimationFrame(scroll);
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("keydown", escape, true);
        window.removeEventListener("touchmove", still);
        cleanup = null;
        if (!ghost) return;
        justDragged = true;
        window.setTimeout(() => (justDragged = false), 0);
        document.body.classList.remove("card-dragging");
        setDrag(null);
        const at = over;
        const dropped = ghost;
        if (!drop || !at) {
          flip.from(key, dropped);
          dropped.remove();
          return;
        }
        const shownNow = lanesNow.current;
        const cards = (shownNow.find((lane) => lane.lane === at.lane)?.cards ?? []).filter((each) => !picked.includes(each.key));
        const ordered = ORDERED_LANES.includes(at.lane);
        // Waiting for the Item's page: the card stays where it was let go, dimmed, with a spinner, and its old place is dimmed too.
        // The answer slides it into its slot (it glides from here), or flies it back with the reason in a toast.
        const waiting = !answered;
        if (waiting) {
          dropped.classList.add("card-ghost-waiting");
          dropped.appendChild(Object.assign(document.createElement("span"), { className: "spinner", role: "status", ariaLabel: "checking" }));
          card.classList.add("card-away");
        } else {
          flip.from(key, dropped);
          dropped.remove();
        }
        const settled = (moved: boolean) => {
          if (!waiting) return;
          card.classList.remove("card-away");
          if (moved) {
            flip.from(key, dropped);
            dropped.remove();
            return;
          }
          flyBack(dropped, card);
        };
        moveGroup(judges, shownNow, at.lane, ordered ? beforeKey(cards, at.index) : undefined, ordered ? shownBefore(cards, at.index) : undefined, settled);
      };
      const up = (released: PointerEvent) => released.pointerId === event.pointerId && end(true);
      const cancel = (cancelled: PointerEvent) => cancelled.pointerId === event.pointerId && end(false);
      const escape = (pressed: KeyboardEvent) => {
        if (pressed.key !== "Escape" || !ghost) return;
        pressed.preventDefault();
        pressed.stopPropagation();
        end(false);
      };
      // Once a finger has picked a card up, the page does not scroll under it.
      const still = (moved: TouchEvent) => ghost && moved.cancelable && moved.preventDefault();
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("keydown", escape, true);
      window.addEventListener("touchmove", still, { passive: false });
      cleanup = () => end(false);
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
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || selectionNow.current.keys.length === 0 || cleanup) return;
      setKeys([]);
      anchor = undefined;
    };
    // A finger held on a card picks it up rather than opening the link's menu.
    const menu = (event: Event) => {
      if (document.body.classList.contains("card-dragging") || (event.target as Element).closest?.("[data-card]") && (event as PointerEvent).pointerType === "touch") event.preventDefault();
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
      if (keys.length === 1) {
        const target = moves[0]!;
        judge(key).then((said) => makeMove(said, shownNow, key, target.lane, target.before, target.show), (problem: unknown) => showNotice(`${key}: ${problem instanceof Error ? problem.message : String(problem)}`));
        return;
      }
      // Cards that go to the same lane and place move together; the rest (up and down in two lanes, say) are moved as their own groups.
      const groups = new Map<string, GroupMove[]>();
      for (const move of moves) {
        const id = `${move.lane}|${move.before === undefined ? "" : String(move.before)}`;
        groups.set(id, [...(groups.get(id) ?? []), move]);
      }
      for (const group of groups.values()) moveGroup(group.map((move) => [move.key, judge(move.key)] as const), shownNow, group[0]!.lane, group[0]!.before, group[0]!.show);
    };

    element.addEventListener("pointerdown", pointerDown);
    element.addEventListener("click", click, true);
    element.addEventListener("mousedown", mouseDown);
    document.addEventListener("click", clear);
    window.addEventListener("keydown", escape);
    element.addEventListener("contextmenu", menu);
    element.addEventListener("keydown", keyDown);
    return () => {
      cleanup?.();
      element.removeEventListener("pointerdown", pointerDown);
      element.removeEventListener("click", click, true);
      element.removeEventListener("mousedown", mouseDown);
      document.removeEventListener("click", clear);
      window.removeEventListener("keydown", escape);
      element.removeEventListener("contextmenu", menu);
      element.removeEventListener("keydown", keyDown);
    };
  }, [root.current]);

  return drag;
}
