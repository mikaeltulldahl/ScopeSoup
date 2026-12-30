// The words of one log line, and of who wrote it, for the item page's Log. Pure. The meta branch's adapter and the item page (for a GitHub or
// Jira Item, from Scope Soup's record of it) say a line the same way through `describeLine`.

import type { Actor, LogWriter } from "./types.ts";
import { asOptions, optionText } from "./types.ts";

/** What `describeLine` needs of a line: its kind and its fields (`at`, `by` and `kind` may be among them or not). */
export interface LineFields {
  kind: string;
  data: Record<string, unknown>;
  /** When the line was written: a claim's end is told only as a span from it. */
  at?: string;
}

export function actorOfWriter(by: LogWriter): Actor {
  const actor: Actor = by.machine ? { id: `${by.who}@${by.machine}`, name: `${by.who} on ${by.machine}` } : { id: by.who, name: by.who };
  if (by.agent) actor.bot = true;
  return actor;
}

/** Scope Soup's own name, where who did something is shown. */
export const SCOPE_SOUP = "Scope Soup";
/** What Scope Soup's own parts call themselves in the logs and the store's events. */
const OWN_PARTS: readonly string[] = ["scopesoup", "orchestrator", "main-guard", "sync"];

/** Whether an event's actor is a part of Scope Soup, not a person. */
export const isOwnActor = (actor: string): boolean => OWN_PARTS.includes(actor);

/** The name shown for who wrote a line: one name for Scope Soup itself, whichever part wrote it. */
export const shownWriter = (by: Pick<LogWriter, "who" | "agent">): string => (by.agent && isOwnActor(by.who) ? SCOPE_SOUP : by.who);

/** The most text of one log line shown in the item's history. */
export const MAX_HISTORY_TEXT = 2000;

const words = (value: unknown): string => (typeof value === "string" ? value.trim() : Array.isArray(value) ? asOptions(value).map(optionText).join("; ") : "");
const short = (sha: unknown): string => (typeof sha === "string" ? sha.slice(0, 9) : "");

/** A claim's end further than this from its line is no real deadline (a person's claim runs until they let go): not told. */
const NEAR_DEADLINE_MS = 7 * 24 * 3_600_000;

/** "for 2 h": how long a claim runs from its line, when that is a real, near deadline; else "". */
function claimSpan(at: unknown, until: unknown): string {
  const ms = typeof at === "string" && typeof until === "string" ? Date.parse(until) - Date.parse(at) : Number.NaN;
  if (!(ms > 0 && ms <= NEAR_DEADLINE_MS)) return "";
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.round(minutes / 60);
  return ` for ${minutes < 60 ? `${minutes} min` : hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`}`;
}

/** One log line in words, for the item page. Nothing in it is interpreted, only quoted. */
export function describeLine(entry: LineFields): string {
  const d = entry.data;
  const tail = (label: string, value: unknown): string => (words(value) ? ` ${label}${words(value)}` : "");
  switch (entry.kind) {
    case "created":
      return typeof d.proposedBy === "string" ? `Proposed as a draft by the ${words(d.role) || "agent"} of ${words(d.proposedBy.split(":").slice(2).join(":"))}.` : "Created the item.";
    case "approving":
      return typeof d.to === "string" ? `Made ${words(d.to)} for the draft on the project's host.` : "Began approving the draft: it moves to the project's host.";
    case "approved":
      return "Approved the draft.";
    case "restructuring":
      return "Began to decide on the proposed restructuring.";
    case "edited":
      // A description replaced by an accepted triage rewrite keeps the text it replaced in its line.
      return `${words(d.changed) ? `Changed ${words(d.changed).replace(/; /g, ", ")}` : "Edited the item"}${words(d.via) ? ` (${words(d.via)})` : ""}.${typeof d.was === "string" ? ` Before: ${d.was.trim() || "(no description)"}` : ""}`;
    case "blocked":
      return Array.isArray(d.on) && d.on.length > 0 ? `Blocked by ${words(d.on)}.` : "Not blocked any more.";
    case "claimed":
      return typeof d.for === "string" && d.for.trim() ? `Gave the item to ${d.for.trim()}.` : `Took the item${claimSpan(entry.at ?? d.at, d.until)}.`;
    case "released":
      return `Let the item go.${tail("", d.reason)}`;
    case "scope":
      return `Set the size to ${words(d.size) || "?"} and the paths to ${Array.isArray(d.paths) && d.paths.length > 0 ? words(d.paths) : "none"}.`;
    case "session":
      return `Session${tail("", d.role)}${tail("ended: ", d.outcome)}.${tail("", d.summary)}`;
    case "question":
      return `Asked: ${words(d.question)}${tail("Options: ", d.options)}${tail("Recommended: ", d.recommendation)}`;
    case "answer":
      return `Answered: ${words(d.answer)}`;
    case "assumption":
      // An implementor's recorded decisions; an older line has only `assumption`.
      return Array.isArray(d.decisions)
        ? `Decided itself: ${d.decisions.map((each) => (typeof each === "object" && each !== null ? `${words((each as Record<string, unknown>).question)} ${words((each as Record<string, unknown>).chosen)}` : "")).filter(Boolean).join("; ")}`
        : `Assumed: ${words(d.assumption)}`;
    case "accepted":
      return "Accepted a decision the implementor took itself.";
    case "overturned":
      return `Overturned a decision the implementor took itself: ${words(d.answer)}${d.work === true ? " It went into the running work." : tail("New Item: ", d.item)}`;
    case "revision":
      return `New revision ${short(d.sha)}${tail("on ", d.branch)}.`;
    case "review":
      return `Review: ${words(d.verdict)} on ${short(d.sha)}.${tail("", d.findings)}`;
    case "reviewer":
      return `Review by ${words(d.reviewer)}: ${words(d.verdict)} on ${short(d.sha)}.${tail("", d.findings)}`;
    case "check":
      return `Check${tail("", d.command)}: ${words(d.verdict)} on ${short(d.sha)}.${tail("", d.findings)}`;
    case "merged":
      return `Merged ${short(d.sha)}${tail("in ", d.target)}.`;
    case "duplicate":
      return words(d.of) ? `Closed as a duplicate of ${/^\d+$/.test(words(d.of)) ? "#" : ""}${words(d.of)}.` : "Closed as a duplicate.";
    case "moved":
      // Moved away (`to`), or moved here from GitHub or Jira (`from`), with the comments there as `history` (#134).
      if (typeof d.from === "string") return `Moved here from ${words(d.from)}${d.host === "jira" ? " on Jira" : d.host === "github" ? " on GitHub" : ""}.${typeof d.history === "string" && d.history.trim() !== "" ? ` Comments there:\n${d.history.trim()}` : ""}`;
      return `Moved to ${words(d.to)}${d.host === "jira" ? " on Jira" : d.host === "github" ? " on GitHub" : ""}.`;
    default: {
      const rest = Object.fromEntries(Object.entries(d).filter(([key]) => key !== "at" && key !== "by" && key !== "kind"));
      return `${entry.kind}: ${JSON.stringify(rest)}`;
    }
  }
}

