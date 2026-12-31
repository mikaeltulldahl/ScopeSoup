// Scope Soup's own conventions on GitHub, a layer on top of the plain adapter (docs/github-mapping.md).
// Comment markers, the trust rule, and Qn:/An: replies. Nothing here writes to GitHub; the adapter posts the bodies built here.

import { branchAsked } from "../../model/branchQuestion.ts";
import { asLabelChange, changeText, isEmptyChange } from "../../model/labels.ts";
import type { Assumption, DecisionOption, HostRewrite, LabelChange, HostRecord, OpenQuestion, RecordedAnswer, Ref, WorkItem } from "../../model/types.ts";
import type { ProposedRestructuring } from "../../model/restructure.ts";
import { asProposedRestructuring, opWords, proposedOf } from "../../model/restructure.ts";
import { asOptions, optionText } from "../../model/types.ts";
import type { WorkPort } from "../../ports/host.ts";
import { WorkGone } from "../../ports/host.ts";
import type { ItemRecord, KeptAnswer, Records, RecordsView } from "../records.ts";
import { applyRecord, nameDuplicate, recordIn } from "../records.ts";
import type { Client } from "./client.ts";
import { GitHubError } from "./client.ts";
import type { Scope } from "./map.ts";
import { workRef } from "./map.ts";
import type { PushRights } from "./pushRights.ts";
import type { RewriteLooks } from "../rewriteLooks.ts";
import type { RestComment, RestTimelineEvent } from "./rest.ts";

export type MarkerKind = "question" | "answer" | "rewrite" | "merged" | "batch" | "assumption" | "moved";
const KINDS = new Set<string>(["question", "answer", "rewrite", "merged", "batch", "assumption", "moved"]);

export interface Marker {
  kind: MarkerKind;
  data: Record<string, unknown>;
}

const MARKER = /^<!-- scopesoup:([a-z]+) (\{.*\}) -->$/;

/** The hidden last line. `--` and `>` inside the JSON are escaped, so the HTML comment cannot end early. */
export function writeMarker(kind: MarkerKind, data: Record<string, unknown>): string {
  const json = JSON.stringify(Object.assign({ v: 1 }, data, { v: 1 }))
    .replace(/>/g, "\\u003e")
    .replace(/-(?=-)/g, "\\u002d");
  return `<!-- scopesoup:${kind} ${json} -->`;
}

/** A comment body: the visible markdown, a blank line, then the marker. */
export function withMarker(visible: string, kind: MarkerKind, data: Record<string, unknown>): string {
  return `${visible.trimEnd()}\n\n${writeMarker(kind, data)}`;
}

/** The marker on the comment's last line, or null when there is none that parses. Says nothing about trust. */
export function readMarker(body: string | null | undefined): Marker | null {
  const lines = (body ?? "").trimEnd().split(/\r?\n/);
  const match = MARKER.exec((lines[lines.length - 1] ?? "").trim());
  if (!match?.[1] || !match[2] || !KINDS.has(match[1])) return null;
  try {
    const data = JSON.parse(match[2]) as unknown;
    if (typeof data !== "object" || data === null || Array.isArray(data) || (data as { v?: unknown }).v !== 1) return null;
    return { kind: match[1] as MarkerKind, data: data as Record<string, unknown> };
  } catch {
    return null;
  }
}

/** A reply whose first line starts `A1:` (question 1) or `A:` (the newest open question), or null. */
export function readReply(body: string | null | undefined): { n?: number; answer: string } | null {
  return readReplies(body)[0] ?? null;
}

/**
 * Every answer in a reply whose first line starts `A1:` or `A:`. A later line that starts `A2:` (a number) begins the next
 * answer, so one comment can answer several questions; without such a line the whole text after the first colon is one answer.
 */
export function readReplies(body: string | null | undefined): { n?: number; answer: string }[] {
  const text = (body ?? "").trimStart();
  if (!/^A\d*:/.test(text)) return [];
  const parts: { n?: number; lines: string[] }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = parts.length === 0 ? /^A(\d*):(.*)$/.exec(line) : /^A(\d+):(.*)$/.exec(line);
    if (match) parts.push({ ...(match[1] ? { n: Number(match[1]) } : {}), lines: [match[2] ?? ""] });
    else parts[parts.length - 1]!.lines.push(line);
  }
  return parts.flatMap(({ n, lines }) => {
    const answer = lines.join("\n").trim();
    return answer ? [{ ...(n !== undefined ? { n } : {}), answer }] : [];
  });
}

/**
 * Who besides the token's own login may answer (an answer marker or a reply); `review` when the answer is to a person's review of the
 * approved change. On GitHub: people with push rights (`pushRights`), the same for every answer. On Jira: its own rule, never a review.
 */
export type MayAnswer = (comment: RestComment, review?: boolean) => boolean;

/** The associations Jira's reader gives a person who may answer there (`mayAnswerAs`), and only numbering reads them on GitHub. */
export const ANSWERING_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** By the comment's association: Jira's reader sets it from its own rule. GitHub's own associations do not say who may push. */
export const byAssociation: MayAnswer = (comment) => ANSWERING_ASSOCIATIONS.has(comment.author_association ?? "");

/**
 * The trust rule: any marker counts from the token's own login (`self`, lower case); an answer marker
 * or a reply also from whom `mayAnswer` names. Everything else is a plain comment.
 */
export function trusted(comment: RestComment, self: string | null, as: "marker" | "answer", mayAnswer: MayAnswer): boolean {
  const login = comment.user?.login?.toLowerCase();
  if (!login) return false;
  if (self !== null && login === self) return true;
  return as === "answer" && mayAnswer(comment);
}

/** Worth keeping between polls: a comment that may carry a marker or be a reply. */
export const mayMatter = (body: string | null | undefined): boolean => readMarker(body) !== null || readReply(body) !== null;

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export interface Thread {
  openQuestions: OpenQuestion[];
  answers: RecordedAnswer[];
  /** The triage rewrites, oldest first: round, the hash of the body each read, and whether it has its answer. */
  rewrites: ThreadRewrite[];
  /** The newest rewrite, while it waits: no answer, and no other Scope Soup question came after it. */
  waiting: ThreadRewrite | null;
  /** The newest `merged` marker (the closing comment), with the comment's time; null when there is none. */
  merged: Merged | null;
  /** The decisions implementors took themselves, from Scope Soup's `assumption` comments, oldest first; their verdicts are in the item's record. */
  assumptions: Assumption[];
}

/** What a `merged` marker says, and when its comment was written. */
export interface Merged {
  sha: string;
  target: string;
  batch?: number;
  at: string;
}

/** One rewrite comment; `questions` are the question comments naming it, each with its answer once it has one. */
export interface ThreadRewrite {
  id: string;
  round: number;
  bodySha: string;
  answered: boolean;
  at: string;
  text: string;
  /** Each question, its answer, and the answers that keep the rewrite as written (its marker's `keeps`). */
  questions: { question: OpenQuestion; answer?: string; keeps: string[] }[];
  /** The label changes the marker proposes. */
  labels?: LabelChange;
}

/** One issue's questions and answers from its comments. Pure. */
export function readThread(subject: Ref, comments: RestComment[], self: string | null, mayAnswer: MayAnswer): Thread {
  const questions: { id: number; n?: number; question: OpenQuestion; optionTexts: string[]; answered: boolean; rewrite?: number; keeps?: string[]; answer?: string }[] = [];
  const answers: RecordedAnswer[] = [];
  const rewrites: ThreadRewrite[] = [];
  let merged: Merged | null = null;
  const assumptions: Assumption[] = [];
  const answer = (comment: RestComment, text: string, target: (typeof questions)[number] | undefined, extra: { textHash?: string; options?: string[]; by?: string; question?: string; at?: string; proposal?: string } = {}): void => {
    if (target) {
      target.answered = true;
      target.answer = text;
    }
    const record: RecordedAnswer = { subject, answer: text, by: extra.by || comment.user?.login || "ghost", at: extra.at || comment.created_at };
    if (target) {
      record.to = String(target.id);
      record.question = target.question.question;
      record.askedAt = target.question.at;
      if (target.question.review) record.review = true;
    } else if (extra.question) record.question = extra.question;
    const options = extra.options ?? target?.optionTexts ?? [];
    if (options.length > 0) record.options = options;
    if (extra.textHash) record.textHash = extra.textHash;
    if (extra.proposal === "accepted" || extra.proposal === "edited" || extra.proposal === "rejected") record.proposal = extra.proposal;
    answers.push(record);
  };

  // A person's review counts from whom `mayAnswer` names for a review (#482), or from the token's own login (the board's answer).
  const reviewBy = (comment: RestComment, target: (typeof questions)[number]): boolean =>
    !target.question.review || (self !== null && comment.user?.login?.toLowerCase() === self) || mayAnswer(comment, true);

  for (const comment of [...comments].sort((a, b) => a.id - b.id)) {
    const marker = readMarker(comment.body);
    const markerCounts = marker !== null && trusted(comment, self, marker.kind === "answer" ? "answer" : "marker", mayAnswer);
    if (marker && markerCounts) {
      const data = marker.data;
      if (marker.kind === "question") {
        const text = str(data.question);
        // A withdrawn question is no question any more; its number stays used.
        if (!text || data.withdrawn === true) continue;
        const machine = str(data.machine);
        // A marker from the token's login: Scope Soup wrote it.
        const question: OpenQuestion = { id: String(comment.id), at: comment.created_at, by: { who: "scopesoup", agent: true, ...(machine ? { machine } : {}) }, question: text, options: asOptions(data.options) };
        const recommendation = str(data.recommendation);
        if (recommendation) question.recommendation = recommendation;
        const context = str(data.context);
        if (context) question.context = context;
        if (data.multiSelect === true) question.multiSelect = true;
        if (data.parked === "needs-review") question.review = true;
        const proposal = asProposedRestructuring(data.proposal);
        if (proposal) question.proposal = proposal;
        const n = typeof data.n === "number" && Number.isInteger(data.n) && data.n > 0 ? data.n : undefined;
        const rewrite = typeof data.rewrite === "number" ? data.rewrite : undefined;
        questions.push({ id: comment.id, ...(n ? { n } : {}), question, optionTexts: question.options.map(optionText), answered: false, ...(rewrite !== undefined ? { rewrite, keeps: strs(data.keeps) } : {}) });
      } else if (marker.kind === "answer") {
        // One comment may carry several answers (`answers`, one per question, sharing `by` and `textHash`).
        const entries = Array.isArray(data.answers)
          ? data.answers.filter((each): each is Record<string, unknown> => typeof each === "object" && each !== null && !Array.isArray(each)).map((each): Record<string, unknown> => ({ by: data.by, textHash: data.textHash, ...each }))
          : [data as Record<string, unknown>];
        for (const entry of entries) {
          const text = str(entry.answer);
          if (!text) continue;
          // An answer moved from Scope Soup's store keeps the time it was given there. Nothing writes `"migrated":true` any more
          // (the one-time move was done by hand), but answer comments on GitHub carry it, so it is still read.
          const migratedAt = entry.migrated === true && !Number.isNaN(Date.parse(str(entry.at))) ? str(entry.at) : "";
          const extra = {
            textHash: str(entry.textHash),
            by: str(entry.by),
            proposal: str(entry.proposal),
            ...(migratedAt ? { at: migratedAt } : {}),
            ...(Array.isArray(entry.options) ? { options: entry.options.filter((each): each is string => typeof each === "string") } : {}),
          };
          if (entry.to === null) {
            // Migrated, or an escalation's answer: no question comment to point at.
            answer(comment, text, undefined, { ...extra, question: str(entry.question) });
            continue;
          }
          const found = questions.find((each) => each.id === entry.to && !each.answered);
          const target = found && reviewBy(comment, found) ? found : undefined;
          if (found && !target) continue;
          if (target) answer(comment, text, target, extra);
          // A person's decision on a triage rewrite.
          const rewrite = target ? undefined : rewrites.find((each) => Number(each.id) === entry.to && !each.answered);
          if (rewrite) {
            rewrite.answered = true;
            answer(comment, text, undefined, { ...extra, question: `Triage rewrite, round ${rewrite.round}` });
            answers[answers.length - 1]!.to = rewrite.id;
          }
        }
      } else if (marker.kind === "rewrite") {
        const round = typeof data.round === "number" && Number.isInteger(data.round) && data.round > 0 ? data.round : 0;
        const labels = asLabelChange(data.labels);
        if (round > 0) rewrites.push({ id: String(comment.id), round, bodySha: str(data.bodySha), answered: false, at: comment.created_at, text: rewriteText(comment.body), questions: [], ...(labels ? { labels } : {}) });
      } else if (marker.kind === "merged") {
        const sha = str(data.sha);
        const batch = typeof data.batch === "number" && Number.isInteger(data.batch) ? data.batch : undefined;
        if (sha) merged = { sha, target: str(data.target), ...(batch !== undefined ? { batch } : {}), at: comment.created_at };
      } else if (marker.kind === "assumption" && self !== null && comment.user?.login?.toLowerCase() === self) {
        // Only the token's own login records decisions.
        assumptions.push(...readAssumptions(comment.id, comment.created_at, data));
      }
      continue;
    }
    const replies = readReplies(comment.body);
    if (replies.length === 0 || !trusted(comment, self, "answer", mayAnswer)) continue;
    // One reply may answer several questions, `A1:` and `A2:` on lines of their own.
    for (const reply of replies) {
      const open = questions.filter((each) => !each.answered);
      const target = reply.n === undefined ? open[open.length - 1] : open.find((each) => each.n === reply.n);
      // A reply naming an answered or unknown number stays a plain comment, as does one to a person's review from someone who may not
      // give it.
      if (target && reviewBy(comment, target)) answer(comment, reply.answer, target);
    }
  }
  for (const each of questions) {
    const rewrite = each.rewrite !== undefined ? rewrites.find((one) => Number(one.id) === each.rewrite) : undefined;
    if (rewrite) rewrite.questions.push({ question: each.question, keeps: each.keeps ?? [], ...(each.answer !== undefined ? { answer: each.answer } : {}) });
  }
  const newest = rewrites[rewrites.length - 1];
  const later = !!newest && questions.some((each) => each.id > Number(newest.id) && each.rewrite !== Number(newest.id));
  const waiting = newest && !newest.answered && !later ? newest : null;
  return { openQuestions: questions.filter((each) => !each.answered).map((each) => each.question), answers, rewrites, waiting, merged, assumptions };
}

/**
 * The thread with the answers Scope Soup's record keeps (`keepAnswers`, #472) for the questions and rewrites whose answer comment is
 * gone: the work went on from them, so the question is not open again and the rewrite does not wait again, nor when the question comment
 * is gone too. An answer comment that stands is the answer. Pure.
 */
export function keepAnswered(subject: Ref, thread: Thread, kept: ReadonlyMap<string, KeptAnswer>): Thread {
  if (kept.size === 0) return thread;
  const answers = [...thread.answers];
  const keep = (to: string): boolean => {
    const one = kept.get(to);
    if (!one || answers.some((answer) => answer.to === to)) return false;
    // In its place by time, as its comment stood among the others: a fresh read and a store that read it before agree on the order.
    const later = answers.findIndex((answer) => Date.parse(answer.at) > Date.parse(one.at));
    answers.splice(later < 0 ? answers.length : later, 0, { subject, to, ...one });
    return true;
  };
  const openQuestions = thread.openQuestions.filter((question) => question.id === undefined || !keep(question.id));
  const rewrites = thread.rewrites.map((rewrite): ThreadRewrite => ({
    ...rewrite,
    answered: rewrite.answered || keep(rewrite.id),
    questions: rewrite.questions.map((each) => {
      const given = each.answer === undefined && each.question.id !== undefined ? answers.find((answer) => answer.to === each.question.id)?.answer : undefined;
      return given === undefined ? each : { ...each, answer: given };
    }),
  }));
  // The record keeps an answer once the work went on from it. One newer than the rewrite whose question comment is gone was to a question of
  // that rewrite, or a later one: the rewrite is left behind, and does not wait again for want of a question (#543).
  const there = new Set([...thread.openQuestions.map((question) => question.id), ...answers.map((answer) => answer.to), ...rewrites.map((rewrite) => rewrite.id)]);
  const leftBehind = (rewrite: ThreadRewrite): boolean => [...kept.keys()].some((to) => !there.has(to) && Number(to) > Number(rewrite.id));
  const waiting = thread.waiting ? rewrites.find((rewrite) => rewrite.id === thread.waiting!.id && !rewrite.answered && !leftBehind(rewrite)) ?? null : null;
  return { ...thread, openQuestions, answers, rewrites, waiting };
}

// --- the decisions an implementor took itself ---

/** One decision as an `assumption` marker keeps it. */
export interface AssumptionEntry {
  question: string;
  chosen: string;
  others: string[];
  why: string;
}

const strs = (value: unknown): string[] => (Array.isArray(value) ? value.map(str).filter(Boolean) : []);

/** The decisions an `assumption` marker records. Ids are `<comment id>-<n>`. */
function readAssumptions(id: number, at: string, data: Record<string, unknown>): Assumption[] {
  const out: Assumption[] = [];
  const entries = Array.isArray(data.decisions) ? data.decisions : [];
  entries.forEach((entry, n) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return;
    const fields = entry as Record<string, unknown>;
    const question = str(fields.question);
    const chosen = str(fields.chosen);
    if (!question || !chosen) return;
    out.push({ id: `${id}-${n}`, at, question, chosen, others: strs(fields.others), why: str(fields.why) });
  });
  return out;
}

/**
 * Scope Soup's comment with the decisions an implementor took itself, in words, then the `assumption` marker with them. The texts are
 * inert already.
 */
export function assumptionBody(decisions: readonly AssumptionEntry[]): string {
  const line = (each: AssumptionEntry, n: number): string =>
    `${n + 1}. **${each.question}** Chose: ${each.chosen}.${each.others.length > 0 ? ` Other options: ${each.others.join("; ")}.` : ""}${each.why ? ` Why: ${each.why}` : ""}`;
  const visible = [
    "**The implementor decided these itself**, as cheap to change later; the work went on. Accept or overturn each on Scope Soup's board.",
    decisions.map(line).join("\n"),
  ].join("\n\n");
  return withMarker(visible, "assumption", { decisions: decisions.map((each) => ({ question: each.question, chosen: each.chosen, others: each.others, why: each.why })) });
}

/** The proposed description inside a rewrite comment's `<details>`, or the visible part as it is. */
export function rewriteText(body: string | null | undefined): string {
  const lines = (body ?? "").trimEnd().split(/\r?\n/);
  const visible = lines.slice(0, -1).join("\n").trim();
  const match = /^<details><summary>[^\n]*<\/summary>\n\n([\s\S]*)\n\n<\/details>(?:\n\nLabels: [^\n]*)?$/.exec(visible);
  return (match?.[1] ?? visible).trim();
}

/**
 * The Item waits for an answer, so `scopesoup:needs-decision` is on: a Scope Soup question is open, or a triage rewrite waits for
 * Accept, Edit or Reject (with no question too, or only labels proposed). A rewrite still waits once each of
 * its questions is answered with one of the answers its marker says keep the rewrite (`keeps`, written by the orchestrator when it
 * asked); any other answer starts a new round, so it no longer waits.
 */
export function waitsForAnswer(thread: Thread): boolean {
  const rewrite = thread.waiting;
  return thread.openQuestions.length > 0 || (!!rewrite && rewrite.questions.every((each) => each.answer === undefined || each.keeps.some((label) => picksLabel(each.answer!, label))));
}

/** The answer names the option `label`: the label, or `label: ...` (as `picks` in the orchestrator). */
function picksLabel(answer: string, label: string): boolean {
  const given = answer.trim().toLowerCase();
  const wanted = label.trim().toLowerCase();
  return wanted !== "" && (given === wanted || given.startsWith(`${wanted}:`));
}

const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined);

/** The item's record for `recover.ts`. `bodyKnown` says whether the issue's body is the one whose sha256 a rewrite names. */
export function hostRecordOf(thread: Thread, kept: ItemRecord, bodyKnown: (sha: string) => boolean): HostRecord {
  const record: HostRecord = {
    log: kept.log, rewriteRounds: Math.max(0, ...thread.rewrites.map((rewrite) => rewrite.round)),
    rewriteQuestions: thread.rewrites.flatMap((rewrite) => rewrite.questions.flatMap((each) => (each.question.id ? [each.question.id] : []))),
  };
  if (kept.deleted.length > 0) record.deletedQuestions = kept.deleted.map((each) => each.question);
  const waiting = thread.waiting;
  if (waiting) {
    const rewrite: HostRewrite = { id: waiting.id, round: waiting.round, at: waiting.at, text: waiting.text, bodyKnown: bodyKnown(waiting.bodySha), questions: waiting.questions.map((each) => each.question), ...(waiting.labels ? { labels: waiting.labels } : {}) };
    record.rewrite = rewrite;
  }
  return record;
}

/**
 * The number the next question on the issue gets: one more than any its trusted question or answer markers name, so none is reused.
 * And more than `used` (the record's highest, which counts deleted questions). A number counts here from more people than may answer
 * (by association): a number too high only skips one.
 */
export function nextQuestionNumber(comments: RestComment[], self: string | null, used = 0): number {
  let highest = used;
  for (const comment of comments) {
    const marker = readMarker(comment.body);
    if (!marker || (marker.kind !== "question" && marker.kind !== "answer") || !trusted(comment, self, marker.kind === "answer" ? "answer" : "marker", byAssociation)) continue;
    const n = marker.data.n;
    if (typeof n === "number" && Number.isInteger(n) && n > highest) highest = n;
  }
  return highest + 1;
}

/** The number in a question comment's marker, if it has one. */
export function questionNumber(comment: RestComment | undefined): number | undefined {
  const n = readMarker(comment?.body)?.data.n;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : undefined;
}

/** What a question comment says: `**Qn: question**`, the context, the options, how to answer; then its marker. The text is inert already. */
export function questionBody(n: number, ask: { question: string; options: DecisionOption[]; recommendation?: string; context?: string; multiSelect?: true; parked: string; step: string; rewrite?: string; keeps?: string[]; proposal?: ProposedRestructuring }): string {
  const option = (each: DecisionOption): string => {
    const label = typeof each === "string" ? each : each.label;
    const description = typeof each === "string" ? "" : each.description;
    const recommended = ask.recommendation && label.trim().toLowerCase() === ask.recommendation.trim().toLowerCase() ? " (recommended)" : "";
    return `- **${label}**${recommended}${description ? `: ${description}` : ""}`;
  };
  const visible = [
    `**Q${n}: ${ask.question.trim()}**`,
    ...(ask.context?.trim() ? [ask.context.trim()] : []),
    ...(ask.options.length > 0 ? [`${ask.multiSelect ? "Pick one or more.\n\n" : ""}${ask.options.map(option).join("\n")}`] : []),
    // A proposed restructuring lists its operations, with the texts of new Items; it is decided on Scope Soup's board, which shows the edits as diffs.
    ...(ask.proposal ? [ask.proposal.ops.map((op, index) => `${index + 1}. ${opWords(ask.proposal!.ops, op)}${op.op === "create" && op.description ? `: ${op.description}` : ""}`).join("\n")] : []),
    ask.proposal ? "Accept, edit or reject the restructuring on Scope Soup's board." : `Answer on Scope Soup's board, or reply here with \`A${n}: <your answer>\`.`,
  ].join("\n\n");
  return withMarker(visible, "question", {
    n, question: ask.question.trim(), options: ask.options,
    ...(ask.recommendation ? { recommendation: ask.recommendation } : {}), ...(ask.context?.trim() ? { context: ask.context.trim() } : {}), ...(ask.multiSelect ? { multiSelect: true } : {}),
    parked: ask.parked, step: ask.step,
    ...(ask.rewrite ? { rewrite: Number(ask.rewrite), keeps: ask.keeps ?? [] } : {}),
    ...(ask.proposal ? { proposal: proposedOf(ask.proposal) } : {}),
  });
}

/** A question comment withdrawn by Scope Soup: one line saying so, then its marker with `withdrawn`, which keeps its number used. */
export function withdrawnBody(data: Record<string, unknown>): string {
  const n = positive(data.n);
  return withMarker(`${n ? `~~Q${n}~~ ` : ""}Withdrawn: Scope Soup asks again.`, "question", { ...data, withdrawn: true });
}

/**
 * What a rewrite comment says: the rewrite inside `<details>`, then its marker with the round and the hash of the body it read.
 * The text is inert already. Proposed label changes are a line under it (`Labels: +bug, −question`) and `labels` in the marker.
 */
export function rewriteBody(round: number, rewrite: string, bodySha: string, labels?: LabelChange): string {
  const change = labels && !isEmptyChange(labels) ? labels : undefined;
  const visible = `<details><summary>Triage, round ${round}: proposed description</summary>\n\n${rewrite.trim()}\n\n</details>${change ? `\n\nLabels: ${changeText(change)}` : ""}`;
  return withMarker(visible, "rewrite", { round, bodySha, ...(change ? { labels: { add: change.add, remove: change.remove } } : {}) });
}

/** The closing comment of a merged Item: the text, then the `merged` marker. The text is inert already. */
export function mergedBody(text: string, merged: { sha: string; target: string; batch?: number }): string {
  return withMarker(text, "merged", { sha: merged.sha, target: merged.target, ...(merged.batch !== undefined ? { batch: merged.batch } : {}) });
}

/**
 * The description of a batch's pull request (`mergeQueue.ci: "github"`): what it is in words, made only of Scope Soup's own data
 * (numbers, commit ids, item numbers without a closing keyword, so nothing is linked or closed by it), then the `batch` marker.
 */
export function batchBody(batch: { batch: number; sha: string; base: string; target: string; members: Ref[] }): string {
  const items = batch.members.map((member) => (/^\d+$/.test(member.id) ? `#${member.id}` : member.id.replace(/[^\w.-]/g, "")));
  const visible = [
    `Batch ${batch.batch} of Scope Soup's mergeQueue: ${items.join(", ") || "no items"}, built on ${batch.target} at ${batch.base.slice(0, 7)}.`,
    "",
    `Scope Soup waits for every check on ${batch.sha.slice(0, 7)} and, when all are green, pushes that same commit to ${batch.target} (fast-forward), which shows this pull request as merged. Please do not push to this branch or merge it by hand.`,
  ].join("\n");
  return withMarker(visible, "batch", { batch: batch.batch, sha: batch.sha, base: batch.base, members: batch.members.map((member) => member.id) });
}

/**
 * What an answer comment says: `**An:** answer` (or the question asked, for an answer to no question comment); then its marker.
 * (`"migrated":true` with the time an answer was given is only read, by `readThread`: nothing writes it any more.)
 */
export function answerBody(to: number | null, n: number | undefined, given: { answer: string; by: string; question?: string; options?: string[]; textHash?: string; proposal?: string }): string {
  return withMarker(answerVisible(to, n, given), "answer", answerFields(to, n, given));
}

type GivenAnswer = { answer: string; question?: string; options?: string[]; textHash?: string; proposal?: string };

const answerVisible = (to: number | null, n: number | undefined, given: GivenAnswer): string =>
  to === null && given.question ? `Asked: ${given.question.trim()}\n\n**Answer:** ${given.answer.trim()}` : `**${n ? `A${n}` : "Answer"}:** ${given.answer.trim()}`;

const answerFields = (to: number | null, n: number | undefined, given: GivenAnswer & { by?: string }): Record<string, unknown> => ({
  to, ...(n ? { n } : {}), answer: given.answer.trim(), ...(given.by !== undefined ? { by: given.by } : {}),
  ...(given.textHash ? { textHash: given.textHash } : {}), ...(given.options && given.options.length > 0 ? { options: given.options } : {}),
  ...(to === null && given.question ? { question: given.question.trim() } : {}),
  ...(given.proposal ? { proposal: given.proposal } : {}),
});

/**
 * Several answers sent together in one comment: `**A1:** …`, `**A2:** …` (each as `answerBody` shows it), then one marker
 * with `answers`, one entry per answer, and the writer once. One entry is written as `answerBody`.
 */
export function answersBody(entries: readonly { to: number | null; n?: number; given: GivenAnswer }[], by: string): string {
  if (entries.length === 1) return answerBody(entries[0]!.to, entries[0]!.n, { ...entries[0]!.given, by });
  const visible = entries.map((each) => answerVisible(each.to, each.n, each.given)).join("\n\n");
  return withMarker(visible, "answer", { answers: entries.map((each) => answerFields(each.to, each.n, each.given)), by });
}

/**
 * The rewrite is the description it was made from: it came with questions, and none is there (the machine that posts them was cut off).
 * Nothing waits for a person then: else the Item shows an empty rewrite, and never starts again when that machine stays away (#637).
 */
function proposesNothing(rewrite: ThreadRewrite, body: string, bodyKnown: (sha: string) => boolean): boolean {
  // The comment has zero-width spaces that keep a closing keyword or a mention from acting.
  const squash = (text: string): string => text.replaceAll("\u200b", "").replace(/\s+/g, " ").trim();
  return rewrite.questions.length === 0 && !rewrite.labels && bodyKnown(rewrite.bodySha) && squash(rewrite.text) === squash(body);
}

/**
 * Sets the item's questions, answers, decisions and `needsDecision` (`waitsForAnswer`) from its thread with the answers its record keeps
 * (`keepAnswered`), and what Scope Soup's record of it says (`applyRecord`); `open` says whether the host shows it as open. `bodyKnown` says whether the issue's body has the sha256 a rewrite names.
 */
export function applyThread(item: WorkItem, read: Thread, record: ItemRecord, open: boolean, now: number, bodyKnown: (sha: string) => boolean = () => false): WorkItem {
  const kept = keepAnswered(item.ref, read, record.answered);
  const unasked = kept.waiting !== null && proposesNothing(kept.waiting, item.body ?? "", bodyKnown);
  const thread = unasked ? { ...kept, waiting: null } : kept;
  // The question whether to delete a closed Item's branch (#342) asks only while the Item is closed, and only for its latest close: it
  // asks nothing on the issue opened again, nor after a later close (the issue keeps the comment, and the label, until it is answered).
  const closed = item.state === "done" || item.state === "abandoned";
  const asks = thread.openQuestions.filter((question) => branchAsked(question.question) === null || (closed && (item.closedAt === undefined || Date.parse(question.at) >= Date.parse(item.closedAt))));
  if (asks.length > 0) item.openQuestions = asks;
  // The label's rule: an open question, or a triage rewrite waiting for Accept, Edit or Reject.
  if (waitsForAnswer({ ...thread, openQuestions: asks })) item.needsDecision = true;
  if (thread.answers.length > 0) item.answers = thread.answers;
  if (record.log.length > 0 || record.deleted.length > 0 || thread.rewrites.length > 0) item.hostRecord = hostRecordOf(kept, record, bodyKnown);
  if (unasked && item.hostRecord?.rewrite) item.hostRecord.rewrite.unasked = true;
  if (thread.merged) item.merged = { ...thread.merged };
  if (thread.assumptions.length > 0) item.assumptions = thread.assumptions;
  return applyRecord(item, record, open, now);
}

const issueNumberOf = (url: string | undefined): string | null => /\/issues\/(\d+)$/.exec(url ?? "")?.[1] ?? null;

export interface ConventionsDeps {
  client: Client;
  scope: Scope;
  /** The token's own login; null when the token cannot say it. Throws when that can change by itself. */
  ownLogin(): Promise<string | null>;
  /** Milliseconds since the epoch. */
  now(): number;
  /** The sha256 of the issue's body as last read, if known (a rewrite's `original` is that body when the hashes match). */
  bodySha?(id: string): string | undefined;
  /** Scope Soup's records of the issues; absent on a board with no project configuration. */
  records?: Records;
  /** Who besides the token may answer: people with push rights to the repository (#482). */
  pushRights: PushRights;
  /** The issues with a waiting rewrite, which the polls look at in turn. */
  looks: RewriteLooks;
}

/**
 * The work port with comments read in: one conditional `GET /issues/comments?since=` per poll for the
 * whole repository. The comments that may matter are kept in memory per issue; a full listing (the
 * first poll, or a full sync) rebuilds them, which also drops deleted ones.
 */
export function withConventions(work: WorkPort, deps: ConventionsDeps): WorkPort {
  const { client, scope } = deps;
  const r = client.repoPath;
  let kept: Map<string, Map<number, RestComment>> | null = null;
  let cursor = "";
  let self: string | null | undefined;

  /** Asked before anything is read: a read that fails later would not list the same issues again. */
  async function selfLogin(): Promise<string | null> {
    if (self === undefined) self = (await deps.ownLogin())?.toLowerCase() ?? null;
    return self;
  }

  /** Lists changed comments and returns the issues whose kept comments changed. */
  async function pollComments(since: string | undefined): Promise<Set<string>> {
    const full = since === undefined;
    const fresh = full || kept === null;
    const query = fresh ? "sort=updated&direction=asc&per_page=100" : `since=${encodeURIComponent(cursor)}&sort=updated&direction=asc&per_page=100`;
    const got = await client.list<RestComment>(r(`/issues/comments?${query}`));
    const changed = new Set<string>();
    if (!fresh && got.unchanged) return changed;
    const before = kept;
    if (fresh) kept = new Map();
    const store = kept ?? new Map<string, Map<number, RestComment>>();
    let newest = fresh ? "" : cursor;
    for (const comment of got.data) {
      const updated = comment.updated_at ?? comment.created_at;
      if (updated > newest) newest = updated;
      const number = issueNumberOf(comment.issue_url);
      if (!number) continue;
      const comments = store.get(number) ?? new Map<number, RestComment>();
      const old = (fresh ? before?.get(number) : comments)?.get(comment.id);
      comments.delete(comment.id);
      const matters = mayMatter(comment.body);
      if (matters) comments.set(comment.id, comment);
      if (comments.size > 0) store.set(number, comments);
      else store.delete(number);
      // `since` is inclusive: the newest comment comes again with the next change and is no change itself.
      const same = old !== undefined && matters && old.body === comment.body && (old.updated_at ?? old.created_at) === updated;
      // After a restart (no comments kept) with a cursor, what changed since the cursor counts as changed.
      const counts = fresh ? since !== undefined && updated >= since : true;
      if ((matters || old !== undefined) && !same && counts) changed.add(number);
    }
    kept = store;
    cursor = newest || new Date(deps.now() - 60_000).toISOString();
    return changed;
  }

  /** Issues with an open question. Their comments are listed again each poll, so a deleted one is seen (a free 304 when none changed). */
  const parkedIssues = new Set<string>();
  const { looks } = deps;
  /** Issues whose last read could not tell whether a reply's author may answer (`pushRights`), and when they may be read again for it. */
  const unsure = new Map<string, number>();

  /**
   * The time of the issue's last `reopened` event, if it is newer than its `merged` marker. Read only for an open issue with
   * such a marker, and conditionally: a free 304 while the timeline is unchanged.
   */
  async function reopenedSince(id: string, mergedAt: string): Promise<string | undefined> {
    const events = (await client.list<RestTimelineEvent>(r(`/issues/${id}/timeline?per_page=100`))).data;
    const last = events.filter((each) => each.event === "reopened" && each.created_at).map((each) => each.created_at!).sort().pop();
    return last !== undefined && last > mergedAt ? last : undefined;
  }

  const recordsHere = async (): Promise<RecordsView | null> => (await deps.records?.read("none")) ?? null;

  const fill = async (item: WorkItem, comments: Iterable<RestComment> | undefined, records: RecordsView | null): Promise<WorkItem> => {
    const list = [...(comments ?? [])];
    const self = await selfLogin();
    const rule = await deps.pushRights.mayAnswer(list, self);
    const thread = readThread(item.ref, list, self, rule.may);
    const record = recordIn(records, item.ref);
    const filled = applyThread(item, thread, record, item.hostState === "open", deps.now(), (sha) => !!sha && deps.bodySha?.(item.ref.id) === sha);
    // GitHub does not say which issue a duplicate duplicates; the record does.
    if (filled.hostState === "closed:duplicate") nameDuplicate(filled, record);
    if (filled.merged && filled.hostState === "open") {
      const reopened = await reopenedSince(item.ref.id, filled.merged.at);
      if (reopened) filled.merged.reopened = reopened;
    }
    const open = (filled.openQuestions?.length ?? 0) > 0;
    if (open) parkedIssues.add(item.ref.id);
    else parkedIssues.delete(item.ref.id);
    looks.setWaiting(item.ref.id, !open && filled.hostState === "open" && filled.hostRecord?.rewrite !== undefined);
    // A reader's push rights that could not be read: the issue is read again once they may be asked again, though its comments did not
    // change; after a refusal only while a question or a rewrite waits there (a rewrite with no open question is decided by an answer
    // comment too), so a lasting one does not keep every issue it met.
    if (rule.failed && (rule.failed.passing || open || filled.hostRecord?.rewrite)) unsure.set(item.ref.id, rule.failed.again);
    else unsure.delete(item.ref.id);
    return filled;
  };

  const commentsOf = async (id: string): Promise<{ unchanged: boolean; comments: Map<number, RestComment> }> => {
    const got = await client.list<RestComment>(r(`/issues/${id}/comments?per_page=100`), { noRedirect: true });
    const comments = new Map<number, RestComment>();
    for (const comment of got.data) if (mayMatter(comment.body)) comments.set(comment.id, comment);
    return { unchanged: got.unchanged, comments };
  };

  const sameComments = (a: Map<number, RestComment> | undefined, b: Map<number, RestComment>): boolean =>
    (a?.size ?? 0) === b.size && [...b].every(([id, comment]) => a?.get(id)?.body === comment.body);

  /**
   * Reads again the comments of the issues with an open question (`parkedIssues`), and of those whose turn it is (`rewriteLooks.ts`). It
   * updates `kept` and adds the issues whose comments changed to `changed`. An issue whose comments cannot be listed any more (moved: 301,
   * deleted: 410, or 404) goes into `gone`, and is parked no more.
   */
  async function relistParked(changed: Set<string>, gone: Set<string>): Promise<void> {
    for (const id of new Set([...parkedIssues, ...looks.next()])) {
      if (!kept) continue;
      let got: Awaited<ReturnType<typeof commentsOf>>;
      try {
        got = await commentsOf(id);
      } catch (error) {
        if (!(error instanceof GitHubError && [301, 404, 410].includes(error.status))) throw error;
        parkedIssues.delete(id);
        looks.setWaiting(id, false);
        looks.looked(id);
        kept.delete(id);
        gone.add(id);
        continue;
      }
      looks.looked(id);
      // A 304 is not enough: another read of the same list (a board's answer, a write's check) may have taken the change first.
      if (sameComments(kept.get(id), got.comments)) continue;
      if (got.comments.size > 0) kept.set(id, got.comments);
      else kept.delete(id);
      changed.add(id);
    }
  }

  /**
   * Issues whose comments changed, or that are gone, as read by polls whose page is not kept yet (`Page.taken`): `kept` has the change by
   * then, so a poll after one that failed does not see it again by itself.
   */
  const owed = { changed: new Set<string>(), gone: new Set<string>() };
  /** Issues where a read outside the polls found a comment gone: the next poll must return them. Apart from `owed`, which a poll that runs right now would clear. */
  const lostElsewhere = new Set<string>();

  return {
    async listWork(since) {
      await selfLogin();
      const page = await work.listWork(since);
      for (const id of await pollComments(since)) owed.changed.add(id);
      await relistParked(owed.changed, owed.gone);
      for (const id of lostElsewhere) owed.changed.add(id);
      lostElsewhere.clear();
      const changed = new Set(owed.changed);
      for (const [id, again] of unsure) if (again <= deps.now()) changed.add(id);
      // A parkedIssues issue that was transferred or deleted leaves the board now, not at the next full sync.
      const removed: Ref[] = [];
      const movedTo: Record<string, string> = {};
      for (const id of owed.gone) {
        unsure.delete(id);
        const ref = workRef(scope, Number(id));
        try {
          const item = await work.getWork(ref);
          if (item) changed.add(id);
          else removed.push(ref);
        } catch (error) {
          if (!(error instanceof WorkGone)) throw error;
          removed.push(ref);
          if (error.movedTo) movedTo[`${ref.host}:${ref.kind}:${ref.id}`] = error.movedTo;
        }
      }
      // A comment bumps its issue's updated_at [known, unconfirmed], so its issue is normally listed already.
      const listed = new Set(page.items.map((item) => item.ref.id));
      const extra: WorkItem[] = [];
      for (const id of changed) {
        if (listed.has(id) || removed.some((each) => each.id === id)) continue;
        const ref = workRef(scope, Number(id));
        let item: WorkItem | null;
        try {
          item = await work.getWork(ref);
        } catch (error) {
          // Moved or deleted since its comments changed (or since its readers' rights failed): it leaves the board, as a `gone` one does.
          if (!(error instanceof WorkGone)) throw error;
          unsure.delete(id);
          removed.push(ref);
          if (error.movedTo) movedTo[`${ref.host}:${ref.kind}:${ref.id}`] = error.movedTo;
          continue;
        }
        if (item) extra.push(item);
        else {
          unsure.delete(id);
          owed.changed.delete(id);
        }
      }
      if (page.unchanged && extra.length === 0 && removed.length === 0) return page;
      const items = [...page.items, ...extra];
      const records = await recordsHere();
      for (const item of items) await fill(item, kept?.get(item.ref.id)?.values(), records);
      const { unchanged: _unchanged, ...rest } = page;
      const taken = (): void => {
        owed.changed.clear();
        owed.gone.clear();
        page.taken?.();
      };
      return { ...rest, items, taken, ...(removed.length > 0 ? { removed: [...(rest.removed ?? []), ...removed], movedTo: { ...rest.movedTo, ...movedTo } } : {}) };
    },

    // One issue: its own comments, conditionally, so a deleted comment is seen too.
    async getWork(ref) {
      await selfLogin();
      const item = await work.getWork(ref);
      if (!item) return null;
      const { comments } = await commentsOf(ref.id);
      const lost = [...(kept?.get(ref.id)?.keys() ?? [])].some((id) => !comments.has(id));
      if (kept) {
        if (comments.size > 0) kept.set(ref.id, comments);
        else kept.delete(ref.id);
      }
      const filled = await fill(item, comments.values(), await recordsHere());
      // A comment that is gone was deleted, or this list came from a copy of GitHub that is behind (#543). No later poll would bring it back,
      // as its cursor is past the comment: the polls look at this issue's comments too, as at a parked one's, until it is filled again.
      // And the next poll brings the issue, as this read may not be stored and `kept` has the change already.
      if (lost) {
        parkedIssues.add(ref.id);
        lostElsewhere.add(ref.id);
        looks.soon(ref.id);
      }
      return filled;
    },
  };
}
