// One item on the board, with one short line of text (cardText.ts); the Item page has the long reason.

import { useEffect, useState } from "preact/hooks";
import type { CardView, SessionView } from "./api.ts";
import { fetchItem, postUntriage, useNow, usePerson } from "./api.ts";
import { liftCard, VOTE_GLIDE_MS } from "./flip.ts";
import { queueChange, useAsked } from "./Pending.tsx";
import { boardLanes } from "./boardMoves.ts";
import { votePick } from "./drag.ts";
import { triageNow, triageNowText } from "./stateMenu.ts";
import { cardText, sessionShown } from "./cardText.ts";
import { ago, dateOf, laneLabel } from "./format.ts";
import { fill, words } from "./theme.ts";
import { itemHref } from "./route.ts";
import { browserStorage, heldCount } from "./heldAnswers.ts";
import { picksCount, unsentNote } from "./heldDecisions.ts";

/**
 * Whose turn, in a tag: yours, or the person's by name. "anyone" is a question: in every person's "Your turn", so it is yours
 * too. An agent's, the queue's or a runner's turn has no tag: the lane and the text say it.
 */
export function actorWords(card: Pick<CardView, "actor" | "person">): string {
  if (card.actor === "person" && card.person) return card.person.mine ? words().turnYours : fill(words().turnOf, { name: card.person.name });
  return card.actor === "anyone" ? words().turnYours : "";
}

/** In the Your turn box every card is the viewer's turn: the tag would only repeat the box's title. */
const yoursAnyway = (card: Pick<CardView, "actor" | "person">): boolean => card.actor === "anyone" || (card.actor === "person" && card.person?.mine === true);

/** The tag's colour: everyone's turn and a person's turn that is yours look the same; another person's is dashed. */
export function actorClass(card: Pick<CardView, "actor" | "person">): string {
  return card.actor === "person" ? (card.person?.mine ? "tag-actor-yours" : "tag-actor-person") : card.actor === "anyone" ? "tag-actor-yours" : `tag-actor-${card.actor}`;
}

export function SessionChip({ session }: { session: SessionView }) {
  return (
    <span class={`tag tag-session${session.status === "stalled" || session.status === "limit" ? " tag-blocked" : ""}`}>
      {session.live && session.status !== "stalled" && <span class="pulse" aria-hidden="true" />}
      {session.chat ? `chat · ${session.role}` : session.role}
      {session.model ? ` · ${session.model}` : ""}
      {session.status !== "running" && session.status !== "starting" ? ` · ${session.status}` : ""}
    </span>
  );
}

/**
 * Vote up and Vote down: each moves the Item one place. At the edge of its group a button is off, with the reason as its title.
 * `small`: the ▲ ▼ at a card's side, and on the Item page beside its place in To do.
 */
export function VoteButtons({ itemKey, off, small = false, board = false }: { itemKey: string; off?: { up?: string; down?: string }; small?: boolean; board?: boolean }) {
  // A vote waits its Undo wait like a drop (#372): on the board it is the place one up or down as the board shows it, drawn at
  // once (`off` is read from that order too, so a button with no place there is off); on the Item page, the vote. A pick that
  // waits already is sent first (`queueChange`).
  const step = (direction: "up" | "down") => (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    if (board) {
      const lanes = boardLanes();
      const pick = lanes ? votePick(lanes, itemKey, direction) : undefined;
      if (!pick) return;
      liftCard(itemKey, VOTE_GLIDE_MS);
      queueChange({ itemKey, seen: "", steps: [], text: pick.text, shown: pick.shown, place: true });
      return;
    }
    liftCard(itemKey, VOTE_GLIDE_MS);
    const label = itemKey.split(":").at(-1) ?? itemKey;
    queueChange({ itemKey, seen: "", steps: [], text: `${label} voted ${direction}`, vote: direction });
  };
  return (
    <span class={small ? "vote vote-small" : "vote"}>
      <button type="button" class="vote-button" disabled={!!off?.up} title={off?.up ?? "Vote up"} aria-label="Vote up" onClick={step("up")}>
        {small ? "▲" : "Vote up"}
      </button>
      <button type="button" class="vote-button" disabled={!!off?.down} title={off?.down ?? "Vote down"} aria-label="Vote down" onClick={step("down")}>
        {small ? "▼" : "Vote down"}
      </button>
      {!small && (off?.up || off?.down) && <span class="vote-off">{[off.up, off.down].filter(Boolean).join(" ")}</span>}
    </span>
  );
}

/**
 * Triage now on a Backlog card (#211, #321): one triage, for its questions and a size, while the Item stays in Backlog.
 * It waits 5 s with Undo like the board's other picks, and reads "Triage asked" from the press on, unless it is undone or the
 * server refuses it (the toast then says why: the Item is held, a triage runs already). The board says so too while the ask waits
 * (`asked`, from the store, so a reload or a restart shows it), with why it has not started (`waits`). Pressed then, it takes the
 * ask back: nothing runs.
 */
export function TriageButton({ itemKey, label, asked: stored, waits }: { itemKey: string; label: string; asked?: boolean; waits?: string }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [queued, setQueued] = useState<number>();
  const waiting = useAsked(queued);
  // Once the board has the ask, it decides: the button turns back when the triage starts or the ask is taken back.
  useEffect(() => {
    if (stored) setQueued(undefined);
  }, [stored]);
  const asked = stored === true || waiting;
  const fail = (error: unknown) => setProblem(error instanceof Error ? error.message : String(error));
  const press = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    setBusy(true);
    setProblem("");
    const sent = stored
      ? postUntriage(itemKey)
      : fetchItem(itemKey).then((page) => setQueued(queueChange({ itemKey, ...triageNow(label, page.item.stamp, words()) })));
    sent.catch(fail).finally(() => setBusy(false));
  };
  // Asked in this browser and not on the board yet (the Undo wait, or the send): nothing to take back here; the toast's Undo does.
  const title = stored ? `Not started yet${waits ? `: ${waits}` : ""}. Press to take the ask back.` : asked ? "Asked: it starts once the board has it" : "Run one triage on it; it stays in Backlog";
  return (
    <span class="card-triage">
      <button type="button" class="triage-now" disabled={busy || (asked && !stored)} title={title} onClick={press}>
        {asked ? "Triage asked" : triageNowText(words())}
      </button>
      {problem && <span class="vote-problem" role="alert" title={problem}>!</span>}
    </span>
  );
}

/** A person's name as a mention: marked when it is the person viewing the board. */
export function Mention({ name, mine }: { name: string; mine: boolean }) {
  return <span class={mine ? "mention mention-mine" : "mention"}>@{name}</span>;
}

/** A card nobody has touched for this long counts as quiet (a themed badge only). */
const QUIET_MS = 3 * 24 * 3600 * 1000;

export function Card({ card, showLane = false }: { card: CardView; showLane?: boolean }) {
  const now = useNow();
  const theme = words();
  const running = card.session && card.session.live && !card.session.chat && card.lane === "in-progress";
  // Answers held in this browser count where it is this person's turn; picks on implementors' decisions always (they do not block).
  const unsent = unsentNote(card.actor === "anyone" || card.person?.mine ? heldCount(browserStorage(), card.key) : 0, picksCount(browserStorage(), card.key));
  const quiet = card.tone !== "done" && card.tone !== "moving" && !card.session && card.since !== undefined && now - Date.parse(card.since) > QUIET_MS;
  const viewer = usePerson();
  const text = cardText(card, viewer);
  const decisions = card.openDecisions ? `${card.openDecisions} ${card.openDecisions === 1 ? "decision" : "decisions"} to look at` : "";
  return (
    // In a lane (not Your turn) the card can be moved (#222): the board finds it by `data-card` and drags it with pointer events.
    <a class={`card tone-${card.tone}${card.draft ? " is-draft" : ""}`} href={itemHref(card.key)} {...(showLane ? {} : { "data-card": card.key, draggable: false, "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight" })}>
      {card.tone === "done" && theme.doneBadge && <span class="grave-top" aria-hidden="true">{theme.doneBadge}</span>}
      <div class="card-head">
        <span class="ref num">{card.label}</span>
        <span class="card-title">{card.title}</span>
        {card.why && !showLane && <VoteButtons itemKey={card.key} off={card.voteOff} small board />}
      </div>
      {text.kind === "text" && <p class={card.tone === "done" ? "reason epitaph" : "reason"}>{text.text}</p>}
      {text.kind === "held" && (
        <p class="reason">
          held by <Mention name={text.name} mine={text.mine} />
        </p>
      )}
      <div class="tags">
        {actorWords(card) && !(showLane && yoursAnyway(card)) && <span class={`tag ${actorClass(card)}`}>{actorWords(card)}</span>}
        {showLane && <span class="tag">{card.lane ? laneLabel(card.lane) : words().abandoned}</span>}
        {/* Not twice: in Your turn it is what the card waits for. */}
        {decisions && decisions !== card.waits && <span class="tag tag-decisions">{decisions}</span>}
        {unsent && <span class="tag">{unsent}</span>}
        {card.session && sessionShown(card.session) && <SessionChip session={card.session} />}
        {running && theme.sessionBadge && <span class="tag tag-flair">{fill(theme.sessionBadge, { n: card.session!.attempt })}</span>}
        {quiet && theme.staleBadge && <span class="tag tag-flair tag-stale">{fill(theme.staleBadge, { date: dateOf(card.since!) })}</span>}
        {card.priority && card.priority !== "major" && <span class={`tag tag-priority-${card.priority}`}>{card.priority}</span>}
        {card.unblocks > 0 && <span class="tag tag-unblocks">unblocks {card.unblocks}</span>}
        {/* On the meta row, not beside the title: there it took the title's width and broke its words. */}
        {card.lane === "backlog" && !card.session && !showLane && (card.actor === "nobody" || card.triageAsked) && <TriageButton itemKey={card.key} label={card.label} asked={card.triageAsked} waits={card.reason} />}
        {card.tone !== "done" && card.tone !== "moving" && card.since && <span class="when num">{ago(card.since, now)}</span>}
      </div>
    </a>
  );
}
