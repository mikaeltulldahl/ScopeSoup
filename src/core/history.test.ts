import assert from "node:assert/strict";
import { test } from "node:test";
import { describeLine } from "../model/logWords.ts";
import { historyOf } from "./history.ts";
import { at, snapshot, T0, work } from "./testing.ts";
import { buildItemPage } from "./item-page.ts";
import type { HostRecord, LogRecord } from "../model/types.ts";

const scopesoup = { who: "scopesoup", machine: "laptop-a", agent: true };
const record = (log: LogRecord[], over: Partial<HostRecord> = {}): HostRecord => ({ log, rewriteRounds: 0, rewriteQuestions: [], ...over });

test("a GitHub or Jira Item's Log is its record in the words of the meta branch's, with the comments in order of time", () => {
  const log: LogRecord[] = [
    { at: at(-50), by: scopesoup, kind: "revision", fields: { sha: "0123456789abcdef", branch: "scopesoup/7" } },
    { at: at(-10), by: scopesoup, kind: "check", fields: { command: "pnpm check", verdict: "pass", sha: "0123456789abcdef" } },
    { at: at(-5), by: scopesoup, kind: "merged", fields: { sha: "fedcba9876543210", target: "main" } },
  ];
  const item = work(7, {
    hostRecord: record(log),
    openQuestions: [{ at: at(-20), by: scopesoup, question: "Which unit?", options: ["kPa", "psi"], recommendation: "kPa" }],
    answers: [{ subject: work(7).ref, question: "Keep the old name?", askedAt: at(-40), answer: "Yes", by: "ada", at: at(-30) }],
  });
  const lines = historyOf(item);
  assert.deepEqual(lines.map((each) => [each.kind, each.by.name]), [
    ["revision", "scopesoup on laptop-a"],
    ["question", "scopesoup"],
    ["answer", "ada"],
    ["question", "scopesoup on laptop-a"],
    ["check", "scopesoup on laptop-a"],
    ["merged", "scopesoup on laptop-a"],
  ]);
  assert.equal(lines[0]!.text, "New revision 012345678 on scopesoup/7.");
  assert.equal(lines[1]!.text, "Asked: Keep the old name?");
  assert.equal(lines[2]!.text, "Answered: Yes");
  assert.equal(lines[3]!.text, "Asked: Which unit? Options: kPa; psi Recommended: kPa");
  // The same function says it as for the meta branch.
  assert.equal(lines[4]!.text, describeLine({ kind: "check", data: log[1]!.fields }));
  assert.equal(lines[5]!.text, "Merged fedcba987 in main.");
});

test("a waiting rewrite is in the Log; an answered question is told once; long comment text is cut", () => {
  const question = { at: at(-20), by: scopesoup, question: "Which unit?", options: [] };
  const item = work(7, {
    hostRecord: record([], { rewrite: { id: "9", round: 2, at: at(-3), text: "x".repeat(5000), bodyKnown: true, questions: [] } }),
    openQuestions: [question],
    answers: [{ subject: work(7).ref, question: "Which unit?", askedAt: at(-20), answer: "kPa", by: "ada", at: at(-10) }],
  });
  const lines = historyOf(item);
  assert.deepEqual(lines.map((each) => each.kind), ["question", "answer", "rewrite"]);
  assert.equal(lines[2]!.text.length, 2000);
  assert.match(lines[2]!.text, /^Proposed a new description \(round 2\): x/);
});

test("an Item with a log of its own keeps it, and one with no record has an empty Log", () => {
  const history = [{ at: at(-1), by: { id: "a", name: "a" }, kind: "created", text: "Created the item." }];
  assert.deepEqual(historyOf(work(1, { history, hostRecord: record([{ at: at(-2), by: scopesoup, kind: "merged", fields: { sha: "a" } }]) })), history);
  assert.deepEqual(historyOf(work(2)), []);
});

test("the item page shows it; its own history stays empty (what a move copies and the list's creator read it)", () => {
  const item = work(7, { hostRecord: record([{ at: at(-5), by: scopesoup, kind: "merged", fields: { sha: "fedcba9876543210", target: "main" } }]) });
  const page = buildItemPage(snapshot({ works: [item] }), item.ref, new Date(T0))!;
  assert.deepEqual(page.history.map((each) => each.text), ["Merged fedcba987 in main."]);
  assert.equal(item.history, undefined);
});

test("a duplicate line has words, not its fields", () => {
  assert.equal(describeLine({ kind: "duplicate", data: { of: "12" } }), "Closed as a duplicate of #12.");
  assert.equal(describeLine({ kind: "duplicate", data: {} }), "Closed as a duplicate.");
});
