// The Log of an Item's page, for an Item whose host keeps no log of its own (GitHub, Jira). Pure.

import { actorOfWriter, describeLine, MAX_HISTORY_TEXT } from "../model/logWords.ts";
import type { Actor, HistoryLine, OpenQuestion, WorkItem } from "../model/types.ts";

/** The questions and replies on GitHub and Jira are asked by Scope Soup, which the comment does not name further. */
const ASKER: Actor = { id: "scopesoup", name: "scopesoup", bot: true };

const clip = (text: string): string => (text.length <= MAX_HISTORY_TEXT ? text : `${text.slice(0, MAX_HISTORY_TEXT - 1)}…`);

const line = (at: string, by: Actor, kind: string, text: string): HistoryLine => ({ at, by, kind, text: clip(text) });

const questionLine = (question: OpenQuestion, by: Actor): HistoryLine =>
  line(question.at, by, "question", describeLine({ kind: "question", data: { question: question.question, options: question.options, ...(question.recommendation ? { recommendation: question.recommendation } : {}) } }));

/**
 * What has happened to the Item, oldest first. Where the host's adapter reads a log (the meta branch), that is `item.history`. On GitHub
 * and Jira the Item's Log is Scope Soup's record of it (`hostRecord.log`) in the same words (`describeLine`), with the questions, the
 * answers and a waiting rewrite that the adapter read from the comments, put in order of time. Nothing here is stored: it is read
 * from what the Item already carries.
 */
export function historyOf(item: WorkItem): HistoryLine[] {
  if (item.history) return item.history;
  const lines: HistoryLine[] = [];
  const seen = new Set<string>();
  for (const entry of item.hostRecord?.log ?? []) {
    // A restructuring is begun once; the lines that keep it are for the machines (decision 183).
    if (entry.kind === "restructuring" && entry.fields.follows !== undefined) continue;
    lines.push(line(entry.at, actorOfWriter(entry.by), entry.kind, describeLine({ kind: entry.kind, data: entry.fields, at: entry.at })));
  }
  for (const question of item.openQuestions ?? []) {
    lines.push(questionLine(question, actorOfWriter(question.by)));
    seen.add(`${question.at} ${question.question}`);
  }
  for (const answer of item.answers ?? []) {
    // The question an answer belongs to is no longer open: it is told where it was asked.
    if (answer.question && answer.askedAt && !seen.has(`${answer.askedAt} ${answer.question}`)) {
      seen.add(`${answer.askedAt} ${answer.question}`);
      lines.push(line(answer.askedAt, ASKER, "question", describeLine({ kind: "question", data: { question: answer.question, options: answer.options ?? [] } })));
    }
    lines.push(line(answer.at, { id: answer.by, name: answer.by }, "answer", describeLine({ kind: "answer", data: { answer: answer.answer } })));
  }
  const rewrite = item.hostRecord?.rewrite;
  if (rewrite) lines.push(line(rewrite.at, ASKER, "rewrite", `Proposed a new description (round ${rewrite.round}): ${rewrite.text.trim() || "(empty)"}`));
  // Stable: lines of the same time stay in the order above. A time that cannot be read goes first.
  const time = (each: HistoryLine): number => Date.parse(each.at) || 0;
  return lines.sort((a, b) => time(a) - time(b));
}

