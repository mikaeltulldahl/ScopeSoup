// The State menu's Undo wait (#154), kept at the app's level: a pick waits about 5 s with a toast and its Undo, then is sent.
// Closing the Item or going to another view keeps the timer; leaving the page sends what waits at once (one keepalive
// request per pick, which carries the board's person as every request does).

import { useEffect, useState } from "preact/hooks";
import { fetchItem, postPick, postPlace, postStep, reloadViews } from "./api.ts";
import type { Shown } from "./drag.ts";
import { inFlight, stuckNote } from "./drag.ts";
import { liftCard, VOTE_GLIDE_MS } from "./flip.ts";
import { laneLabel } from "./format.ts";
import type { Pending, StateKey, Step } from "./stateMenu.ts";
import { cancelPending, duePending, queueAfterWaiting, stillAsked } from "./stateMenu.ts";
import { words } from "./theme.ts";

/** A pick that waits: the Item's key, the stamp its page showed (`itemStamp`), the calls to send in order, and the blocker for a `block` step. */
export interface Change extends Pending {
  itemKey: string;
  /** The state picked, which the menu shows while it waits. */
  state: StateKey;
  seen: string;
  steps: Step[];
  /** For `block`: the Item's blockers after the pick, as ids. */
  blockedBy?: string[];
  /** A move on the board (#222): where the board shows the card while it waits. With no steps it is a move within its lane. */
  shown?: Shown;
  /** Also place it in its lane's order, right above `shown.before` (null: last), after the steps (`/api/item/place`). */
  place?: boolean;
  /** Moves made together (multi-select, #235) share one toast and one Undo; sent one after the other, in the order queued. */
  group?: number;
}

let pending: Change[] = [];
let nextId = 1;
/** The changes undone or refused, by id: a button that queued one shows it asked until then (Triage now's "Triage asked"). */
const dropped = new Set<number>();
let failure: string | null = null;
/** What the server said of a move that went through differently than dropped (a place kept within its group). */
let notice: string | null = null;
const watchers = new Set<() => void>();
const tell = () => watchers.forEach((watcher) => watcher());

/** The pick as one request: the server runs its steps in order and checks `seen` once, before the first (`POST /api/item/pick`). */
const body = (change: Change): Record<string, unknown> => ({ ref: change.itemKey, seen: change.seen, steps: change.steps, ...(change.blockedBy ? { blockedBy: change.blockedBy } : {}) });

/** What is sending: a group's places must reach the server in order, so one send starts when the one before it is done. */
let sending: Promise<void> = Promise.resolve();

async function send(change: Change): Promise<void> {
  try {
    let stuck: string | undefined;
    if (change.steps.length > 0) {
      const answer = await postPick(body(change));
      const status = answer.status;
      // A pick the server took (200, not a request for another machine) must show: the card is where it was dropped, or we say it is not.
      if (status === 200 && change.shown) {
        const page = await fetchItem(change.itemKey).catch(() => undefined);
        stuck = page?.lane ? stuckNote(page.item.label, change.shown.lane, page.lane, laneLabel) : undefined;
        if (stuck) {
          notice = stuck;
          tell();
        }
      }
      // The children that came along with a parent, and the ones that stayed (#362).
      if (answer.children && !stuck && (answer.children.moved.length > 0 || answer.children.stayed.length > 0)) {
        const { moved, stayed } = answer.children;
        notice = [moved.length > 0 ? `${moved.join(", ")} came along` : "", ...stayed.map((each) => `${each.item} stayed (${each.why})`)].filter((each) => each !== "").join("; ");
        tell();
      }
    }
    if (change.place && change.shown && !stuck) {
      const said = await postPlace(change.itemKey, change.shown.before ?? null, change.shown.lane);
      if (said) {
        notice = said;
        tell();
      }
    }
  } catch (problem) {
    dropped.add(change.id);
    failure = `${change.text}: ${problem instanceof Error ? problem.message : String(problem)}`;
    tell();
  } finally {
    // Shown until the first board loaded after this (the reload below discards any older answer still on its way).
    flying.finish(change);
    reloadViews();
  }
}

/** Moves sent that the board still shows where they were dropped, until a board loaded after the send (`inFlight`, #372). */
const flying = inFlight<Change>();

let timer: number | undefined;
function schedule(): void {
  window.clearTimeout(timer);
  if (pending.length === 0) return;
  const next = Math.min(...pending.map((entry) => entry.at));
  timer = window.setTimeout(() => {
    const { due, rest } = duePending(pending, Date.now());
    pending = rest;
    sendNow(due);
    tell();
    schedule();
  }, Math.max(0, next - Date.now()));
}

/** Starts sending `changes` now, in order after anything sending already. */
function sendNow(changes: readonly Change[]): void {
  for (const change of changes) if (change.shown) flying.start(change);
  changes.forEach((change) => (sending = sending.then(() => send(change))));
}

/** Puts new picks in the wait (`queueAfterWaiting`): what waited already is sent first, as the board shows it done. */
function wait(entries: readonly Omit<Change, "at">[]): void {
  failure = null;
  notice = null;
  const next = queueAfterWaiting<Change>(pending, entries, Date.now());
  pending = next.pending;
  sendNow(next.send);
  tell();
  schedule();
}

/** Puts a pick in the wait; the answer is its id (`useAsked`). */
export function queueChange(change: Omit<Change, "id" | "at">): number {
  const id = nextId++;
  wait([{ ...change, id }]);
  return id;
}

/** Puts moves made together in the wait: one toast with `text`, one Undo for all of them. */
export function queueGroup(changes: readonly Omit<Change, "id" | "at" | "group" | "text">[], text: string): void {
  if (changes.length === 0) return;
  const group = nextId++;
  wait(changes.map((change) => ({ ...change, text, group, id: nextId++ })));
}

function undo(id: number): void {
  const undone = pending.find((change) => change.id === id);
  const group = undone?.group;
  // The card going back glides on top, as after a vote or a drop.
  if (undone?.shown) liftCard(undone.itemKey, VOTE_GLIDE_MS);
  const rest = group === undefined ? cancelPending(pending, id) : pending.filter((change) => change.group !== group);
  for (const change of pending) if (!rest.includes(change)) dropped.add(change.id);
  pending = rest;
  tell();
  schedule();
}

/**
 * Everything that waits goes now, and the answer resolves once every send is done. A vote acts on the order as the server has it,
 * so a drop still in its Undo wait must reach the server first, or the vote moves cards from the old order (#372).
 */
export function sendWaiting(): Promise<void> {
  const now = pending;
  if (now.length === 0) return sending;
  pending = [];
  window.clearTimeout(timer);
  sendNow(now);
  tell();
  return sending;
}

/** Leaving the page: everything that waits goes now, each step as a keepalive request. */
function flush(): void {
  const now = pending;
  pending = [];
  window.clearTimeout(timer);
  for (const change of now) {
    if (change.steps.length > 0) void postStep("/api/item/pick", body(change), true).catch(() => undefined);
    else if (change.place && change.shown) void postStep("/api/item/place", { ref: change.itemKey, before: change.shown.before ?? null, lane: change.shown.lane }, true).catch(() => undefined);
  }
}

if (typeof window !== "undefined") window.addEventListener("pagehide", flush);

/** The state picked for the Item that waits to be sent, if any; re-renders when the wait changes. */
export function usePendingState(itemKey: string): StateKey | undefined {
  const [, setTick] = useState(0);
  useEffect(() => {
    const watcher = () => setTick((count) => count + 1);
    watchers.add(watcher);
    return () => void watchers.delete(watcher);
  }, []);
  return pending.filter((change) => change.itemKey === itemKey).at(-1)?.state;
}

/** Whether the change queued as `id` still stands: from the press on, until it is undone or refused; re-renders when that changes. */
export function useAsked(id: number | undefined): boolean {
  const [, setTick] = useState(0);
  useEffect(() => {
    const watcher = () => setTick((count) => count + 1);
    watchers.add(watcher);
    return () => void watchers.delete(watcher);
  }, []);
  return stillAsked(id, dropped);
}

/**
 * The moves the board shows already, oldest first: those waiting, and those sent until `board` is one loaded after their send
 * finished; re-renders when the wait changes.
 */
export function usePendingMoves(board: object): Shown[] {
  const [, setTick] = useState(0);
  useEffect(() => {
    const watcher = () => setTick((count) => count + 1);
    watchers.add(watcher);
    return () => void watchers.delete(watcher);
  }, []);
  flying.board(board);
  return [...flying.list(), ...pending].flatMap((change) => (change.shown ? [change.shown] : []));
}

/** A note in the toasts, for a move refused before it waits (the lane does not take the card). */
export function showNotice(text: string): void {
  notice = text;
  tell();
}

/** The toasts at the foot of the page: each pick that waits with its Undo, and a pick the server refused. */
export function Toasts() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const watcher = () => setTick((count) => count + 1);
    watchers.add(watcher);
    return () => void watchers.delete(watcher);
  }, []);
  if (pending.length === 0 && !failure && !notice) return null;
  const theme = words();
  return (
    <div class="toasts" role="status" aria-live="polite">
      {pending.filter((change, at) => change.group === undefined || pending.findIndex((other) => other.group === change.group) === at).map((change) => (
        <div class="toast" key={change.id}>
          <span>{change.text}</span>
          <button type="button" onClick={() => undo(change.id)}>{theme.undo}</button>
        </div>
      ))}
      {notice && (
        <div class="toast" role="status">
          <span>{notice}</span>
          <button type="button" onClick={() => { notice = null; tell(); }} aria-label="Dismiss">×</button>
        </div>
      )}
      {failure && (
        <div class="toast toast-bad" role="alert">
          <span>{failure}</span>
          <button type="button" onClick={() => { failure = null; tell(); }} aria-label="Dismiss">×</button>
        </div>
      )}
    </div>
  );
}
