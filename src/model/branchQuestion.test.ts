import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogRecord, WorkItem } from "./types.ts";
import { branchAnswer, branchAsked, branchQuestion, openBranchQuestion } from "./branchQuestion.ts";

const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
const ada = { who: "ada", agent: false };
const asked = (at: string, branch = "scopesoup/7"): LogRecord => ({ at, by: soup, kind: "question", fields: { ...branchQuestion(branch, 2, "main"), branch } });
const answer = (at: string, to: string, text: string): LogRecord => ({ at, by: ada, kind: "answer", fields: { answer: text, to } });
const state = (at: string, to: string): LogRecord => ({ at, by: ada, kind: "edited", fields: { changed: ["state"], state: to } });
const T = (minute: number): string => `2026-12-03T10:${String(minute).padStart(2, "0")}:00Z`;

test("branch question: its text names the branch and the commits, and is told apart from other questions (#342)", () => {
  const { question, options, recommendation } = branchQuestion("scopesoup/7", 1, "main");
  assert.equal(question, "Delete the work on scopesoup/7 (1 commit not on main), or keep it?");
  assert.equal(branchAsked(question), "scopesoup/7");
  assert.equal(branchAsked(branchQuestion("scopesoup/A-2", 3, "trunk").question), "scopesoup/A-2");
  assert.equal(branchAsked("Delete the old table?"), null);
  assert.deepEqual(options.map((each) => (typeof each === "string" ? each : each.label)), ["Delete", "Keep"]);
  assert.equal(recommendation, "Keep");
});

test("branch question: the answer is read from the log, Delete or anything else, and a reopen sets it aside (#342)", () => {
  const item = (log: LogRecord[]): Pick<WorkItem, "log"> => ({ log });
  assert.equal(branchAnswer(item([state(T(0), "abandoned")]), "scopesoup/7"), null);
  assert.equal(branchAnswer(item([state(T(0), "abandoned"), asked(T(1))]), "scopesoup/7"), "asked");
  assert.equal(branchAnswer(item([state(T(0), "abandoned"), asked(T(1))]), "scopesoup/8"), null, "another branch");
  assert.equal(branchAnswer(item([asked(T(1)), answer(T(2), T(1), "Delete: The branch goes.")]), "scopesoup/7"), "delete");
  assert.equal(branchAnswer(item([asked(T(1)), answer(T(2), T(1), "Keep")]), "scopesoup/7"), "keep");
  assert.equal(branchAnswer(item([asked(T(1)), answer(T(2), T(1), "Not sure yet")]), "scopesoup/7"), "keep", "free text keeps it");
  // Two machines asked at once: an answer to either counts, and the first answer stands.
  assert.equal(branchAnswer(item([asked(T(1)), asked(T(2)), answer(T(3), T(2), "Delete"), answer(T(4), T(1), "Keep")]), "scopesoup/7"), "delete");
  // An agent's answer does not count; nor does an answer to something else.
  assert.equal(branchAnswer(item([asked(T(1)), { ...answer(T(2), T(1), "Delete"), by: soup }]), "scopesoup/7"), "asked");
  // A reopen: the question and its answer before it do not count any more.
  assert.equal(branchAnswer(item([asked(T(1)), answer(T(2), T(1), "Keep"), state(T(3), "todo"), state(T(4), "abandoned")]), "scopesoup/7"), null);
});

test("branch question: on a host without a log (GitHub), from the answers and open questions by the text (#342)", () => {
  const question = branchQuestion("scopesoup/7", 2, "main").question;
  const open = { at: T(1), by: { who: "scopesoup", agent: true }, question, options: [] };
  assert.equal(branchAnswer({ openQuestions: [open] }, "scopesoup/7"), "asked");
  assert.equal(openBranchQuestion({ openQuestions: [open] }), open);
  assert.equal(openBranchQuestion({ openQuestions: [{ ...open, question: "Something else?" }] }), undefined);
  const subject = { host: "github", kind: "work" as const, id: "7" };
  assert.equal(branchAnswer({ closedAt: T(0), answers: [{ subject, question, answer: "Delete", by: "ada", at: T(2) }] }, "scopesoup/7"), "delete");
  assert.equal(branchAnswer({ closedAt: T(0), answers: [{ subject, question, answer: "Keep", by: "ada", at: T(2) }] }, "scopesoup/7"), "keep");
});

test("branch question: on an issue host only what came after the Item's latest close counts, so a reopen sets an old Delete aside (#342)", () => {
  const question = branchQuestion("scopesoup/7", 2, "main").question;
  const subject = { host: "github", kind: "work" as const, id: "7" };
  const deleted = { subject, question, answer: "Delete", by: "ada", at: T(2) };
  // Closed at 1, asked and answered Delete at 2: it counts.
  assert.equal(branchAnswer({ closedAt: T(1), answers: [deleted] }, "scopesoup/7"), "delete");
  // Reopened, new work, closed again at 5: the Delete of 2 was about the earlier close.
  assert.equal(branchAnswer({ closedAt: T(5), answers: [deleted] }, "scopesoup/7"), null);
  const open = { at: T(2), by: { who: "scopesoup", agent: true }, question, options: [] };
  assert.equal(branchAnswer({ closedAt: T(5), openQuestions: [open] }, "scopesoup/7"), null);
  assert.equal(openBranchQuestion({ closedAt: T(5), openQuestions: [open] }), undefined);
  assert.equal(branchAnswer({ closedAt: T(5), openQuestions: [{ ...open, at: T(6) }] }, "scopesoup/7"), "asked");
  // An answer after the latest close to a question left from an earlier close: it was about that close.
  assert.equal(branchAnswer({ closedAt: T(5), answers: [{ ...deleted, askedAt: T(1), at: T(6) }] }, "scopesoup/7"), null);
  assert.equal(branchAnswer({ closedAt: T(5), answers: [{ ...deleted, askedAt: T(6), at: T(7) }] }, "scopesoup/7"), "delete");
  // Not known when it was closed: a Delete is not trusted, and keeps the branch.
  assert.equal(branchAnswer({ answers: [deleted] }, "scopesoup/7"), "keep");
});
