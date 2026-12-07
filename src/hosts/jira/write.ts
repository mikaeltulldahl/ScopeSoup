// The Jira host's write port, only with writes on: issues (create, summary, description, labels, priority, transitions, links,
// parent, assignee) and Scope Soup's conventions (conventions.ts): question, answer, rewrite and decision comments with their
// properties, the claim, log and verdict issue properties, and the needs-decision label. Every write is followed by a re-read
// that must show it, as on GitHub. Text reaching here is inert already (the orchestrator's `inertText`); it is converted to ADF
// or wiki markup that cannot mention, link a page or run a macro (toJira.ts).
// API details marked "unconfirmed" are from docs/research/jira.md's [known] marks: from memory, not yet checked on a real site.

import { appendVerified, inLogTurn, lineFrom } from "../logTurn.ts";
import { createHash, randomUUID } from "node:crypto";
import { changeText } from "../../model/labels.ts";
import type { Priority, Ref } from "../../model/types.ts";
import { parentNamed } from "../../model/types.ts";
import type { AnswerWrite, LinkDelta, WriteOutcome, WritePort } from "../../ports/host.ts";
import { AlreadyAnswered, BodyChanged, TooLarge, WriteLater } from "../../ports/host.ts";
import type { AssumptionEntry, LogKeep, LogLine } from "../github/conventions.ts";
import { answersBody, assumptionBody, clipLogFields, dropOldest, linksComment, rewriteBody, mergedBody, nextQuestionNumber, questionBody, questionNumber, readVerdicts, waitsForAnswer, withdrawnBody } from "../github/conventions.ts";
import { spliceBody } from "../github/map.ts";
import type { JiraClient } from "./client.ts";
import { JiraError, transient } from "./client.ts";
import type { JiraClaim, JiraRead } from "./conventions.ts";
import { CLAIM_PROPERTY, claimOrder, COMMENT_PROPERTY, HANDBACK_KIND, LOG_PROPERTY, OVERTURNS_PROPERTY, PROPERTY_LIMIT, propertySize, splitMarked } from "./conventions.ts";
import { toJiraText, writeDescription } from "./description.ts";
import type { JiraScope } from "./map.ts";
import { ISSUE_FIELDS, isoTime, itemsJql, jqlString, NEEDS_DECISION_LABEL, priorityOf, projectOf, stateOf, workRef } from "./map.ts";
import type { JiraComment, JiraIssue } from "./rest.ts";

/** What Scope Soup moves an issue to: the workflow's transition is named per target in the configuration. */
export type TransitionTarget = "backlog" | "todo" | "doing" | "done" | "abandoned";

/** Jira's default names: the simplified workflow's transitions are named after the status they go to [known]. */
export const DEFAULT_TRANSITIONS: Readonly<Record<TransitionTarget, string>> = { backlog: "Backlog", todo: "To Do", doing: "In Progress", done: "Done", abandoned: "Won't Do" };
/** The resolution set by a transition whose screen asks for one. Jira's default names. */
export const DEFAULT_RESOLUTIONS: Readonly<Record<"done" | "abandoned" | "duplicate", string>> = { done: "Done", abandoned: "Won't Do", duplicate: "Duplicate" };
/** The issue type of a new Item and of a split's child. Jira's default names. */
export const DEFAULT_ISSUE_TYPE = "Task";
export const DEFAULT_CHILD_ISSUE_TYPE = "Sub-task";
/** The link type from a related part of a restructuring to its Item, and from a duplicate to its original. Jira's default names. */
export const DEFAULT_RELATES_LINK = "Relates";
export const DEFAULT_DUPLICATE_LINK = "Duplicate";
/**
 * About the most a comment Scope Soup posts may hold on Jira: Jira's default text field limit is 32,767 characters [known] (a site
 * admin can change it). Counted on the body as sent, the ADF's JSON or the wiki text (unconfirmed: what Jira counts; the JSON is the
 * larger, so this is on the safe side).
 */
export const JIRA_COMMENT_LIMIT = 32_000;

export interface JiraWriteSettings {
  issueType: string;
  childIssueType: string;
  transitions: Record<TransitionTarget, string>;
  resolutions: Record<"done" | "abandoned" | "duplicate", string>;
  relatesLink: string;
  duplicateLink: string;
  commentLimit: number;
  /** The component names new Items get. */
  components: string[];
}

export interface JiraWriteDeps {
  client: JiraClient;
  scope: JiraScope;
  settings: JiraWriteSettings;
  /** Called when an Item just created does not match the filter or the project read. */
  onOutsideFilter?(key: string, reason: string): void;
  /** This machine's name in claims; without it there is no claim. */
  machine?: string;
  /** The token's own account: Cloud's account id, Data Center's user name. */
  self(): Promise<string>;
  /** The issue's comments and properties as read now, through the trust rule. */
  read(ref: Ref): Promise<JiraRead>;
  /** Milliseconds since the epoch. */
  now(): number;
  /** Waits `ms`; injectable so tests do not wait. */
  sleep(ms: number): Promise<void>;
  /** How long a claim waits after its write before it reads who stands. Default 2 s. */
  claimSettleMs?: number;
  /** A fresh claim nonce; injectable for tests. */
  nonce?(): string;
}

interface JiraTransition {
  id: string;
  name: string;
  to?: { name?: string; statusCategory?: { key?: string } };
  /** With `expand=transitions.fields`: the fields its screen has [known]. */
  fields?: Record<string, { required?: boolean }>;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The hash of a description as Jira stores it (ADF as JSON, or wiki text): what a rewrite names as the body it read. */
export const descriptionSha = (description: unknown): string => sha256(typeof description === "string" ? description : JSON.stringify(description ?? null));

/** A failure that can change by itself becomes `WriteLater`, so the orchestrator tries the step again. */
const errorWords = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const later = (error: unknown): unknown => (transient(error) ? new WriteLater(error instanceof Error ? error.message : String(error)) : error);

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The Jira name of a Scope Soup priority: the first name the configured map gives it. */
export function priorityName(scope: JiraScope, priority: Priority): string | undefined {
  return Object.entries(scope.priorities).find(([, value]) => value === priority)?.[0];
}

/** Whether an issue is an Item: in the project and the filter, asked of Jira (a search for its key). */
export async function issueInFilter(client: JiraClient, scope: JiraScope, key: string): Promise<boolean> {
  if (!scope.filter) return projectOf(key) === scope.project;
  const found = await client.search<JiraIssue>(`${itemsJql(scope)} AND key = ${jqlString(key)} ORDER BY updated ASC, key ASC`, ["summary"]);
  return found.some((issue) => issue.key === key);
}

export function createJiraWrite(deps: JiraWriteDeps): WritePort {
  const { client, scope, settings } = deps;
  const api = client.api;
  const deployment = scope.deployment;
  const path = (ref: Ref): string => `${api}/issue/${encodeURIComponent(ref.id)}`;
  const issueOf = (ref: Ref): Promise<JiraIssue> => client.get<JiraIssue>(`${path(ref)}?fields=${ISSUE_FIELDS.join(",")}`);

  const failIf = (ref: Ref, missed: string[]): void => {
    if (missed.length > 0) throw new Error(`Jira answered but did not apply it on ${ref.id} (${missed.join("; ")}).`);
  };

  const checkLabels = (names: string[]): void => {
    const bad = names.filter((name) => !name || /\s/.test(name));
    if (bad.length > 0) throw new Error(`Jira labels hold no spaces: ${bad.map((name) => `"${name}"`).join(", ")}.`);
  };

  /** Adds and removes labels, never replacing the set (`update.labels`), then the re-read. */
  async function changeIssueLabels(ref: Ref, add: string[], remove: string[]): Promise<void> {
    if (add.length === 0 && remove.length === 0) return;
    checkLabels(add);
    await client.put(path(ref), { update: { labels: [...add.map((name) => ({ add: name })), ...remove.map((name) => ({ remove: name }))] } });
    const labels = (await issueOf(ref)).fields.labels ?? [];
    failIf(ref, [
      ...add.filter((name) => !labels.some((each) => same(each, name))).map((name) => `label ${name} not added`),
      ...remove.filter((name) => labels.some((each) => same(each, name))).map((name) => `label ${name} not removed`),
    ]);
  }

  const labelOn = (issue: JiraIssue, name: string): string | undefined => (issue.fields.labels ?? []).find((each) => same(each, name));

  async function addNeedsDecision(ref: Ref): Promise<void> {
    if (!labelOn(await issueOf(ref), NEEDS_DECISION_LABEL)) await changeIssueLabels(ref, [NEEDS_DECISION_LABEL], []);
  }

  async function settle(ref: Ref, read: JiraRead): Promise<void> {
    if (waitsForAnswer(read.thread)) return;
    const label = labelOn(await issueOf(ref), NEEDS_DECISION_LABEL);
    if (label) await changeIssueLabels(ref, [], [label]);
  }

  /** The comment over the host's limit, or a property over Jira's, is refused before anything is posted. */
  function checkSize(ref: Ref, what: string, markdown: string, property?: Record<string, unknown>): void {
    const sent = toJiraText(deployment, markdown);
    if ((typeof sent === "string" ? sent : JSON.stringify(sent)).length > settings.commentLimit) throw new TooLarge(`${what} on ${ref.id} is over ${settings.commentLimit} characters.`, settings.commentLimit);
    if (property && propertySize(property) > PROPERTY_LIMIT) throw new TooLarge(`${what} on ${ref.id} is over Jira's ${PROPERTY_LIMIT} bytes for a property.`, settings.commentLimit);
  }

  /**
   * A comment, then its property. The two are not one write: when the property fails the comment is deleted again (else it would
   * stay a plain comment), and the error goes on.
   */
  async function postComment(ref: Ref, markdown: string, property?: Record<string, unknown>): Promise<JiraComment> {
    const posted = await client.post<JiraComment>(`${path(ref)}/comment`, { body: toJiraText(deployment, markdown) });
    if (!posted?.id) throw new Error(`Jira took a comment on ${ref.id} but did not describe it.`);
    if (property) {
      try {
        await client.put(`${api}/comment/${encodeURIComponent(posted.id)}/properties/${COMMENT_PROPERTY}`, property);
      } catch (error) {
        try {
          await client.delete(`${path(ref)}/comment/${encodeURIComponent(posted.id)}`);
        } catch {
          // The comment stays, as a plain comment: the trust rule reads it as nothing.
        }
        throw error;
      }
    }
    return posted;
  }

  async function editComment(ref: Ref, id: string, markdown: string, property: Record<string, unknown>): Promise<void> {
    await client.put(`${path(ref)}/comment/${encodeURIComponent(id)}`, { body: toJiraText(deployment, markdown) });
    await client.put(`${api}/comment/${encodeURIComponent(id)}/properties/${COMMENT_PROPERTY}`, property);
  }

  async function putIssueProperty(ref: Ref, key: string, value: Record<string, unknown>): Promise<void> {
    if (propertySize(value) > PROPERTY_LIMIT) throw new Error(`${key} on ${ref.id} would be over Jira's ${PROPERTY_LIMIT} bytes for a property.`);
    await client.put(`${path(ref)}/properties/${encodeURIComponent(key)}`, value);
  }

  /** The log property with `lines`: over Jira's property limit the oldest lines are dropped and counted. */
  async function writeLog(ref: Ref, read: JiraRead, lines: LogLine[], keep: LogKeep): Promise<void> {
    const by = await deps.self();
    let kept = [...lines];
    let dropped = read.thread.log?.dropped ?? 0;
    const build = (): Record<string, unknown> => ({
      v: 1, by, lines: kept, dropped,
      ...(keep.asked > 0 ? { asked: keep.asked } : {}), ...(keep.deleted.length > 0 ? { deleted: keep.deleted } : {}),
    });
    let value = build();
    while (propertySize(value) > PROPERTY_LIMIT - 256 && kept.length > 1) {
      const cut = Math.max(1, Math.floor(kept.length / 10));
      const next = dropOldest(kept, cut);
      // Only pinned lines left: nothing more can go, and the property's own check refuses it.
      if (next.length === kept.length) break;
      dropped += kept.length - next.length;
      kept = next;
      value = build();
    }
    await putIssueProperty(ref, LOG_PROPERTY, value);
  }

  const logLines = (read: JiraRead): LogLine[] => (read.thread.log?.lines ?? []).map(({ at, kind, fields }) => ({ at, kind, fields }));

  /** The turn of the log writes of one issue in this process (#377). */
  const logKey = (ref: Ref): string => `jira:${deps.scope.site}#${ref.id}`;

  /**
   * One line more in the log, the hidden issue property `scopesoup.log` (silent to watchers), in the issue's turn and read back after the
   * write: a line another write took in between is written again (#377). A `links` line the same as the newest writes nothing.
   */
  async function addLogLine(ref: Ref, line: { kind: string; fields: Record<string, unknown>; fieldsFrom?: (log: readonly { kind: string; fields: Record<string, unknown> }[]) => Record<string, unknown> | null }): Promise<void | { warning: string }> {
    const written = await inLogTurn(logKey(ref), () => appendVerified(async () => {
      const read = await deps.read(ref);
      const old = read.thread.log;
      return { lines: logLines(read), dropped: old?.dropped ?? 0, write: (lines) => writeLog(ref, read, lines, { asked: old?.asked ?? 0, deleted: old?.deleted ?? [] }) };
    }, (log) => lineFrom(line, log, new Date(deps.now()).toISOString(), clipLogFields)));
    if (written?.kind !== "links") return;
    // Writing a property may not change the issue's `updated` (Jira does not say), and the other machines list by it: the links,
    // which nothing else on the issue shows, are said in a comment too, which does (#368). The links are kept without it.
    try {
      await postComment(ref, linksComment(written.fields));
    } catch (error) {
      return { warning: `The links of ${ref.id} are in its log, but the comment that tells the other machines could not be posted: ${error instanceof Error ? error.message : String(error)} They read it at their next full pass.` };
    }
  }

  /**
   * The parent in the issue's log (decision 175), where Jira cannot keep it: the newest `links` line names it, with the other links it
   * names as they are. Null: none. Returns the id the log named before. Nothing is written when the log says so already.
   */
  async function logParent(ref: Ref, parent: string | null): Promise<{ had: string | null; warning?: string }> {
    let had: string | null = null;
    const done = await addLogLine(ref, {
      kind: "links", fields: {},
      fieldsFrom: (log) => {
        const newest = [...log].reverse().find((line) => line.kind === "links")?.fields ?? {};
        had = parentNamed(newest);
        return had === parent ? null : { ...newest, parent: parent ? [parent] : [] };
      },
    });
    return { had, ...(done?.warning ? { warning: done.warning } : {}) };
  }

  /** Whether Jira refused a write because it cannot keep this parent (the issue types do not allow it, or no parent field), not for another reason. */
  async function cannotKeepParent(error: unknown, parent: Ref): Promise<boolean> {
    if (!(error instanceof JiraError) || error.status !== 400 || !/parent|hierarch/i.test(error.message)) return false;
    // A parent that is not there is refused with the same status.
    return issueOf(parent).then(() => true, () => false);
  }

  // --- transitions ---

  async function transitionTo(ref: Ref, target: TransitionTarget, resolution?: string): Promise<void> {
    const offered = (await client.get<{ transitions?: JiraTransition[] }>(`${path(ref)}/transitions?expand=transitions.fields`)).transitions ?? [];
    const name = settings.transitions[target];
    const category = target === "todo" ? "new" : target === "doing" ? "indeterminate" : "done";
    // The configured name first (the transition's own name, or the status it goes to), else any transition into the category. Backlog
    // has no fallback: To Do is in the same category; and To do's fallback is never the Backlog status.
    const backlog = settings.transitions.backlog;
    const found = offered.find((each) => same(each.name, name) || same(each.to?.name ?? "", name))
      ?? (target === "backlog" ? undefined : offered.find((each) => each.to?.statusCategory?.key === category && !same(each.to?.name ?? "", backlog)));
    if (!found) throw new Error(`Jira offers no transition of ${ref.id} to ${target} (looked for "${name}"; offered: ${offered.map((each) => `"${each.name}"`).join(", ") || "none"}). Name it in host.transitions.${target}.`);
    const fields = resolution && found.fields?.resolution ? { resolution: { name: resolution } } : undefined;
    await client.post(`${path(ref)}/transitions`, { transition: { id: found.id }, ...(fields ? { fields } : {}) });
  }

  // --- links ---

  /** The Blocks links of an issue whose other side blocks it: blocker key -> link id. */
  function blockerLinks(issue: JiraIssue): Map<string, { id: string; open: boolean }> {
    const found = new Map<string, { id: string; open: boolean }>();
    for (const link of issue.fields.issuelinks ?? []) {
      if (!same(link.type.name, scope.blocksLink) || !link.inwardIssue || !link.id) continue;
      found.set(link.inwardIssue.key, { id: link.id, open: link.inwardIssue.fields?.status?.statusCategory?.key !== "done" });
    }
    return found;
  }

  /**
   * A link "`from` <outward> `to`" (Blocks: `from` blocks `to`). Unconfirmed: the side each issue takes in the request (research
   * section 1); the re-read checks that the link reads as meant.
   */
  const link = (type: string, from: string, to: string): Promise<unknown> => client.post(`${api}/issueLink`, { type: { name: type }, inwardIssue: { key: to }, outwardIssue: { key: from } });

  /** Whether the issue has a link of this type to `other`, either way round. */
  function linkedTo(issue: JiraIssue, type: string, other: string): boolean {
    return (issue.fields.issuelinks ?? []).some((each) => same(each.type.name, type) && (each.inwardIssue?.key === other || each.outwardIssue?.key === other));
  }

  async function setBlockers(subject: Ref, wanted: Ref[], addOnly: boolean): Promise<void> {
    const have = blockerLinks(await issueOf(subject));
    const add = wanted.filter((each, index) => each.id !== subject.id && !have.has(each.id) && wanted.findIndex((other) => other.id === each.id) === index);
    const remove = addOnly ? [] : [...have].filter(([key, each]) => each.open && !wanted.some((ref) => ref.id === key));
    for (const blocker of add) await link(scope.blocksLink, blocker.id, subject.id);
    for (const [, each] of remove) await client.delete(`${api}/issueLink/${encodeURIComponent(each.id)}`);
    if (add.length === 0 && remove.length === 0) return;
    const after = blockerLinks(await issueOf(subject));
    failIf(subject, [...add.filter((each) => !after.has(each.id)).map((each) => `blocked by ${each.id} not added`), ...remove.filter(([key]) => after.has(key)).map(([key]) => `blocked by ${key} not removed`)]);
  }

  /** Adds and removes blockers against the issue's links as Jira has them now (#368): one this machine has not read yet stays. */
  async function changeBlockers(subject: Ref, change: { add: Ref[]; remove: Ref[] }): Promise<void> {
    const have = blockerLinks(await issueOf(subject));
    const gone = new Set(change.remove.map((each) => each.id));
    const wanted = [...[...have.keys()].filter((key) => !gone.has(key)).map((id) => workRef(scope, id)), ...change.add.filter((each) => each.host === scope.host)];
    const add = wanted.filter((each, index) => each.id !== subject.id && !have.has(each.id) && wanted.findIndex((other) => other.id === each.id) === index);
    const remove = [...have].filter(([key]) => gone.has(key));
    for (const blocker of add) await link(scope.blocksLink, blocker.id, subject.id);
    for (const [, each] of remove) await client.delete(`${api}/issueLink/${encodeURIComponent(each.id)}`);
    if (add.length === 0 && remove.length === 0) return;
    const after = blockerLinks(await issueOf(subject));
    failIf(subject, [...add.filter((each) => !after.has(each.id)).map((each) => `blocked by ${each.id} not added`), ...remove.filter(([key]) => after.has(key)).map(([key]) => `blocked by ${key} not removed`)]);
  }

  // --- the conventions' writes ---

  async function answerQuestions(subject: Ref, entries: readonly { to: string | null; answer: AnswerWrite }[]): Promise<{ open: number }> {
    if (entries.length === 0) throw new Error(`No answer to post on ${subject.id}.`);
    const read = await deps.read(subject);
    const { thread } = read;
    const numbered = entries.map(({ to, answer: given }) => {
      if (to === null) return { to: null, given };
      if (thread.answers.some((answer) => answer.to === to)) throw new AlreadyAnswered(`Question ${to} on ${subject.id} has an answer already.`);
      const rewrite = given.proposal !== undefined && thread.rewrites.some((each) => each.id === to && !each.answered);
      if (!rewrite && !thread.openQuestions.some((question) => question.id === to)) throw new Error(`There is no open question ${to} on ${subject.id} (it may have been deleted).`);
      const n = questionNumber(read.comments.find((comment) => String(comment.id) === to));
      return { to: Number(to), ...(n ? { n } : {}), given };
    });
    const by = entries.find((each) => each.answer.by)?.answer.by ?? (await deps.self());
    const { markdown, property } = splitMarked(answersBody(numbered, by));
    checkSize(subject, "The answer", markdown, property);
    await postComment(subject, markdown, property);
    const after = await deps.read(subject);
    for (const { to, answer: given } of entries) {
      if (to === null) continue;
      const counted = after.thread.answers.find((answer) => answer.to === to);
      if (!counted) throw new Error(`Jira took the answer to question ${to} on ${subject.id}, but it does not show as the answer.`);
      if (counted.answer !== given.answer.trim()) throw new AlreadyAnswered(`Question ${to} on ${subject.id} was answered by someone else meanwhile: ${counted.answer}`);
    }
    await settle(subject, after);
    return { open: after.thread.openQuestions.length };
  }

  async function writeClaims(ref: Ref, claims: JiraClaim[]): Promise<void> {
    if (claims.length === 0) {
      try {
        await client.delete(`${path(ref)}/properties/${CLAIM_PROPERTY}`);
      } catch (error) {
        if (!(error instanceof JiraError && error.status === 404)) throw error;
      }
      return;
    }
    await putIssueProperty(ref, CLAIM_PROPERTY, { v: 1, by: await deps.self(), claims });
  }

  /** A new Item that Scope Soup would not read back (outside the filter, or in another project) is reported, not thrown. */
  async function checkInFilter(key: string): Promise<void> {
    if (!scope.filter) return;
    try {
      if (await issueInFilter(client, scope, key)) return;
      deps.onOutsideFilter?.(key, `was created${settings.components.length > 0 ? ` with ${settings.components.length === 1 ? "component" : "components"} ${settings.components.join(", ")}` : ""}, but it is not an Item (host.filter is ${scope.filter}): Scope Soup will not read, show or touch it.`);
    } catch (error) {
      deps.onOutsideFilter?.(key, `was created, but whether it is an Item could not be checked: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The project's statuses have the Backlog one (`host.transitions.backlog`); asked once, refused with the reason when not. */
  let backlogStatusSeen = false;
  async function checkBacklogStatus(): Promise<void> {
    if (backlogStatusSeen) return;
    const types = await client.get<{ statuses?: { name?: string }[] }[]>(`${api}/project/${encodeURIComponent(scope.project)}/statuses`);
    const names = new Set((types ?? []).flatMap((type) => type.statuses ?? []).map((status) => (status.name ?? "").toLowerCase()));
    if (!names.has(settings.transitions.backlog.toLowerCase())) {
      throw new Error(`Jira project ${scope.project} has no status "${settings.transitions.backlog}", so a new Item could not wait in Backlog and agents would start it (decision 121). Add a Backlog status to the workflow, or name it in host.transitions.backlog.`);
    }
    backlogStatusSeen = true;
  }

  /**
   * The issue type a child of `parent` gets, from the project's hierarchy as Jira reports it (research: docs/research/jira-issue-types.md).
   * Cloud: the types one `hierarchyLevel` below the parent's. Data Center: only `subtask` is known, so a Sub-task under any issue
   * that is not a Sub-task or an Epic (Epic children go through the Epic Link field, which is not written). Where several types
   * qualify, `childIssueType` picks, then `issueType`, then the first. `none`: nothing is below the parent's type. `undefined`:
   * the hierarchy could not be read, and `childIssueType` is tried as before.
   */
  async function childTypeOf(parent: Ref): Promise<{ type: string } | { none: string } | undefined> {
    type TypeInfo = { name?: string; subtask?: boolean; hierarchyLevel?: number };
    let types: TypeInfo[];
    let parentName: string | undefined;
    try {
      const project = await client.get<{ issueTypes?: TypeInfo[] }>(`${api}/project/${encodeURIComponent(scope.project)}`);
      types = project?.issueTypes ?? [];
      parentName = (await issueOf(parent)).fields.issuetype?.name;
    } catch {
      return undefined;
    }
    const above = types.find((each) => parentName !== undefined && same(each.name ?? "", parentName));
    if (!above) return undefined;
    let candidates: string[];
    if (typeof above.hierarchyLevel === "number") {
      const level = above.hierarchyLevel - 1;
      candidates = types.filter((each) => each.hierarchyLevel === level && each.name).map((each) => each.name!);
    } else if (above.subtask || same(above.name ?? "", "Epic")) candidates = [];
    else candidates = types.filter((each) => each.subtask && each.name).map((each) => each.name!);
    if (candidates.length === 0) return { none: `Jira has no issue type below ${above.name} in project ${scope.project}` };
    const pick = [settings.childIssueType, settings.issueType].map((name) => candidates.find((each) => same(each, name))).find((each) => each !== undefined);
    return { type: pick ?? candidates[0]! };
  }

  /**
   * Related and Duplicate of as issue links (#368), to exactly `related` and `duplicateOf` where given (null: none): the missing links are
   * added and the extra ones removed (a Related link either way round, a Duplicate link where `subject` duplicates). Then the re-read
   * that must show them.
   */
  async function setKeptLinks(subject: Ref, related: readonly Ref[] | undefined, duplicateOf: Ref | null | undefined, change: LinkDelta = {}): Promise<void> {
    const issue = await issueOf(subject);
    const plans: { type: string; wanted: string[]; mine: (link: NonNullable<JiraIssue["fields"]["issuelinks"]>[number]) => boolean; words: string }[] = [];
    // A change (#368) is applied to the links the issue has now, so one this machine has not read yet stays.
    const changed = (type: string, mine: (link: NonNullable<JiraIssue["fields"]["issuelinks"]>[number]) => boolean, delta: { add: Ref[]; remove: Ref[] }, one: boolean): string[] => {
      const have = (issue.fields.issuelinks ?? []).filter((link) => same(link.type.name, type) && mine(link)).map((link) => link.inwardIssue?.key ?? link.outwardIssue?.key ?? "");
      const added = delta.add.filter((each) => each.host === scope.host && each.id !== subject.id).map((each) => each.id);
      if (one && added.length > 0) return [added.at(-1)!];
      return [...have.filter((key) => !delta.remove.some((each) => each.id === key)), ...added];
    };
    const relates = { type: settings.relatesLink, mine: () => true, words: "relates to" };
    const duplicates = { type: settings.duplicateLink, mine: (link: NonNullable<JiraIssue["fields"]["issuelinks"]>[number]) => link.outwardIssue !== undefined, words: "duplicates" };
    if (related !== undefined) plans.push({ ...relates, wanted: related.filter((each) => each.host === scope.host && each.id !== subject.id).map((each) => each.id) });
    else if (change.related) plans.push({ ...relates, wanted: changed(relates.type, relates.mine, change.related, false) });
    if (duplicateOf !== undefined) plans.push({ ...duplicates, wanted: duplicateOf && duplicateOf.host === scope.host ? [duplicateOf.id] : [] });
    else if (change.duplicateOf) plans.push({ ...duplicates, wanted: changed(duplicates.type, duplicates.mine, change.duplicateOf, true) });
    const missed: string[] = [];
    for (const plan of plans) {
      const have = (issue.fields.issuelinks ?? []).filter((link) => same(link.type.name, plan.type) && plan.mine(link));
      const otherOf = (link: (typeof have)[number]): string => link.inwardIssue?.key ?? link.outwardIssue?.key ?? "";
      const add = plan.wanted.filter((key, index) => !have.some((link) => otherOf(link) === key) && plan.wanted.indexOf(key) === index);
      const remove = have.filter((link) => !plan.wanted.includes(otherOf(link)));
      for (const key of add) await link(plan.type, subject.id, key);
      for (const each of remove) await client.delete(`${api}/issueLink/${encodeURIComponent(each.id ?? "")}`);
      if (add.length === 0 && remove.length === 0) continue;
      const after = (await issueOf(subject)).fields.issuelinks ?? [];
      const kept = (key: string): boolean => after.some((each) => same(each.type.name, plan.type) && plan.mine(each) && (each.inwardIssue?.key ?? each.outwardIssue?.key) === key);
      missed.push(...add.filter((key) => !kept(key)).map((key) => `${plan.words} ${key} not added`), ...remove.map(otherOf).filter(kept).map((key) => `${plan.words} ${key} not removed`));
    }
    failIf(subject, missed);
  }

  const write: WritePort = {
    keepsLinks: ["related", "duplicateOf"],
    async createWork(input) {
      // A new Item lands in Backlog (decision 121): without that status it would be startable at once, so the create is refused.
      if ((input.state ?? "todo") === "todo" && (input.lane ?? "backlog") === "backlog") await checkBacklogStatus();
      const body = input.body ?? "";
      const markdown = input.verification !== undefined ? spliceBody(body, { verification: input.verification }) : body.trim();
      const labels = input.labels ?? [];
      checkLabels(labels);
      const priority = input.priority ? priorityName(scope, input.priority) : undefined;
      // A split's child gets the type one level below its parent's; a parent with nothing below it gets a child of its own, unlinked.
      const below = input.parent ? await childTypeOf(input.parent) : undefined;
      const childType = below && "type" in below ? below.type : settings.childIssueType;
      const fields = (parent: Ref | undefined): Record<string, unknown> => ({
        project: { key: scope.project },
        issuetype: { name: parent ? childType : settings.issueType },
        summary: input.title,
        ...(markdown ? { description: toJiraText(deployment, markdown) } : {}),
        ...(labels.length > 0 ? { labels } : {}),
        ...(settings.components.length > 0 ? { components: settings.components.map((name) => ({ name })) } : {}),
        ...(priority ? { priority: { name: priority } } : {}),
        ...(parent ? { parent: { key: parent.id } } : {}),
      });
      let created: { key?: string } | null;
      let problem: string | undefined;
      try {
        if (input.parent && below && "none" in below) {
          problem = below.none;
          created = await client.post<{ id: string; key: string }>(`${api}/issue`, { fields: fields(undefined) });
        } else created = await client.post<{ id: string; key: string }>(`${api}/issue`, { fields: fields(input.parent) });
      } catch (error) {
        // A hierarchy the project does not allow (a child type it lacks, a Story under a Story): the issue is made on its own, and its
        // parent kept in its log; when that fails too, the caller is told it is not under its parent (`linked: false`), as on GitHub.
        if (!input.parent || !(error instanceof JiraError && error.status === 400)) throw error;
        problem = error.message;
        created = await client.post<{ id: string; key: string }>(`${api}/issue`, { fields: fields(undefined) });
      }
      if (!created?.key) throw new Error("Jira created the issue but did not describe it.");
      const work = workRef(scope, created.key);
      // Jira cannot keep the parent: it goes in the log (decision 175).
      let logged = false;
      let logWarning: string | undefined;
      if (problem && input.parent) {
        try {
          logWarning = (await logParent(work, input.parent.id)).warning;
          logged = true;
        } catch (error) {
          problem = `${problem}; and it could not be kept in its log: ${errorWords(error)}`;
        }
      }
      const assignee = input.assignees?.[0];
      if (assignee) await client.put(`${path(work)}/assignee`, deployment === "cloud" ? { accountId: assignee } : { name: assignee });
      if (input.blockedBy && input.blockedBy.length > 0) await setBlockers(work, input.blockedBy.filter((each) => each.host === scope.host), true);
      if (input.state && input.state !== "todo" && input.state !== "waiting") await transitionTo(work, input.state, input.state === "done" ? settings.resolutions.done : input.state === "abandoned" ? settings.resolutions.abandoned : undefined);
      // New Items land in Backlog (decision 121), To do only when a person picked it: the workflow's first status may be either.
      // The project has the Backlog status (checked above); a transition the workflow does not offer from the first status is said.
      let laneProblem: string | undefined;
      if ((input.state ?? "todo") === "todo") {
        const lane = input.lane ?? "backlog";
        const now = await issueOf(work);
        const inBacklog = same(now.fields.status?.name ?? "", settings.transitions.backlog);
        if ((lane === "backlog") !== inBacklog) {
          try {
            await transitionTo(work, lane);
          } catch (error) {
            laneProblem = `Created ${work.id}, but it is not in ${lane === "backlog" ? "Backlog" : "To do"}: ${error instanceof Error ? error.message : String(error)}`;
          }
        }
      }
      await checkInFilter(work.id);
      const outcome: WriteOutcome = { work, shared: "shared", conflict: false };
      if (problem && !logged) Object.assign(outcome, { linked: false, problem: `Created ${work.id} but could not put it under ${input.parent?.id}: ${problem}` });
      else if (laneProblem ?? logWarning) outcome.problem = [laneProblem, logWarning].filter(Boolean).join(" ");
      return outcome;
    },

    /**
     * Summary, description, verification, labels, parent and priority in one edit (labels added and removed, never replaced), then
     * the blockers as links and the state as a transition; then a re-read that must show them. A new description is refused when
     * the description holds what Scope Soup cannot write back; a new verification alone is spliced in.
     */
    async editWork(subject, patch) {
      if (patch.state === "waiting") throw new Error(`${subject.id}: waiting is not a state of a Jira issue.`);
      if (patch.conflictsWith !== undefined) throw new Error(`${subject.id}: Scope Soup keeps the Conflicts with links of a Jira issue in its own record.`);
      const issue = await issueOf(subject);
      const fields: Record<string, unknown> = {};
      const update: Record<string, unknown[]> = {};
      if (patch.title !== undefined && patch.title !== issue.fields.summary) fields.summary = patch.title;
      if (patch.body !== undefined || patch.verification !== undefined) {
        const written = writeDescription(deployment, issue.fields.description ?? null, { ...(patch.body !== undefined ? { description: patch.body } : {}), ...(patch.verification !== undefined ? { verification: patch.verification } : {}) });
        if ("refused" in written) throw new BodyChanged(`${subject.id}: ${written.refused}.`);
        if (JSON.stringify(written.value) !== JSON.stringify(issue.fields.description ?? null)) fields.description = written.value;
      }
      if (patch.priority !== undefined) {
        const name = patch.priority ? priorityName(scope, patch.priority) ?? "" : null;
        if (name === "") throw new Error(`${subject.id}: no Jira priority is named for ${patch.priority} (host.priorities).`);
        if (name === null || !same(issue.fields.priority?.name ?? "", name)) fields.priority = name === null ? null : { name };
      }
      if (patch.parent !== undefined && patch.parent?.id !== issue.fields.parent?.key) fields.parent = patch.parent ? { key: patch.parent.id } : null;
      let labelAdd: string[] = [];
      let labelRemove: string[] = [];
      if (patch.labels !== undefined) {
        const have = issue.fields.labels ?? [];
        labelAdd = patch.labels.filter((name) => !have.some((each) => same(each, name)));
        labelRemove = have.filter((name) => !patch.labels!.some((each) => same(each, name)));
        checkLabels(labelAdd);
        if (labelAdd.length > 0 || labelRemove.length > 0) update.labels = [...labelAdd.map((name) => ({ add: name })), ...labelRemove.map((name) => ({ remove: name }))];
      }
      const put = async (): Promise<void> => {
        if (Object.keys(fields).length > 0 || Object.keys(update).length > 0) await client.put(path(subject), { ...(Object.keys(fields).length > 0 ? { fields } : {}), ...(Object.keys(update).length > 0 ? { update } : {}) });
      };
      let parentOnJira = patch.parent?.id ?? null;
      let warning: string | undefined;
      try {
        await put();
      } catch (error) {
        if (!patch.parent || !fields.parent || !(await cannotKeepParent(error, patch.parent))) throw error;
        // Jira cannot keep this parent (decision 175): it goes in the log, and the one Jira has is taken away. The log first: while Jira
        // has a parent the log's is not shown, so a failure between the two leaves the old one.
        const logged = await logParent(subject, patch.parent.id);
        warning = logged.warning;
        parentOnJira = null;
        if (issue.fields.parent) fields.parent = null;
        else delete fields.parent;
        try {
          await put();
        } catch (failed) {
          await logParent(subject, logged.had).catch((undo: unknown) => {
            throw new Error(`${errorWords(failed)} The log of ${subject.id} names ${patch.parent!.id} as its parent and could not be set back: ${errorWords(undo)}`);
          });
          throw failed;
        }
      }
      if (patch.blockedBy !== undefined) await setBlockers(subject, patch.blockedBy.filter((each) => each.host === scope.host), false);
      else if (patch.links?.blockedBy) await changeBlockers(subject, patch.links.blockedBy);
      const state = stateOf(scope, issue.fields.status, issue.fields.resolution?.name);
      if (patch.state !== undefined && patch.state !== state) {
        const resolution = patch.state === "done" ? settings.resolutions.done : patch.state === "abandoned" ? (patch.duplicateOf ? settings.resolutions.duplicate : settings.resolutions.abandoned) : undefined;
        await transitionTo(subject, patch.state, resolution);
      }
      // A person's In progress on the board (the only state edit to doing) is marked in the log, so agents take it first; any later state
      // edit from here ends the mark. In progress set on Jira itself has no such line (`startedOutside`, #379).
      if (patch.state !== undefined && (patch.state === "doing" || state === "doing")) await addLogLine(subject, { kind: "marked", fields: { state: patch.state } });
      // Backlog and To do are two statuses of the To Do category (decision 121), moved to after the state.
      if (patch.lane !== undefined && (patch.state ?? state) === "todo") {
        const now = patch.state !== undefined && patch.state !== state ? await issueOf(subject) : issue;
        const inBacklog = same(now.fields.status?.name ?? "", settings.transitions.backlog);
        if ((patch.lane === "backlog") !== inBacklog) await transitionTo(subject, patch.lane);
      }
      // Once: a retry finds the link there already. A Duplicate of alone, or null, is the link a person keeps or removes (#368).
      if (patch.duplicateOf && patch.state === "abandoned" && !linkedTo(await issueOf(subject), settings.duplicateLink, patch.duplicateOf.id)) await link(settings.duplicateLink, subject.id, patch.duplicateOf.id);
      if (patch.conflictsWith !== undefined || patch.links?.conflictsWith) throw new Error(`${subject.id}: Jira has no link for Conflicts with; Scope Soup keeps it in its log on the issue.`);
      if (patch.related !== undefined || patch.links?.related || patch.links?.duplicateOf || (patch.duplicateOf !== undefined && patch.state !== "abandoned")) {
        await setKeptLinks(subject, patch.related, patch.state === "abandoned" ? undefined : patch.duplicateOf, patch.links);
      }
      const after = await issueOf(subject);
      const missed: string[] = [];
      if (fields.summary !== undefined && after.fields.summary !== fields.summary) missed.push("summary not changed");
      if (fields.description !== undefined && JSON.stringify(after.fields.description ?? null) !== JSON.stringify(fields.description)) missed.push("description not changed");
      if (fields.priority !== undefined && priorityOf(scope, after.fields.priority?.name) !== (patch.priority ?? undefined)) missed.push(`priority not ${patch.priority ?? "cleared"}`);
      if (fields.parent !== undefined && (after.fields.parent?.key ?? null) !== parentOnJira) missed.push("parent not changed");
      for (const name of labelAdd) if (!(after.fields.labels ?? []).some((each) => same(each, name))) missed.push(`label ${name} not added`);
      for (const name of labelRemove) if ((after.fields.labels ?? []).some((each) => same(each, name))) missed.push(`label ${name} not removed`);
      const stateAfter = stateOf(scope, after.fields.status, after.fields.resolution?.name);
      if (patch.state !== undefined && stateAfter !== patch.state) missed.push(`state ${stateAfter}, not ${patch.state} (check host.transitions and host.resolutions)`);
      if (patch.lane !== undefined && stateAfter === "todo" && (patch.lane === "backlog") !== same(after.fields.status?.name ?? "", settings.transitions.backlog)) missed.push(`not in ${patch.lane === "backlog" ? "Backlog" : "To do"} (check host.transitions.${patch.lane})`);
      failIf(subject, missed);
      // The parent is on Jira, or there is none: the log names none either, so an Item never has two.
      if (patch.parent !== undefined && parentOnJira === (patch.parent?.id ?? null)) {
        try {
          warning = (await logParent(subject, null)).warning;
        } catch (error) {
          throw new Error(`The parent of ${subject.id} on Jira is ${parentOnJira ?? "none"} now, but Scope Soup's log on it may still name another: ${errorWords(error)}`);
        }
      }
      return { work: subject, shared: "shared", conflict: false, ...(warning ? { problem: warning } : {}) };
    },

    async addBlockers(subject, blockers) {
      await setBlockers(subject, blockers.filter((each) => each.host === scope.host), true);
      return { work: subject, shared: "shared", conflict: false };
    },

    /** A restructuring's related part, linked "relates to" once; then the re-read that must show it. */
    async linkRelated(item, related) {
      if (related.host !== scope.host || linkedTo(await issueOf(item), settings.relatesLink, related.id)) return;
      await link(settings.relatesLink, related.id, item.id);
      failIf(item, linkedTo(await issueOf(item), settings.relatesLink, related.id) ? [] : [`relates to ${related.id} not added`]);
    },

    /** A restructuring's child put under its parent: the parent field, or the log where the project's hierarchy does not allow it. */
    async linkChild(parent, child) {
      await write.editWork!(child, { parent });
    },

    async setLabels(subject, add, remove) {
      await changeIssueLabels(subject, add, remove);
    },

    /** A triage rewrite's labels at Accept: only what changes is sent (a label exists on Jira by being used), then the re-read. */
    async changeLabels(subject, add, remove) {
      const have = (await issueOf(subject)).fields.labels ?? [];
      const added = add.filter((name, index) => !/\s/.test(name) && !have.some((each) => same(each, name)) && add.findIndex((each) => same(each, name)) === index);
      const removed = remove.flatMap((name) => have.filter((each) => same(each, name)).slice(0, 1));
      await changeIssueLabels(subject, added, removed);
      return { added, removed };
    },

    /** The assignee is a person's hold: one person on Jira. Cloud names people by account id, Data Center by user name. */
    async setAssignees(work, add, remove) {
      const issue = await issueOf(work);
      const current = issue.fields.assignee ? (issue.fields.assignee.accountId ?? issue.fields.assignee.name ?? "") : "";
      const wanted = add[0] ?? (current && remove.some((each) => same(each, current)) ? null : undefined);
      if (wanted === undefined || (wanted !== null && same(wanted, current))) return;
      await client.put(`${path(work)}/assignee`, deployment === "cloud" ? { accountId: wanted } : { name: wanted });
      const after = (await issueOf(work)).fields.assignee;
      const now = after ? (after.accountId ?? after.name ?? "") : "";
      failIf(work, (wanted === null ? !after : same(now, wanted)) ? [] : [wanted === null ? "assignee not removed" : `assignee ${wanted} not set`]);
    },

    /**
     * A person's hand-back: a comment that says it, with the branch and its tip in its property; then the re-read must count it.
     * The branch name is shown in a code span and the note is inert already. `person`: the hand-back goes through this token for
     * someone else (the board's picked person); the comment names them, inert already, and its property keeps who they are.
     */
    async recordHandback(subject, { sha, branch, note, person }) {
      const markdown = `**Handed back**${person ? ` by ${person.name}` : ""} on \`${branch.replaceAll("`", "")}\` (${sha.slice(0, 9)}) for Scope Soup's review.${note ? `

${note}` : ""}`;
      const property = { v: 1, kind: HANDBACK_KIND, sha, branch, ...(note ? { note } : {}), ...(person ? { person: { id: person.id, name: person.name } } : {}) };
      checkSize(subject, "The hand-back", markdown, property);
      await postComment(subject, markdown, property);
      if (!(await deps.read(subject)).handbacks.some((each) => each.sha === sha && each.branch === branch)) throw new Error(`Jira took the hand-back of ${subject.id} but it does not show as one.`);
    },

    async comment(subject, markdown) {
      checkSize(subject, "The comment", markdown);
      await postComment(subject, markdown);
    },

    /**
     * The done transition first, then the comment (with the `merged` property): a `merged` property on an issue that is not done
     * then always means it was reopened after the merge. The re-read must show it done.
     */
    async closeWork(work, comment, merged) {
      const issue = await issueOf(work);
      if (stateOf(scope, issue.fields.status, issue.fields.resolution?.name) !== "done") await transitionTo(work, "done", settings.resolutions.done);
      const after = await issueOf(work);
      failIf(work, stateOf(scope, after.fields.status, after.fields.resolution?.name) === "done" ? [] : ["state not done (check host.transitions.done)"]);
      if (merged) {
        const { markdown, property } = splitMarked(mergedBody(comment, merged));
        await postComment(work, markdown, property);
      } else await postComment(work, comment);
    },

    /**
     * The needs-decision label first, then one comment per question, numbered on from the issue's earlier questions (never reused,
     * nor a deleted one's, which the log keeps). A question still open with the same text and rewrite is not posted again.
     */
    async askQuestions(subject, questions) {
      try {
        const read = await deps.read(subject);
        const self = (await deps.self()).toLowerCase();
        const open = new Set(read.thread.openQuestions.map((question) => question.id));
        const taken = new Set<string>();
        const already = questions.map((question) => {
          const found = [...read.data].find(([id, data]) => !taken.has(id) && open.has(id) && data.question === question.question.trim() && data.rewrite === (question.rewrite ? Number(question.rewrite) : undefined));
          if (found) taken.add(found[0]);
          return found?.[0];
        });
        let next = nextQuestionNumber(read.comments, self, read.thread.log?.asked ?? 0);
        const numbers = already.map((id) => (id ? questionNumber(read.comments.find((comment) => String(comment.id) === id)) ?? 0 : next++));
        const bodies = questions.map((question, index) => (already[index] ? null : splitMarked(questionBody(numbers[index]!, question))));
        for (const body of bodies) if (body) checkSize(subject, "A question", body.markdown, body.property);
        await addNeedsDecision(subject);
        const ids: string[] = [];
        let at = "";
        for (const [index, body] of bodies.entries()) {
          if (!body) {
            ids.push(already[index]!);
            const found = read.thread.openQuestions.find((question) => question.id === already[index]);
            if (found && found.at > at) at = found.at;
            continue;
          }
          const posted = await postComment(subject, body.markdown, body.property);
          ids.push(posted.id);
          const created = isoTime(posted.created);
          if (created > at) at = created;
        }
        return { ids, at, numbers };
      } catch (error) {
        throw later(error);
      }
    },

    async withdrawQuestions(subject, deleted) {
      const read = await deps.read(subject);
      const open = new Set(read.thread.openQuestions.map((question) => question.id));
      for (const [id, data] of read.data) {
        if (!open.has(id) || data.kind !== "question") continue;
        const { kind: _kind, ...marker } = data;
        const { markdown, property } = splitMarked(withdrawnBody(marker));
        await editComment(subject, id, markdown, property);
      }
      const self = (await deps.self()).toLowerCase();
      // In the issue's turn for log writes, from the log as it is then (#377).
      await inLogTurn(logKey(subject), async () => {
        const fresh = await deps.read(subject);
        const old = fresh.thread.log;
        const have = old?.deleted ?? [];
        const add = deleted.filter((each) => !have.some((one) => one.question === each.question && one.n === each.n));
        const asked = Math.max(nextQuestionNumber(fresh.comments, self, old?.asked ?? 0) - 1, ...deleted.map((each) => each.n ?? 0));
        if (add.length === 0 && asked === (old?.asked ?? 0)) return;
        await writeLog(subject, fresh, logLines(fresh), { asked, deleted: [...have, ...add.map((each) => ({ question: each.question, ...(each.n ? { n: each.n } : {}) }))] });
      });
    },

    answerQuestion: (subject, to, given) => answerQuestions(subject, [{ to, answer: given }]),
    answerQuestions: (subject, entries) => answerQuestions(subject, entries),

    /** The rewrite comment with the hash of the description as read now; the proposed text is kept in its property too. */
    async postRewrite(subject, rewrite) {
      try {
        const bodySha = descriptionSha((await issueOf(subject)).fields.description);
        const { markdown, property } = splitMarked(rewriteBody(rewrite.round, rewrite.text, bodySha, rewrite.labels));
        property.text = rewrite.text.trim();
        checkSize(subject, "The rewrite", markdown, property);
        await addNeedsDecision(subject);
        const same = (await deps.read(subject)).thread.rewrites.find((each) => !each.answered && each.round === rewrite.round && each.bodySha === bodySha && each.text === rewrite.text.trim() && changeText(each.labels) === changeText(rewrite.labels));
        if (same) return { id: same.id, at: same.at };
        const posted = await postComment(subject, markdown, property);
        return { id: posted.id, at: isoTime(posted.created) };
      } catch (error) {
        throw later(error);
      }
    },

    async checkRewrite(subject, id) {
      const rewrite = (await deps.read(subject)).thread.rewrites.find((each) => each.id === id);
      if (!rewrite) throw new Error(`The rewrite comment ${id} on ${subject.id} is gone (it may have been deleted).`);
      if (rewrite.answered) throw new AlreadyAnswered(`The rewrite of round ${rewrite.round} on ${subject.id} has an answer already.`);
      if (descriptionSha((await issueOf(subject)).fields.description) !== rewrite.bodySha) throw new BodyChanged(`The description of ${subject.id} changed on Jira since the rewrite of round ${rewrite.round} was written.`);
    },

    /** One line more in the log, the hidden issue property `scopesoup.log` (silent to watchers). */
    async logLine(subject, line) {
      return addLogLine(subject, line);
    },

    async settleQuestions(subject) {
      await settle(subject, await deps.read(subject));
    },

    async postAssumptions(subject, decisions) {
      const { markdown, property } = splitMarked(assumptionBody(decisions));
      checkSize(subject, "The decisions", markdown, property);
      const posted = await postComment(subject, markdown, property);
      return { id: posted.id };
    },

    /**
     * The verdicts of one Send, after one fresh look that each decision is still open (one that is not refuses them all before
     * anything is written): into the issue property `scopesoup.overturns`, then each decisions comment's visible text says them.
     */
    async settleAssumptions(subject, settles) {
      const read = await deps.read(subject);
      const lists = new Map<string, ReturnType<typeof readVerdicts>>();
      for (const { id, settled } of settles) {
        const found = read.thread.assumptions.find((each) => each.id === id);
        if (!found) throw new AlreadyAnswered(`There is no decision ${id} on ${subject.id} (its comment may have been deleted).`);
        if (found.settled) throw new AlreadyAnswered(`Decision ${id} on ${subject.id} is ${found.settled.verdict} already.`);
        const [commentId, n] = id.split("-");
        if (!read.data.has(commentId!)) throw new AlreadyAnswered(`The comment of decision ${id} on ${subject.id} is gone.`);
        const list = lists.get(commentId!) ?? readVerdicts(read.verdicts[commentId!]);
        if (list.some((each) => each.n === Number(n))) throw new AlreadyAnswered(`Decision ${id} on ${subject.id} is settled already.`);
        list.push({ n: Number(n), verdict: settled.verdict, at: settled.at, by: settled.by, ...(settled.answer ? { answer: settled.answer } : {}), ...(settled.item ? { item: settled.item.id } : {}), ...(settled.work ? { work: true as const } : {}) });
        lists.set(commentId!, list);
      }
      const verdicts: Record<string, unknown[]> = { ...read.verdicts };
      for (const [id, list] of lists) verdicts[id] = list.map((each) => ({ ...each }));
      await putIssueProperty(subject, OVERTURNS_PROPERTY, { v: 1, by: await deps.self(), verdicts });
      for (const [id, list] of lists) {
        const data = read.data.get(id)!;
        const decisions = (Array.isArray(data.decisions) ? data.decisions : []) as AssumptionEntry[];
        const { markdown } = splitMarked(assumptionBody(decisions, list));
        await client.put(`${path(subject)}/comment/${encodeURIComponent(id)}`, { body: toJiraText(deployment, markdown.replace(/Reworked in #/g, "Reworked in ")) });
      }
      const after = await deps.read(subject);
      for (const { id } of settles) if (!after.thread.assumptions.find((each) => each.id === id)?.settled) throw new Error(`Jira took the verdicts on the decisions of ${subject.id} but does not show them.`);
    },

    /**
     * The claim, in the issue property `scopesoup.claim`. Jira has no conditional write, so two machines may write the whole
     * property at nearly the same time and the later write stands. To decide the same way on both: an assignee (a person's hold) or
     * a live claim of another machine wins without a write; else this machine's entry (a new one with its time and a nonce, or its
     * live one renewed, keeping its time) is written, and after `claimSettleMs` the property is read again. The earliest live entry
     * there wins (by time, then nonce); it must be this write's own nonce, else this entry is taken out and the claim is not won.
     * A person's claim (`scopesoup item claim`) sets the assignee, waits as long and yields to a claim it then finds; this claim
     * looks at the assignee again after its own wait and yields to a person who appeared. Both may yield; neither runs over the other.
     */
    async claim(subject, { until }) {
      const machine = deps.machine!;
      const issue = await issueOf(subject);
      if (issue.fields.assignee) return { won: false, why: `held by ${issue.fields.assignee.displayName ?? issue.fields.assignee.accountId ?? issue.fields.assignee.name}` };
      const now = deps.now();
      const live = (claims: JiraClaim[]): JiraClaim[] => claims.filter((each) => !each.released && Date.parse(each.until) > deps.now()).sort(claimOrder);
      const before = live((await deps.read(subject)).claims);
      const first = before[0];
      if (first && first.machine !== machine) return { won: false, why: `held by scopesoup on ${first.machine}` };
      const nonce = deps.nonce?.() ?? randomUUID();
      const own = before.find((each) => each.machine === machine);
      const mine: JiraClaim = { machine, until, released: false, at: own?.at || new Date(now).toISOString(), nonce };
      await writeClaims(subject, [...before.filter((each) => each.machine !== machine), mine].sort(claimOrder));
      await deps.sleep(deps.claimSettleMs ?? 2000);
      const after = live((await deps.read(subject)).claims);
      const winner = after[0];
      const assignee = winner?.nonce === nonce ? (await issueOf(subject)).fields.assignee : null;
      if (winner?.nonce === nonce && !assignee) return { won: true };
      if (after.some((each) => each.nonce === nonce)) await writeClaims(subject, after.filter((each) => each.nonce !== nonce));
      if (assignee) return { won: false, why: `held by ${assignee.displayName ?? assignee.accountId ?? assignee.name}` };
      return { won: false, why: winner ? `scopesoup on ${winner.machine} claimed it first` : "the claim does not show on Jira" };
    },

    /** This machine's claim taken out of `scopesoup.claim` (with any that ran out); the property goes when none is left. */
    async releaseClaim(subject) {
      const machine = deps.machine!;
      const read = await deps.read(subject);
      const left = read.claims.filter((each) => each.machine !== machine && !each.released && Date.parse(each.until) > deps.now());
      if (left.length === read.claims.length) return;
      await writeClaims(subject, left);
    },
  };
  if (!deps.machine) {
    delete write.claim;
    delete write.releaseClaim;
  }
  if (!scope.filter) return write;
  // A write to an issue outside the filter is refused, whichever write it is: every Item given to a method is checked first.
  const isRef = (value: unknown): value is Ref => typeof value === "object" && value !== null && (value as Ref).kind === "work" && (value as Ref).host === scope.host && typeof (value as Ref).id === "string";
  const guarded: Record<string, unknown> = {};
  for (const [name, method] of Object.entries(write)) {
    if (typeof method !== "function" || name === "createWork") {
      guarded[name] = method;
      continue;
    }
    guarded[name] = async (...args: unknown[]): Promise<unknown> => {
      for (const ref of args.flatMap((arg) => (Array.isArray(arg) ? arg : [arg])).filter(isRef)) {
        if (!(await issueInFilter(client, scope, ref.id))) throw new Error(`${ref.id} is not an Item here: it is outside host.filter (${scope.filter}), so Scope Soup does not touch it.`);
      }
      return (method as (...given: unknown[]) => unknown).apply(write, args);
    };
  }
  return guarded as WritePort;
}

