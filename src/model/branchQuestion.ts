// The one question Scope Soup asks on a closed Item before it throws away work (#342, decision 162): delete the work on its branch, or
// keep it. The answer is read from the Item's record (the meta branch's log, or GitHub's question and answer comments), which every
// machine reads the same; nothing else keeps it. Pure.

import type { DecisionOption, OpenQuestion, WorkItem } from "./types.ts";
import { plural } from "./plural.ts";

/** The option that throws the work away: the branch goes everywhere. Any other answer keeps it. */
export const BRANCH_DELETE = "Delete";
export const BRANCH_KEEP = "Keep";

/** The question for `branch`, which has `commits` commits that `mainBranch` does not. */
export function branchQuestion(branch: string, commits: number, mainBranch: string): { question: string; options: DecisionOption[]; recommendation: string } {
  return {
    question: `Delete the work on ${branch} (${plural(commits, "commit")} not on ${mainBranch}), or keep it?`,
    options: [
      { label: BRANCH_DELETE, description: "The branch goes, on this machine, on the others and on the remote." },
      { label: BRANCH_KEEP, description: "The branch stays where it is, and Scope Soup does not ask again." },
    ],
    recommendation: BRANCH_KEEP,
  };
}

const QUESTION = /^Delete the work on (\S+) \(\d+ commits? not on \S+\), or keep it\?$/;

/** The branch a question's text asks about, when it is the branch question; else null. */
export function branchAsked(text: string): string | null {
  return QUESTION.exec(text.trim())?.[1] ?? null;
}

/** Asked or answered at `at`, after the Item's latest close when the host gives it (`closedAt`): it is about this close. */
const sinceClose = (item: Pick<WorkItem, "closedAt">, at: string): boolean => item.closedAt === undefined || Date.parse(at) >= Date.parse(item.closedAt);

/** An open branch question of Scope Soup's on the Item, if any: it is a person's turn even on a closed Item. */
export function openBranchQuestion(item: Pick<WorkItem, "openQuestions" | "closedAt">): OpenQuestion | undefined {
  return (item.openQuestions ?? []).find((question) => question.by.agent && branchAsked(question.question) !== null && sinceClose(item, question.at));
}

/** Where the branch question stands: asked and not answered yet, or answered "delete" or "keep". */
export type BranchAnswer = "asked" | "delete" | "keep";

const said = (answer: string): BranchAnswer => (new RegExp(`^\\s*${BRANCH_DELETE}\\b`, "i").test(answer) ? "delete" : "keep");
const closedState = (state: unknown): boolean => state === "done" || state === "abandoned";

/**
 * Where the question about `branch` stands on the Item, or null when it was never asked. On the meta branch, from the log: Scope Soup's
 * question lines naming the branch (`branch`) since the last reopen, and the first person's answer naming one of them (`to`). On an issue
 * host (GitHub, Jira), from the answers kept on the host and the open questions, by the question's text, counting only questions asked
 * since the Item's latest close (`closedAt`), and answers to them, as the host has no line for a reopen; not knowing that time, a Delete is not trusted and keeps the
 * branch. Any answer but Delete keeps the branch.
 */
export function branchAnswer(item: Pick<WorkItem, "log" | "openQuestions" | "answers" | "closedAt">, branch: string): BranchAnswer | null {
  if (item.log) {
    let asked: string[] = [];
    let answer: string | undefined;
    for (const line of item.log) {
      // A reopen starts the Item's work again: what was asked about its branch before does not count any more.
      if (line.kind === "edited" && typeof line.fields.state === "string" && !closedState(line.fields.state)) {
        asked = [];
        answer = undefined;
      } else if (line.kind === "question" && line.by.agent && line.fields.branch === branch && typeof line.fields.question === "string") {
        asked.push(line.at);
      } else if (answer === undefined && line.kind === "answer" && !line.by.agent && typeof line.fields.answer === "string" && typeof line.fields.to === "string") {
        const to = Date.parse(line.fields.to);
        if (asked.some((at) => Date.parse(at) === to)) answer = line.fields.answer;
      }
    }
    if (answer !== undefined) return said(answer);
    if (asked.length > 0) return "asked";
  }
  const given = (item.answers ?? []).filter((each) => each.question !== undefined && branchAsked(each.question) === branch && sinceClose(item, each.askedAt ?? each.at)).pop();
  if (given) return item.closedAt === undefined ? "keep" : said(given.answer);
  return (item.openQuestions ?? []).some((question) => question.by.agent && branchAsked(question.question) === branch && sinceClose(item, question.at)) ? "asked" : null;
}
