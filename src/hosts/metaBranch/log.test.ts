import assert from "node:assert/strict";
import { test } from "node:test";
import { foldLog, parseLog } from "./log.ts";

const robin = { who: "robin", machine: "laptop-a" };
const sam = { who: "sam", machine: "laptop-b" };
const agent = { who: "implement", machine: "laptop-a", agent: true };
const SHA1 = "1111111111111111111111111111111111111111";
const SHA2 = "2222222222222222222222222222222222222222";

const jsonl = (...lines: object[]): string => lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
const fold = (text: string) => foldLog(parseLog(text));

test("log: every line shape that cannot be read is kept with its problem and counted", () => {
  const text = [
    JSON.stringify({ at: "2026-11-18T09:00:00Z", by: robin, kind: "claimed" }),
    "{not json",
    "[1, 2]",
    JSON.stringify({ at: "yesterday", by: robin, kind: "claimed" }),
    JSON.stringify({ at: "2026-11-18T09:00:00", by: robin, kind: "claimed" }),
    JSON.stringify({ at: "2026-11-18T09:00:00Z", by: { machine: "laptop-a" }, kind: "claimed" }),
    JSON.stringify({ at: "2026-11-18T09:00:00Z", by: "robin\u0007", kind: "claimed" }),
    JSON.stringify({ at: "2026-11-18T09:00:00Z", by: robin }),
    "",
    "   ",
    JSON.stringify({ at: "2026-11-18T09:05:00+01:00", by: "sam", kind: "session" }) + "\r",
  ].join("\n");
  const parsed = parseLog(text);
  assert.deepEqual(parsed.entries.map((entry) => [entry.line, entry.kind, entry.by]), [
    [1, "claimed", { who: "robin", machine: "laptop-a", agent: false }],
    [11, "session", { who: "sam", agent: false }],
  ]);
  assert.deepEqual(parsed.malformed.map((bad) => bad.line), [2, 3, 4, 5, 6, 7, 8]);
  assert.equal(parsed.malformed[0]?.raw, "{not json");
  assert.match(parsed.malformed[5]?.problem ?? "", /`by`/);
});

test("fold: unknown kinds and known kinds with misfit fields are kept and counted, never fatal", () => {
  const picture = fold(
    jsonl(
      { at: "2026-11-18T09:00:00Z", by: agent, kind: "revision", sha: SHA1, branch: "scopesoup/A-1" },
      { at: "2026-11-18T09:01:00Z", by: robin, kind: "celebrated", mood: "good" },
      { at: "2026-11-18T09:02:00Z", by: robin, kind: "review", sha: SHA1, verdict: "maybe" },
      { at: "2026-11-18T09:03:00Z", by: robin, kind: "review", verdict: "pass" },
      { at: "2026-11-18T09:04:00Z", by: robin, kind: "revision", sha: "--all" },
      { at: "2026-11-18T09:05:00Z", by: robin, kind: "revision", sha: SHA2, branch: "../main" },
      { at: "2026-11-18T09:06:00Z", by: robin, kind: "claimed", until: "soon" },
      { at: "2026-11-18T09:07:00Z", by: robin, kind: "question" },
    ),
  );
  assert.equal(picture.entries, 8);
  assert.deepEqual(picture.unknown.map((entry) => entry.kind), ["celebrated"]);
  assert.equal(picture.malformed.length, 6);
  assert.deepEqual(picture.revisions.map((line) => line.sha), [SHA1]);
  assert.equal(picture.branch, "scopesoup/A-1");
  assert.equal(picture.reviews.length, 0);
  assert.equal(picture.holder, undefined);
  assert.equal(picture.lastAt, "2026-11-18T09:07:00.000Z");
});

test("fold: the first claim stands, the holder renews and releases, an agent's expired claim can be taken, a person's never runs out", () => {
  const at = (minute: number): string => `2026-11-18T09:${String(minute).padStart(2, "0")}:00Z`;
  const steps = [
    { at: at(0), by: robin, kind: "claimed", until: at(30) },
    { at: at(1), by: sam, kind: "claimed", until: at(40) },
    { at: at(2), by: sam, kind: "released", reason: "robin was first" },
  ];
  const utc = (iso: string): string => iso.replace(":00Z", ":00.000Z");
  assert.deepEqual(fold(jsonl(...steps)).holder, { by: { ...robin, agent: false }, at: utc(at(0)), until: utc(at(30)) });
  const renewed = [...steps, { at: at(20), by: robin, kind: "claimed", until: at(50) }];
  assert.equal(fold(jsonl(...renewed)).holder?.until, utc(at(50)));
  // People have no stall timer: robin's `until` passing does not free the item; only robin's release does.
  const expired = [...steps, { at: at(31), by: sam, kind: "claimed", until: at(59) }];
  assert.equal(fold(jsonl(...expired)).holder?.by.who, "robin");
  const agent = { who: "scopesoup", machine: "laptop-b", agent: true };
  const agentSteps = [{ at: at(0), by: agent, kind: "claimed", until: at(30) }, { at: at(31), by: sam, kind: "claimed", until: at(59) }];
  assert.equal(fold(jsonl(...agentSteps)).holder?.by.who, "sam");
  assert.equal(fold(jsonl(agentSteps[0]!, { at: at(29), by: sam, kind: "claimed", until: at(59) })).holder?.by.who, "scopesoup");
  const released = [...steps, { at: at(5), by: robin, kind: "released", reason: "done for today" }];
  assert.equal(fold(jsonl(...released)).holder, undefined);
  // A person is not tied to a machine: robin's release from another laptop is his own.
  const elsewhere = [...steps, { at: at(5), by: { who: "robin", machine: "laptop-c" }, kind: "released" }];
  assert.equal(fold(jsonl(...elsewhere)).holder, undefined);
  // An agent's claim is machine-bound: the same name on another machine is another agent.
  const agentElsewhere = [agentSteps[0]!, { at: at(5), by: { ...agent, machine: "laptop-c" }, kind: "released" }];
  assert.equal(fold(jsonl(...agentElsewhere)).holder?.by.machine, "laptop-b");
});

test("fold: the change from revision, review, check and merged; a later revision opens it again", () => {
  const lines = [
    { at: "2026-11-18T10:00:00Z", by: agent, kind: "revision", sha: SHA1, branch: "scopesoup/A-1" },
    { at: "2026-11-18T10:10:00Z", by: robin, kind: "review", sha: SHA1, verdict: "pass", findings: ["fine", 3, ""] },
    { at: "2026-11-18T10:20:00Z", by: agent, kind: "check", sha: SHA1, verdict: "fail", command: "pnpm check", findings: "one test failed" },
    { at: "2026-11-18T10:30:00Z", by: agent, kind: "merged", sha: SHA1, target: "main" },
  ];
  const merged = fold(jsonl(...lines));
  assert.deepEqual(merged.reviews.map((line) => [line.sha, line.verdict, line.findings]), [[SHA1, "pass", ["fine"]]]);
  assert.deepEqual(merged.checks.map((line) => [line.verdict, line.command, line.findings]), [["fail", "pnpm check", ["one test failed"]]]);
  assert.deepEqual(merged.merged, { at: "2026-11-18T10:30:00.000Z", by: { ...agent }, sha: SHA1, target: "main" });
  const reopened = fold(jsonl(...lines, { at: "2026-11-18T11:00:00Z", by: agent, kind: "revision", sha: SHA2 }));
  assert.equal(reopened.merged, undefined);
  assert.equal(reopened.branch, "scopesoup/A-1");
  assert.equal(reopened.revisions.length, 2);
});

test("fold: a question is late when another machine's agent had taken the Item in the file before it, whatever the clocks say", () => {
  const [a, b] = ["laptop-a", "laptop-b"].map((machine) => ({ who: "scopesoup", machine, agent: true }));
  const at = (time: string) => `2026-11-18T${time}:00Z`;
  const claim = (by: object | undefined, from: string, until: string) => ({ at: at(from), by, kind: "claimed", until: at(until) });
  const asked = { at: at("10:02"), by: b, kind: "question", question: "Which one?", set: "1@x" };
  const late = (...lines: object[]) => fold(jsonl(...lines)).openQuestions.map((line) => line.late === true);
  const first = claim(b, "10:00", "12:00");
  assert.deepEqual(late(first, claim(a, "13:00", "15:00"), asked), [true], "asked offline, brought after the claim");
  assert.deepEqual(late(first, claim(a, "13:00", "15:00"), asked, claim(a, "14:00", "16:00")), [true], "a renewal takes nothing");
  assert.deepEqual(late(first, asked, claim(a, "13:00", "15:00")), [false], "the claim could read it");
  assert.deepEqual(late(first, claim(a, "13:00", "15:00"), asked, { at: at("14:00"), by: a, kind: "released" }), [false], "nobody works on it");
  // laptop-a let the Item go to wait for a person itself (#628): its question stays, and the other goes, whichever came first.
  const own = { ...asked, at: at("13:30"), by: a, question: "How big?", set: "1@y" };
  const letGo = { at: at("13:31"), by: a, kind: "released" };
  assert.deepEqual(late(first, claim(a, "13:00", "15:00"), own, letGo, asked), [true, false]);
  assert.deepEqual(late(first, claim(a, "13:00", "15:00"), asked, own, letGo), [true, false]);
  assert.deepEqual(late(first, claim(a, "13:00", "15:00"), own, letGo, asked, { at: at("13:40"), by: { who: "robin", machine: "laptop-a" }, kind: "answer", answer: "Small.", to: at("13:30"), toSet: "1@y" }), [false], "its question is answered: whoever claims the Item goes on");
  assert.deepEqual(late(first, own, claim(a, "13:00", "15:00"), letGo, asked), [false, false], "its question is older than its claim");
  assert.deepEqual(late(first, claim(a, "13:00", "15:00"), asked, claim(a, "15:30", "17:30")), [false], "its claim had run out, and the new one could read it");
  assert.deepEqual(late(first, asked), [false], "its asker holds the Item");
  const split = { ...asked, proposal: { id: "abc12345", reason: "Two things in one.", ops: [{ op: "create", item: "new-1", title: "One" }] } };
  assert.equal(fold(jsonl(split)).openQuestions[0]?.proposal?.id, "abc12345");
  assert.deepEqual(late(first, claim(a, "13:00", "15:00"), split), [true], "a proposed restructuring too");
  const begun = { at: at("13:30"), by: { who: "robin", machine: "laptop-a" }, kind: "restructuring", id: "abc12345", until: at("14:00"), take: "t1" };
  assert.deepEqual(late(first, claim(a, "13:00", "15:00"), split, begun), [false], "a person has begun to carry it out");
  assert.deepEqual(late(first, { at: at("13:00"), by: { who: "robin", machine: "laptop-a" }, kind: "claimed", until: at("15:00") }, asked), [false], "a person holds it");
});

test("fold: a question stays open until answered, by `to` or else the newest open one", () => {
  const q = (minute: number, question: string) => ({ at: `2026-11-18T12:0${minute}:00Z`, by: agent, kind: "question", question, options: ["a", "b"], recommendation: "a" });
  const one = fold(jsonl(q(0, "First?"), q(1, "Second?")));
  assert.deepEqual(one.openQuestions.map((line) => line.question), ["First?", "Second?"]);
  assert.deepEqual(one.openQuestions[0]?.options, ["a", "b"]);
  const newest = fold(jsonl(q(0, "First?"), q(1, "Second?"), { at: "2026-11-18T12:05:00Z", by: robin, kind: "answer", answer: "b" }));
  assert.deepEqual(newest.openQuestions.map((line) => line.question), ["First?"]);
  const named = fold(jsonl(q(0, "First?"), q(1, "Second?"), { at: "2026-11-18T12:05:00Z", by: robin, kind: "answer", answer: "a", to: "2026-11-18T12:00:00Z" }));
  assert.deepEqual(named.openQuestions.map((line) => line.question), ["Second?"]);
  const empty = fold(jsonl(q(0, "First?"), { at: "2026-11-18T12:05:00Z", by: robin, kind: "answer" }));
  assert.equal(empty.openQuestions.length, 1);
  assert.equal(empty.malformed.length, 1);
  // A close ends what the Item asked, also after a reopen; another edit does not (#229).
  const edited = (minute: number, fields: object) => ({ at: `2026-11-18T12:0${minute}:00Z`, by: robin, kind: "edited", ...fields });
  const closed = fold(jsonl(q(0, "First?"), edited(1, { changed: ["state"], state: "abandoned" }), edited(2, { changed: ["state"], state: "todo" }), q(3, "Later?")));
  assert.deepEqual(closed.openQuestions.map((line) => line.question), ["Later?"]);
  assert.equal(fold(jsonl(q(0, "First?"), edited(1, { changed: ["description"] }))).openQuestions.length, 1);
});

test("fold: a question keeps options as { label, description } and the context, and plain text options too", () => {
  const options = [{ label: "Keep", description: "less work" }, "Drop it", { label: " ", description: "x" }, 5];
  const picture = fold(jsonl({ at: at(0), by: agent, kind: "question", question: "Which?", options, recommendation: "Keep", context: "Also check the budget line." }));
  assert.deepEqual(picture.openQuestions[0]?.options, [{ label: "Keep", description: "less work" }, "Drop it"]);
  assert.equal(picture.openQuestions[0]?.context, "Also check the budget line.");
});

test("fold: an empty log is an empty picture", () => {
  const picture = fold("");
  assert.equal(picture.entries, 0);
  assert.equal(picture.lastAt, undefined);
  assert.deepEqual([picture.revisions, picture.openQuestions, picture.unknown, picture.malformed], [[], [], [], []]);
});

const at = (minute: number): string => `2026-11-18T09:${String(minute).padStart(2, "0")}:00Z`;

test("fold: the file's order across machines does not matter; the order is `at`, then the machine (or `by` without one), then the place in the file", () => {
  const claimed = { at: at(0), by: robin, kind: "claimed", until: at(30) };
  const released = { at: at(5), by: robin, kind: "released" };
  assert.equal(fold(jsonl(released, claimed)).holder, undefined);
  assert.equal(fold(jsonl(claimed, released)).holder, undefined);
  // Written in the wrong order, and at different offsets for the same instants.
  const early = { at: "2026-11-18T09:00:30+00:00", by: sam, kind: "claimed", until: at(50) };
  const late = { at: at(1), by: robin, kind: "claimed", until: at(50) };
  assert.equal(fold(jsonl(late, early)).holder?.by.who, "sam");
  // The same instant, different machines (here none, so the whole `by`): their text decides, not the file.
  const a = { at: at(2), by: { who: "a" }, kind: "claimed", until: at(50) };
  const b = { at: at(2), by: { who: "b" }, kind: "claimed", until: at(50) };
  assert.equal(fold(jsonl(b, a)).holder?.by.who, "a");
  assert.equal(fold(jsonl(a, b)).holder?.by.who, "a");
});

test("fold: lines with the same whole content count once", () => {
  const question = { at: at(0), by: agent, kind: "question", question: "Which?", options: ["a", "b"] };
  const answer = { at: at(5), by: robin, kind: "answer", answer: "a" };
  // The other laptop wrote the same lines too, one of them with another offset.
  const picture = fold(jsonl(question, question, { ...question, at: "2026-11-18T10:00:00+01:00" }, answer));
  assert.equal(picture.openQuestions.length, 0);
  const sameRevision = [
    { at: at(0), by: agent, kind: "revision", sha: SHA1, branch: "scopesoup/A-1" },
    { at: at(0), by: agent, kind: "revision", sha: SHA1, branch: "scopesoup/A-1" },
    { at: at(1), by: { ...agent, machine: "laptop-b" }, kind: "revision", sha: SHA1, branch: "scopesoup/A-1" },
  ];
  assert.deepEqual(fold(jsonl(...sameRevision)).revisions.map((line) => line.sha), [SHA1]);
  // A bare name and the object form of the same `who` are the same writer.
  const twice = fold(jsonl({ at: at(0), by: "robin", kind: "question", question: "Q?" }, { at: at(0), by: { who: "robin", agent: false }, kind: "question", question: "Q?" }));
  assert.equal(twice.openQuestions.length, 1);
});

test("fold: `merged` counts only for the newest revision", () => {
  const revisions = [
    { at: at(0), by: agent, kind: "revision", sha: SHA1, branch: "scopesoup/A-1" },
    { at: at(1), by: agent, kind: "revision", sha: SHA2 },
  ];
  assert.equal(fold(jsonl(...revisions, { at: at(2), by: agent, kind: "merged", sha: SHA1 })).merged, undefined);
  assert.equal(fold(jsonl(...revisions, { at: at(2), by: agent, kind: "merged", sha: SHA2 })).merged?.sha, SHA2);
  // A revision written after the merge opens the change again, in any file order.
  assert.equal(fold(jsonl(revisions[1] as object, { at: at(2), by: agent, kind: "merged", sha: SHA2 }, { at: at(3), by: agent, kind: "revision", sha: SHA1 })).merged, undefined);
  assert.equal(fold(jsonl(revisions[0] as object, { at: at(2), by: agent, kind: "merged", sha: SHA1 }, revisions[1] as object)).merged, undefined);
});

test("fold: a sha in a log line must be a full commit id", () => {
  const picture = fold(
    jsonl(
      { at: at(0), by: agent, kind: "revision", sha: "1111111" },
      { at: at(1), by: agent, kind: "revision", sha: "A".repeat(40) },
      { at: at(2), by: agent, kind: "revision", sha: SHA1 },
      { at: at(3), by: agent, kind: "merged", sha: SHA1.slice(0, 12) },
      { at: at(4), by: agent, kind: "revision", sha: "3".repeat(64) },
    ),
  );
  assert.deepEqual(picture.revisions.map((line) => line.sha), [SHA1, "3".repeat(64)]);
  assert.equal(picture.malformed.length, 3);
  assert.equal(picture.merged, undefined);
});

test("fold: `claimed` needs `until`", () => {
  const picture = fold(jsonl({ at: at(0), by: robin, kind: "claimed" }));
  assert.equal(picture.holder, undefined);
  assert.equal(picture.malformed.length, 1);
  assert.match(picture.malformed[0]?.problem ?? "", /until/);
});

test("fold: times are UTC and both spellings of a writer are one actor", () => {
  const claimed = { at: "2026-11-18T10:00:00+01:00", by: "robin", kind: "claimed", until: "2026-11-18T12:00:00+01:00" };
  assert.equal(fold(jsonl(claimed, { at: "2026-11-18T09:30:00Z", by: { who: "robin" }, kind: "released" })).holder, undefined);
  const held = fold(jsonl(claimed));
  assert.deepEqual(held.holder, { by: { who: "robin", agent: false }, at: "2026-11-18T09:00:00.000Z", until: "2026-11-18T11:00:00.000Z" });
  assert.equal(held.lastAt, "2026-11-18T09:00:00.000Z");
});

test("fold: an answer names its question by `at`, and by `toBy` when two were asked at the same instant", () => {
  const q = (by: object, question: string) => ({ at: at(0), by, kind: "question", question });
  const questions = [q(robin, "Robin's?"), q(sam, "Sam's?"), { at: at(1), by: robin, kind: "question", question: "Later?" }];
  const both = fold(jsonl(...questions, { at: at(5), by: agent, kind: "answer", answer: "x", to: at(0) }));
  assert.deepEqual(both.openQuestions.map((line) => line.question), ["Later?"]);
  const one = fold(jsonl(...questions, { at: at(5), by: agent, kind: "answer", answer: "x", to: "2026-11-18T10:00:00+01:00", toBy: sam }));
  assert.deepEqual(one.openQuestions.map((line) => line.question).sort(), ["Later?", "Robin's?"]);
  // "robin" with no machine is not robin on laptop-a.
  const named = fold(jsonl(...questions, { at: at(5), by: agent, kind: "answer", answer: "x", to: at(0), toBy: "robin" }));
  assert.equal(named.openQuestions.length, 3);
  const broken = fold(jsonl(...questions, { at: at(5), by: agent, kind: "answer", answer: "x", to: at(0), toBy: 5 }, { at: at(6), by: agent, kind: "answer", answer: "x", to: "tuesday" }));
  assert.equal(broken.openQuestions.length, 3);
  assert.equal(broken.malformed.length, 2);
});

test("log: an answer closes its question whichever folds first (the same instant, a name that sorts before the asker's) (#230)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const ada = { who: "Ada", machine: "laptop-a" };
  const t = "2026-11-18T10:00:00Z";
  // Named by `to`: it folds before the question (Ada sorts before scopesoup) and still closes it.
  assert.equal(fold(jsonl({ at: t, by: soup, kind: "question", question: "Go?" }, { at: t, by: ada, kind: "answer", answer: "Yes", to: t, toBy: soup })).openQuestions.length, 0);
  // Without `to`: it takes the newest question open at the end of its instant.
  const two = fold(jsonl({ at: "2026-11-18T09:00:00Z", by: soup, kind: "question", question: "Older?" }, { at: t, by: soup, kind: "question", question: "Newer?" }, { at: t, by: ada, kind: "answer", answer: "Yes" }));
  assert.deepEqual(two.openQuestions.map((line) => line.question), ["Older?"]);
});

test("log: a new set of questions from Scope Soup replaces the set still open (#211, #230)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const t = "2026-11-18T10:00:00Z";
  const picture = fold(jsonl(
    { at: t, by: soup, kind: "question", question: "Too large?", parked: "not-ready", set: "1" },
    { at: t, by: soup, kind: "question", question: "First of two?", parked: "needs-decision", set: "2" },
    { at: t, by: soup, kind: "question", question: "Second of two?", parked: "needs-decision", set: "2" },
    { at: t, by: robin, kind: "question", question: "A person's own?" },
  ));
  // One machine's lines of an instant fold in file order (#270).
  assert.deepEqual(picture.openQuestions.map((line) => line.question), ["First of two?", "Second of two?", "A person's own?"]);
});

test("log: an answer to one of several questions asked in the same instant closes that one only (#230)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const t = "2026-11-18T10:00:00Z";
  const picture = fold(jsonl(
    { at: t, by: soup, kind: "question", question: "First?" },
    { at: t, by: soup, kind: "question", question: "Second?" },
    { at: "2026-11-18T10:05:00Z", by: robin, kind: "answer", answer: "Yes", to: t, toBy: soup, toQuestion: "Second?" },
  ));
  assert.deepEqual(picture.openQuestions.map((line) => line.question), ["First?"]);
});

test("log: an answer named by its park's set closes that set's question, also one that folds after it (#230)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const ada = { who: "Ada", machine: "laptop-a" };
  const t = "2026-11-18T10:00:00Z";
  // Set 1 is answered (folding before its question), and set 2, asked in the same instant, stays open.
  const picture = fold(jsonl(
    { at: t, by: soup, kind: "question", question: "First park?", parked: "needs-decision", set: "1" },
    { at: t, by: ada, kind: "answer", answer: "Yes", toSet: "1" },
  ));
  assert.equal(picture.openQuestions.length, 0);
  const later = fold(jsonl(
    { at: t, by: soup, kind: "question", question: "First park?", parked: "needs-decision", set: "1" },
    { at: t, by: ada, kind: "answer", answer: "Yes", toSet: "1" },
    { at: t, by: soup, kind: "question", question: "Second park?", parked: "needs-decision", set: "2" },
  ));
  assert.deepEqual(later.openQuestions.map((line) => line.question), ["Second park?"]);
});

test("log: the same question of a set written twice (a retried write) is one question, and stays answered (#230)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const ask = (at: string) => ({ at, by: soup, kind: "question", question: "Go?", parked: "needs-decision", set: "1" });
  assert.equal(fold(jsonl(ask("2026-11-18T10:00:00Z"), ask("2026-11-18T10:01:00Z"))).openQuestions.length, 1);
  const answered = { at: "2026-11-18T10:01:00Z", by: { who: "Ada", machine: "laptop-a" }, kind: "answer", answer: "Yes", to: "2026-11-18T10:00:00Z", toBy: soup, toQuestion: "Go?" };
  assert.equal(fold(jsonl(ask("2026-11-18T10:00:00Z"), answered, ask("2026-11-18T10:01:00Z"))).openQuestions.length, 0);
});

test("log: one machine's lines of one second keep their file order, so questions asked after a close and a reopen stay open (#270)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const t = "2026-11-18T10:00:00Z";
  // A person on laptop-a closes and reopens, then Scope Soup on laptop-a parks on two questions, all in one second.
  const picture = fold(jsonl(
    { at: t, by: robin, kind: "edited", changed: ["state"], state: "abandoned" },
    { at: t, by: robin, kind: "edited", changed: ["state"], state: "todo" },
    { at: t, by: soup, kind: "question", question: "First?", set: "1" },
    { at: t, by: soup, kind: "question", question: "Second?", set: "1" },
  ));
  assert.deepEqual(picture.openQuestions.map((line) => line.question), ["First?", "Second?"]);
  // Written before the close on the same machine: ended.
  const before = fold(jsonl({ at: t, by: soup, kind: "question", question: "Before?" }, { at: t, by: robin, kind: "edited", changed: ["state"], state: "done" }));
  assert.equal(before.openQuestions.length, 0);
});

test("log: a question of another machine in the close's second is ended, wherever it sits in the file (#270)", () => {
  const t = "2026-11-18T10:00:00Z";
  const close = { at: t, by: robin, kind: "edited", changed: ["state"], state: "abandoned" };
  const question = (by: object) => ({ at: t, by, kind: "question", question: "Other machine?" });
  // laptop-b sorts after laptop-a, so its question folds after the close: still ended, the file's order across machines is not trusted.
  assert.equal(fold(jsonl(close, question(sam))).openQuestions.length, 0);
  assert.equal(fold(jsonl(question(sam), close)).openQuestions.length, 0);
  // laptop-0 sorts before laptop-a: it folds before the close and is ended there.
  assert.equal(fold(jsonl(close, question({ who: "kim", machine: "laptop-0" }))).openQuestions.length, 0);
});

test("log: a close ends a question before it in the file that the clocks fold after it, also after a reopen (#290)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  // laptop-a parks at 10:31; laptop-b, whose clock is behind, read the park and closes the Item at 10:30 by its clock; laptop-a reopens.
  const lines = [
    { at: "2026-11-18T10:31:00Z", by: soup, kind: "question", question: "Part 40?", set: "1@2026-11-18T10:31:00.000Z" },
    { at: "2026-11-18T10:30:23Z", by: sam, kind: "edited", changed: ["state"], state: "abandoned" },
    { at: "2026-11-18T10:31:01Z", by: robin, kind: "edited", changed: ["state"], state: "todo" },
  ];
  assert.equal(fold(jsonl(...lines)).openQuestions.length, 0);
  // Appended after the close (its park read the Item before the close, the clocks as before): ended too, so not open after the reopen
  // (#304, seed 436: no job waited on it any more).
  assert.equal(fold(jsonl(lines[1]!, lines[0]!, lines[2]!)).openQuestions.length, 0);
  // A reopen between the close and the question in the file: the park read the reopen, and its question asks.
  assert.equal(fold(jsonl(lines[1]!, { ...lines[2]!, at: "2026-11-18T10:30:50Z" }, lines[0]!)).openQuestions.length, 1);
});

test("log: a question the closing machine wrote after another machine's reopen asks, though its clock folds it before the reopen (#290)", () => {
  const soup = { who: "scopesoup", machine: "laptop-b", agent: true };
  const picture = fold(jsonl(
    { at: "2026-11-18T09:58:40Z", by: sam, kind: "edited", changed: ["state"], state: "abandoned" },
    { at: "2026-11-18T10:00:30Z", by: robin, kind: "edited", changed: ["state"], state: "todo" },
    { at: "2026-11-18T09:59:35Z", by: soup, kind: "question", question: "Part 70?", set: "1@2026-11-18T09:59:35.000Z" },
  ));
  assert.deepEqual(picture.openQuestions.map((line) => line.question), ["Part 70?"]);
});

test("log: a question that folds while the Item is closed is ended, until a reopen (#270)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const t = "2026-11-18T10:00:00Z";
  const close = { at: t, by: robin, kind: "edited", changed: ["state"], state: "abandoned" };
  // A park committed right after a close, the same machine and second, no reopen (the orchestrator read the Item before the close).
  assert.equal(fold(jsonl(close, { at: t, by: soup, kind: "question", question: "Late park?", set: "1" })).openQuestions.length, 0);
  // A later second too.
  assert.equal(fold(jsonl(close, { at: "2026-11-18T10:00:05Z", by: soup, kind: "question", question: "Later?" })).openQuestions.length, 0);
  // Another edit is not a reopen; a state that is not closed is.
  const later = (state: object) => fold(jsonl(close, { at: t, by: robin, kind: "edited", changed: ["labels"], ...state }, { at: t, by: soup, kind: "question", question: "After?" }));
  assert.equal(later({}).openQuestions.length, 0);
  assert.equal(later({ state: "todo" }).openQuestions.length, 1);
});

test("log: a reopen from another machine whose clock is behind the close does not leave later questions ended (#271)", () => {
  const soup = { who: "scopesoup", machine: "laptop-b", agent: true };
  const picture = fold(jsonl(
    { at: "2026-11-20T15:00:02Z", by: robin, kind: "edited", changed: ["state"], state: "done" },
    // Written after the close, on laptop-c, whose clock is 10 s behind: it folds before the close.
    { at: "2026-11-20T14:59:52Z", by: { who: "kim", machine: "laptop-c" }, kind: "edited", changed: ["state"], state: "todo" },
    { at: "2026-11-20T15:00:15Z", by: soup, kind: "question", question: "Should it do part 30?", set: `1@2026-11-20T15:00:15.000Z` },
  ));
  assert.deepEqual(picture.openQuestions.map((line) => line.question), ["Should it do part 30?"]);
});

test("log: the closing machine's own question after its close is still ended, in a later second too (#270, #271)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const close = { at: "2026-11-18T10:00:00Z", by: robin, kind: "edited", changed: ["state"], state: "done" };
  assert.equal(fold(jsonl(close, { at: "2026-11-18T10:00:13Z", by: soup, kind: "question", question: "Late park?" })).openQuestions.length, 0);
  // Another machine's question after the close in the file, with no reopen between them, ends too: its park read the Item before the
  // close (#304). One before the close in the file is ended by the close wherever the clocks fold it (#290).
  assert.equal(fold(jsonl(close, { at: "2026-11-18T10:00:13Z", by: sam, kind: "question", question: "Other machine?" })).openQuestions.length, 0);
});

test("log: a reopen from another machine in the instant of the closing machine's next question keeps it open (#271)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const picture = fold(jsonl(
    { at: "2026-11-18T10:34:04Z", by: robin, kind: "edited", changed: ["state"], state: "done" },
    // laptop-a read the reopen and parked again in the reopen's second: by the machine's name its question folds before the reopen.
    { at: "2026-11-18T10:34:08Z", by: sam, kind: "edited", changed: ["state"], state: "todo" },
    { at: "2026-11-18T10:34:08Z", by: soup, kind: "question", question: "Should it do part 70?" },
  ));
  assert.deepEqual(picture.openQuestions.map((line) => line.question), ["Should it do part 70?"]);
});

test("log: the closing machine parks again after another machine's reopen whose clock is behind: its question is open (#271)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const picture = fold(jsonl(
    { at: "2026-11-20T15:01:17Z", by: robin, kind: "edited", changed: ["state"], state: "done" },
    // Written after the close (later in the file), on laptop-b, whose clock is behind: it folds before the close.
    { at: "2026-11-20T15:00:04Z", by: sam, kind: "edited", changed: ["state"], state: "todo" },
    { at: "2026-11-21T01:09:33Z", by: soup, kind: "question", question: "Should it do part 70?" },
  ));
  assert.deepEqual(picture.openQuestions.map((line) => line.question), ["Should it do part 70?"]);
});

test("log: a reopen later in the file and in fold order does not bring back the closing machine's stale park (#271)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const picture = fold(jsonl(
    { at: "2026-11-20T10:00:00Z", by: robin, kind: "edited", changed: ["state"], state: "done" },
    // A park that read the Item before the close, written after it by the closing machine.
    { at: "2026-11-20T10:00:05Z", by: soup, kind: "question", question: "Stale park?" },
    { at: "2026-11-21T09:00:00Z", by: sam, kind: "edited", changed: ["state"], state: "todo" },
  ));
  assert.deepEqual(picture.openQuestions, []);
  // Behind in fold order but written before the stale park: that park did not read it either.
  const behind = fold(jsonl(
    { at: "2026-11-20T10:00:00Z", by: robin, kind: "edited", changed: ["state"], state: "done" },
    { at: "2026-11-20T09:59:00Z", by: sam, kind: "edited", changed: ["state"], state: "todo" },
    { at: "2026-11-20T10:00:05Z", by: soup, kind: "question", question: "Stale park?" },
  ));
  assert.deepEqual(behind.openQuestions.map((line) => line.question), ["Stale park?"], "written after the reopen in the file: it read the reopen");
  const before = fold(jsonl(
    { at: "2026-11-20T10:00:00Z", by: robin, kind: "edited", changed: ["state"], state: "done" },
    { at: "2026-11-20T10:00:05Z", by: soup, kind: "question", question: "Stale park?" },
    { at: "2026-11-20T09:59:00Z", by: sam, kind: "edited", changed: ["state"], state: "todo" },
  ));
  assert.deepEqual(before.openQuestions, [], "written before the reopen in the file: it asks nothing");
});

test("log: lines without `machine` are each their own writer: a close ends that writer's later questions of its second (#270)", () => {
  const t = "2026-11-18T10:00:00Z";
  const kim = { who: "kim" };
  const picture = fold(jsonl(
    { at: t, by: kim, kind: "edited", changed: ["state"], state: "done" },
    { at: t, by: kim, kind: "edited", changed: ["state"], state: "todo" },
    { at: t, by: kim, kind: "question", question: "Reopened and asked?" },
  ));
  assert.equal(picture.openQuestions.length, 0);
});

test("log: a person's claim folds after Scope Soup's release of the same machine and second when written after it (#270)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const t = "2026-11-18T10:00:00Z";
  const lines = [
    { at: "2026-11-18T09:59:00Z", by: soup, kind: "claimed", until: "2026-11-18T11:00:00Z" },
    { at: t, by: soup, kind: "released" },
    { at: t, by: robin, kind: "claimed", until: "2026-11-19T10:00:00Z" },
  ];
  assert.equal(fold(jsonl(...lines)).holder?.by.who, "robin");
  // Written the other way round, robin's claim came while Scope Soup held it: refused, then the release frees the Item.
  assert.equal(fold(jsonl(lines[0]!, lines[2]!, lines[1]!)).holder, undefined);
});

test("fold: Scope Soup's blockers are the blocked line with the greatest `after`; a line decided earlier loses, whatever its clock (#298)", () => {
  const at = (minute: number): string => `2026-11-18T09:${String(minute).padStart(2, "0")}:00Z`;
  const a = { who: "scopesoup", machine: "laptop-a", agent: true };
  const b = { who: "scopesoup", machine: "laptop-b", agent: true };
  const first = { at: at(0), by: a, kind: "blocked", on: ["A-2"], after: 0 };
  // laptop-b read that line and cleared it; laptop-a's owed [A-3], decided before it read laptop-b's line, is written late.
  const cleared = { at: at(5), by: b, kind: "blocked", on: [], after: 1 };
  assert.deepEqual(fold(jsonl(first, cleared, { at: at(9), by: a, kind: "blocked", on: ["A-3"], after: 0 })).blockedBy, []);
  // A fast clock: laptop-a's line (decided first) is stamped later than laptop-b's, which read it.
  assert.deepEqual(fold(jsonl({ ...first, at: at(30) }, cleared)).blockedBy, []);
  // Two lines that did not see each other (the same `after`): fold order decides.
  assert.deepEqual(fold(jsonl(first, { at: at(1), by: b, kind: "blocked", on: ["A-4"], after: 0 })).blockedBy, ["A-4"]);
  assert.equal(fold(jsonl({ at: at(0), by: a, kind: "blocked", on: ["A-2"] })).malformed.length, 1, "`after` is required");
});

test("log: Scope Soup's question about a closed Item's branch stays open while it is closed, until answered or reopened (#342)", () => {
  const soup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const close = { at: "2026-11-18T10:00:00Z", by: robin, kind: "edited", changed: ["state"], state: "abandoned" };
  const asked = { at: "2026-11-18T10:00:05Z", by: soup, kind: "question", question: "Delete the work on scopesoup/A-1 (2 commits not on main), or keep it?", options: ["Delete", "Keep"], branch: "scopesoup/A-1" };
  const open = fold(jsonl(close, asked));
  assert.deepEqual(open.openQuestions.map((line) => line.branch), ["scopesoup/A-1"]);
  assert.equal(fold(jsonl(close, asked, { at: "2026-11-18T10:01:00Z", by: robin, kind: "answer", answer: "Keep", to: asked.at })).openQuestions.length, 0);
  assert.equal(fold(jsonl(close, asked, { at: "2026-11-18T10:01:00Z", by: robin, kind: "edited", changed: ["state"], state: "todo" })).openQuestions.length, 0);
  // `branch` counts only on Scope Soup's own line: a person's question naming one is an ordinary question, ended by the close.
  assert.equal(fold(jsonl(close, { ...asked, by: robin })).openQuestions.length, 0);
});
