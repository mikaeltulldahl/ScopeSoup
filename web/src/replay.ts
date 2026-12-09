// Replay (#454): one change to the Items after the other at a steady pace, whatever the time between them was, and what each did to
// the cards in words. Pure, so src/webReplay.test.ts can test it.

import type { BoardView, CardView } from "../../src/core/views.ts";

/** How long each change is on the screen when it plays: the time to follow a card to its lane and read the line under the board. */
export const STEP_MS = 1200;

/** Where a replay starts: at the first step after the person was last here (`away`), else at the history's last day. */
export function startOf(steps: readonly { at: string }[], away: number | null): number {
  const from = away ?? Date.parse(steps.at(-1)?.at ?? "") - 24 * 3600_000;
  const first = steps.findIndex((step) => Date.parse(step.at) > from);
  return first < 0 ? Math.max(0, steps.length - 1) : first;
}

/** What happened to a card, for someone who has never seen a board: "#14 Add speeds", "an agent writes the change". Names nobody. */
export interface Happening {
  key: string;
  what: string;
  words: string;
}

const AGENT: Record<string, string> = { triage: "an agent reads it", implement: "an agent writes the change", review: "an agent reviews the change" };
const agentOn = (card: CardView | undefined): string | undefined => (card?.session?.live && !card.session.chat ? AGENT[card.session.role] : undefined);
const places = (board: BoardView) => new Map(board.lanes.flatMap((lane) => lane.cards.map((card) => [card.key, { card, title: lane.title }] as const)));

/** What happened between two boards: a card waits for a person, an agent started on it, or it is in another lane. */
export function happenings(before: BoardView, after: BoardView): Happening[] {
  const old = places(before);
  const asked = new Set(before.yourTurn.map((card) => card.key));
  const asks = new Set(after.yourTurn.map((card) => card.key));
  return [...places(after).values()].flatMap(({ card, title }) => {
    const was = old.get(card.key);
    const words = asks.has(card.key) && !asked.has(card.key) ? "waits for a person"
      : agentOn(card) && agentOn(card) !== agentOn(was?.card) ? agentOn(card)
      : was?.title !== title ? (was ? `moves to ${title}` : `new in ${title}`)
      : undefined;
    return words ? [{ key: card.key, what: `${card.label} ${card.title}`, words }] : [];
  });
}

const WAITS = /^(\d+ questions?|a (rewrite|restructuring) to accept|not ready|escalated|to merge)$/;
const BLOCKED = /^blocked by #?[\w-]+((, | and )#?[\w-]+)*$/;

/** The board for a picture others see: no names of people or machines, and none of the sentences they could be in. */
export function withoutNames(board: BoardView): BoardView {
  const clean = ({ person: _person, heldBy: _held, why: _why, change: _change, url: _url, waits, reason, ...card }: CardView): CardView => ({
    ...card,
    actor: card.actor === "person" ? "nobody" : card.actor,
    ...(waits && WAITS.test(waits) ? { waits } : {}),
    reason: waits && WAITS.test(waits) ? waits : BLOCKED.test(reason) ? reason : "",
  });
  const { withoutTriage: _note, ...shown } = board;
  return { ...shown, lanes: board.lanes.map((lane) => ({ ...lane, cards: lane.cards.map(clean) })), yourTurn: board.yourTurn.map(clean) };
}
