// The item page: the item with everything attached. The item is the one thing a person follows.

import type { ConflictVersions, DecisionOption, ParkedRewrite } from "../../src/model/types.ts";
import type { RestructureOp } from "../../src/model/restructure.ts";
import { shownWriter } from "../../src/model/logWords.ts";
import type { LostText as LostTextOf } from "../../src/core/movedText.ts";
import { lostText } from "../../src/core/movedText.ts";
import { OP_LINK_TYPES, OP_LINK_WORDS, opName } from "../../src/model/restructure.ts";
import type { BoardView, DiffFile, DiffView, ItemPage, RoundRow, SessionDetailsView } from "./api.ts";
import { Fragment } from "preact";
import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { LinkKind } from "./api.ts";
import { newChild } from "./NewItem.tsx";
import { NEW, NamePrompt } from "./PersonPicker.tsx";
import { DescriptionChanged, fetchChat, fetchDiff, fetchItem, fetchItemBranch, fetchItems, fetchSession, postAnswers, postChat, postRewrite, postEdit, postLink, postHandBack, postOpenDiff, postProposal, postProposedRewrite, postRelease, postResolve, postStartOver, postClaim, postAssign, postScope, postMediaDelete, useNow, usePerson, useView } from "./api.ts";
import { actorClass, actorWords, Mention, VoteButtons } from "./Card.tsx";
import { placeText, statusText } from "./cardText.ts";
import { shownText } from "./editFields.ts";
import { ItemForm } from "./ItemForm.tsx";
import { Assumptions } from "./Assumptions.tsx";
import { Stepper } from "./Stepper.tsx";
import { AgentText, Markdown, MediaContext, TextImages, withoutImages } from "./Markdown.tsx";
import type { MediaView } from "./Markdown.tsx";
import { BatchBox } from "./Batch.tsx";
import type { ChatSessionView } from "../../src/core/views.ts";
import { hostDiffers } from "../../src/core/lanes.ts";
import { totalUse, useShort, WINDOWS_ESTIMATE } from "../../src/core/usage.ts";
import type { SessionUse } from "../../src/core/usage.ts";
import { itemNoun, words } from "./theme.ts";
import type { ItemListRow } from "./api.ts";
import { idOfKey, linkSuggestions } from "./linkSuggest.ts";
import { currentState, effectNote, implementAnyway, implementToast, requestNote, stateOptions, toastText, withBlocker } from "./stateMenu.ts";
import type { StateOption } from "./stateMenu.ts";
import { queueChange, usePendingState } from "./Pending.tsx";
import { ago, fromWords, laneWord, optionRows, span, stateFacts, unmatchedRecommendation } from "./format.ts";
import { ProgressBar } from "./Progress.tsx";
import { collapse, diffLines, hasChanges, hunkParts } from "./textDiff.ts";
import type { DiffRow } from "./textDiff.ts";
import { rememberViewed } from "./ItemList.tsx";
import { itemHref } from "./route.ts";
import type { Held } from "./heldAnswers.ts";
import { stepsOnLeave, stepsOnPick } from "./stepper.ts";
import { answerText, isAnswered, browserStorage, clearHeld, dropOther, loadHeld, pick, pickOther, saveHeld } from "./heldAnswers.ts";
import { at } from "./base.ts";

/** A session's details behind its row: what its stream shows, and the way to its chat. Loaded when opened. */
function SessionDetails({ id, now, onTalk }: { id: string; now: number; onTalk?: () => void }) {
  const [view, setView] = useState<SessionDetailsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    fetchSession(id).then(
      (loaded) => current && setView(loaded),
      (failed: unknown) => current && setError(failed instanceof Error ? failed.message : String(failed)),
    );
    return () => {
      current = false;
    };
  }, [id]);
  if (error) return <p class="muted">{error}</p>;
  if (!view) return <p class="empty">Loading…</p>;
  const { session } = view;
  const length = session.finishedAt ? span(Date.parse(session.finishedAt) - Date.parse(session.startedAt)) : span(now - Date.parse(session.startedAt));
  const steps = view.actions.length + view.actionsOmitted;
  return (
    <div class="round-details">
      <p class="muted num">
        {CHAT_ROLES[session.role] ?? session.role}
        {session.model ? ` · ${session.model}` : ""} · {session.status} · started {ago(session.startedAt, now)}, {session.live ? `running for ${length}` : `took ${length}`}
        {session.attempt > 1 ? ` · attempt ${session.attempt}` : ""}
        {session.use && useShort(session.use) && <> · <Used use={session.use} /></>}
      </p>
      {session.lastAction && <p class="reason">{session.live ? "Now: " : "Last: "}{session.lastAction}</p>}
      {session.endReason && <p class="reason">Ended: {session.endReason}</p>}
      {view.tools.length > 0 && (
        <p class="tags">
          <span class="muted">Tools used:</span>
          {view.tools.map((tool) => (
            <span class="tag num" key={tool.name}>
              {tool.name} ×{tool.count}
            </span>
          ))}
        </p>
      )}
      {view.actions.length > 0 && (
        <details>
          <summary>
            What it did ({steps} step{steps === 1 ? "" : "s"})
          </summary>
          {view.actionsOmitted > 0 && <p class="muted">The first {view.actionsOmitted} are left out.</p>}
          <ol class="round-actions">
            {view.actions.map((action, index) => (
              <li key={index}>{action}</li>
            ))}
          </ol>
        </details>
      )}
      {view.missing && <p class="muted">{view.missing}</p>}
      {session.streamName && <p class="muted num">Stream: {session.streamName}</p>}
      {onTalk && (
        <div>
          <button type="button" onClick={onTalk}>
            Talk to this session
          </button>
        </div>
      )}
    </div>
  );
}

/** What a windows use means, on hover: the share of each usage window, and that it is an estimate. */
const WINDOWS_TITLE = `The share of the plan's 5-hour window and of its week that this used. ${WINDOWS_ESTIMATE}`;

/** What a session used, in what its plan counts, in short ("5 h: 1.0 % · week: <0.1 %"); a windows' estimate says so on hover. */
function Used({ use }: { use: SessionUse }) {
  return use.kind === "windows" ? <span class="estimate" title={WINDOWS_TITLE}>{useShort(use)}</span> : <span>{useShort(use)}</span>;
}

/** The Rounds table: one row per step of the cycle, what happened in it (what it found or decided, what it did), then the Item's outcome. */
function Rounds({ rows, now, onTalk }: { rows: RoundRow[]; now: number; onTalk: (agentSession: string) => void }) {
  const [open, setOpen] = useState<Record<number, boolean>>({});
  if (rows.length === 0) return <p class="empty">No agent has worked on this yet.</p>;
  const steps = rows.filter((row) => row.kind !== "end");
  const used = totalUse(steps.map((row) => row.use)).filter((use) => useShort(use) !== "");
  const time = steps.reduce((sum, row) => sum + (row.durationMs ?? 0), 0);
  // The chat talks to the newest session of a role (`newestPerRole`): only that step's row offers it.
  const reached = new Set([...new Map(rows.filter((row) => row.agentSession).map((row) => [row.step, row.agentSession!])).values()]);
  return (
    <>
      <table class="rounds">
        <thead>
          <tr>
            <th scope="col">Step</th>
            <th scope="col">What happened</th>
            <th scope="col" class="num">Time · used</th>
          </tr>
        </thead>
        <tbody>
          {rows.flatMap((row, index) => {
            const shown = open[index] === true;
            const out = [
              <tr key={index} class={`round round-kind-${row.kind}${row.tone ? ` round-${row.tone}` : ""}`}>
                <th scope="row" class="round-step">
                  <span class="round-name">{row.step}{row.reviewer && <span class="round-reviewer"> · {row.reviewer}</span>}</span>
                  {row.round !== undefined && (row.step === "review" || row.round > 1) && <span class="muted"> · round {row.round}</span>}
                  {row.model && <span class="round-model muted">{row.model}</span>}
                  {row.resumed && <span class="round-resumed muted">resumed {row.resumed}</span>}
                </th>
                <td class="round-found">
                  {row.found && <p><AgentText text={row.found} /></p>}
                  {row.findings.length > 0 && (
                    <ul class="round-findings">
                      {row.findings.map((finding, at) => (
                        <li key={at}>
                          {finding.severity && <span class={`tag severity-${finding.severity}`}>{finding.severity}</span>} <span class="round-finding"><AgentText text={finding.text} /></span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {row.did && <p><AgentText text={row.did} /></p>}
                  {row.commits.length > 0 && (
                    <p class="muted num">
                      {row.kind === "step" ? (row.commits.length === 1 ? "Commit " : "Commits ") : ""}
                      {row.commits.map((sha) => sha.slice(0, 7)).join(", ")}
                    </p>
                  )}
                </td>
                <td class="round-cost num muted">
                  {row.live ? "running" : row.durationMs !== undefined ? span(row.durationMs) : <time dateTime={row.at} title={row.at}>{ago(row.at, now)}</time>}
                  {row.use && useShort(row.use) && <span class="round-used"><Used use={row.use} /></span>}
                  {row.session !== undefined && (
                    <button type="button" class="round-toggle" aria-expanded={shown} onClick={() => setOpen({ ...open, [index]: !shown })}>
                      {shown ? "Hide details" : "Details"}
                    </button>
                  )}
                </td>
              </tr>,
            ];
            if (row.session !== undefined && shown) {
              const agentSession = row.agentSession !== undefined && reached.has(row.agentSession) ? row.agentSession : undefined;
              out.push(
                <tr key={`${index}-details`} class="round-more">
                  <td colSpan={3}>
                    <SessionDetails id={row.session} now={now} {...(agentSession ? { onTalk: () => onTalk(agentSession) } : {})} />
                  </td>
                </tr>,
              );
            }
            return out;
          })}
        </tbody>
      </table>
      {(used.length > 0 || time > 0) && (
        <p class="muted num">
          In all: {time > 0 ? span(time) : ""}
          {used.map((use, index) => <Fragment key={index}>{time > 0 || index > 0 ? " · " : ""}<Used use={use} /></Fragment>)}
        </p>
      )}
    </>
  );
}

/** Opens the change, or one file of it, in the person's own diff tool (their global git config's). Failures go to `onProblem`. */
function DiffToolButton({ itemKey, file, onProblem }: { itemKey: string; file?: string; onProblem: (problem: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  const open = (event: Event) => {
    event.preventDefault(); // inside a <summary>: a click must not fold the file
    event.stopPropagation();
    setBusy(true);
    onProblem(null);
    postOpenDiff(itemKey, file).then(
      () => setBusy(false),
      (problem: unknown) => {
        onProblem(problem instanceof Error ? problem.message : String(problem));
        setBusy(false);
      },
    );
  };
  return (
    <button type="button" class="diff-tool" disabled={busy} title="Opens it in the diff tool your git config names (git config --global diff.tool)" onClick={open}>
      Open in my diff tool
    </button>
  );
}

/** The changed files, each opening its diff; with `itemKey`, each has "Open in my diff tool". Text only: nothing from a diff is ever set as HTML. */
export function DiffFiles({ files, itemKey }: { files: DiffFile[]; itemKey?: string }) {
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <>
      {itemKey !== undefined && <p><DiffToolButton itemKey={itemKey} onProblem={setProblem} /></p>}
      {problem && <p class="error" role="alert">{problem}</p>}
      {files.map((file) => {
        const lines = file.diff?.split("\n");
        const parts = lines ? hunkParts(lines) : [];
        return (
          <details class="diff-file" key={file.path}>
            <summary>
              <span class="diff-path">{file.path}</span>
              <span class="num muted">{file.binary ? "binary" : `+${file.added} −${file.removed}`}</span>
              {itemKey !== undefined && <DiffToolButton itemKey={itemKey} file={file.path} onProblem={setProblem} />}
            </summary>
            {file.note && <p class="muted">{file.note}</p>}
            {lines && (
              <pre class="diff-text">
                {lines.map((line, index) => {
                  const words = parts[index];
                  return (
                    <div key={index} class={line.startsWith("@@") ? "diff-line-hunk" : line.startsWith("+") ? "diff-line-add" : line.startsWith("-") ? "diff-line-del" : undefined}>
                      {words ? (
                        <>
                          {line[0]}
                          {words.map((part, at) => (part.changed ? <mark key={at}>{part.text}</mark> : part.text))}
                        </>
                      ) : (
                        line || " "
                      )}
                    </div>
                  );
                })}
              </pre>
            )}
          </details>
        );
      })}
    </>
  );
}

/** The files the item's branch changes, each opening its diff. Text only: nothing from the diff is ever set as HTML. */
function Diff({ itemKey, version }: { itemKey: string; version: string }) {
  const [view, setView] = useState<DiffView | null>(null);
  useEffect(() => {
    let current = true;
    fetchDiff(itemKey).then(
      (loaded) => current && setView(loaded),
      () => current && setView(null),
    );
    return () => {
      current = false;
    };
  }, [itemKey, version]);
  if (!view || !view.available) return null;
  return (
    <section class="panel">
      <h3>Files changed</h3>
      <p class="muted num">
        {view.files.length + view.omitted} file{view.files.length + view.omitted === 1 ? "" : "s"} · +{view.totalAdded} −{view.totalRemoved} · {view.branch} from {view.base.slice(0, 9)}
      </p>
      <DiffFiles files={view.files} itemKey={itemKey} />
      {view.omitted > 0 && <p class="muted">{view.omitted} more files are not listed.</p>}
    </section>
  );
}

const CHAT_ROLES: Record<string, string> = { triage: "Triage", implement: "Implementor", review: "Reviewer" };
/** The chat panel's element id: a row's "Talk to this session" scrolls to it. */
const CHAT_PANEL = "item-chat";

/** The newest session of each role that has run, in the order Triage, Implementor, Reviewer (`sessions` is newest first). */
function newestPerRole(sessions: readonly ChatSessionView[]): ChatSessionView[] {
  const order = Object.keys(CHAT_ROLES);
  const rank = (role: string) => (order.includes(role) ? order.indexOf(role) : order.length);
  const newest = sessions.filter((session, index) => sessions.findIndex((each) => each.role === session.role) === index);
  return newest.sort((a, b) => rank(a.role) - rank(b.role));
}

/** Every turn of every session, oldest first, each with its session. */
const allTurns = (sessions: readonly ChatSessionView[]) =>
  sessions.flatMap((session) => session.turns.map((turn) => ({ turn, session }))).sort((a, b) => a.turn.at.localeCompare(b.turn.at));

/**
 * A person talks to one of the item's sessions. Each message is one more turn of that session; the reply shows as it is
 * written (polled each second while a turn runs, refetched on every event otherwise). Text only: no reply is set as HTML.
 */
function Chat({ itemKey, now, picked, setPicked, finished }: { itemKey: string; now: number; picked: string | null; setPicked: (agentSession: string) => void; finished: boolean }) {
  const { data, reload } = useView(() => fetchChat(itemKey), `chat:${itemKey}`);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const live = data?.sessions.some((session) => session.turns.some((turn) => turn.live)) ?? false;
  useEffect(() => {
    if (!live) return;
    const poll = window.setInterval(reload, 1000);
    return () => window.clearInterval(poll);
  }, [live]);
  if (!data) return null;
  if (data.sessions.length === 0) return <EmptyPanel id={CHAT_PANEL} title="Talk to a session" text="no session runs now" />;
  const talkable = newestPerRole(data.sessions);
  const pickedRole = data.sessions.find((session) => session.agentSession === picked)?.role;
  const chosen = talkable.find((session) => session.role === (pickedRole ?? data.sessions[0]!.role))!;
  const turns = allTurns(data.sessions);
  const blocked = data.blocked;
  const send = () => {
    if (!text.trim() || sending || blocked) return;
    setSending(true);
    setError(null);
    postChat(itemKey, chosen.agentSession, text).then(
      () => {
        setText("");
        setSending(false);
        reload();
      },
      (failed: unknown) => {
        setError(failed instanceof Error ? failed.message : String(failed));
        setSending(false);
        reload();
      },
    );
  };
  const roleWord = CHAT_ROLES[chosen.role] ?? chosen.role;
  return (
    <section class="panel chat" id={CHAT_PANEL}>
      <h3>Talk to a session</h3>
      <p class="muted">Ask or tell the agent that did this step. It replies here, and its next round of work remembers what you wrote. Talking doesn't move the {itemNoun()}.</p>
      <div class="chat-roles" role="group" aria-label="Who to talk to">
        {talkable.map((session) => (
          <button type="button" key={session.role} class={session.agentSession === chosen.agentSession ? "primary" : undefined} aria-pressed={session.agentSession === chosen.agentSession} onClick={() => setPicked(session.agentSession)}>
            {CHAT_ROLES[session.role] ?? session.role}
          </button>
        ))}
      </div>
      {turns.length === 0 ? (
        <p class="empty">{finished ? "No messages to any session." : "No messages yet. What you write becomes part of the session, so its next step sees it."}</p>
      ) : (
        <ol class="chat-turns">
          {turns.map(({ turn, session }) => {
            const word = CHAT_ROLES[session.role] ?? session.role;
            const earlier = talkable.find((each) => each.role === session.role)?.agentSession !== session.agentSession;
            return (
              <li key={turn.id} class="chat-turn">
                <div class="chat-message chat-person">
                  <p class="muted num">
                    You to the {word.toLowerCase()} · <time dateTime={turn.at} title={turn.at}>{ago(turn.at, now)}</time>
                  </p>
                  <p class="chat-text">{turn.message}</p>
                </div>
                <div class="chat-message chat-reply">
                  <p class="muted num">
                    {word}
                    {earlier ? " (earlier session)" : ""}
                    {turn.live ? " · writing…" : turn.finishedAt ? ` · ${ago(turn.finishedAt, now)}` : ""}
                  </p>
                  {turn.reply ? <p class="chat-text">{turn.reply}</p> : turn.live ? <p class="empty">{turn.lastAction ? `Now: ${turn.lastAction}` : "Starting…"}</p> : !turn.failed && <p class="empty">No reply.</p>}
                  {turn.live && turn.reply && turn.lastAction && <p class="reason">Now: {turn.lastAction}</p>}
                  {turn.failed && <p class="reason">Ended: {turn.failed}</p>}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {/* The box only while a session can be talked to: a finished Item, or a blocked chat, shows the past turns and why. */}
      {finished ? (
        <p class="reason chat-blocked">The {itemNoun(false, true)} is finished, so its sessions take no more messages.</p>
      ) : blocked ? (
        <p class="reason chat-blocked">{blocked}</p>
      ) : (
      <>
      <div class="answer">
        <label for={`${id}-text`}>Your message to the {roleWord.toLowerCase()}. It gets it word for word (Ctrl+Enter sends).</label>
        <textarea
          id={`${id}-text`}
          rows={3}
          value={text}
          disabled={sending}
          onInput={(event) => setText((event.target as HTMLTextAreaElement).value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) send();
          }}
        />
      </div>
      {error && <p class="notice notice-bad">{error}</p>}
      <div>
        <button type="button" onClick={send} disabled={sending || !text.trim()}>
          {sending ? "Sending…" : "Send"}
        </button>
      </div>
      </>
      )}
    </section>
  );
}

const PARKED_TITLES: Record<NonNullable<ItemPage["parked"]>["as"], string> = {
  "needs-decision": "Your decision",
  "not-ready": "Not ready to start",
  escalated: "The agents need you",
  queued: "Handed to the merge queue",
  "handed-over": "Waiting for you to merge",
  "needs-review": "Your review",
};

/**
 * One open question as the panel shows it. `id` keys its held answer in this browser; `entry` names it in `POST
 * /api/answers`. `answered` is the answer it has already (shown, not asked again).
 */
interface PanelQuestion {
  id: string;
  question: string;
  context?: string;
  options: DecisionOption[];
  recommendation?: string;
  multiSelect?: boolean;
  /** Only the options answer it: no "Other". */
  fixed?: boolean;
  asked?: string;
  answered?: string;
  entry: { to?: string; question?: number };
}

/**
 * One question as Claude Code's question dialog shows it: each option a button (label, with what it means in lighter text
 * under it), the recommended one first and marked so, and "Other" last with a box for a person's own words (not on a fixed question). A multi-select
 * question takes several. Without canAnswer the options are only shown. Text only: nothing in it is set as HTML. The counter
 * and the arrows to the other questions are the Stepper's around it.
 */
function QuestionCard({ question, held, canAnswer, busy, onChange, onDone }: { question: PanelQuestion; held: Held | undefined; canAnswer: boolean; busy: boolean; onChange: (held: Held) => void; onDone: () => void }) {
  const rows = optionRows(question.options, question.recommendation);
  const unmatched = unmatchedRecommendation(rows, question.recommendation);
  const multi = question.multiSelect === true;
  const otherOn = held?.other !== null && held?.other !== undefined;
  const id = useId();
  const options = sendOf(question, "answer");
  const wasAnswered = question.answered !== undefined || isAnswered(held, options);
  // Whether the Other box was empty of an answer when the person entered it: only then does leaving it step on.
  const otherWasOpen = useRef(false);
  return (
    <div class="parked-question">
      <p class="question"><AgentText text={question.question} /></p>
      {question.context && <p class="choice-why"><AgentText text={question.context} /></p>}
      {question.asked && <p class="muted">{question.asked}</p>}
      {multi && question.answered === undefined && <p class="muted">Pick one or more.</p>}
      {question.answered !== undefined ? (
        <p>Your answer: {question.answered}</p>
      ) : rows.length === 0 ? (
        canAnswer && (
          <div class="answer">
            <label for={id}>Your answer. The agents get it word for word.</label>
            <textarea id={id} rows={3} value={held?.other ?? ""} onInput={(event) => onChange(pickOther(held, (event.target as HTMLTextAreaElement).value, false))} disabled={busy} />
          </div>
        )
      ) : (
        <div class="choices" role={multi ? "group" : "radiogroup"}>
          {unmatched && <p class="choice-why">Recommended: {unmatched}</p>}
          {rows.map((row) => {
            const picked = held?.picked.includes(row.label) ?? false;
            // A picture of the option sits under its button, not in it: a button holds no link and no Delete.
            const pictured = `${row.label} ${row.description ?? ""}`;
            return (
              <Fragment key={row.label}>
                <button type="button" class={picked ? "choice choice-picked" : "choice"} role={multi ? "checkbox" : "radio"} aria-checked={picked} disabled={!canAnswer || busy} onClick={() => { onChange(pick(held, row.label, multi)); otherWasOpen.current = false; if (stepsOnPick(wasAnswered, multi)) onDone(); }}>
                  <span class="choice-mark" aria-hidden="true">{multi ? (picked ? "☑" : "☐") : picked ? "●" : "○"}</span>
                  <span class="choice-text">
                    <span class="choice-label">{withoutImages(row.label)}{row.recommended ? " (Recommended)" : ""}</span>
                    {row.description && <span class="choice-why">{withoutImages(row.description)}</span>}
                  </span>
                </button>
                {pictured.includes("](media/") && <div class="choice-images"><TextImages text={pictured} /></div>}
              </Fragment>
            );
          })}
          {canAnswer && !question.fixed && (
            <div class={otherOn ? "choice choice-picked" : "choice"}>
              <button type="button" class="choice-mark" role={multi ? "checkbox" : "radio"} aria-checked={otherOn} aria-label="Other" disabled={busy} onClick={() => onChange(otherOn ? dropOther(held) : pickOther(held, held?.other ?? "", multi))}>
                {multi ? (otherOn ? "☑" : "☐") : otherOn ? "●" : "○"}
              </button>
              <span class="choice-text">
                <span class="choice-label">Other</span>
                <textarea rows={2} placeholder="Your answer in your own words" value={held?.other ?? ""} onFocus={() => { otherWasOpen.current = !wasAnswered; if (!otherOn) onChange(pickOther(held, "", multi)); }} onBlur={() => { const open = otherWasOpen.current; otherWasOpen.current = false; if (stepsOnLeave(!open, multi, held?.other ?? "")) onDone(); }} onInput={(event) => onChange(pickOther(held, (event.target as HTMLTextAreaElement).value, multi))} disabled={busy} />
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The options of a question as `answerText` sends them: the label alone (a rewrite's), or the label with its description. */
const sendOf = (question: Pick<PanelQuestion, "options" | "recommendation">, send: "answer" | "label") =>
  optionRows(question.options, question.recommendation).map((row) => ({ label: row.label, send: send === "label" ? row.label : row.answer }));

/** Which of `questions` have an answer: one given already, or one held here that would send something. */
const answeredOf = (questions: readonly PanelQuestion[], held: Record<string, Held>, send: "answer" | "label"): boolean[] =>
  questions.map((question) => question.answered !== undefined || isAnswered(held[question.id], sendOf(question, send)));

/** Questions one at a time, each answered as in QuestionCard. */
function QuestionSteps({ questions, held, send, canAnswer, busy, change }: { questions: readonly PanelQuestion[]; held: Record<string, Held>; send: "answer" | "label"; canAnswer: boolean; busy: boolean; change: (id: string, held: Held) => void }) {
  const box = useRef<HTMLDivElement>(null);
  // A short pause, so the pick is seen first; then the next open question shows, or after the last Send is brought into view.
  const done = (next: () => boolean) =>
    setTimeout(() => {
      if (!next()) box.current?.closest("section")?.querySelector(".answer")?.scrollIntoView({ block: "nearest" });
    }, 300);
  return (
    <div ref={box}>
      <Stepper noun="Question" answered={answeredOf(questions, held, send)}>
        {(index, next) => {
          const question = questions[index]!;
          return <QuestionCard key={question.id} question={question} held={held[question.id]} canAnswer={canAnswer} busy={busy} onChange={(picked) => change(question.id, picked)} onDone={() => done(next)} />;
        }}
      </Stepper>
    </div>
  );
}

/** The held answers of `ids` on an Item, kept in this browser on every change. */
function useHeld(itemKey: string, ids: readonly string[], start: () => Record<string, Held> = () => ({})): [Record<string, Held>, (id: string, held: Held) => void, (sent: readonly string[]) => void] {
  const [held, setHeld] = useState<Record<string, Held>>(() => ({ ...start(), ...loadHeld(browserStorage(), itemKey, ids) }));
  const change = (id: string, next: Held) => {
    const all = { ...held, [id]: next };
    setHeld(all);
    saveHeld(browserStorage(), itemKey, all);
  };
  const sent = (gone: readonly string[]) => {
    clearHeld(browserStorage(), itemKey, gone);
    setHeld((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !gone.includes(id))));
  };
  return [held, change, sent];
}

/**
 * Every open question of the item in one panel, answered like a dialog: the picks stay in this browser until Send, and
 * Send posts all of them at once (one write on the host); the item is picked up once, after them. Questions left unanswered
 * stay open. With a parked Item, the panel shows its title, why it is parked, and Start over.
 */
function QuestionsPanel({ page, questions, now, reload, primary, note, startOver }: { page: ItemPage; questions: PanelQuestion[]; now: number; reload: () => void; primary: boolean; note?: ComponentChildren; startOver: ReturnType<typeof useSend> }) {
  const parked = panelParked(page);
  const canAnswer = takesAnswer(parked);
  const elsewhere = parked?.ask?.is === "answered-elsewhere";
  const posting = parked?.ask?.is === "posting" ? parked.ask.of : undefined;
  const ids = questions.map((question) => question.id);
  const [held, change, sent] = useHeld(page.item.key, ids);
  const { busy, error, send } = useSend();
  const open = questions.filter((question) => question.answered === undefined);
  const ready = open.flatMap((question) => {
    const options = sendOf(question, "answer");
    const text = isAnswered(held[question.id], options) ? answerText(held[question.id], options) : "";
    return text ? [{ id: question.id, entry: { answer: text, ...question.entry } }] : [];
  });
  const sendAll = () =>
    send(() => postAnswers(page.item.key, ready.map((each) => each.entry), parked?.at).then(() => {
      sent(ready.map((each) => each.id));
      reload();
    }));
  return (
    <section class={parked?.as === "queued" || elsewhere || posting ? "panel" : "panel panel-yours"}>
      <h3>{elsewhere ? (parked?.ask?.is === "answered-elsewhere" && parked.ask.deleted ? "Question deleted" : "Answered") : posting ? "Not posted yet" : parked ? (parked.as === "queued" && page.item.state === "done" ? "Merged" : PARKED_TITLES[parked.as]) : questions.length > 1 ? "Questions" : "Question"}</h3>
      {note}
      {parked && (posting ? (
        <p class="question">{parked.reason}</p>
      ) : parked.ask?.is === "questions" ? (
        <p class="question">{parked.ask.list.length} questions wait for your answers. The {itemNoun()} is picked up once all are answered.</p>
      ) : open.length === 0 ? (
        <p class="question">{parked.reason}</p>
      ) : null)}
      {posting?.is === "rewrite" && <RewriteDiff before={posting.rewrite.original} after={posting.rewrite.text} />}
      {parked && <p class="muted">{canAnswer ? "Asked" : "Since"} {ago(parked.at, now)}.</p>}
      {parked?.as === "not-ready" && !elsewhere && <OverruleTriage page={page} />}
      {questions.length > 0 && <QuestionSteps questions={questions} held={held} send="answer" canAnswer={canAnswer} busy={busy} change={change} />}
      {canAnswer && open.length > 0 && (
        <div class="answer">
          <p class="muted num">
            {ready.length} of {open.length} answered.{" "}
            {ready.length < open.length ? "Send what you have; the rest stay open. " : ""}
            Your picks are kept in this browser until you send them.
          </p>
          <button type="button" class={primary ? "primary" : undefined} onClick={sendAll} disabled={busy || ready.length === 0}>
            {busy ? "Sending…" : ready.length > 1 ? `Send ${ready.length} answers` : "Send"}
          </button>
          {error && <p class="error">{error}</p>}
        </div>
      )}
      {parked?.canStartOver && (
        <div class="answer">
          <p class="muted">Answering goes on with the step that asked. Start over drops the work so far and begins at triage.</p>
          <button type="button" disabled={busy || startOver.busy} onClick={() => startOver.send(() => postStartOver(page.item.key))}>
            Start over
          </button>
        </div>
      )}
    </section>
  );
}

/**
 * Implement anyway, by triage's not-ready verdict (#159): the implementor starts with triage's notes as they are, at any
 * level, and History records who overruled triage. Waits with the Undo toast like a State pick.
 */
function OverruleTriage({ page }: { page: ItemPage }) {
  const option = implementAnyway(page);
  const waiting = usePendingState(page.item.key);
  if (!option) return null;
  const off = option.why !== undefined || waiting !== undefined;
  return (
    <div class="answer overrule">
      <button type="button" disabled={off} title={option.why} onClick={() => queueChange({ itemKey: page.item.key, state: option.key, seen: page.item.stamp, steps: option.steps, text: implementToast(page.item.label) })}>
        Implement anyway
      </button>{" "}
      <span class="muted">{option.why ?? "Overrules triage: the implementor starts now with triage's notes as they are."}</span>
    </div>
  );
}

/** The parked state as the questions panel shows it: a rewrite and a proposed restructuring have panels of their own. */
const panelParked = (page: ItemPage): ItemPage["parked"] => (page.parked?.ask?.is === "rewrite" || page.proposal ? undefined : page.parked);

/** Questions can be answered here: the Item is not parked, or its parked state asks a person something still. */
const takesAnswer = (parked: ItemPage["parked"]): boolean => !parked || (parked.ask !== undefined && parked.ask.is !== "answered-elsewhere" && parked.ask.is !== "posting");

/** The parked state's own questions for the panel: its several questions, its one, or why it waits when a person may answer. */
function parkedQuestions(page: ItemPage): PanelQuestion[] {
  const parked = panelParked(page);
  // The log line park wrote for the question is named, so it is the one the answer closes.
  const entry = (text: string): PanelQuestion["entry"] => {
    const line = page.questions.find((question) => !question.proposal && question.question === text);
    return line ? { to: line.at } : {};
  };
  // Questions not posted yet are shown as they will be asked, with no way to answer (`takesAnswer`).
  if (!parked) return [];
  const ask = parked.ask?.is === "posting" ? parked.ask.of : parked.ask;
  if (ask?.is === "rewrite" && parked.ask?.is === "posting") {
    return ask.rewrite.questions.map((question) => ({
      id: `posting:${parked.at}:${question.index}`, question: question.question, options: question.options, recommendation: question.recommendation,
      ...(question.context ? { context: question.context } : {}), ...(question.multiSelect ? { multiSelect: true } : {}), entry: {},
    }));
  }
  switch (ask?.is) {
    case "questions":
      return ask.list.map((question, index) => ({
        id: `parked:${parked.at}:${index}`, question: question.question, options: question.options, recommendation: question.recommendation,
        ...(question.context ? { context: question.context } : {}), ...(question.multiSelect ? { multiSelect: true } : {}),
        ...(question.answer !== undefined ? { answered: question.answer } : {}), entry: { question: index },
      }));
    case "question": {
      const { question, options, recommendation, context, multiSelect } = ask.decision;
      return [{ id: `parked:${parked.at}`, question, options, recommendation, ...(context ? { context } : {}), ...(multiSelect ? { multiSelect } : {}), entry: entry(question) }];
    }
    case "text":
      return [{ id: `parked:${parked.at}`, question: parked.reason, options: [], entry: entry(parked.reason) }];
    case "rewrite":
    case "restructuring":
    case "answered-elsewhere":
    case undefined:
      return [];
  }
}

/** The item's open questions for the panel, in order: the parked state's, then the questions in the item's log that are not its own. */
function panelQuestions(page: ItemPage, now: number): PanelQuestion[] {
  const out = parkedQuestions(page);
  const ask = page.parked?.ask;
  const asked = ask?.is === "question" ? [ask.decision] : ask?.is === "questions" ? ask.list : ask?.is === "rewrite" ? ask.rewrite.questions : [];
  for (const question of page.questions) {
    if (question.proposal || question.question === page.parked?.reason || asked.some((each) => each.question === question.question)) continue;
    out.push({
      id: `q:${question.id ?? question.at}`, question: question.question, options: question.options,
      ...(question.recommendation ? { recommendation: question.recommendation } : {}), ...(question.context ? { context: question.context } : {}),
      ...(question.multiSelect ? { multiSelect: true } : {}), ...(question.fixed ? { fixed: true } : {}),
      asked: `Asked by ${shownWriter(question.by)}${question.by.agent ? " (agent)" : ""}${question.by.machine ? ` on ${question.by.machine}` : ""} ${ago(question.at, now)}.`,
      entry: { to: question.at },
    });
  }
  return out;
}

/** Shows the newer description after a refusal, and passes the refusal on. */
const newerShown = (reload: () => void) => (problem: unknown): never => {
  if (problem instanceof DescriptionChanged) reload();
  throw problem;
};

/** The description a person's own version of a rewrite is compared with (`shownText`): `begin` when they start to edit, `refused` after a refusal. */
function useShownText(newest: string): { was: string; begin: () => void; refused: (problem: unknown) => never } {
  const [opened, setOpened] = useState(newest);
  const [after, setAfter] = useState(false);
  return {
    was: shownText(opened, newest, after),
    begin: () => (setOpened(newest), setAfter(false)),
    refused: (problem) => {
      if (problem instanceof DescriptionChanged) setAfter(true);
      throw problem;
    },
  };
}

/** Runs a write, keeps the box busy meanwhile, and shows what went wrong. */
function useSend(): { busy: boolean; error: string | null; send: (write: () => Promise<unknown>) => void } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = (write: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    write().then(
      () => setBusy(false),
      (problem: unknown) => {
        setError(problem instanceof Error ? problem.message : String(problem));
        setBusy(false);
      },
    );
  };
  return { busy, error, send };
}

type OpOf<K extends RestructureOp["op"]> = Extract<RestructureOp, { op: K }>;
type Proposed = NonNullable<ItemPage["proposal"]>;

/** An Item as an operation names it: an existing one as a link with its title, a new one by its title, and once it is made as a link too. */
function OpItem({ name, proposal }: { name: string; proposal: Proposed }) {
  const made = proposal.done.find((each) => proposal.ops[each.op]?.item === name && each.made)?.made;
  const known = made ?? proposal.items[name];
  if (!known) return <>{opName(proposal.ops, name)}</>;
  return <a href={itemHref(known.key)}>{known.label} "{known.title}"</a>;
}

/** One operation in words, with its Items as links. */
function OpLine({ op, proposal }: { op: RestructureOp; proposal: Proposed }) {
  const item = (name: string) => <OpItem name={name} proposal={proposal} />;
  switch (op.op) {
    case "create": return <>New item: {item(op.item)}</>;
    case "edit": return <>Edit {item(op.item)}</>;
    case "link": return <>Add link: {item(op.item)} <strong>{OP_LINK_WORDS[op.type]}</strong> {item(op.to)}</>;
    case "unlink": return <>Remove link: {item(op.item)} <strong>{OP_LINK_WORDS[op.type]}</strong> {item(op.to)}</>;
    case "close": return <>Close {item(op.item)} {op.duplicateOf ? <>as a duplicate of {item(op.duplicateOf)}</> : "as replaced"}</>;
  }
}

/** What an edit changes, each field against the text as it stands. */
function EditDiff({ op, now, done }: { op: OpOf<"edit">; now: Proposed["items"][string] | undefined; done: boolean }) {
  const fields = [["Title", now?.title, op.title], ["Description", now?.description, op.description], ["Verification", now?.verification, op.verification]] as const;
  return (
    <>
      {fields.map(([label, before, after]) => after?.trim() && (
        <div key={label}>
          <p class="muted">{label}</p>
          {done || now === undefined ? <Markdown text={after} /> : <RewriteDiff before={before ?? ""} after={after} />}
        </div>
      ))}
    </>
  );
}

/**
 * In an edit whose Item has a newer text than the edit was made on: that text beside it. Accepting is refused until the person says to
 * replace it: pressing Edit alone, or changing another operation, does not.
 */
function NewerText({ op, now, replace }: { op: OpOf<"edit">; now: Proposed["items"][string] | undefined; replace: (seen: string) => void }) {
  if (!now || now.seen === op.seen) return null;
  return (
    <div class="restructure-wide">
      <p class="error">The text of {now.label} changed after this was proposed. What your version changes in the text as it is now:</p>
      <EditDiff op={op} now={now} done={false} />
      <button type="button" onClick={() => replace(now.seen)}>Replace the newer text</button>
    </div>
  );
}

/** The operations' fields, as a person edits them. An edit's empty field keeps the text as it stands. */
function OpFields({ op, change }: { op: RestructureOp; change: (patch: Record<string, string>) => void }) {
  const text = (label: string, field: string, value: string, rows?: number) => (
    <label class={rows ? "restructure-field" : "restructure-field restructure-wide"}>
      {label}
      {rows
        ? <textarea rows={rows} value={value} onInput={(event) => change({ [field]: event.currentTarget.value })} />
        : <input value={value} onInput={(event) => change({ [field]: event.currentTarget.value })} />}
    </label>
  );
  if (op.op === "create" || op.op === "edit") return <>{text("Title", "title", op.title ?? "")}{text("Description", "description", op.description ?? "", 6)}{text("Verification", "verification", op.verification ?? "", 6)}</>;
  if (op.op === "close") return <>{text("Item", "item", op.item)}{text('Duplicate of (empty: "replaced")', "duplicateOf", op.duplicateOf ?? "")}</>;
  return (
    <>
      {text("Item", "item", op.item)}
      <label class="restructure-field restructure-wide">
        Is
        <select value={op.type} onChange={(event) => change({ type: event.currentTarget.value })}>
          {OP_LINK_TYPES.map((type) => <option key={type} value={type}>{OP_LINK_WORDS[type]}</option>)}
        </select>
      </label>
      {text("Item", "to", op.to)}
    </>
  );
}

/** Warns while a person's version takes text out of an Item and puts it in no Item (#438). Accept still works. */
function LostText({ lost, proposal }: { lost: LostTextOf[]; proposal: Proposed }) {
  const items = [...new Set(lost.map((each) => each.item))];
  if (items.length === 0) return null;
  return (
    <div class="notice notice-paused">
      {items.map((item) => (
        <div key={item}>
          <p>Your version takes this text out of <OpItem name={item} proposal={proposal} />, and no item gets it. It will be gone:</p>
          <pre class="diff-text">{lost.filter((each) => each.item === item).map((each) => each.text).join("\n")}</pre>
        </div>
      ))}
      <p>You can still accept. To keep the text, put it in another operation, or remove the edit that takes it out.</p>
    </div>
  );
}

const OP_LABEL: Record<RestructureOp["op"], string> = { create: "New item", edit: "Edit", link: "Add link", unlink: "Remove link", close: "Close" };

/**
 * Triage proposes to restructure Items (#395): the operations as a list, each edit as a diff of the text as it stands, why it cannot
 * be accepted when something stands in the way, and Accept, Edit and Reject of the whole. Where the host can be written here, accepting
 * carries it out; otherwise it is text for a person to carry out by hand.
 */
function RestructureProposal({ page, proposal, now, reload, primary }: { page: ItemPage; proposal: Proposed; now: number; reload: () => void; primary: boolean }) {
  const main = primary ? "primary" : undefined;
  const [draft, setDraft] = useState<RestructureOp[] | null>(null);
  // The list a draft was begun from: the page may show another one by the time it is sent, and the server then refuses it.
  const [draftOf, setDraftOf] = useState(proposal.id);
  const shown = draft ? draftOf : proposal.id;
  const { busy, error, send } = useSend();
  const begun = proposal.done.length > 0;
  const { elsewhere } = proposal;
  const off = busy || elsewhere !== undefined;
  const isDone = (index: number): boolean => proposal.done.some((each) => each.op === index);
  const decide = (action: "accept" | "edit" | "reject" | "stop") =>
    send(() => postProposal(page.item.key, action, shown, action === "edit" && draft ? draft : undefined).then(reload));
  const edit = () => {
    setDraft(proposal.ops);
    setDraftOf(proposal.id);
  };
  const change = (index: number, patch: Record<string, string>): void => setDraft(draft!.map((each, at) => (at === index ? { ...each, ...patch } as RestructureOp : each)));
  const add = (kind: string): void => {
    const ops = draft ?? [];
    const free = Array.from({ length: ops.length + 1 }, (_, index) => `new-${index + 1}`).find((name) => !ops.some((op) => op.item === name))!;
    const item = page.item.key.split(":").slice(2).join(":");
    setDraft([...ops, kind === "create" ? { op: "create", item: free, title: "", description: "", verification: "" } : kind === "close" ? { op: "close", item } : { op: kind === "link" ? "link" : "unlink", item, type: "related", to: "" }]);
  };
  return (
    <section class="panel panel-yours">
      <h3>Proposed restructuring</h3>
      <p class="question">{proposal.reason}</p>
      {proposal.at && <p class="muted">Proposed {ago(proposal.at, now)}.</p>}
      {!draft && (
        <ol class="restructure-ops">
          {proposal.ops.map((op, index) => (
            <li key={index}>
              <OpLine op={op} proposal={proposal} />{isDone(index) && <span class="muted"> (done)</span>}
              {proposal.problems.filter((each) => each.op === index).map((each) => <p class="error" key={each.why}>{each.why[0]!.toUpperCase()}{each.why.slice(1)}</p>)}
              {op.op === "create" && (
                <details>
                  <summary>Its text</summary>
                  {op.description ? <Markdown text={op.description} /> : <p class="empty">No description.</p>}
                  <p class="muted">Verification: {op.verification || "none given"}</p>
                </details>
              )}
              {op.op === "edit" && <details open={!isDone(index)}><summary>What changes</summary><EditDiff op={op} now={proposal.items[op.item]} done={isDone(index)} /></details>}
            </li>
          ))}
        </ol>
      )}
      {proposal.carried && (
        <div class="version">
          <p class="muted num">Decisions carried over into each new item</p>
          <pre class="diff-text">{proposal.carried}</pre>
        </div>
      )}
      {draft && (
        <div class="answer restructure-edit">
          {draft.map((op, index) => (
            <fieldset key={index} class="restructure-part" disabled={busy}>
              <legend>
                {index + 1}. {OP_LABEL[op.op]}{op.op === "create" || op.op === "edit" ? ` "${op.item}"` : ""}
                {draft.length > 1 && (
                  <button type="button" class="restructure-remove" onClick={() => setDraft(draft.filter((_, at) => at !== index))} aria-label={`Remove operation ${index + 1}`}>
                    Remove
                  </button>
                )}
              </legend>
              <OpFields op={op} change={(patch) => change(index, patch)} />
              {op.op === "edit" && <NewerText op={op} now={proposal.items[op.item]} replace={(seen) => change(index, { seen })} />}
            </fieldset>
          ))}
          <p>
            {(["create", "link", "unlink", "close"] as const).map((kind) => <Fragment key={kind}><button type="button" onClick={() => add(kind)} disabled={busy}>{OP_LABEL[kind]}</button>{" "}</Fragment>)}
          </p>
          <LostText lost={lostText(proposal.ops, draft, (item) => proposal.items[item]?.description)} proposal={proposal} />
          <p class="muted">Name an existing item by its number or id, and a new one by the name above its fields. In an edit, an empty field stays as it is.</p>
          <div class="form-actions">
            <button type="button" class={main} onClick={() => decide("edit")} disabled={off}>
              {busy ? "Saving…" : "Accept my version"}
            </button>
            <button type="button" onClick={() => setDraft(null)} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {!draft && (
        <p>
          <button type="button" class={main} onClick={() => decide("accept")} disabled={off || proposal.problems.length > 0}>
            {busy ? "Working…" : "Accept"}
          </button>{" "}
          {!begun && <button type="button" onClick={edit} disabled={off}>Edit</button>}{" "}
          {!begun && <button type="button" onClick={() => decide("reject")} disabled={off}>Reject</button>}
          {begun && <button type="button" onClick={() => decide("stop")} disabled={off}>Stop here</button>}
        </p>
      )}
      {elsewhere && <p>{elsewhere.who} decided on it on {elsewhere.machine}, which carries it out now. If {elsewhere.machine} stops halfway, you can go on here after {new Date(elsewhere.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</p>}
      {!draft && !elsewhere && proposal.problems.length > 0 && <p class="error">It cannot be accepted as it stands: see the list above.{begun ? "" : " Edit it, wait, or reject it."}</p>}
      <p class="muted">
        {proposal.canCreate
          ? "Accept carries out the whole list."
          : "Scope Soup cannot write items on this host. Accept records your decision; carry it out by hand from the list above."}{" "}
        {begun ? "Some of it is done already, so it can no longer be edited or rejected: Accept finishes it, and Stop here ends it with what is done, leaving the rest as text on this item for a person." : "Reject sends it back to triage, which will not propose this again."}
      </p>
      {error && <p class="error">{error}</p>}
    </section>
  );
}

/** Label changes as the board shows them, `+bug, −question`. */
const labelChangeText = (change: { add: string[]; remove: string[] } | undefined): string =>
  change ? [...change.add.map((name) => `+${name}`), ...change.remove.map((name) => `−${name}`)].join(", ") : "";

/** A person's `+bug, −question` (a hyphen works as the minus too) read back; a name without a sign is an add. */
function parseLabelChange(text: string): { add: string[]; remove: string[] } {
  const change = { add: [] as string[], remove: [] as string[] };
  for (const part of text.split(",").map((each) => each.trim()).filter(Boolean)) {
    if (/^[−-]/.test(part)) change.remove.push(part.slice(1).trim());
    else change.add.push(part.replace(/^\+/, "").trim());
  }
  return { add: change.add.filter(Boolean), remove: change.remove.filter(Boolean) };
}

/** One line of the rewrite's diff: "+" or "−" in the margin, the changed words marked when the line has a partner. */
function DiffLine({ row }: { row: DiffRow }) {
  const mark = row.kind === "add" ? "+" : row.kind === "del" ? "−" : " ";
  return (
    <div class={`dl dl-${row.kind}`}>
      <span class="dl-mark" aria-hidden="true">{mark}</span>
      <span class="dl-text">
        {row.parts ? row.parts.map((part, index) => (part.changed ? <mark key={index}>{part.text}</mark> : part.text)) : row.text || " "}
      </span>
    </div>
  );
}

/** The description turned into the rewrite, as one unified diff; long unchanged runs fold into a line that opens on a click. */
function RewriteDiff({ before, after }: { before: string; after: string }) {
  const [opened, setOpened] = useState<Record<number, boolean>>({});
  const rows = diffLines(before, after);
  if (!hasChanges(rows)) return <p class="muted">The text stays as it is.</p>;
  return (
    <div class="diff-unified" role="group" aria-label="The text as it stands, changed to the new one">
      {collapse(rows).map((entry, index) =>
        "row" in entry ? <DiffLine key={index} row={entry.row} /> : opened[index]
          ? entry.skipped.map((row, at) => <DiffLine key={`${index}.${at}`} row={row} />)
          : <button key={index} type="button" class="dl-fold" onClick={() => setOpened({ ...opened, [index]: true })}>… {entry.skipped.length} unchanged lines</button>,
      )}
    </div>
  );
}

/**
 * The triage's rewrite of the description, next to the description as it stands, with its questions (each
 * recommendation picked to begin with). Keeping every recommendation, one press accepts the rewrite (or Edit, Reject); any
 * other answer sends the answers and the triage runs again with them, with no limit on the rounds. The questions
 * are answered as in the questions panel, the picks are kept in this browser until a button sends them, and each button
 * sends everything in one write (on GitHub one comment: the answers and, keeping the recommendations, the decision).
 */
function RewritePanel({ page, rewrite, reload, primary }: { page: ItemPage; rewrite: ParkedRewrite; reload: () => void; primary: boolean }) {
  const main = primary ? "primary" : undefined;
  const parked = page.parked!;
  const questions: PanelQuestion[] = rewrite.questions.map((question) => ({
    id: `rewrite:${parked.at}:${question.index}`, question: question.question, options: question.options, recommendation: question.recommendation,
    ...(question.context ? { context: question.context } : {}), ...(question.multiSelect ? { multiSelect: true } : {}),
    // Answered by its index before (#444): shown, and the decision sends that answer.
    ...(question.answer !== undefined ? { answered: question.answer } : {}), entry: {},
  }));
  // The recommendation picked to begin with: its option, or (matching none) its words as Other.
  const recommendation = () => Object.fromEntries(questions.map((question): [string, Held] => {
    const row = optionRows(question.options, question.recommendation).find((each) => each.recommended);
    return [question.id, row ? { picked: [row.label], other: null } : { picked: [], other: question.recommendation ?? "" }];
  }));
  // A question answered already begins with its answer: its option, or its words as Other.
  const start = () => ({
    ...recommendation(),
    ...Object.fromEntries(questions.flatMap((question): [string, Held][] => {
      const given = question.answered;
      if (given === undefined) return [];
      const row = optionRows(question.options, question.recommendation).find((each) => given.trim().toLowerCase() === each.label.toLowerCase() || given.trim().toLowerCase().startsWith(`${each.label.toLowerCase()}:`));
      return [[question.id, row ? { picked: [row.label], other: null } : { picked: [], other: given }]];
    })),
  });
  const [kept, change, sent] = useHeld(page.item.key, questions.map((question) => question.id), start);
  // A question that comes back while the page is open (its Item was reopened) begins with its recommendation too; one answered already, with its answer.
  const held = { ...start(), ...kept, ...Object.fromEntries(questions.filter((question) => question.answered !== undefined).map((question) => [question.id, start()[question.id]!])) };
  const recommended = questions.map((question) => answerText(recommendation()[question.id], sendOf(question, "label")));
  const answers = questions.map((question) => answerText(held[question.id], sendOf(question, "label")));
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(rewrite.text);
  const [labelText, setLabelText] = useState(labelChangeText(rewrite.labels));
  const { busy, error, send } = useSend();
  const shown = useShownText(page.item.body ?? "");
  // Closing this Item as a duplicate, or rejecting a proposed link, keeps the rewrite too: neither changes the description.
  const keepsAnswer = (answer: string, index: number) => { const question = rewrite.questions[index]!; return [question.stopsOn, question.link ? "Reject" : undefined].some((label) => label !== undefined && answer.trim() === label.trim()); };
  const keeps = answers.every((answer, index) => answer.trim() === recommended[index]!.trim() || keepsAnswer(answer, index));
  const filled = answers.every((answer) => answer.trim() !== "");
  // The answer that closes this Item as a duplicate of another.
  const closing = answers.some((answer, index) => answer.trim() !== recommended[index]!.trim() && rewrite.questions[index]!.stopsOn !== undefined && answer.trim() === rewrite.questions[index]!.stopsOn!.trim());
  // Someone edited the description since the rewrite was written; Accept is refused; Edit or Reject decides with it in view.
  const changed = page.parked?.ask?.is === "rewrite" && page.parked.ask.description === "changed";
  // Each answer at its question's place; one that asks nothing any more has none.
  const placed = Array.from({ length: Math.max(0, ...rewrite.questions.map((question) => question.index + 1)) }, (_, place) => answers[rewrite.questions.findIndex((question) => question.index === place)] ?? "");
  const decide = (action: "accept" | "edit" | "reject") =>
    send(() => postRewrite(page.item.key, parked.at, placed, action, action === "edit" ? text : undefined, action === "edit" ? parseLabelChange(labelText) : undefined, action === "edit" ? shown.was : undefined).then(() => {
      sent(questions.map((question) => question.id));
      reload();
    }, newerShown(reload)).catch(shown.refused));
  return (
    <section class="panel panel-yours">
      <h3>Triage: rewrite of the description{rewrite.round > 1 ? ` (round ${rewrite.round})` : ""}</h3>
      {rewrite.questions.length > 0 && <p class="muted">Written with the recommended answers; another answer runs the triage again.</p>}
      {questions.length > 0 && <QuestionSteps questions={questions} held={held} send="label" canAnswer={true} busy={busy} change={change} />}
      {!keeps && <p class="muted">Your answers differ from the ones this rewrite was written with: the triage writes a new rewrite with your answers.</p>}
      {keeps && <div class="rewrite-compare">
        <div class="version">
          <p class="muted num">Change to the description (before, then the rewrite)</p>
          <RewriteDiff before={rewrite.original} after={rewrite.text} />
        </div>
        {(page.item.body ?? "").trim() !== rewrite.original.trim() && (
          <div class="version">
            <p class="muted num">Now (changed since the rewrite was written)</p>
            <pre class="version-text">{page.item.body?.trim() || "(no description)"}</pre>
          </div>
        )}
      </div>}
      {changed && keeps && <p class="muted">The description changed since the rewrite was written, so it cannot be accepted as it is. Edit it with the new text in view, or reject the rewrite.</p>}
      {rewrite.labels && <p class="rewrite-labels">Labels: <span class="num">{labelChangeText(rewrite.labels)}</span></p>}
      {rewrite.droppedLabels && rewrite.droppedLabels.length > 0 && <p class="muted">Dropped, because the repository has no such label: {rewrite.droppedLabels.join(", ")}.</p>}
      {editing && keeps && (
        <div class="answer">
          <label for="rewrite-text">Your version of the description</label>
          <textarea id="rewrite-text" rows={10} value={text} onInput={(event) => setText((event.target as HTMLTextAreaElement).value)} disabled={busy} />
          <label for="rewrite-labels">Label changes (for example +bug, −question; empty for none)</label>
          <input id="rewrite-labels" type="text" value={labelText} onInput={(event) => setLabelText((event.target as HTMLInputElement).value)} disabled={busy} />
          <button type="button" class={main} onClick={() => decide("edit")} disabled={busy || text.trim() === ""}>
            {busy ? "Saving…" : "Accept my version"}
          </button>{" "}
          <button type="button" onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
        </div>
      )}
      {!editing && keeps && (
        <p>
          {!changed && <><button type="button" class={main} onClick={() => decide("accept")} disabled={busy || !filled}>{busy ? "Working…" : "Accept the rewrite"}</button>{" "}</>}
          <button type="button" class={changed ? main : undefined} onClick={() => (shown.begin(), setEditing(true))} disabled={busy}>Edit</button>{" "}
          <button type="button" onClick={() => decide("reject")} disabled={busy || !filled}>Reject</button>
        </p>
      )}
      {!keeps && (
        <p>
          <button type="button" class={main} title="Your answers go to a new triage, which writes a new rewrite. Nothing starts until you accept or reject a rewrite." onClick={() => decide("accept")} disabled={busy || !filled}>{busy ? "Sending…" : "Send my answers"}</button>
        </p>
      )}
      {keeps && (
        <p class="muted">
          {`${page.canEdit ? "Accept writes the rewrite as the item's description; the old text stays in the item's history." : "This host's items are edited on the host: accepting gives the rewrite to the agents in place of the host's text."}${rewrite.labels ? " The label changes go with it; a label someone changed since stays as they set it." : ""} Reject keeps the description${rewrite.labels ? " and the labels" : ""} as they are. ${closing ? "With the close, the item is closed as a duplicate." : "Either way the work can then start."}`}
        </p>
      )}
      {error && <p class="error">{error}</p>}
    </section>
  );
}

/**
 * A rewrite of the description that another Item's triage proposed with no question (#171), next to the description.
 * Accept, Edit or Reject decides it; the Item's work goes on meanwhile, and none of them starts a triage.
 */
function ProposedRewritePanel({ page, proposed, reload, primary }: { page: ItemPage; proposed: NonNullable<ItemPage["proposedRewrite"]>; reload: () => void; primary: boolean }) {
  const main = primary ? "primary" : undefined;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(proposed.text);
  const { busy, error, send } = useSend();
  const shown = useShownText(page.item.body ?? "");
  // Someone edited the description since the rewrite was written: Accept is refused; Edit or Reject decides with it in view.
  const changed = (page.item.body ?? "").trim() !== proposed.original.trim();
  const decide = (action: "accept" | "edit" | "reject") => send(() => postProposedRewrite(page.item.key, proposed.at, action, action === "edit" ? text : undefined, action === "edit" ? shown.was : undefined).then(reload, newerShown(reload)).catch(shown.refused));
  return (
    <section class="panel panel-yours">
      <h3>Rewrite of the description by {proposed.askedBy}</h3>
      <div class="rewrite-compare">
        <div class="version">
          <p class="muted num">Change to the description (before, then the rewrite)</p>
          <RewriteDiff before={proposed.original} after={proposed.text} />
        </div>
        {changed && (
          <div class="version">
            <p class="muted num">Now (changed since the rewrite was written)</p>
            <pre class="version-text">{page.item.body?.trim() || "(no description)"}</pre>
          </div>
        )}
      </div>
      {editing ? (
        <div class="answer">
          <label for="proposed-rewrite-text">Your version of the description</label>
          <textarea id="proposed-rewrite-text" rows={10} value={text} onInput={(event) => setText((event.target as HTMLTextAreaElement).value)} disabled={busy} />
          <button type="button" class={main} onClick={() => decide("edit")} disabled={busy || text.trim() === ""}>{busy ? "Saving…" : "Accept my version"}</button>{" "}
          <button type="button" onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
        </div>
      ) : (
        <p>
          <button type="button" class={main} onClick={() => decide("accept")} disabled={busy || changed}>{busy ? "Working…" : "Accept the rewrite"}</button>{" "}
          <button type="button" onClick={() => (shown.begin(), setEditing(true))} disabled={busy}>Edit</button>{" "}
          <button type="button" onClick={() => decide("reject")} disabled={busy}>Reject</button>
        </p>
      )}
      <p class="muted">{page.canEdit ? "Accept writes the rewrite as the item's description; the old text stays in the item's history." : "This host's items are edited on the host: accepting gives the rewrite to the agents in place of the host's text."} Reject keeps the description. The work on it goes on either way.</p>
      {error && <p class="error">{error}</p>}
    </section>
  );
}

/** The Item a draft was proposed from, beside its question (#339). */
function DraftSource({ draft }: { draft: NonNullable<ItemPage["item"]["draft"]> }) {
  return (
    <p class="muted">
      Proposed by the {draft.role} of {"key" in draft.from ? <a href={itemHref(draft.from.key)}><span class="ref num">{draft.from.label}</span> {draft.from.title}</a> : <span class="ref num">{draft.from.label}</span>}.
    </p>
  );
}

/** A link as it reads from this Item, in words (#368). */
const SIDE_WORDS: Record<ItemPage["links"][number]["side"], string> = { parent: "Parent", child: "Child", blockedBy: "Blocked by", blocks: "Blocks", related: "Related", duplicateOf: "Duplicate of", duplicatedBy: "Duplicated by", conflictsWith: "Conflicts with" };
/** The link types a person adds, in words. */
const TYPE_WORDS: Record<LinkKind, string> = { blockedBy: "Blocked by", blocks: "Blocks", related: "Related", duplicateOf: "Duplicate of", conflictsWith: "Conflicts with", parent: "Parent", child: "Child" };
const TYPES = Object.keys(TYPE_WORDS) as LinkKind[];

/**
 * Another Item in one row of the relationships card: the link type's chip, its number and title as a link, its lane in the board's
 * words, and the row's buttons at the end. `title`: what the row says on hover (who made the link, where it is kept).
 */
function OtherRow({ item, chip, title, actions, children }: { item: ItemPage["links"][number]["item"]; chip?: ComponentChildren; title?: string; actions?: ComponentChildren; children?: ComponentChildren }) {
  return (
    <li class="row" {...(title ? { title } : {})}>
      <div class="row-head">
        {chip}
        <a href={itemHref(item.key)}><span class="ref num">{item.label}</span> {item.title}</a>
        <span class="tag">{laneWord(item.lane)}</span>
        {actions && <span class="row-actions">{actions}</span>}
      </div>
      {children}
    </li>
  );
}

/** A trash bin, drawn in the text's colour so every theme shows it. */
const TRASH = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v5M9.2 6.5v5" />
  </svg>
);

const isParentSide = (side: string): boolean => side === "parent" || side === "child";

/**
 * A link's type and the other Item's id, as the add and the edit of a link take them. `parents`: Parent and Child too, which only the
 * host keeps. The id field suggests Items by id and title words as one types (never `self`): arrows and Enter, or a click, pick one.
 */
function LinkForm({ self, start, parents, busy, words, onSave, onCancel }: { self: string; start: { type: LinkKind; item: string }; parents: boolean; busy: boolean; words: string; onSave: (link: { type: LinkKind; item: string }) => void; onCancel?: () => void }) {
  const [type, setType] = useState(start.type);
  const [item, setItem] = useState(start.item);
  // The Items to suggest from: the Items list, read once when the form opens.
  const [rows, setRows] = useState<ItemListRow[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  useEffect(() => {
    let live = true;
    fetchItems("").then((view) => live && setRows(view.items), () => undefined);
    return () => {
      live = false;
    };
  }, []);
  const shown = open ? linkSuggestions(rows, item, self) : [];
  const choose = (row: ItemListRow) => {
    setItem(idOfKey(row.key));
    setOpen(false);
  };
  const onKey = (event: KeyboardEvent) => {
    if (shown.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive((active + (event.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(shown[Math.min(active, shown.length - 1)]!);
    } else if (event.key === "Escape") setOpen(false);
  };
  return (
    <form class="link-form" onSubmit={(event) => { event.preventDefault(); onSave({ type, item: item.trim() }); }}>
      <select value={type} onChange={(event) => setType((event.target as HTMLSelectElement).value as LinkKind)} disabled={busy} aria-label="Link type">
        {TYPES.filter((each) => parents || !isParentSide(each)).map((each) => <option key={each} value={each}>{TYPE_WORDS[each]}</option>)}
      </select>{" "}
      <span class="link-pick">
        <input type="text" autoComplete="off" role="combobox" aria-expanded={shown.length > 0} aria-controls={listId} aria-autocomplete="list" value={item} placeholder={`${itemNoun()} id or title`} onInput={(event) => { setItem((event.target as HTMLInputElement).value); setOpen(true); setActive(0); }} onKeyDown={onKey} onBlur={() => setOpen(false)} disabled={busy} aria-label={`The other ${itemNoun()}`} />
        {shown.length > 0 && (
          <ul class="state-list" role="listbox" id={listId}>
            {shown.map((row, index) => (
              <li key={row.key} role="option" aria-selected={index === active}>
                {/* Picked on mouse down: the field's blur would close the list before a click. */}
                <button type="button" tabIndex={-1} class={index === active ? "link-active" : undefined} onMouseDown={(event) => { event.preventDefault(); choose(row); }}>
                  <span><span class="ref num">{row.label}</span> {row.title}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </span>{" "}
      <button type="submit" disabled={busy || item.trim() === ""}>{words}</button>
      {onCancel && <>{" "}<button type="button" onClick={onCancel} disabled={busy}>Cancel</button></>}
    </form>
  );
}

/**
 * Every link of the Item to other Items, from both sides (#368), with who made it, and the triage's proposals waiting for a person. A
 * person adds, changes and removes any type; a type the host has no link for is kept on the project's meta branch (or, without one,
 * in Scope Soup's record on this machine), and the row says so. A Duplicate of offers closing this Item as abandoned, with its own confirm.
 * The parent is a link too, and the children its other side (#386): an Item waits while a child is open.
 */
function Relationships({ page, reload }: { page: ItemPage; reload: () => void }) {
  const { busy, error, send } = useSend();
  // The row whose type chip is a dropdown now (a double-click on the chip); Esc or leaving it puts the chip back.
  const [retyping, setRetyping] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const can = page.canLink !== undefined;
  // The parent is kept on the host only, as Blocked by is: neither is written where the host cannot be.
  const parents = page.canLink?.keeps.includes("blockedBy") ?? false;
  const id = page.item.ref.id;
  const finished = page.item.state === "done" || page.item.state === "abandoned";
  if (page.links.length === 0 && page.proposals.length === 0 && !can) return null;
  // The link as the server takes it: Duplicated by is the other Item's Duplicate of.
  const asSent = (link: ItemPage["links"][number]): { ref: string; type: LinkKind; item: string } =>
    link.side === "duplicatedBy" ? { ref: link.item.key, type: "duplicateOf", item: id } : { ref: page.item.key, type: link.side, item: link.item.ref.id };
  const write = (change: () => Promise<unknown>) => send(() => change().then(() => { setRetyping(null); setAdding(false); reload(); }));
  const remove = (link: ItemPage["links"][number]) => {
    const sent = asSent(link);
    if (!confirm(`Remove the link: ${id} ${SIDE_WORDS[link.side].toLowerCase()} ${link.item.label}?`)) return;
    write(() => postLink(sent.ref, { remove: { type: sent.type, item: sent.item } }));
  };
  // A new type for a link to the same Item: the old link removed and the new one added, in one call when this Item holds it.
  const retype = (link: ItemPage["links"][number], type: LinkKind | "duplicatedBy") => {
    setRetyping(null);
    if (type === link.side || type === "duplicatedBy") return;
    const sent = asSent(link);
    const next = { type, item: link.item.ref.id };
    write(() => (sent.ref === page.item.key ? postLink(page.item.key, { remove: { type: sent.type, item: sent.item }, add: next }) : postLink(sent.ref, { remove: { type: sent.type, item: sent.item } }).then(() => postLink(page.item.key, { add: next }))));
  };
  const closeAsDuplicate = (other: ItemPage["links"][number]["item"]) => {
    if (!confirm(`Close ${id} as abandoned, a duplicate of ${other.label} ${other.title}? Its work stops; it can be reopened.`)) return;
    write(() => postEdit(page.item.key, { state: "abandoned", duplicateOf: other.ref.id }));
  };
  return (
    <section class="panel">
      <div class="panel-head">
        <h3>Relationships</h3>
        <span>
          {can && !adding && <button type="button" onClick={() => setAdding(true)} disabled={busy}>Add a link</button>}
          {can && page.canEdit && !finished && <>{" "}<button type="button" onClick={() => newChild(id)}>New child {itemNoun()}</button></>}
        </span>
      </div>
      {page.ring && <p class="error">{page.ring}</p>}
      {adding && <LinkForm self={page.item.key} start={{ type: "blockedBy", item: "" }} parents={parents} busy={busy} words="Add" onSave={(link) => write(() => postLink(page.item.key, { add: link }))} onCancel={() => setAdding(false)} />}
      {page.links.length === 0 && page.proposals.length === 0 && !adding && <p class="empty">No links to other {itemNoun(true)}.</p>}
      <ul class="rows">
        {page.links.map((link, index) => {
          const changeable = can && (parents || !isParentSide(link.side));
          const hover = [
            link.by ? `Made by ${link.by}.` : "",
            link.kept === "scopesoup" ? "Kept by Scope Soup on this machine: the host does not keep this type." : "",
            link.kept === "log" ? `Kept on the project's meta branch: the host ${isParentSide(link.side) ? "cannot keep this parent" : "has no link of this type"}.` : "",
          ].filter(Boolean).join(" ");
          const chip = changeable && retyping === index ? (
            <select
              class="link-type"
              value={link.side}
              autoFocus
              disabled={busy}
              aria-label="Link type"
              onChange={(event) => retype(link, (event.target as HTMLSelectElement).value as LinkKind | "duplicatedBy")}
              onKeyDown={(event) => event.key === "Escape" && setRetyping(null)}
              onBlur={() => setRetyping(null)}
            >
              {link.side === "duplicatedBy" && <option value="duplicatedBy">{SIDE_WORDS.duplicatedBy}</option>}
              {TYPES.filter((each) => parents || !isParentSide(each)).map((each) => <option key={each} value={each}>{TYPE_WORDS[each]}</option>)}
            </select>
          ) : (
            <span class="tag" {...(changeable ? { title: "Link type: double-click to change", onDblClick: () => setRetyping(index) } : {})}>{SIDE_WORDS[link.side]}</span>
          );
          const actions = changeable ? (
            <>
              {link.side === "duplicateOf" && !finished && <button type="button" class="row-button" onClick={() => closeAsDuplicate(link.item)} disabled={busy}>Close as a duplicate</button>}
              <button type="button" class="row-button" title="Remove this link" aria-label={`Remove this link to ${link.item.label}`} onClick={() => remove(link)} disabled={busy}>{TRASH}</button>
            </>
          ) : undefined;
          return (
            <OtherRow key={`${link.side} ${link.item.key}`} item={link.item} chip={chip} title={hover} actions={actions}>
              {link.reason && <p class="muted">{link.reason}</p>}
            </OtherRow>
          );
        })}
        {page.proposals.map((proposal) => (
          <OtherRow key={`proposal ${proposal.index}`} item={proposal.item} chip={<span class="tag">{TYPE_WORDS[proposal.type]}</span>}>
            <p class="muted">
              Proposed by triage, waiting for you: answer it in the triage's questions below.{proposal.reason ? ` ${proposal.reason}` : ""}
            </p>
          </OtherRow>
        ))}
      </ul>
      {error && <p class="error">{error}</p>}
    </section>
  );
}


const SIZES = ["small", "medium", "large"] as const;

/** Paths as a short sentence: the first few, then how many more. */
const pathWords = (paths: readonly string[]): string => (paths.length > 4 ? `${paths.slice(0, 4).join(", ")} and ${paths.length - 4} more` : paths.join(", "));

/**
 * The Item's size and paths (#369): triage's, used at once, or a person's, which a person sets here at any time and which count from then
 * on. A triage after a person's values that says otherwise shows as a proposal beside them; it holds nothing, and Accept takes it.
 */
function Scope({ page, reload }: { page: ItemPage; reload: () => void }) {
  const scope = page.scope;
  const { busy, error, send } = useSend();
  const [editing, setEditing] = useState(false);
  const [size, setSize] = useState<string>(scope?.size ?? "medium");
  const [paths, setPaths] = useState((scope?.paths ?? []).join("\n"));
  if (!scope) return null;
  const write = (next: { size: string; paths: string[] }) => send(() => postScope(page.item.key, next.size, next.paths).then(() => { setEditing(false); reload(); }));
  const start = () => {
    setSize(scope.size ?? "medium");
    setPaths(scope.paths.join("\n"));
    setEditing(true);
  };
  const whose = scope.from === "person" ? `Set by ${scope.by ?? "a person"}.` : scope.from === "triage" ? "From triage." : `Triage has not seen this ${itemNoun()} yet.`;
  return (
    <section class="panel">
      <div class="panel-head">
        <h3>Size and paths</h3>
        {scope.canEdit && !editing && <button type="button" onClick={start} disabled={busy}>Edit</button>}
      </div>
      {editing ? (
        <form class="scope-form" onSubmit={(event) => { event.preventDefault(); write({ size, paths: paths.split(/\r?\n/).map((path) => path.trim()).filter(Boolean) }); }}>
          <label>
            Size
            <select value={size} onChange={(event) => setSize((event.target as HTMLSelectElement).value)} disabled={busy}>
              {SIZES.map((each) => <option key={each} value={each}>{each}</option>)}
            </select>
          </label>
          <label>
            Paths it touches, one per line
            <textarea rows={4} value={paths} placeholder="src/core" onInput={(event) => setPaths((event.target as HTMLTextAreaElement).value)} disabled={busy} />
          </label>
          <p>
            <button type="submit" class="primary" disabled={busy}>Save</button>{" "}
            <button type="button" onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
          </p>
          <p class="muted">Large holds the {itemNoun(false, true)} until it is split. {itemNoun(true, true)} whose paths overlap do not run at once.</p>
        </form>
      ) : (
        <>
          <p>
            {scope.size ? <span class={`tag tag-size-${scope.size}`}>{scope.size}</span> : <span class="muted">No size yet.</span>} <span class="muted">{whose}</span>
          </p>
          {scope.paths.length > 0 ? (
            <ul class="scope-paths">{scope.paths.map((path) => <li key={path}><code>{path}</code></li>)}</ul>
          ) : (
            scope.from !== "none" && <p class="empty">No paths named.</p>
          )}
          {scope.proposal && (
            <div class="scope-proposal">
              <p>
                Triage proposes <span class={`tag tag-size-${scope.proposal.size}`}>{scope.proposal.size}</span>
                {scope.proposal.paths.length > 0 ? <> and the paths {pathWords(scope.proposal.paths)}</> : " and no paths"}. The values above stay until you accept.
              </p>
              {scope.canEdit && (
                <p>
                  <button type="button" onClick={() => write(scope.proposal!)} disabled={busy}>Accept</button>{" "}
                  <button type="button" onClick={() => write({ size: scope.size ?? "medium", paths: scope.paths })} disabled={busy}>Keep mine</button>
                </p>
              )}
            </div>
          )}
        </>
      )}
      {error && <p class="error">{error}</p>}
    </section>
  );
}

/** The item's text was changed on two machines: both versions, and a box for the result. */
function Conflict({ itemKey, conflict, reload, primary }: { itemKey: string; conflict: ConflictVersions; reload: () => void; primary: boolean }) {
  const [text, setText] = useState("");
  const { busy, error, send } = useSend();
  const settle = (result: string) => send(() => postResolve(itemKey, result, conflict.aside.map((version) => version.id)).then(reload));
  const versions = [...(conflict.current !== null ? [{ name: "item.md (as it stands)", text: conflict.current }] : []), ...conflict.aside.map((version) => ({ name: version.name, text: version.text }))];
  return (
    <section class="panel panel-yours">
      <h3>Conflict</h3>
      <p>The {itemNoun()}'s text was changed on two machines. Keep one version, or write the result.</p>
      {versions.map((version) => (
        <div class="version">
          <p class="muted num">{version.name}</p>
          <pre class="version-text">{version.text}</pre>
          <button type="button" onClick={() => settle(version.text)} disabled={busy}>
            Keep this
          </button>{" "}
          <button type="button" onClick={() => setText(version.text)} disabled={busy}>
            Start from this
          </button>
        </div>
      ))}
      <div class="answer">
        <label for="conflict-result">The result, as the whole item.md.</label>
        <textarea id="conflict-result" rows={8} value={text} onInput={(event) => setText((event.target as HTMLTextAreaElement).value)} disabled={busy} />
        <button type="button" class={primary ? "primary" : undefined} onClick={() => settle(text)} disabled={busy || text.trim() === ""}>
          {busy ? "Saving…" : "Save the result"}
        </button>
        {error && <p class="error">{error}</p>}
      </div>
    </section>
  );
}

/** A command to copy, with a button that copies it. */
function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => setCopied(false),
    );
  };
  return (
    <div class="hold-cmd">
      <code>{text}</code>
      <button type="button" onClick={copy} title="Copy the command">
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/**
 * Assign, hand back and release the Item as the board's person, by the item commands' rules (the server says what applies, and
 * why not). The holder sees the Item's branch and the commands to work on it; Done (the hand-back) is one
 * button: Scope Soup reads the branch from the remote and records its newest commit, or says why it cannot.
 */
function Hold({ page, reload }: { page: ItemPage; reload: () => void }) {
  const { item } = page;
  // The server routes the calls by the Item's host: the ref key names it.
  const key = `${item.ref.host}:work:${item.ref.id}`;
  const hold = page.hold ?? {};
  const branch = hold.branch;
  const person = usePerson();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [note, setNote] = useState("");
  // Who the Item is given to (#370): picked in the Assignee dropdown; "Someone new…" asks for a name.
  const [naming, setNaming] = useState(false);
  const assigneeId = useId();
  // Whether the branch is on the remote: undefined while asking, null when the remote could not be asked.
  const [onRemote, setOnRemote] = useState<boolean | null | undefined>(undefined);
  const [asked, setAsked] = useState(0);
  const [handing, setHanding] = useState(false);
  useEffect(() => {
    if (!branch) return;
    let live = true;
    setOnRemote(undefined);
    fetchItemBranch(key).then(
      (state) => live && setOnRemote(state.onRemote ?? null),
      () => live && setOnRemote(null),
    );
    return () => {
      live = false;
    };
  }, [key, branch?.name, asked]);
  const run = (doing: Promise<{ message?: string }>, after?: () => void) => {
    setBusy(true);
    doing
      .then(
        (done) => {
          setSaid({ ok: true, text: done.message ?? "Done." });
          after?.();
        },
        (problem: unknown) => setSaid({ ok: false, text: problem instanceof Error ? problem.message : String(problem) }),
      )
      .finally(() => {
        setBusy(false);
        setHanding(false);
        setAsked((count) => count + 1);
        reload();
      });
  };
  const handBack = () => {
    setSaid(null);
    setHanding(true);
    const text = note.trim();
    run(postHandBack(key, text ? { note: text } : {}), () => setNote(""));
  };
  const button = (words: string, action: { why?: string } | undefined, title: string, onClick: () => void, primary = false) =>
    action && (
      <button type="button" class={primary ? "primary" : undefined} disabled={busy || action.why !== undefined} title={action.why ?? title} onClick={onClick}>
        {words}
      </button>
    );
  const why = [...new Set([hold.claim, hold.handBack, hold.release, hold.assign].map((action) => action?.why).filter((text): text is string => text !== undefined))];
  const assign = hold.assign;
  // The assignee dropdown (#370): picking is the action. "Assign to me" is the old Claim where it applies (it also takes a Backlog Item
  // into To do, #379), an assign where someone else holds the Item; "Unassigned" is the old Release.
  const holder = item.holder;
  const people = assign?.people ?? [];
  const sameAs = (each: { id: string; name: string }, name: string) => each.id === name || each.name === name;
  const meEntry = person ? (people.find((each) => sameAs(each, person)) ?? { id: person, name: person }) : undefined;
  const others = people.filter((each) => each !== meEntry && !(meEntry && sameAs(each, meEntry.id)));
  const holderEntry = holder ? [...(meEntry ? [meEntry] : []), ...others].find((each) => each.id === holder.actor.id || each.name === holder.actor.name) ?? { id: holder.actor.id, name: holder.actor.name } : undefined;
  const extra = holderEntry && holderEntry !== meEntry && !others.includes(holderEntry) ? [holderEntry] : [];
  const NONE = "";
  const chosen = holderEntry?.id ?? NONE;
  const pick = (value: string) => {
    if (value === NEW) {
      setNaming(true);
      return;
    }
    setSaid(null);
    if (value === chosen) return;
    if (value === NONE) return run(postRelease(key));
    if (meEntry && value === meEntry.id && hold.claim && hold.claim.why === undefined) return run(postClaim(key));
    run(postAssign(key, value));
  };
  const giveToNew = (name: string) => {
    setSaid(null);
    run(postAssign(key, name), () => setNaming(false));
  };
  const where = !branch ? "" : onRemote === undefined ? `Looking for it on ${branch.remote}…` : onRemote ? `It is on ${branch.remote}: switch to it.` : onRemote === false ? `It is not on ${branch.remote} yet: start it from ${branch.mainBranch}.` : `${branch.remote} could not be asked whether it has it.`;
  return (
    <div class="hold">
      {branch && (
        <div class="hold-branch">
          <p>
            Work on the branch <code>{branch.name}</code>. <span class="muted">{where}</span>
          </p>
          <Command text={onRemote === true ? branch.resume : branch.start} />
          {onRemote === null && (
            <>
              <p class="muted">When the branch is on {branch.remote} already:</p>
              <Command text={branch.resume} />
            </>
          )}
          <p>Commit the work on it and push it with</p>
          <Command text={branch.push} />
          <p>then press Done: Scope Soup fetches the branch and hands back its newest commit.</p>
        </div>
      )}
      {hold.handBack && hold.handBack.why === undefined && (
        <label class="hold-note">
          Note for the reviewer (optional)
          <textarea rows={2} value={note} placeholder="What the reviewer should know" onInput={(event) => setNote((event.target as HTMLTextAreaElement).value)} disabled={busy} />
        </label>
      )}
      <div class="hold-buttons">
        {button(handing ? "Reading the branch…" : "Done", hold.handBack, branch ? `Scope Soup fetches ${branch.name} from ${branch.remote} and records its newest commit. Your part is done: Scope Soup reviews it next, then checks and merges it.` : "Your part is done: Scope Soup takes it from here.", handBack, true)}
      </div>
      {assign &&
        (naming ? (
          <NamePrompt label="Assignee" id={`${assigneeId}-name`} placeholder="a name" disabled={busy} onAdd={giveToNew} onCancel={() => setNaming(false)} />
        ) : (
          <div class="hold-assign">
            <label for={assigneeId}>Assignee</label>
            <select id={assigneeId} value={chosen} disabled={busy || assign.why !== undefined} title={assign.why ?? `Picking someone gives them the ${itemNoun(false, true)}, as their own claim would: Scope Soup leaves it alone. Unassigned gives it back to the agents.`} onChange={(event) => {
              const value = event.currentTarget.value;
              if (value === NEW) event.currentTarget.value = chosen;
              pick(value);
            }}>
              <option value={NONE}>Unassigned</option>
              {meEntry && <option value={meEntry.id}>{meEntry.name} (Assign to me)</option>}
              {[...others, ...extra].map((each) => (
                <option key={each.id} value={each.id}>
                  {each.name}
                </option>
              ))}
              <option value={NEW}>Someone new…</option>
            </select>
          </div>
        ))}
      {why.map((text) => (
        <p class="muted" key={text}>
          {text}
        </p>
      ))}
      {said && (
        <p class={said.ok ? "muted" : "error"} role={said.ok ? "status" : "alert"}>
          {said.text}
        </p>
      )}
    </div>
  );
}

/** The limited resources this Item waits for a unit of, from the board's resources (the waiting entry names the Item's id). */
function waitingForUnit(id: string, resources: BoardView["resources"]): { name: string; since: string }[] {
  return (resources?.resources ?? []).flatMap((resource) =>
    resource.waiting.filter((wait) => wait.who.endsWith(` for ${id}`) || wait.who.endsWith(` on ${id}`)).map((wait) => ({ name: resource.name, since: wait.since })),
  );
}

/** This Item's part in a merge queue batch, as the check's outcome. */
const CHECKED: Record<ItemPage["batches"][number]["memberState"], string> = { waiting: "Waits for its check", testing: "Being checked", merged: "Check passed", culprit: "Check failed", requeued: "The batch failed on another change" };

/** A section with nothing in it yet: its heading and one line ("Change: none yet"). */
function EmptyPanel({ title, text, id }: { title: string; text: string; id?: string }) {
  return (
    <section class="panel panel-empty" {...(id ? { id } : {})}>
      <h3>{title}:</h3>
      <p class="empty">{text}</p>
    </section>
  );
}

/** The header's one status line: the card's short text ("held by @mira", "2 questions"), or the wait for a resource unit. */
function Status({ page, waits, now }: { page: ItemPage; waits: { name: string; since: string }[]; now: number }) {
  const viewer = usePerson();
  const status = statusText(page, viewer, waits);
  if (status.kind === "wait")
    return (
      <p class="reason reason-big">
        Waits for a unit of <b>{status.resource}</b> <span class="muted num">since {ago(status.since, now)}</span>; all of them are in use. <a href="#/queue">Merge queue</a>
      </p>
    );
  if (status.kind === "held")
    return (
      <p class="reason reason-big">
        held by <Mention name={status.name} mine={status.mine} />
      </p>
    );
  return status.kind === "text" ? <p class="reason reason-big">{status.text}</p> : null;
}

/**
 * The place in To do for the card's meta row: "1st of To do ▲ ▼ — minor, small", the ▲ ▼ (Vote up / Vote down) beside the place
 * they change. A button that is off says why in its tooltip.
 */
function Place({ page }: { page: ItemPage }) {
  const { place, why } = placeText(page.why!);
  return (
    <span class="place">
      <span>{place ? <><span class="num">{place}</span> of To do</> : "To do"}</span>
      {page.canVote && <VoteButtons itemKey={page.item.key} off={page.voteOff} small />}
      {why && <span>— {why}</span>}
    </span>
  );
}

/**
 * "held by mira; Scope Soup leaves it alone until …": the explanation after the short text the header shows. For an agent's hold
 * the header shows the whole reason already, so it is not said twice.
 */
const holdWhy = (page: ItemPage): string | undefined => (page.heldBy && !page.item.holder?.actor.bot && page.reason.startsWith("held by ") && page.reason.includes("; ") ? page.reason.slice(page.reason.indexOf("; ") + 2) : undefined);

/** Who sees the Item's images, both ways, with the way to the setting that decides it. */
function MediaNote({ media, error }: { media: NonNullable<ItemPage["media"]>; error: string | null }) {
  return (
    <>
      <p class="muted media-note">
        {media.shared ? "Everyone with the repository sees these images: they are pushed to the project's remote." : "Only this machine sees these images: they are not pushed to the project's remote."}
        {" "}<a class="tag-link" href="#/settings">Change it in Settings, Images</a>.
      </p>
      {error && <p class="notice notice-bad" role="alert">{error}</p>}
    </>
  );
}

function Body({ page, reload, resources }: { page: ItemPage; reload: () => void; resources?: BoardView["resources"] }) {
  const now = useNow();
  const { item } = page;
  const [editing, setEditing] = useState(false);
  const [chatWith, setChatWith] = useState<string | null>(null);
  const facts = stateFacts(page.lane, item.hostState, hostDiffers(page.lane, item.hostState));
  const waits = waitingForUnit(item.ref.id, resources);

  // What waits for the person, in page order; the first panel that has a button for it holds the page's one primary button.
  const questions = panelQuestions(page, now);
  const rewrite = page.parked?.ask?.is === "rewrite" ? page.parked.ask.rewrite : undefined;
  const showQuestions = panelParked(page) !== undefined || questions.length > 0;
  const questionsAsk = showQuestions && takesAnswer(page.parked) && questions.some((question) => question.answered === undefined);
  const openDecisions = page.assumptions.some((decision) => !decision.settled) && page.canSettle === true;
  const asking = [
    rewrite ? "rewrite" : "",
    page.proposedRewrite ? "proposed-rewrite" : "",
    questionsAsk ? "questions" : "",
    openDecisions ? "decisions" : "",
    page.proposal ? "restructure" : "",
    page.conflict ? "conflict" : "",
  ].filter(Boolean);
  const primary = asking[0];
  const holdWords = holdWhy(page);
  const finished = item.state === "done" || item.state === "abandoned";
  // Kept here: the panel with the button goes when the Item is not parked any more, and why a Start over was refused must stay.
  const startOver = useSend();
  const [mediaError, setMediaError] = useState<string | null>(null);
  const media: MediaView | null = page.media
    ? {
      base: at(`/media/${encodeURIComponent(item.key)}/`),
      names: new Set(page.media.names),
      onDelete: (name) => {
        if (!confirm(`Delete the image ${name}? It goes from this machine${page.media?.shared ? " and from the project's remote" : ""}, and cannot be brought back here.`)) return;
        setMediaError(null);
        postMediaDelete(item.key, name).then(reload, (problem: unknown) => {
          setMediaError(problem instanceof Error ? problem.message : String(problem));
          // It may be gone here even so (only the remote kept it): the page shows what is left.
          reload();
        });
      },
    }
    : null;
  const imagesInQuestions = questions.some((question) => [question.question, question.context ?? "", ...question.options.map((option) => JSON.stringify(option))].some((text) => text.includes("](media/")));

  return (
    <MediaContext.Provider value={media}>
    <article class={item.draft ? "item is-draft" : "item"}>
      <header class={`item-head tone-${page.tone}`}>
        <h2>
          <span class="ref num">{item.label}</span> {item.title}
        </h2>
        <Status page={page} waits={waits} now={now} />
        <div class="tags">
          {page.lane && <span class="tag">{laneWord(page.lane)}</span>}
          {actorWords(page) && <span class={`tag ${actorClass(page)}`}>{actorWords(page)}</span>}
          {item.priority && item.priority !== "major" && <span class={`tag tag-priority-${item.priority}`}>{item.priority}</span>}
          {item.issueType && <span class="tag tag-type">{item.issueType}</span>}
          {page.unblocks > 0 && <span class="tag tag-unblocks">unblocks {page.unblocks}</span>}
          {item.labels.map((label) => (
            <span class="tag" key={label}>{label}</span>
          ))}
          {item.url && item.openWords && (
            <a class="tag tag-link" href={item.url} target="_blank" rel="noreferrer noopener">
              {item.openWords}
            </a>
          )}
        </div>
      </header>

      {/* The Item: what it is, what it waits behind, its place, and who holds it. */}
      {editing && (
        <section class="panel">
          <h3>Edit the {itemNoun()}</h3>
          <ItemForm
            start={{
              title: item.title,
              body: item.body ?? "",
              verification: item.verification ?? "",
              labels: item.labels.join(", "),
              priority: item.priority ?? "",
            }}
            submitWords="Save"
            onSubmit={(_, edited) =>
              postEdit(item.key, edited).then(() => {
                setEditing(false);
                reload();
              }, newerShown(reload))
            }
            onCancel={() => setEditing(false)}
          />
        </section>
      )}

      <section class="panel" hidden={editing}>
        <div class="panel-head">
          <h3>Description</h3>
          {page.canEdit && (
            <button type="button" onClick={() => setEditing(true)}>
              Edit
            </button>
          )}
        </div>
        {item.body ? <Markdown text={item.body} /> : <p class="empty">No description.</p>}
        {item.verification && (
          <p class="verification">
            <span class="muted">Verification:</span> {item.verification}
          </p>
        )}
        {/* The facts about the Item, quieter than its description. The State menu has no label (#156): the dropdown says the state. */}
        <div class="item-meta">
          <StateMenu page={page} />
          {page.why && <Place page={page} />}
          <span class="num">Updated {ago(item.updatedAt, now)}</span>
        </div>
        <dl class="facts">
          {facts.host !== null && (
            <>
              <dt>On the host</dt>
              <dd>{facts.host}</dd>
            </>
          )}
          {item.holder && (
            <>
              <dt>Held by</dt>
              <dd>
                {item.holder.actor.name}
                {item.holder.actor.bot ? " (an agent)" : ""}
                {item.holder.since ? `, since ${ago(item.holder.since, now)}` : ""}
                {item.holder.from ? ` (${fromWords(item.holder.from)})` : ""}
                {item.holder.quiet && <span class="tag tag-blocked">quiet for a while: ask, or release it</span>}
                {item.holder.actor.bot && item.holder.until && Date.parse(item.holder.until) <= now && <span class="tag tag-blocked">claim ran out</span>}
              </dd>
            </>
          )}
        </dl>
        {holdWords && <p class="muted">{holdWords}.</p>}
        {page.hold && <Hold page={page} reload={reload} />}
      </section>

      <Relationships page={page} reload={reload} />
      <Scope page={page} reload={reload} />

      {/* What waits for you, each with the orange border while it is open. */}
      {rewrite && <RewritePanel key={page.parked!.at} page={page} rewrite={rewrite} reload={reload} primary={primary === "rewrite"} />}
      {page.proposedRewrite && <ProposedRewritePanel key={page.proposedRewrite.at} page={page} proposed={page.proposedRewrite} reload={reload} primary={primary === "proposed-rewrite"} />}

      {showQuestions && <QuestionsPanel note={<>{item.draft && <DraftSource draft={item.draft} />}{page.media && imagesInQuestions ? <MediaNote media={page.media} error={mediaError} /> : null}</>} key={`${page.parked?.at ?? ""}:${questions.map((question) => question.id).join(",")}`} page={page} questions={questions} now={now} reload={reload} primary={primary === "questions"} startOver={startOver} />}
      {startOver.error && <p class="error">{startOver.error}</p>}

      {page.assumptions.length > 0 && (
        <section class={`panel${page.assumptions.some((decision) => !decision.settled) ? " panel-yours" : ""}`}>
          <h3>Decided by the implementor</h3>
          <p class="muted">Cheap to change later, so the work went on. Pick Accept, or Overturn with your decision, for each (the arrows go to the others); nothing is recorded until you press Send.</p>
          <Assumptions list={page.assumptions} now={now} canSettle={() => page.canSettle === true} onDone={reload} primary={primary === "decisions"} />
        </section>
      )}

      {page.decision.needed && !page.parked && page.questions.length === 0 && !page.conflict && (
        <section class="panel panel-yours">
          <h3>Decision needed</h3>
          <p>{page.decision.words}</p>
          {item.url && (
            <p>
              <a href={item.url} target="_blank" rel="noreferrer noopener">
                Open the discussion
              </a>
            </p>
          )}
        </section>
      )}

      {page.proposal && <RestructureProposal key={page.proposal.at ?? "restructure"} page={page} proposal={page.proposal} now={now} reload={reload} primary={primary === "restructure"} />}

      {page.conflict && <Conflict itemKey={item.key} conflict={page.conflict} reload={reload} primary={primary === "conflict"} />}

      {/* The work: the rounds of agents, the change, and talking to a session. */}
      {page.rounds.length === 0 ? (
        <EmptyPanel title="Rounds" text="no agent has worked on this yet" />
      ) : (
        <section class="panel">
          <h3>Rounds</h3>
          {page.media && <MediaNote media={page.media} error={mediaError} />}
          <Rounds
            rows={page.rounds}
            now={now}
            onTalk={(agentSession) => {
              setChatWith(agentSession);
              document.getElementById(CHAT_PANEL)?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
          />
        </section>
      )}

      {page.changes.length === 0 ? (
        <EmptyPanel title="Change" text="none yet" />
      ) : (
        <section class="panel">
          <h3>Change</h3>
          <ul class="rows">
            {page.changes.map((change) => (
              <li class="row" key={change.label}>
                <div class="row-head">
                  <span class="row-title">{change.title}</span>
                  <span class="tag">{change.draft ? "draft PR" : change.state}</span>
                  {change.url ? (
                    <a class="tag tag-link" href={change.url} target="_blank" rel="noreferrer noopener">
                      diff {change.label}
                    </a>
                  ) : (
                    <span class="tag num">{change.label}</span>
                  )}
                </div>
                <div class="tags">
                  {change.verdicts.length === 0 && <span class="muted">No verdicts yet.</span>}
                  {change.verdicts.map((verdict, index) => (
                    <span key={index} class={`tag verdict verdict-${verdict.value}${verdict.stale ? " verdict-stale" : ""}`}>
                      {verdict.dimension}: {verdict.value}
                      {verdict.by ? ` · ${verdict.by.name}` : ""}
                      {verdict.stale ? " · older revision" : ""}
                    </span>
                  ))}
                </div>
                <p class="muted num">
                  into {change.target} · {change.revisions} revision{change.revisions === 1 ? "" : "s"} · {change.sha.slice(0, 9)} · by {change.author.name}
                </p>
                {change.blockers.length > 0 && <p class="reason">Cannot merge: {change.blockers.join("; ")}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <Diff itemKey={item.key} version={`${item.updatedAt}:${page.changes.map((change) => change.sha).join(",")}`} />

      {/* The merge queue's batches are the project's check; a host's CI runs, when it has any, are below. */}
      {page.batches.length > 0 ? (
        <section class="panel">
          <h3>Check</h3>
          {page.batches.map(({ batch, memberState, position }) => (
            <div key={batch.key}>
              <p class="muted num">
                {/* The member's sha is its commit in the batch's chain once that is built, before that its own head. */}
                {CHECKED[memberState]} in {batch.name}, number {position} of {batch.members.length}: its commit {(batch.members[position - 1]?.sha ?? "").slice(0, 9)}.
              </p>
              <BatchBox batch={batch} />
            </div>
          ))}
        </section>
      ) : (
        page.runs.length === 0 && <EmptyPanel title="Check" text="not checked yet" />
      )}

      {page.runs.length > 0 && (
        <section class="panel">
          <h3>Runs</h3>
          <ul class="rows">
            {page.runs.map((run) => (
              <li class="row" key={run.ref.id}>
                <div class="row-head">
                  <span class="row-title">{run.pipeline}</span>
                  <span class={`tag run-${run.status}`}>{run.status}</span>
                  <span class="muted num">
                    {run.sha.slice(0, 9)}
                    {run.runner ? ` · ${run.runner}` : ""}
                    {run.startedAt ? ` · started ${ago(run.startedAt, now)}` : ""}
                  </span>
                </div>
                {run.progress.state === "finished" ? <p class="muted num">{run.progress.words}</p> : <ProgressBar progress={run.progress} />}
              </li>
            ))}
          </ul>
        </section>
      )}

      <Chat itemKey={item.key} now={now} picked={chatWith} setPicked={setChatWith} finished={finished} />

      {/* History: what you answered, and the Item's log. */}
      {page.answers.length > 0 && (
        <section class="panel">
          <h3>Your answers</h3>
          <ul class="rows">
            {page.answers.map((answer) => (
              <li class="row">
                {answer.question && <p class="muted">{answer.question}</p>}
                <p>{answer.answer}</p>
                <p class="muted num">{ago(answer.at, now)}</p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {page.history.length === 0 ? (
        <EmptyPanel title="Log" text="nothing yet" />
      ) : (
        <section class="panel">
          <h3>Log</h3>
          <ol class="rows history">
            {page.history.map((line, index) => (
              <li class="row" key={index}>
                <p class="muted num">
                  {line.by.name}
                  {line.by.bot ? " (agent)" : ""} · <time dateTime={line.at} title={line.at}>{ago(line.at, now)}</time>
                </p>
                <p class="history-text">{line.text}</p>
              </li>
            ))}
          </ol>
        </section>
      )}

      {page.canEdit && !editing && item.state !== "done" && <AbandonRow page={page} />}
    </article>
    </MediaContext.Provider>
  );
}

/** Puts the pick of `option` in the Undo wait, with its toast in the theme's words. */
function queuePick(page: ItemPage, option: StateOption, blockedBy?: string[]): void {
  const theme = words();
  queueChange({ itemKey: page.item.key, state: option.key, seen: page.item.stamp, steps: option.steps, text: toastText(page.item.label, option.key, effectNote(option.key, page, theme), theme), ...(blockedBy ? { blockedBy } : {}) });
}

/**
 * The State line's menu (#154): the board's columns plus Triage and Abandoned, the current one selected. Picking one waits about 5 s
 * with an Undo toast, then runs its action; an option that cannot be picked now says why under its name.
 */
function StateMenu({ page }: { page: ItemPage }) {
  const theme = words();
  const current = currentState(page);
  const waiting = usePendingState(page.item.key);
  const shown = waiting ?? current;
  const options = stateOptions(page, theme);
  const [open, setOpen] = useState(false);
  const [blocking, setBlocking] = useState(false);
  const listId = useId();
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !(event.target as Element).closest?.(".state-menu")) setOpen(false);
    };
    document.addEventListener("keydown", close);
    document.addEventListener("pointerdown", close);
    return () => {
      document.removeEventListener("keydown", close);
      document.removeEventListener("pointerdown", close);
    };
  }, [open]);
  const pick = (option: StateOption) => {
    setOpen(false);
    if (option.why || option.key === shown) return;
    if (option.steps.some((step) => step.kind === "block")) return setBlocking(true);
    queuePick(page, option);
  };
  const label = options.find((option) => option.key === shown)?.label ?? shown;
  // A pick requested of the machine that runs the work (#156): waiting for it, or what it said.
  const asked = requestNote(page, theme, Date.now());
  return (
    <div class="state-menu">
      <button type="button" class="state-button" aria-label={`State: ${label}`} aria-haspopup="listbox" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>
        {label} <span aria-hidden="true">▾</span>
      </button>
      {asked && <p class="muted state-request" role="status">{asked}</p>}
      {open && (
        <ul class="state-list" role="listbox" id={listId} aria-label="State">
          {options.map((option) => {
            const off = option.why !== undefined && option.key !== shown;
            return (
              <li key={option.key} role="option" aria-selected={option.key === shown} aria-disabled={off}>
                <button type="button" disabled={off} title={off ? option.why : undefined} class={option.key === shown ? "state-current" : undefined} onClick={() => pick(option)}>
                  <span>{option.key === shown ? "✓ " : ""}{option.label}</span>
                  {off && <small>{option.why}</small>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {blocking && (
        <BlockerPicker
          page={page}
          onPick={(row) => {
            setBlocking(false);
            const option = options.find((each) => each.key === "blocked");
            if (option) queuePick(page, option, withBlocker(page.blockedBy.map((other) => other.key), row.key));
          }}
          onCancel={() => setBlocking(false)}
        />
      )}
    </div>
  );
}

/** Which Item blocks this one: open Items, searched by id or title (the Items list's search). */
function BlockerPicker({ page, onPick, onCancel }: { page: ItemPage; onPick: (row: ItemListRow) => void; onCancel: () => void }) {
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<ItemListRow[] | null>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      fetchItems(`state=open${query.trim() ? `&q=${encodeURIComponent(query.trim())}` : ""}`).then(
        (view) => live && setRows(view.items),
        () => live && setRows([]),
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);
  const taken = new Set([page.item.key, ...page.blockedBy.map((other) => other.key)]);
  const choices = (rows ?? []).filter((row) => !taken.has(row.key)).slice(0, 8);
  return (
    <div class="blocker-picker">
      <input type="search" placeholder="Blocked by: id or title" value={query} onInput={(event) => setQuery((event.target as HTMLInputElement).value)} autoFocus />
      {rows === null ? (
        <p class="muted">Loading…</p>
      ) : choices.length === 0 ? (
        <p class="muted">No open {itemNoun(true)} match.</p>
      ) : (
        <ul>
          {choices.map((row) => (
            <li key={row.key}>
              <button type="button" onClick={() => onPick(row)}>
                <span class="ref num">{row.label}</span> {row.title}
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" onClick={onCancel}>Cancel</button>
    </div>
  );
}

/** The last thing on the page, outside Edit: Abandon and, for an abandoned Item, Reopen; each waits with the Undo toast. */
function AbandonRow({ page }: { page: ItemPage }) {
  const theme = words();
  const abandoned = page.item.state === "abandoned";
  const option = stateOptions(page, theme).find((each) => each.key === (abandoned ? "backlog" : "abandoned"));
  const waiting = usePendingState(page.item.key);
  const off = !option || option.why !== undefined || waiting !== undefined;
  return (
    <section class="danger-row">
      {abandoned ? (
        <>
          <button type="button" disabled={off} title={option?.why} onClick={() => option && queuePick(page, option)}>{theme.reopenButton}</button>
          <span class="muted">{theme.reopenAbout}</span>
        </>
      ) : (
        <>
          <button type="button" class="danger" disabled={off} title={option?.why} onClick={() => option && queuePick(page, option)}>{theme.abandonButton}</button>
          <span class="muted">{theme.abandonAbout}</span>
        </>
      )}
    </section>
  );
}

export function Item({ refKey, resources }: { refKey: string; resources?: BoardView["resources"] }) {
  const { data, error, reload } = useView(() => fetchItem(refKey), refKey);
  useEffect(() => rememberViewed(refKey), [refKey]);
  if (!data) return <p class={error ? "notice notice-bad" : "empty"}>{error ?? "Loading…"}</p>;
  return <Body page={data} reload={reload} resources={resources} />;
}
