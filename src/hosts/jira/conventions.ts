// Scope Soup's own conventions on Jira (issue #6, the mapping decided there): what GitHub keeps in a hidden marker line is a property.
// - question, answer, rewrite, assumption, merged: a comment with a short visible first line, and the marker's data in the comment
//   property `scopesoup` (`{ v: 1, kind, ...data }`).
// - a person's hold is the assignee. An agent's, the log, votes and verdicts are in Scope Soup's records (../records.ts).
// - needs-decision: the label `scopesoup-needs-decision`.
// - a person's hand-back (`scopesoup item handback`): a comment whose property (`kind: "handback"`) names the Item's branch and its
//   tip; the board's, posted by the token's own account for the picked person, also names them (`person`). Scope Soup's `revision` log line that adopts it names the comment (`handback`), which supersedes it and every earlier one.
//
// The trust rule, as on GitHub: a comment property counts only on a comment whose author is the token's own account (Jira lets only
// a comment's author and admins edit it and its properties); an answer, and an `A1:` reply, also from any person who can comment
// on the issue. A hand-back counts from the token's own account, or (`handbackFrom`) from the person who was the assignee when
// they posted it or one named in `answerers`: it moves more than an answer, so not from any person of the project.
//
// The thread logic itself (numbering, `An:` replies, rewrites waiting) is the GitHub conventions' own: each Jira
// comment is shown to it as a GitHub comment whose marker line is built from its property. Pure.

import { ITEM_BRANCH_PREFIX } from "../../model/people.ts";
import type { Actor, Ref, WorkItem } from "../../model/types.ts";
import type { MarkerKind, Thread } from "../github/conventions.ts";
import { applyThread, byAssociation, readMarker, readThread, rewriteText, writeMarker } from "../github/conventions.ts";
import type { RestComment } from "../github/rest.ts";
import type { ItemRecord } from "../records.ts";
import { nameDuplicate } from "../records.ts";
import type { JiraThreadComment } from "./adapter.ts";

/** The comment property holding a Scope Soup comment's data. */
export const COMMENT_PROPERTY = "scopesoup";
/** The comment property kind of a person's hand-back. */
export const HANDBACK_KIND = "handback";
/** Jira's limit of one property's value, in bytes of JSON [docs: entity properties, 32 KB]. */
export const PROPERTY_LIMIT = 32_768;

const COMMENT_KINDS = new Set<string>(["question", "answer", "rewrite", "assumption", "merged"]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The JSON size of a property value, in bytes. */
export const propertySize = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * A body the GitHub conventions build (visible Markdown, a blank line, the marker line) split for Jira: the visible Markdown,
 * and the comment property with the marker's kind and data, and a rewrite's proposed text, which Jira's visible text does not give back.
 */
export function splitMarked(body: string): { markdown: string; property: Record<string, unknown> } {
  const marker = readMarker(body);
  if (!marker) throw new Error("A Scope Soup comment body without its marker.");
  const lines = body.trimEnd().split("\n");
  return { markdown: lines.slice(0, -1).join("\n").trim(), property: { ...marker.data, v: 1, kind: marker.kind, ...(marker.kind === "rewrite" ? { text: rewriteText(body) } : {}) } };
}

/** What one read of an issue's comments says, for the reads and the writes. */
export interface JiraRead {
  thread: Thread;
  /** The comments as the GitHub conventions saw them (marker line from the property). */
  comments: RestComment[];
  /** People's hand-backs of this Item's own branch, oldest first, from whom `readJiraThread` lets them count. */
  handbacks: JiraHandback[];
}

export interface JiraHandback {
  /** The comment's id. */
  id: string;
  by: Actor;
  at: string;
  sha: string;
  branch: string;
  note?: string;
}

/**
 * Who may answer besides Scope Soup's own account: a person who belongs to the project (`mayAnswer`: the project's assignable
 * users, or the configured `answerers`), never an app.
 */
const mayAnswerAs = (comment: JiraThreadComment, mayAnswer: (id: string) => boolean): boolean => !comment.author.bot && mayAnswer(comment.author.id.toLowerCase());

const trustedAuthor = (comment: JiraThreadComment, self: string | null, kind: string, mayAnswer: (id: string) => boolean): boolean =>
  self !== null && (comment.author.id.toLowerCase() === self || (kind === "answer" && mayAnswerAs(comment, mayAnswer)));

/** The branch a hand-back of the issue must name: its own item branch (`workBranch` of a Jira key, which needs no escaping). */
export const handbackBranch = (subject: Ref): string => `${ITEM_BRANCH_PREFIX}${subject.id}`;

/**
 * The thread of one issue. `self` is the token's own account id (Cloud) or user name (Data Center), lower case; null when it is
 * not known, and then nothing but people's answers counts. `mayAnswer` says, for a lower-case
 * account id or user name, whether that person's answers and `A1:` replies count. `handbackFrom`: whether a hand-back comment by someone
 * other than the token's own account counts; by default none does.
 */
export function readJiraThread(subject: Ref, thread: readonly JiraThreadComment[], self: string | null, mayAnswer: (id: string) => boolean, handbackFrom?: (comment: JiraThreadComment) => boolean): JiraRead {
  const comments: RestComment[] = [];
  const handbacks: JiraHandback[] = [];
  for (const comment of [...thread].sort((a, b) => Number(a.id) - Number(b.id))) {
    const user = { login: comment.author.id.toLowerCase() };
    // A person of the project may answer (an `A1:` reply or an answer, a rewrite's decision too); anyone else's is a plain comment.
    const association = mayAnswerAs(comment, mayAnswer) ? "MEMBER" : "NONE";
    const property = comment.properties[COMMENT_PROPERTY];
    const kind = isObject(property) && property.v === 1 ? str(property.kind) : "";
    // A hand-back of this issue's own branch counts from the token's own account, or as `handbackFrom` says (never an app's); its
    // comment reads as a plain one besides.
    const handback = kind === HANDBACK_KIND ? (property as Record<string, unknown>) : null;
    const fromWhom = self !== null && user.login === self ? true : !comment.author.bot && handbackFrom?.(comment) === true;
    if (handback && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(str(handback.sha)) && str(handback.branch) === handbackBranch(subject) && fromWhom) {
      const note = str(handback.note);
      // The token's own hand-back for a person (the board's, through the server) names them: it is theirs.
      const person = isObject(handback.person) && self !== null && user.login === self ? handback.person : null;
      const by: Actor = person && str(person.id) && str(person.name) ? { id: str(person.id), name: str(person.name) } : comment.author;
      handbacks.push({ id: comment.id, by, at: comment.created, sha: str(handback.sha), branch: str(handback.branch), ...(note ? { note } : {}) });
    }
    if (COMMENT_KINDS.has(kind) && trustedAuthor(comment, self, kind, mayAnswer)) {
      const { kind: _kind, text, ...rest } = property as Record<string, unknown>;
      // The rewrite's proposed text is kept in its property; GitHub's reader takes it from the visible `<details>`.
      const visible = kind === "rewrite" ? `<details><summary>Rewrite</summary>\n\n${str(text)}\n\n</details>` : "";
      comments.push({ id: Number(comment.id), body: `${visible}\n\n${writeMarker(kind as MarkerKind, rest)}`, user, created_at: comment.created, author_association: association });
      continue;
    }
    // A plain comment: its text, for `A1:` replies. A line break inside a Jira paragraph is read as Markdown's, a backslash at the line's
    // end: before the next answer (`A2:`) that backslash would end the one above.
    const markdown = comment.markdown.replace(/(?<!\\)((?:\\\\)*)\\\n(?=A\d+:)/g, "$1\n");
    // Read from ADF or wiki text, it cannot hold a marker line, but make sure.
    const body = readMarker(markdown) ? `${markdown}\n` + "​" : markdown;
    comments.push({ id: Number(comment.id), body, user, created_at: comment.created, author_association: association });
  }
  // Jira has no repository rights: who may answer is its own rule (`mayAnswerAs`), read into the association above, and a person's review
  // of the approved change is given on the board only (#482).
  return { thread: readThread(subject, comments, self, (comment, review) => !review && byAssociation(comment)), comments, handbacks };
}

/**
 * Sets the item's questions, answers, decisions, record and `needsDecision` from its thread and its record, as on GitHub. A live agent
 * claim holds an open (todo or doing) issue. A `merged` marker comes with the close, so an issue that has one and is no longer done was
 * reopened; a `merged` line in the record alone (writes off, #551) closed nothing.
 */
export function applyJiraThread(item: WorkItem, read: JiraRead, record: ItemRecord, bodyKnown: (sha: string) => boolean, now: number): WorkItem {
  const open = item.state === "todo" || item.state === "doing";
  applyThread(item, read.thread, record, open, now, bodyKnown);
  if (item.merged && read.thread.merged && open) item.merged.reopened = item.updatedAt || new Date(now).toISOString();
  if (item.state === "abandoned") nameDuplicate(item, record);
  // In progress on Jira with no mark from the Scope Soup board: someone else's (or a hold's) work, left alone. The newest `marked` line decides.
  if (item.state === "doing" && !item.holder && record.log.findLast((line) => line.kind === "marked")?.fields.state !== "doing") item.startedOutside = true;
  // A person's newest hand-back, unless Scope Soup adopted it or a later one: its `revision` line names the comment it took on.
  // Comment ids only grow, so no clock is compared.
  const adopted = Math.max(0, ...record.log.filter((line) => line.kind === "revision").map((line) => Number(str(line.fields.handback)) || 0));
  const handback = read.handbacks.at(-1);
  if (handback && open && Number(handback.id) > adopted) item.handedBack = { id: handback.id, sha: handback.sha, branch: handback.branch, by: handback.by, at: handback.at, ...(handback.note ? { note: handback.note } : {}) };
  return item;
}
