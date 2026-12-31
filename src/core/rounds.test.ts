import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LogRecord } from "../model/types.ts";
import { buildRounds, parseFinding } from "./rounds.ts";
import { at, ref, session } from "./testing.ts";

const SCOPESOUP = { who: "scopesoup", agent: true };
const line = (minute: number, kind: string, fields: Record<string, unknown>): LogRecord => ({ at: at(minute), by: SCOPESOUP, kind, fields });
const sha = (digit: string): string => digit.repeat(40);
const item = ref("work", 7);

/** A recorded cycle at level 3: triage, then three rounds of implement and review, and the review limit. As `cycle.ts` writes it. */
function escalatedCycle(): LogRecord[] {
  return [
    line(0, "created", {}),
    line(3, "session", { role: "triage", model: "haiku", outcome: "succeeded", summary: "Ready, small.", ready: true, size: "small", next: "implement", durationMs: 180_000, costUsd: 0.04, sessionId: "s1" }),
    line(20, "revision", { sha: sha("a"), branch: "scopesoup/7" }),
    line(20, "session", { role: "implement", model: "sonnet", outcome: "succeeded", summary: "Added the sunrise row.", durationMs: 900_000, costUsd: 0.62, sessionId: "s2", next: "review" }),
    line(26, "review", { sha: sha("a"), verdict: "fail", findings: ["[must] src/day/SunRow.tsx: The sunset time is in UTC."], model: "opus" }),
    line(26, "session", { role: "review", model: "opus", outcome: "succeeded", summary: "changes, 1 finding(s)", durationMs: 300_000, costUsd: 0.9, sessionId: "s3", next: "implement" }),
    line(34, "revision", { sha: sha("b"), branch: "scopesoup/7" }),
    line(34, "session", { role: "implement", model: "sonnet", outcome: "succeeded", summary: "Shows the sunset in the harbour's time zone.", durationMs: 420_000, costUsd: 0.21, sessionId: "s4", next: "review" }),
    line(40, "review", { sha: sha("b"), verdict: "fail", findings: ["[must] The day with no sunset shows 00:00.", "[should] Name the helper after what it returns."], model: "opus" }),
    line(40, "session", { role: "review", model: "opus", outcome: "succeeded", summary: "changes, 2 finding(s)", durationMs: 240_000, costUsd: 0.7, sessionId: "s5", next: "implement" }),
    line(47, "revision", { sha: sha("c"), branch: "scopesoup/7" }),
    line(47, "session", { role: "implement", model: "sonnet", outcome: "succeeded", summary: "Hides the sunset on polar days.", durationMs: 300_000, costUsd: 0.18, sessionId: "s6", next: "review" }),
    line(52, "review", { sha: sha("c"), verdict: "fail", findings: ["[must] The polar-day test asserts nothing."], model: "opus" }),
    line(52, "question", { question: "The review still asks for changes after 2 round(s) back to the implementor; the limit is 2. Open findings: The polar-day test asserts nothing.", options: [], parked: "escalated" }),
    line(52, "session", { role: "review", model: "opus", outcome: "succeeded", summary: "changes, 1 finding(s)", durationMs: 200_000, costUsd: 0.5, sessionId: "s7" }),
  ];
}

describe("the Rounds rows", { concurrency: 4 }, () => {
  test("a proposed restructuring is said in words, whatever its operations", () => {
    const proposed = (proposal: Record<string, unknown>) => buildRounds({ log: [
      line(0, "question", { question: "Triage proposes to restructure the Item.", parked: "needs-decision", proposal }),
      line(0, "session", { role: "triage", model: "haiku", outcome: "succeeded", ready: true, sessionId: "s1" }),
    ] })[0]!.found;
    assert.equal(proposed({ id: "abc12345", reason: "Too large.", ops: [{ op: "edit", item: "A-18", seen: "1", title: "T" }, { op: "close", item: "A-17" }] }), "Proposes a restructuring: 1 edit, 1 close.");
  });

  test("a cycle that escalates at the round limit: one row per step, the findings with their severity, and why it escalated", () => {
    const rows = buildRounds({ log: escalatedCycle() });
    assert.deepEqual(rows.map((row) => [row.step, row.model ?? null]), [
      ["triage", "haiku"],
      ["implement", "sonnet"],
      ["review", "opus"],
      ["implement", "sonnet"],
      ["review", "opus"],
      ["implement", "sonnet"],
      ["review", "opus"],
      ["escalated", null],
    ]);
    assert.equal(rows[0]!.found, "Ready, small.");
    assert.deepEqual(rows[1]!.commits, [sha("a")]);
    assert.equal(rows[1]!.did, "Added the sunrise row.");
    assert.equal(rows[1]!.resumed, undefined);
    assert.deepEqual(rows[2]!.findings, [{ severity: "must", text: "src/day/SunRow.tsx: The sunset time is in UTC." }]);
    assert.equal(rows[2]!.found, "Asks for changes: 1 must.");
    assert.equal(rows[3]!.resumed, "with the review's findings");
    assert.equal(rows[3]!.round, 2);
    assert.deepEqual(rows[3]!.commits, [sha("b")]);
    assert.deepEqual(rows[4]!.findings, [{ severity: "must", text: "The day with no sunset shows 00:00." }, { severity: "should", text: "Name the helper after what it returns." }]);
    assert.equal(rows[4]!.found, "Asks for changes: 1 must, 1 should.");
    assert.deepEqual(rows[5]!.commits, [sha("c")]);
    assert.equal(rows[6]!.round, 3);
    assert.deepEqual(rows.map((row) => row.durationMs ?? null), [180_000, 900_000, 300_000, 420_000, 240_000, 300_000, 200_000, null]);
    assert.deepEqual(rows.map((row) => (row.use?.kind === "usd" ? row.use.usd : null)), [0.04, 0.62, 0.9, 0.21, 0.7, 0.18, 0.5, null]);
    assert.deepEqual(rows.map((row) => row.session ?? null), ["s1", "s2", "s3", "s4", "s5", "s6", "s7", null]);
    const last = rows[rows.length - 1]!;
    assert.equal(last.kind, "end");
    assert.equal(last.tone, "bad");
    assert.match(last.found ?? "", /limit is 2/);
    // The escalation is the outcome, not something the last review found.
    assert.doesNotMatch(rows[6]!.found ?? "", /limit/);
  });

  test("the store's parked state names the outcome, and the store's sessions give the cost and the chat a line from earlier lacks", () => {
    const log = escalatedCycle().map((each) => {
      if (each.kind !== "session") return each;
      const { costUsd: _cost, sessionId: _id, ...fields } = each.fields;
      return { ...each, fields };
    });
    const sessions = [session("old-2", item, { role: "implement", status: "succeeded", model: "sonnet", startedAt: at(5), finishedAt: at(20), costUsd: 0.6, agentSessionId: "agent-i" })];
    const rows = buildRounds({ log, sessions, parked: { as: "escalated", reason: "The review still asks for changes.", at: at(52) } });
    assert.deepEqual(rows[1]!.use, { kind: "usd", usd: 0.6 });
    assert.equal(rows[1]!.session, "old-2");
    assert.equal(rows[1]!.agentSession, "agent-i");
    assert.equal(rows[2]!.use, undefined);
    assert.equal(rows[rows.length - 1]!.found, "The review still asks for changes.");
  });

  test("a level 4 cycle whose batch is red once: the check row, the implementor resumed with it, then green and merged", () => {
    const log = [
      line(3, "session", { role: "triage", model: "haiku", outcome: "succeeded", summary: "Ready, small.", ready: true, size: "small", next: "implement", durationMs: 120_000, sessionId: "s1" }),
      line(20, "revision", { sha: sha("a"), branch: "scopesoup/7" }),
      line(20, "session", { role: "implement", model: "sonnet", outcome: "succeeded", summary: "Added the row.", durationMs: 600_000, sessionId: "s2", next: "review" }),
      line(25, "review", { sha: sha("a"), verdict: "pass", findings: [], model: "opus" }),
      line(25, "session", { role: "review", model: "opus", outcome: "succeeded", summary: "approve, 0 finding(s)", durationMs: 200_000, sessionId: "s3" }),
      line(40, "check", { sha: sha("a"), verdict: "fail", command: "pnpm run check", findings: ["FAIL src/day/sun.test.ts: expected 06:12, got 05:12"], batch: 3 }),
      line(52, "revision", { sha: sha("b"), branch: "scopesoup/7" }),
      line(52, "session", { role: "implement", model: "sonnet", outcome: "succeeded", summary: "Fixed the summer-time offset.", durationMs: 300_000, sessionId: "s4", next: "review" }),
      line(56, "review", { sha: sha("b"), verdict: "pass", findings: [], model: "opus" }),
      line(56, "session", { role: "review", model: "opus", outcome: "succeeded", summary: "approve, 0 finding(s)", durationMs: 150_000, sessionId: "s5" }),
      line(70, "revision", { sha: sha("d"), branch: "scopesoup/7" }),
      line(70, "check", { sha: sha("d"), verdict: "pass", command: "pnpm run check", batch: 4 }),
      line(70, "merged", { sha: sha("d"), target: "main", batch: 4 }),
    ];
    const rows = buildRounds({ log, parked: { as: "queued", reason: "Merged on main as ddddddd in batch 4.", at: at(70) } });
    assert.deepEqual(rows.map((row) => row.step), ["triage", "implement", "review", "check", "implement", "review", "check", "merged"]);
    assert.equal(rows[2]!.found, "Approves.");
    assert.equal(rows[3]!.kind, "check");
    assert.equal(rows[3]!.model, "pnpm run check");
    assert.equal(rows[3]!.tone, "bad");
    assert.deepEqual(rows[3]!.findings, [{ text: "FAIL src/day/sun.test.ts: expected 06:12, got 05:12" }]);
    assert.equal(rows[4]!.resumed, "with the failing check");
    assert.deepEqual(rows[4]!.commits, [sha("b")]);
    assert.equal(rows[6]!.found, "Passed in batch 4.");
    const last = rows[rows.length - 1]!;
    assert.equal(last.kind, "end");
    assert.equal(last.found, `Merged on main as ${sha("d").slice(0, 7)} in batch 4.`);
    assert.equal(rows.filter((row) => row.kind === "end").length, 1);
  });

  test("levels 2 and 3: merged by the implementor, resumed to merge it after the review approved", () => {
    const log = [
      line(20, "revision", { sha: sha("a") }),
      line(20, "session", { role: "implement", model: "sonnet", outcome: "succeeded", summary: "Done.", sessionId: "s2", next: "review" }),
      line(25, "review", { sha: sha("a"), verdict: "pass", findings: ["[should] A shorter name."], model: "opus" }),
      line(25, "session", { role: "review", model: "opus", outcome: "succeeded", summary: "approve, 1 finding(s)", sessionId: "s3", next: "implement" }),
      line(30, "session", { role: "implement", model: "sonnet", outcome: "succeeded", summary: "Merged.", sessionId: "s4" }),
      line(30, "merged", { sha: sha("a"), target: "main" }),
    ];
    const rows = buildRounds({ log });
    assert.deepEqual(rows.map((row) => row.step), ["implement", "review", "implement", "merged"]);
    assert.equal(rows[1]!.found, "Approves, with 1 suggestion.");
    assert.equal(rows[2]!.resumed, "to merge it");
    assert.match(rows[3]!.found ?? "", /^Merged to main as aaaaaaa/);
  });

  test("a rewrite's parked line counts its own questions; the row only counts them", () => {
    const reason = "Triage, round 1: a rewrite of the description and 2 questions wait for an answer: 1. A? 2. B?";
    const log = [
      line(1, "question", { question: reason, options: [], parked: "needs-decision" }),
      line(1, "session", { role: "triage", model: "haiku", outcome: "succeeded", summary: "x", size: "medium", sessionId: "s1" }),
    ];
    assert.equal(buildRounds({ log })[0]!.found, "Ready, medium · a rewrite and 2 questions");
  });

  test("a triage that asks questions, a failed session, a live one", () => {
    const log = [
      line(1, "question", { question: "Which datum?", options: ["A", "B"], parked: "needs-decision" }),
      line(1, "session", { role: "triage", model: "haiku", outcome: "succeeded", summary: "Ready, small. 1 question for a person.", size: "small", sessionId: "s1" }),
      line(5, "answer", { answer: "A", to: at(1) }),
      line(9, "session", { role: "implement", model: "sonnet", outcome: "failed", summary: "turn limit reached", sessionId: "s2" }),
    ];
    const live = session("s3", item, { role: "implement", model: "sonnet", startedAt: at(10), lastAction: "running the tests", agentSessionId: "agent-3" });
    const rows = buildRounds({ log, sessions: [live] });
    assert.equal(rows[0]!.found, "Ready, small · 1 question");
    // Answered and passed: it waits for no one now, so its edge is green.
    assert.equal(rows[0]!.tone, "good");
    assert.equal(rows[1]!.outcome, "failed");
    assert.equal(rows[1]!.found, "The session failed: turn limit reached");
    assert.equal(rows[2]!.live, true);
    assert.equal(rows[2]!.found, "Now: running the tests");
    assert.equal(rows[2]!.agentSession, "agent-3");
    assert.equal(rows.length, 3);
  });

  test("a hold that ended with no wrap-up (after a stop or a restart) is no failure: the implementor only asked", () => {
    const log = [
      line(1, "question", { question: "Which datum?", options: ["A", "B"], parked: "needs-decision" }),
      line(1, "session", { role: "implement", model: "sonnet", outcome: "succeeded", summary: "Stopped to ask.", sessionId: "s1" }),
      line(9, "session", { role: "implement", outcome: "failed", summary: "Stopped to ask.", wrapUp: true }),
    ];
    const row = buildRounds({ log })[1]!;
    assert.deepEqual([row.outcome, row.did, row.tone], [undefined, "Stopped to ask.", "person"]);
    assert.equal(row.found, "Its wait for a quick answer ended, and it did not wrap up. Its work is kept.");
    // Answered since, it waits for no one.
    assert.equal(buildRounds({ log: [...log, line(12, "answer", { answer: "A", to: at(1) })] })[1]!.tone, "good");
  });

  test("a triage row is amber only while its questions wait: answered, or followed by implement and review, it is green", () => {
    const asked = [
      line(1, "question", { question: "Which datum?", options: ["A", "B"], parked: "needs-decision" }),
      line(1, "session", { role: "triage", model: "haiku", outcome: "succeeded", size: "small", sessionId: "s1" }),
    ];
    assert.equal(buildRounds({ log: asked })[0]!.tone, "person");
    assert.equal(buildRounds({ log: [...asked, line(5, "answer", { answer: "A", to: at(1) })] })[0]!.tone, "good");
    const onward = [...asked, line(5, "answer", { answer: "A", to: at(1) }), line(6, "session", { role: "implement", outcome: "succeeded", summary: "Done.", sessionId: "s2" }), line(8, "session", { role: "review", outcome: "succeeded", sessionId: "s3" })];
    assert.deepEqual(buildRounds({ log: onward }).map((row) => row.tone), ["good", "good", "good"]);
  });

  test("colours: green went well, red failed, amber waits for a person, blue (going) is what runs or waits for Scope Soup itself", () => {
    const log = [
      line(1, "session", { role: "triage", model: "haiku", outcome: "succeeded", size: "small", ready: true, sessionId: "s1" }),
      line(5, "session", { role: "implement", model: "sonnet", outcome: "succeeded", summary: "Done.", sessionId: "s2" }),
      line(8, "revision", { sha: "aaaaaaaaaaaa" }),
      line(9, "review", { verdict: "fail", findings: ["[must] a.ts: bad"] }),
      line(9, "session", { role: "review", model: "opus", outcome: "succeeded", sessionId: "s3" }),
    ];
    const live = session("s4", item, { role: "implement", model: "sonnet", startedAt: at(10) });
    const tones = (rows: ReturnType<typeof buildRounds>) => rows.map((row) => row.tone);
    assert.deepEqual(tones(buildRounds({ log, sessions: [live] })), ["good", "good", "bad", "going"]);
    assert.deepEqual(tones(buildRounds({ log: log.slice(0, 2), parked: { as: "queued", reason: "waits", at: at(6) } })), ["good", "good", "going"]);
    assert.deepEqual(tones(buildRounds({ log: log.slice(0, 2), parked: { as: "needs-decision", reason: "Which?", at: at(6) } })), ["good", "good", "person"]);
    assert.equal(buildRounds({ log: [line(1, "session", { role: "implement", outcome: "limit", sessionId: "s9" })] })[0]!.tone, "going");
  });

  test("that it merged decides the row's words and its colour together, and the merge's own commit is no row of its own", () => {
    // The queue merged: its own revision line and the check are read, the merged line is not yet. The store's job says merged.
    const log = [line(1, "session", { role: "implement", outcome: "succeeded", sessionId: "s2" }), line(8, "revision", { sha: "0123456789ab" }), line(8, "check", { sha: "0123456789ab", verdict: "pass", batch: 2 })];
    const parked = { as: "queued" as const, reason: "Merged on main as 0123456 in batch 2.", at: at(9) };
    const before = buildRounds({ log, parked, merged: { sha: "0123456789ab", target: "main", at: at(9) } });
    assert.deepEqual(before.map((row) => [row.step, row.tone]), [["implement", "good"], ["check", "good"], ["merged", "good"]]);
    assert.equal(before.some((row) => row.step === "commits"), false);
    // Without it a park whose words say merged would show the queue's colour: it does not happen where the job is read.
    assert.equal(before[2]!.found, "Merged to main as 0123456.");
  });

  test("a merged mark with no sha does not drop the commits row", () => {
    const rows = buildRounds({ log: [line(8, "revision", { sha: "0123456789ab" })], merged: { sha: "", target: "main", at: at(9) } });
    assert.equal(rows[0]!.step, "commits");
  });

  test("parseFinding reads the severity mark the review line writes", () => {
    assert.deepEqual(parseFinding("[should] a.ts: shorter"), { severity: "should", text: "a.ts: shorter" });
    assert.deepEqual(parseFinding("no mark"), { text: "no mark" });
  });
});
