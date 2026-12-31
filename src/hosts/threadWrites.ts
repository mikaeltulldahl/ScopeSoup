// The writes on an issue's thread, the same on GitHub and Jira: what is read again before each, when it is refused, and what must show
// afterwards. Reading a thread is `readThread` (github/conventions.ts) on both. The host gives its calls (`ThreadHost`).

import { createHash } from "node:crypto";
import { changeText } from "../model/labels.ts";
import type { Ref } from "../model/types.ts";
import type { WritePort } from "../ports/host.ts";
import { AlreadyAnswered, AskGone, BodyChanged, UnsureLater, WriteLater } from "../ports/host.ts";
import type { Thread } from "./github/conventions.ts";
import { answersBody, keepAnswered, nextQuestionNumber, questionBody, questionNumber, readMarker, rewriteBody, waitsForAnswer, withdrawnBody } from "./github/conventions.ts";
import type { RestComment } from "./github/rest.ts";
import type { Records } from "./records.ts";
import { keepAnswers, keepDeleted, recordIn } from "./records.ts";

/** A thread as a write needs it: read now, with the token's own account known, or the read throws. */
export interface ThreadRead {
  thread: Thread;
  /** The comments `thread` was read from. */
  comments: RestComment[];
  /** The token's own account; null when the token cannot say it (GitHub), and then only people's answers count. */
  self: string | null;
  /** Whether a reply's author may answer could not be read now, a failure that may pass (GitHub's push rights): a reply may count later. */
  unsure?: true;
}

/**
 * What differs per host. A comment's `body` is as github/conventions.ts builds it: the Markdown, then the marker line. The text is inert
 * already. Each write throws when the host refused it or does not show it.
 */
export interface ThreadHost {
  /** The host's name and the issue's, for people. */
  name: string;
  nameOf(subject: Ref): string;
  read(subject: Ref): Promise<ThreadRead>;
  /** An answer was refused because the comment it answers is gone: the next polls read this issue, so that the board stops showing the comment. */
  missed(subject: Ref): void;
  /** The issue's description as it is now: `text` as an Item's `body` has it, and `sha`, the hash by which a rewrite comment says what it was made from. */
  description(subject: Ref): Promise<{ sha: string; text: string }>;
  /** Throws `TooLarge` for a comment over the host's limit; `what` begins its message. */
  checkSize(subject: Ref, what: string, body: string): void;
  post(subject: Ref, body: string): Promise<{ id: string; at: string }>;
  /** Puts the withdrawn question's `body` in the place of comment `id`. */
  withdraw(subject: Ref, id: string, body: string): Promise<void>;
  /** Deletes Scope Soup's own comment `id`: a later copy of a question (`askQuestions`). */
  remove(subject: Ref, id: string): Promise<void>;
  addNeedsDecision(subject: Ref): Promise<void>;
  /** Nothing when the label is not on. */
  removeNeedsDecision(subject: Ref): Promise<void>;
  /** A failure that can change by itself. */
  transient(error: unknown): boolean;
  records?: Records;
}

export type ThreadWrites = Required<Pick<WritePort, "askQuestions" | "withdrawQuestions" | "answerQuestion" | "answerQuestions" | "postRewrite" | "checkRewrite" | "settleQuestions" | "keepAnswers">>;

/** What `askQuestions` is asked, as far as a question comment's marker says it. */
type Asked = { question: string; rewrite?: string };

/**
 * Scope Soup's open question comments asking these, oldest first: one for each question in turn (`found`), and the later copies of the
 * same question (`extra`), which a post that landed though it failed and a read from before it can leave (#486).
 */
function copies(read: ThreadRead, questions: readonly Asked[]): { found: (RestComment | undefined)[]; extra: RestComment[] } {
  const open = new Set(read.thread.openQuestions.map((question) => question.id));
  const same = (comment: RestComment, question: Asked): boolean => {
    if (!open.has(String(comment.id))) return false;
    const data = readMarker(comment.body)?.data ?? {};
    return data.question === question.question.trim() && data.rewrite === (question.rewrite ? Number(question.rewrite) : undefined);
  };
  const sorted = [...read.comments].sort((a, b) => a.id - b.id);
  const taken = new Set<number>();
  const found = questions.map((question) => {
    const comment = sorted.find((each) => !taken.has(each.id) && same(each, question));
    if (comment) taken.add(comment.id);
    return comment;
  });
  const extra = sorted.filter((comment) => !taken.has(comment.id) && questions.some((question) => same(comment, question)));
  return { found, extra };
}

/** A text with every run of whitespace as one space: a change of whitespace alone loses nobody's words. */
const words = (text: string): string => text.replace(/\s+/g, " ").trim();

export function threadWrites(source: ThreadHost): ThreadWrites {
  // Every write reads the thread with the answers the record keeps (#472), as the board does.
  const host: ThreadHost = {
    ...source,
    async read(subject) {
      const read = await source.read(subject);
      return source.records ? { ...read, thread: keepAnswered(subject, read.thread, recordIn(await source.records.read("none"), subject).answered) } : read;
    },
  };
  /** The refusal of an answer to a comment that is not there, which the next poll then sees too. */
  const gone = (subject: Ref, message: string): AskGone => {
    host.missed(subject);
    return new AskGone(message);
  };
  /** A failure that can change by itself becomes `WriteLater`, so the orchestrator tries the step again instead of escalating. */
  async function orLater<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      throw host.transient(error) ? new WriteLater(error instanceof Error ? error.message : String(error)) : error;
    }
  }

  /**
   * The thread for a write that must not pass over an answer: while a reply may count but cannot be told now (`unsure`), the write is
   * tried again later (`WriteLater`), so no question is answered again over it.
   */
  async function sure(subject: Ref): Promise<ThreadRead> {
    const read = await host.read(subject);
    if (read.unsure) unsureLater(subject);
    return read;
  }
  function unsureLater(subject: Ref): never {
    throw new UnsureLater(`${host.name} could not say now whether a reply on ${host.nameOf(subject)} is from someone who may answer; tried again later.`);
  }

  /** The label goes once the Item no longer waits for an answer (`waitsForAnswer`). */
  async function settle(subject: Ref, thread: Thread): Promise<void> {
    if (!waitsForAnswer(thread)) await host.removeNeedsDecision(subject);
  }

  const writes: ThreadWrites = {
    /**
     * The label first (a token without the rights fails here, before anything is posted), then one comment per question, numbered on from
     * the issue's earlier questions (`Qn:`, never reused; nor a deleted one's, which the record keeps). A comment over the limit (a large
     * split) throws `TooLarge` before anything is written. A question still open with the same text and rewrite is the one already posted
     * (a retry after a post the host took before it failed): it is not posted again. A post the host took though it answered with an
     * error, and a read from before it, can still leave a question there twice: the thread is read again after posting, the oldest copy
     * is the question, and the later copies are deleted (#486).
     */
    askQuestions: (subject, questions) => orLater(async () => {
      const read = await host.read(subject);
      const { comments, self } = read;
      const before = copies(read, questions);
      let next = nextQuestionNumber(comments, self?.toLowerCase() ?? null, recordIn((await host.records?.read()) ?? null, subject).asked);
      const asks = questions.map((question, index): { n: number; body?: string; posted?: { id: string; at: string } } => {
        const found = before.found[index];
        if (found) return { n: questionNumber(found) ?? 0, posted: { id: String(found.id), at: found.created_at } };
        const n = next++;
        return { n, body: questionBody(n, question) };
      });
      for (const ask of asks) if (ask.body !== undefined) host.checkSize(subject, "A question", ask.body);
      await host.addNeedsDecision(subject);
      for (const ask of asks) if (ask.body !== undefined) ask.posted = await host.post(subject, ask.body);
      const after = asks.some((ask) => ask.body !== undefined) ? copies(await host.read(subject), questions) : before;
      for (const extra of after.extra) await host.remove(subject, String(extra.id));
      const ids: string[] = [];
      const numbers: number[] = [];
      let at = "";
      asks.forEach((ask, index) => {
        const found = after.found[index];
        const posted = found ? { id: String(found.id), at: found.created_at } : ask.posted!;
        ids.push(posted.id);
        numbers.push(found ? questionNumber(found) ?? ask.n : ask.n);
        if (posted.at > at) at = posted.at;
      });
      return { ids, at, numbers };
    }),

    /**
     * Questions deleted on the host: every other open question of Scope Soup's (with `only` "reviews", every open person's review) is edited
     * to withdrawn (its marker keeps its number), then the record keeps the deleted ones and the highest number used, so neither is asked
     * or used again. While a reply may count but cannot be told now (`unsure`), the deleted ones are kept all the same, nothing is
     * withdrawn, and it throws `UnsureLater`. A failure that can change by itself throws `WriteLater`, as `askQuestions`.
     */
    withdrawQuestions: (subject, deleted, only) => orLater(async () => {
      const read = await host.read(subject);
      const { comments, self, thread } = read;
      const open = new Set(thread.openQuestions.filter((question) => only !== "reviews" || question.review).map((question) => question.id));
      if (!read.unsure) {
        for (const comment of comments) {
          const marker = readMarker(comment.body);
          if (open.has(String(comment.id)) && marker?.kind === "question") await host.withdraw(subject, String(comment.id), withdrawnBody(marker.data));
        }
      }
      await keepDeleted(host.records!, subject, deleted, nextQuestionNumber(comments, self?.toLowerCase() ?? null) - 1);
      if (read.unsure) unsureLater(subject);
    }),

    answerQuestion: (subject, to, answer) => writes.answerQuestions(subject, [{ to, answer }]),

    /**
     * The answers in one comment (`answersBody`), after a fresh look that each question is still open (or, with `proposal`, that the
     * rewrite waits); the re-read must count each as its question's answer. Nothing is posted when one of them is refused.
     */
    async answerQuestions(subject, entries) {
      const item = host.nameOf(subject);
      if (entries.length === 0) throw new Error(`No answer to post on ${item}.`);
      const { comments, self, thread } = await sure(subject);
      const numbered = entries.map(({ to, answer: given }) => {
        if (to === null) return { to: null, given };
        if (thread.answers.some((answer) => answer.to === to)) throw new AlreadyAnswered(`Question ${to} on ${item} has an answer already.`);
        // A person's decision on a triage rewrite answers the rewrite comment.
        const rewrite = given.proposal !== undefined && thread.rewrites.some((each) => each.id === to && !each.answered);
        if (!rewrite && !thread.openQuestions.some((question) => question.id === to)) throw gone(subject, `There is no open question ${to} on ${item} (it may have been deleted).`);
        const n = questionNumber(comments.find((comment) => String(comment.id) === to));
        return { to: Number(to), ...(n ? { n } : {}), given };
      });
      // The answer names the person who gave it on the board; the account that writes it is Scope Soup's.
      const body = answersBody(numbered, entries.find((each) => each.answer.by)?.answer.by ?? self ?? "someone");
      host.checkSize(subject, "The answer", body);
      await host.post(subject, body);
      const after = (await host.read(subject)).thread;
      for (const { to, answer: given } of entries) {
        if (to === null) continue;
        const counted = after.answers.find((answer) => answer.to === to);
        if (!counted) throw new Error(`${host.name} took the answer to question ${to} on ${item}, but it does not show as the answer.`);
        if (counted.answer !== given.answer.trim()) throw new AlreadyAnswered(`Question ${to} on ${item} was answered by someone else meanwhile: ${counted.answer}`);
      }
      await settle(subject, after);
      return { open: after.openQuestions.length };
    },

    /**
     * The rewrite comment, with the hash of the description it was made from; over the limit it throws `TooLarge` and posts nothing. When a
     * person changed the description before the post, that is not the one read now: the comment gets the hash of the text the triage read,
     * so Accept is refused (`checkRewrite`) as after a change that came later. The same rewrite already there and unanswered (a retry after
     * a post the host took before it failed, also with the description changed between the two) is not posted again. A rewrite waits for an
     * answer even with no question, so the label goes on first, as in `askQuestions`.
     */
    postRewrite: (subject, rewrite) => orLater(async () => {
      const now = await host.description(subject);
      const bodySha = rewrite.original === undefined || words(rewrite.original) === words(now.text) ? now.sha : createHash("sha256").update(rewrite.original).digest("hex");
      const body = rewriteBody(rewrite.round, rewrite.text, bodySha, rewrite.labels);
      host.checkSize(subject, "The rewrite", body);
      await host.addNeedsDecision(subject);
      const same = (await host.read(subject)).thread.rewrites.find((each) => !each.answered && each.round === rewrite.round && each.text === rewrite.text.trim() && changeText(each.labels) === changeText(rewrite.labels));
      return same ? { id: same.id, at: same.at } : host.post(subject, body);
    }),

    /** The rewrite comment is there and unanswered, and the description is still the one it read. */
    async checkRewrite(subject, id) {
      const item = host.nameOf(subject);
      const rewrite = (await host.read(subject)).thread.rewrites.find((each) => each.id === id);
      if (!rewrite) throw gone(subject, `The rewrite comment ${id} on ${item} is gone (it may have been deleted).`);
      if (rewrite.answered) throw new AlreadyAnswered(`The rewrite of round ${rewrite.round} on ${item} has an answer already.`);
      if ((await host.description(subject)).sha !== rewrite.bodySha) throw new BodyChanged(`The description of ${item} changed on ${host.name} since the rewrite of round ${rewrite.round} was written.`);
    },

    // A reply not counted now leaves only more questions open, which keeps the label: no need to wait.
    settleQuestions: async (subject) => settle(subject, (await host.read(subject)).thread),

    /** The answers on the thread the work went on from are kept in the record, so a deleted answer comment opens nothing again (#472). */
    async keepAnswers(subject) {
      if (host.records) await keepAnswers(host.records, subject, (await host.read(subject)).thread.answers);
    },
  };
  return writes;
}
