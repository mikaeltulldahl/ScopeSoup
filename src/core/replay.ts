// Replay (#454): the agents at work in a step of the past. The meta branch keeps no session start, only the `session` line written at
// its end, so the step that wrote the line shows its card with the session running ("triage · haiku"), where the card was then.

import type { SessionRole, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { asksWords } from "./questions.ts";
import type { BoardView, CardView, PastAgentView, PastStepView, SessionView } from "./views.ts";

/**
 * A `session` line written to an Item's log on the meta branch, as Replay (#454) reads it: the step a session ended at. Only the line's
 * structured fields, none of its text: `questions` is the count the triage's own summary gives ("2 questions for a person.").
 */
export interface PastSession {
  /** The Item's id. */
  item: string;
  /** When the line was written: the session's end. */
  at: string;
  role: string;
  model?: string;
  /** The session's status as the line says: "succeeded", "failed", "cancelled", "limit". */
  outcome: string;
  durationMs?: number;
  ready?: boolean;
  size?: string;
  questions?: number;
}

const ROLES = new Set<string>(["triage", "implement", "review"]);

/** `board` with the sessions that ended at its step (the `session` lines among the step's `lines`): on their cards as at work, and in `agents` for the line of what happened. */
export function withPastSessions(board: BoardView, works: readonly WorkItem[], lines: PastStep["lines"]): BoardView {
  const sessions = lines.flatMap(({ item, fields }) => pastSession(item, fields) ?? []);
  const agents: PastAgentView[] = [];
  const shown = new Map<string, SessionView>();
  sessions.forEach((session, n) => {
    const work = works.find((each) => each.ref.id === session.item);
    if (!work) return;
    const key = refKey(work.ref);
    const { item: _item, at: _at, durationMs: _ms, ...said } = session;
    agents.push({ key, ...said });
    if (!ROLES.has(session.role)) return;
    const startedAt = new Date(Date.parse(session.at) - (session.durationMs ?? 0)).toISOString();
    shown.set(key, {
      ref: { host: "scopesoup", kind: "session", id: `past-${n}` }, role: session.role as SessionRole, status: "running", live: true, subject: work.ref,
      ...(session.model ? { model: session.model } : {}), attempt: 1, startedAt, lastEventAt: session.at,
    });
  });
  if (agents.length === 0) return board;
  const at = (card: CardView): CardView => {
    const session = shown.get(card.key);
    return session ? { ...card, session } : card;
  };
  return { ...board, lanes: board.lanes.map((lane) => ({ ...lane, cards: lane.cards.map(at) })), yourTurn: board.yourTurn.map(at), agents };
}

const ROLE: Record<string, string> = { triage: "Triage", implement: "Implementor", review: "Review" };
const ENDED: Record<string, string> = { failed: "failed", cancelled: "stopped", limit: "stopped at the usage limit", stalled: "stalled" };
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A session's role in words: "Triage", "Implementor", "Review". */
export const roleName = (role: string): string => ROLE[role] ?? "An agent";

/** What a session that ended found, from its line's fields only: "ready, small, 2 questions", "done", "failed". */
export function agentWords(agent: Pick<PastAgentView, "role" | "outcome" | "ready" | "size" | "questions">): string {
  if (ENDED[agent.outcome]) return ENDED[agent.outcome]!;
  if (agent.role !== "triage" || agent.ready === undefined) return "done";
  return [agent.ready ? "ready" : "not ready", ...(agent.size ? [agent.size] : []), ...(agent.questions ? [plural(agent.questions, "question")] : [])].join(", ");
}

/** A step of the meta branch's history as the host reads it: the Items its commit changed and the log lines it added. */
export interface PastStep {
  commit: string;
  at: string;
  items: readonly string[];
  lines: readonly { item: string; fields: Record<string, unknown> }[];
}

const STATES: Record<string, string> = { backlog: "Backlog", todo: "To do", doing: "In progress", done: "Done", abandoned: "Abandoned" };
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** One log line in a few words, and who wrote it: a person's name, or the agent's role and model. Built from fields, not from text. */
function eventOf(item: string, fields: Record<string, unknown>, session: PastSession | undefined): { label: string; who: string } {
  const by = typeof fields.by === "object" && fields.by !== null ? (fields.by as Record<string, unknown>) : {};
  const who = session ? [session.role, session.model].filter(Boolean).join(" · ") : by.agent === true ? "Scope Soup" : text(by.who).slice(0, 60);
  const asks = Array.isArray(fields.asks) ? fields.asks.map(text) : [];
  const changed = Array.isArray(fields.changed) ? fields.changed.filter((each): each is string => typeof each === "string") : [];
  const label = session ? `${roleName(session.role)} on ${item}: ${agentWords(session)}`
    : fields.kind === "question" ? `${item} ${asksWords(asks) || "asks a question"}`
    : fields.kind === "answer" ? `${item} answered`
    : fields.kind === "created" ? `${item} created`
    : fields.kind === "claimed" ? `${item} taken`
    : fields.kind === "released" ? `${item} let go`
    : fields.kind === "merged" ? `${item} merged`
    : fields.kind === "review" ? `${item}: review ${fields.verdict === "pass" ? "passed" : "asks for changes"}`
    : fields.kind === "revision" ? `${item}: a new revision`
    : fields.kind === "assumption" ? `${item}: a decision recorded`
    : fields.kind === "edited" && STATES[text(fields.state)] ? `${item} moved to ${STATES[text(fields.state)]}`
    : fields.kind === "edited" && changed.length > 0 ? `${item}: ${changed.slice(0, 3).join(", ")} edited`
    : `${item}: ${text(fields.kind).slice(0, 30) || "changed"}`;
  return { label, who };
}

/** Whether a log line names who wrote it. */
const hasWho = (fields: Record<string, unknown>): boolean => {
  const by = fields.by;
  return typeof by === "object" && by !== null && ((by as Record<string, unknown>).agent === true || text((by as Record<string, unknown>).who) !== "");
};

/** A step for Rewind's list of events: what its commit did, in a few words, and who did it (a line that names who is preferred). */
export function pastStepView(step: PastStep): PastStepView {
  const line = step.lines.find(({ fields }) => fields.kind === "session") ?? step.lines.find(({ fields }) => hasWho(fields)) ?? step.lines[0];
  if (!line) return { commit: step.commit, at: step.at, label: step.items.length > 0 ? `${step.items.slice(0, 3).join(", ")} edited` : "Changed" };
  return { commit: step.commit, at: step.at, ...eventOf(line.item, line.fields, pastSession(line.item, line.fields)) };
}

/** How soon after a commit that only changed Items' files the commit with its log line comes, at most, to be one change with it. */
export const FOLD_MS = 10_000;

/**
 * Rewind's steps: one change of a person or an agent is one step. An edit is written as two commits, the Item's file and then the
 * line in its log that says what and who; the first is left out when the next, at most `FOLD_MS` later, adds a line to the same
 * Items, so the change shows once, with its who, at the board after both.
 */
export function pastSteps(steps: readonly PastStep[]): PastStep[] {
  return steps.filter((step, index) => {
    const next = steps[index + 1];
    if (step.lines.length > 0 || !next || next.lines.length === 0) return true;
    const soon = Date.parse(next.at) - Date.parse(step.at) <= FOLD_MS;
    return !(soon && step.items.length > 0 && step.items.every((item) => next.lines.some((line) => line.item === item)));
  });
}

const QUESTIONS = /\b(\d+) questions? for a person\./;

/** A log line as a past session, when it is one; only its structured fields are kept. */
export function pastSession(item: string, f: Record<string, unknown>): PastSession | undefined {
  if (f.kind !== "session" || typeof f.at !== "string" || typeof f.role !== "string" || Number.isNaN(Date.parse(f.at))) return undefined;
  const asked = f.role === "triage" && typeof f.summary === "string" ? QUESTIONS.exec(f.summary)?.[1] : undefined;
  return {
    item, at: f.at, role: f.role, outcome: typeof f.outcome === "string" ? f.outcome : "",
    ...(typeof f.model === "string" && f.model ? { model: f.model } : {}),
    ...(typeof f.durationMs === "number" && Number.isFinite(f.durationMs) && f.durationMs >= 0 ? { durationMs: f.durationMs } : {}),
    ...(typeof f.ready === "boolean" ? { ready: f.ready } : {}),
    ...(f.size === "small" || f.size === "medium" || f.size === "large" ? { size: f.size } : {}),
    ...(asked ? { questions: Number(asked) } : {}),
  };
}
