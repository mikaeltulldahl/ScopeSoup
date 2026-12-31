// The Item page's State menu (#154): the board's columns plus Triage and Abandoned, each with what picking it sends and why it
// cannot be picked now; and the Undo wait before anything is sent. The rules of what may be done stay on the server (the hold
// buttons' `why`, `page.moves`); this only puts them in the order of the columns and words them in the theme.
// Pure (no DOM), so src/webStateMenu.test.ts can test it without a browser.

import type { ItemPage } from "../../src/core/views.ts";
import type { ThemeWords } from "./theme.ts";
import { fill } from "./theme.ts";

export const STATE_KEYS = ["triage", "backlog", "todo", "blocked", "in-progress", "in-review", "merge-queue", "done", "abandoned"] as const;
export type StateKey = (typeof STATE_KEYS)[number];

/** One call the pick sends, in order. `block` adds the blocker the person picks. */
export type Step =
  | { kind: "release" }
  | { kind: "claim" }
  | { kind: "state"; state: "todo" | "doing" | "done" | "abandoned" }
  | { kind: "lane"; lane: "backlog" | "todo" }
  | { kind: "move"; to: "triage" | "todo" | "in-review" | "merge-queue" | "implement" }
  | { kind: "block" };

export interface StateOption {
  key: StateKey;
  label: string;
  /** Why it cannot be picked now; absent when it can. */
  why?: string;
  steps: Step[];
}

/** What the menu reads of the Item page. */
export type MenuPage = Pick<ItemPage, "lane" | "hold" | "moves" | "canEdit" | "remote"> & {
  item: Pick<ItemPage["item"], "state" | "holder" | "label"> & Partial<Pick<ItemPage["item"], "ref" | "backlog">>;
  sessions: { live: Pick<ItemPage["sessions"]["live"][number], "role" | "chat">[] };
};

export const stateLabel = (key: StateKey, theme: ThemeWords): string =>
  key === "triage" ? theme.triageState : key === "abandoned" ? theme.abandoned : key === "merge-queue" ? theme.mergeLane : theme.lanes[key];

/** The running step session on the Item here, if any (a chat turn is not one). */
const liveStep = (page: MenuPage) => page.sessions.live.find((session) => !session.chat);

/** The column the Item is in: Your turn is not a state, so an Item there shows the column under it. */
export function currentState(page: MenuPage): StateKey {
  if (page.item.state === "abandoned" || page.lane === null) return "abandoned";
  if (page.lane === "queued" || page.lane === "checking") return "merge-queue";
  if (liveStep(page)?.role === "triage") return "triage";
  return page.lane;
}

/** A person other than the board's one holds the Item: their name. */
function otherPerson(page: MenuPage): string | undefined {
  const holder = page.item.holder;
  return holder && !holder.actor.bot && page.hold?.release && !page.hold.handBack ? holder.actor.name : undefined;
}

const NO_AGENTS = "no agents run here";
const NO_EDIT = "can't be changed here";

/** Every option, in the board's order, with its steps and why not. The current one is in the list too (shown selected). */
export function stateOptions(page: MenuPage, theme: ThemeWords): StateOption[] {
  const closed = page.item.state === "done" || page.item.state === "abandoned";
  const moves = page.moves;
  const hold = page.hold;
  const other = otherPerson(page);
  // Not `lane` alone: an unmerged branch or pull request can keep the card of an Item in Backlog in another lane.
  const inBacklog = page.item.backlog === true || page.lane === "backlog";
  // An agent's claim shows as doing on GitHub and Jira; a person's "started" mark (In progress) is the state alone.
  const botHeld = page.item.holder?.actor.bot === true;
  // A person's hold goes first when the pick moves the Item on (anyone may release anyone's hold).
  const releasing: Step[] = other && hold?.release && hold.release.why === undefined ? [{ kind: "release" }] : [];
  const move = (to: "triage" | "in-review" | "merge-queue"): Pick<StateOption, "why" | "steps"> => {
    const said = moves?.[to];
    if (!moves || !said) return { why: NO_AGENTS, steps: [] };
    return said.why ? { why: said.why, steps: [] } : { steps: [{ kind: "move", to }] };
  };
  const edit = (state: "todo" | "doing" | "done" | "abandoned", before: Step[] = []): Pick<StateOption, "why" | "steps"> => (page.canEdit ? { steps: [...before, { kind: "state", state }] } : { why: NO_EDIT, steps: [] });

  const lane = (to: "backlog" | "todo"): Step => ({ kind: "lane", lane: to });
  // To do: out of Backlog (a person's choice, #211), or back from work under way (dropped, so it starts again at triage).
  const todo = ((): Pick<StateOption, "why" | "steps"> => {
    if (closed) return page.canEdit ? { steps: [{ kind: "state", state: "todo" }, lane("todo")] } : { why: NO_EDIT, steps: [] };
    if (inBacklog) return page.canEdit ? { steps: [...releasing, lane("todo")] } : { why: NO_EDIT, steps: [] };
    const drop = moves?.todo;
    if (drop?.why) return { why: drop.why, steps: [] };
    const steps: Step[] = [...releasing, ...(drop ? [{ kind: "move" as const, to: "todo" as const }] : [])];
    if (other && releasing.length === 0) return { why: hold?.release?.why ?? NO_EDIT, steps: [] };
    if (page.item.state === "doing" && !botHeld) return edit("todo", steps);
    if (steps.length > 0) return { steps };
    if (page.lane === "blocked") return { why: "remove its blockers in Edit", steps: [] };
    return { why: "in To do already", steps: [] };
  })();

  // Backlog: out of the agents' reach until a person picks To do again; work under way is dropped first.
  const backlog = ((): Pick<StateOption, "why" | "steps"> => {
    if (!page.canEdit) return { why: NO_EDIT, steps: [] };
    if (closed) return { steps: [{ kind: "state", state: "todo" }, lane("backlog")] };
    const drop = moves?.todo;
    if (page.lane === "backlog" || (inBacklog && !drop)) return { why: "in Backlog already", steps: [] };
    if (drop?.why) return { why: drop.why, steps: [] };
    if (other && releasing.length === 0) return { why: hold?.release?.why ?? NO_EDIT, steps: [] };
    const before: Step[] = [...releasing, ...(drop ? [{ kind: "move" as const, to: "todo" as const }] : [])];
    if (page.item.state === "doing" && !botHeld) {
      const steps: Step[] = [...before, { kind: "state", state: "todo" }, lane("backlog")];
      return steps.length > 3 ? { why: "pick To do first", steps: [] } : { steps };
    }
    return { steps: [...before, lane("backlog")] };
  })();

  // In progress (#379): "started", the Item's state and no claim: agents take it before anything in To do, unless someone holds it.
  // A hold is separate from the column, so a hold stays as it is. GitHub keeps no such state without an assignee.
  const inProgress = ((): Pick<StateOption, "why" | "steps"> => {
    if (closed) return { why: "reopen it first", steps: [] };
    if (currentState(page) === "in-progress") return { why: "in progress already", steps: [] };
    if (page.item.ref?.host === "github") return { why: "GitHub has no In progress without an assignee: assign it to yourself", steps: [] };
    return edit("doing");
  })();

  const options: Record<StateKey, Pick<StateOption, "why" | "steps">> = {
    triage: move("triage"),
    backlog,
    todo,
    blocked: closed ? { why: "reopen it first", steps: [] } : page.canEdit ? { steps: [{ kind: "block" }] } : { why: NO_EDIT, steps: [] },
    "in-progress": inProgress,
    "in-review": move("in-review"),
    "merge-queue": move("merge-queue"),
    done: edit("done", releasing),
    abandoned: edit("abandoned", releasing),
  };
  // Below level 4 the server offers no Merge queue (#156): the option is not shown, unless the Item is in the queue.
  const hidden = (key: StateKey): boolean => key === "merge-queue" && moves !== undefined && moves["merge-queue"] === undefined && currentState(page) !== "merge-queue";
  return STATE_KEYS.filter((key) => !hidden(key)).map((key) => ({ key, label: stateLabel(key, theme), ...options[key] }));
}

/** The picks that replace the step that runs, and so end its session at once (#156). Done lets it finish its step. */
const INTERRUPTS: readonly StateKey[] = ["triage", "backlog", "todo", "in-review", "merge-queue", "abandoned"];

/**
 * What the pick does to work under way, for the toast, in a few words; "" for nothing. A pick that replaces the step that runs
 * ends its session at once (`interrupted` in the tick); Done lets it finish its step, then closes the job. When the work runs on
 * another machine, the pick goes there as a request, carried out at that machine's next fetch of the meta branch (once a minute).
 */
export function effectNote(key: StateKey, page: MenuPage, theme: ThemeWords): string {
  const notes: string[] = [];
  const other = otherPerson(page);
  const steps = stateOptions(page, theme).find((option) => option.key === key)?.steps ?? [];
  if (other && steps.some((step) => step.kind === "release")) notes.push(`releases ${other}'s hold`);
  const session = liveStep(page);
  const elsewhere = session ? undefined : page.remote?.machine;
  // On another machine the role is told by the column: the reviewer in In review, the triage in Triage, else the implementor.
  const runs = session?.role ?? (elsewhere ? (page.lane === "in-review" ? "review" : currentState(page) === "triage" ? "triage" : "implement") : undefined);
  const role = runs ? theme.roles[runs === "triage" ? "triage" : runs === "review" ? "review" : "implement"] : undefined;
  // Out of Backlog only the lane changes: what runs goes on.
  const laneOnly = steps.some((step) => step.kind === "lane" && step.lane === "todo") && !steps.some((step) => step.kind === "move");
  if (role && !laneOnly) {
    const who = `the ${role}${elsewhere ? ` on ${elsewhere}` : ""}`;
    if (INTERRUPTS.includes(key)) notes.push(`interrupts ${who}${elsewhere ? ", within a minute" : ""}`);
    else if (key === "done") notes.push(`stops after ${who}`);
    else if (key === "blocked") notes.push(`${who} goes on`);
  } else if ((key === "done" || key === "abandoned") && page.lane === "queued") notes.push(`leaves the ${theme.roles.queue}`);
  else if ((key === "done" || key === "abandoned") && page.lane === "checking") notes.push(`stops after the ${theme.roles.queue}'s check`);
  return notes.join(" · ");
}

/** The newest pick requested of another machine, while it is worth a line: waiting, or refused or lapsed within the hour. */
export function requestNote(page: MenuPage, theme: ThemeWords, now: number): string {
  const request = page.remote?.request;
  if (!request || request.state === "done" || now - Date.parse(request.at) > 60 * 60_000) return "";
  const step = request.steps.find((each) => each.kind === "move" || each.kind === "state");
  const key = (request.steps.some((each) => each.kind === "lane" && each.lane === "backlog") ? "backlog" : step?.kind === "move" ? (step.to === "implement" ? "in-progress" : step.to) : step?.kind === "state" && step.state === "abandoned" ? "abandoned" : step?.kind === "state" && step.state === "done" ? "done" : "todo") as StateKey;
  const picked = `${request.who}'s ${stateLabel(key, theme)}`;
  if (request.state === "pending") return `${picked} waits for ${request.for} (at its next fetch, within a minute)`;
  if (request.state === "refused") return `${request.for} refused ${picked}: ${request.why ?? "no reason given"}`;
  return `${request.for} did not answer ${picked} within 15 minutes; it is not carried out`;
}

/**
 * Implement anyway (#159): a button by triage's not-ready verdict, not a state of the menu (In progress is a person's
 * mark that it is started). Undefined when the server offers it not (no verdict of triage to overrule); `why` when it cannot be pressed now. The
 * pick waits with the Undo toast like the menu's, shown as In progress meanwhile.
 */
export function implementAnyway(page: Pick<MenuPage, "moves">): (Pick<StateOption, "why" | "steps"> & { key: StateKey }) | undefined {
  const said = page.moves?.implement;
  if (!said) return undefined;
  return said.why ? { key: "in-progress", why: said.why, steps: [] } : { key: "in-progress", steps: [{ kind: "move", to: "implement" }] };
}

/**
 * Triage now on a Backlog card (#211, #321): one triage while the Item stays in Backlog, through the Undo wait like the
 * State menu's picks. `seen`: the stamp of the Item's page, read when pressed.
 */
export const triageNow = (label: string, seen: string, theme: ThemeWords): { state: StateKey; seen: string; steps: Step[]; text: string } => ({ state: "triage", seen, steps: [{ kind: "move", to: "triage" }], text: toastText(label, "triage", "", theme) });

/** The Triage now button's text: "Triage now" (the theme's word for triage). */
export const triageNowText = (theme: ThemeWords): string => `${theme.triageState} now`;

/** The toast's text for Implement anyway: "A-2 → Implement anyway". */
export const implementToast = (id: string): string => `${id} → Implement anyway`;

/** The toast's text before its Undo: "A-2 → Backlog · releases Ana's hold". */
export function toastText(id: string, key: StateKey, note: string, theme: ThemeWords): string {
  const head = fill(key === "abandoned" ? theme.abandonToast : theme.moveToast, { id, state: stateLabel(key, theme) });
  return note ? `${head} · ${note}` : head;
}

/** The Item's blockers as ids after adding `added` (a ref key or an id), for the Edit endpoint's `blockedBy`. */
export function withBlocker(existing: readonly string[], added: string): string[] {
  const id = (key: string): string => (key.split(":").length >= 3 ? key.split(":").slice(2).join(":") : key);
  const ids = existing.map(id);
  return ids.includes(id(added)) ? ids : [...ids, id(added)];
}

// --- The Undo wait ---

/** A pick waiting to be sent. */
export interface Pending {
  id: number;
  /** When it is sent (milliseconds). */
  at: number;
  text: string;
}

export const UNDO_MS = 5000;

/** Adds a pick that is sent `UNDO_MS` from `now`. */
export const addPending = <T extends Pending>(list: readonly T[], entry: Omit<T, "at">, now: number): T[] => [...list, { ...entry, at: now + UNDO_MS } as T];

/**
 * A new action on the board (one pick, or the picks moved together as one group): whatever still waits is sent first (`send`), as
 * the board shows it done already, and the new ones wait their `UNDO_MS` with their own Undo (#372). Sending the waiting ones
 * later would have the server act on the order before them: a vote or a drop placed against cards that had not moved there yet.
 */
export function queueAfterWaiting<T extends Pending>(list: readonly T[], entries: readonly Omit<T, "at">[], now: number): { send: T[]; pending: T[] } {
  return { send: [...list], pending: entries.reduce<T[]>((all, entry) => addPending(all, entry, now), []) };
}

/** Undo: the pick goes, nothing is sent. */
export const cancelPending = <T extends Pending>(list: readonly T[], id: number): T[] => list.filter((entry) => entry.id !== id);

/**
 * A change queued as `id` still stands unless it was undone or refused (`dropped`): while it waits, while it is being sent (it
 * has left the wait then) and after. Undefined: nothing queued.
 */
export const stillAsked = (id: number | undefined, dropped: ReadonlySet<number>): boolean => id !== undefined && !dropped.has(id);

/** The picks due at `now`, to send, and the rest. */
export function duePending<T extends Pending>(list: readonly T[], now: number): { due: T[]; rest: T[] } {
  return { due: list.filter((entry) => entry.at <= now), rest: list.filter((entry) => entry.at > now) };
}
