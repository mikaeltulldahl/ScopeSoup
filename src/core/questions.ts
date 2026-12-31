// What a question in an Item's record asks, and whether it still asks it. Pure.

import type { LinkType, OpenQuestion, Ref } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Snapshot } from "./snapshot.ts";

/**
 * A question line of a park the job settled already: its set's number (`<n>@<at>`) is below the job's park count, or is that count when
 * the job no longer waits on that park (`waiting` false). The store reads such a line after an answer whose read-back was lost (#268). A
 * line with no set is not one.
 */
export function earlierPark(question: Pick<OpenQuestion, "set">, parks: number | undefined, waiting = true): boolean {
  const number = Number.parseInt(question.set ?? "", 10);
  return Number.isInteger(number) && (number < (parks ?? 0) || (!waiting && number === (parks ?? 0)));
}

const LINK_ASKED: Record<LinkType, string> = { blockedBy: "is blocked by", blocks: "blocks", related: "is related to", duplicateOf: "is a duplicate of", conflictsWith: "conflicts with" };
const LINK_QUESTION = new RegExp(`^Triage proposes a link: \\S+ (${Object.values(LINK_ASKED).join("|")}) (\\S+) "`);

/** The words of a triage's link proposal: "Triage proposes a link: A-3 is blocked by A-1 "its title"." */
export function linkQuestion(self: string, type: LinkType, that: string, title: string): string {
  return `Triage proposes a link: ${self} ${LINK_ASKED[type]} ${that} "${title}".`;
}

const ASKED_BY = / \(asked by ((?:triage|the implementor) of [^\s()]+)\)$/;

/**
 * The text of a question about this Item that a session on another Item asked, with who asked at its end: `asker` is "triage of A-3".
 * No field holds who asked: other machines, GitHub and Jira get only this text, and `otherAskers` reads the asker back from it.
 */
export const askedByOther = (question: string, asker: string): string => `${question.trim()} (asked by ${asker})`;

/**
 * Reads what `askedByOther` wrote: who asked (each once), and the questions without "(asked by ...)". Null when `questions` is empty or
 * one of them does not end so, as a question from this Item's own session does.
 */
export function otherAskers(questions: readonly string[]): { askers: string[]; questions: string[] } | null {
  const found = questions.map((each) => ASKED_BY.exec(each.trim()));
  if (found.length === 0 || found.some((each) => !each)) return null;
  return { askers: [...new Set(found.map((each) => each![1]!))], questions: questions.map((each) => each.trim().replace(ASKED_BY, "")) };
}

/** What a triage's rewrite asks, as its parked reason and its one line in the log begin: the round, and the questions, numbered. */
export function rewriteAsks(round: number, questions: readonly string[]): string {
  return questions.length > 0
    ? `Triage, round ${round}: a rewrite of the description and ${questions.length === 1 ? "1 question waits" : `${questions.length} questions wait`} for an answer: ${questions.map((each, index) => `${index + 1}. ${each}`).join(" ")}`
    : `Triage, round ${round}: a rewrite of the description waits for a person to accept, edit or reject.`;
}

/**
 * "asks 2 questions and proposes 2 links": what a triage's rewrite waits for, its link proposals told apart from its questions, as the
 * triage's own summary counts only the questions ("2 questions for a person.").
 */
export function asksWords(questions: readonly string[]): string {
  const links = questions.filter((each) => LINK_QUESTION.test(each)).length;
  const own = questions.length - links;
  const count = (n: number, word: string): string => (n === 1 ? `a ${word}` : `${n} ${word}s`);
  return [...(own > 0 ? [`asks ${count(own, "question")}`] : []), ...(links > 0 ? [`proposes ${count(links, "link")}`] : [])].join(" and ");
}

/** The link a question on `subject` proposes, when it is a triage's link proposal. */
export function linkAsked(subject: Ref, text: string): { type: LinkType; item: Ref } | null {
  const [, words, id] = LINK_QUESTION.exec(text) ?? [];
  const type = (Object.keys(LINK_ASKED) as LinkType[]).find((each) => LINK_ASKED[each] === words);
  return type && id !== undefined ? { type, item: { host: subject.host, kind: "work", id } } : null;
}

/**
 * The snapshot as a person is asked (#422): a triage's link proposal about an Item that is closed asks nothing, on any board,
 * before the machine that asked has withdrawn it. The rewrite it came with still waits.
 */
export function asksNow(snapshot: Snapshot): Snapshot {
  const closed = new Set(snapshot.works.filter((work) => work.state === "done" || work.state === "abandoned").map((work) => refKey(work.ref)));
  const asks = (subject: Ref, text: string): boolean => {
    const about = linkAsked(subject, text);
    return !about || !closed.has(refKey(about.item));
  };
  const without = (subject: Ref, text: string, round: number, questions: readonly string[]): string => {
    const all = rewriteAsks(round, questions);
    const left = questions.filter((each) => asks(subject, each));
    return left.length < questions.length && text.startsWith(all) ? `${rewriteAsks(round, left)}${text.slice(all.length)}` : text;
  };
  return {
    ...snapshot,
    works: snapshot.works.map((work) => {
      if (!work.openQuestions) return work;
      const { openQuestions, ...rest } = work;
      const left = openQuestions.filter((each) => asks(work.ref, each.question)).map((each) => (each.rewrite ? { ...each, question: without(work.ref, each.question, each.rewrite.round, each.rewrite.questions) } : each));
      return left.length > 0 ? { ...rest, openQuestions: left } : rest;
    }),
    ...(snapshot.parked ? {
      parked: snapshot.parked.map((parked) => {
        const { subject } = parked;
        if (parked.as !== "needs-decision" || parked.ask.is !== "rewrite") {
          // A job rebuilt from the log has only the words of the rewrite's line, which another machine may have asked anew since.
          const log = snapshot.works.find((work) => refKey(work.ref) === refKey(subject))?.log ?? [];
          const { rewrite: round, asks: asked } = [...log].reverse().find((line) => line.kind === "question" && line.fields.question === parked.reason)?.fields ?? {};
          return typeof round === "number" && Array.isArray(asked) ? { ...parked, reason: without(subject, parked.reason, round, asked.filter((each) => typeof each === "string")) } : parked;
        }
        const { rewrite } = parked.ask;
        const reason = without(subject, parked.reason, rewrite.round, rewrite.questions.map((each) => each.question));
        return { ...parked, reason, ask: { ...parked.ask, rewrite: { ...rewrite, questions: rewrite.questions.filter((each) => asks(subject, each.question)) } } };
      }),
    } : {}),
  };
}
