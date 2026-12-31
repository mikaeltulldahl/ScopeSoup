import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogRecord, OpenQuestion } from "../model/types.ts";
import type { Job, JobAt, JobParked } from "./jobs.ts";
import { CHECKED_OUT, MERGE_CONFLICTS } from "../core/turns.ts";
import { answeredElsewhere, answeredInLog, answerWaitsFor, pushNotice, releaseIn, stepAt, asImplement, askedInLog, nextPark, parkSet, asReview, asTriage, changedRewrite, hasMarkup, recoverFields, sameText, withoutVerification, dropUnreadable, loadJobs, saveJobs, parkedOf, writingOf, atStep, awaitText, endSession, handOverTaken, markMerged, nextStep, owesHandOver, parkJob, release, startSession, toReview, wait, editParked, toTriage, oweHandOver, oweClose } from "./jobs.ts";
import { openStore } from "../store/store.ts";

/** The sha of the job's change on main, once it merged. */
const shaOf = (job: Job | null | undefined): string | undefined => (job?.at.kind === "merged" ? job.at.sha : undefined);

test("a stored answer that carries the removed tests or untested fields is still read", () => {
  const implement = asImplement({ done: true, summary: "s", risk: "low", riskReason: "r", tests: "Added a test for parsing." });
  assert.ok(implement);
  assert.equal(implement.summary, "s");
  assert.equal("tests" in implement, false);
  const triage = asTriage({ ready: true, size: "small", paths: [], risk: "low", riskReason: "r", untested: "src/export" });
  assert.ok(triage);
  assert.equal("untested" in triage, false);
});

test("a triage answer with tool-call markup inside a string is malformed", () => {
  const base = { ready: false, size: "large", paths: [], risk: "high" };
  const broken = { ...base, riskReason: 'still merges on host writes.</riskReason>\n<parameter name="notReadyReason">Size is large: it bundles four pieces</notReadyReason>' };
  assert.equal(asTriage(broken), null);
  assert.equal(asTriage({ ...base, riskReason: "r", notReadyReason: 'x</notReadyReason>' }), null);
  assert.equal(asTriage({ ...base, riskReason: "r", notReadyReason: "Size is large: it bundles four pieces" })?.notReadyReason, "Size is large: it bundles four pieces");
});

test("a triage answer that quotes an HTML closing tag is not malformed", () => {
  const base = { ready: true, size: "small", risk: "low" };
  assert.deepEqual(asTriage({ ...base, paths: [], blockers: ["The web change wraps text in <summary>x</summary>."] })?.blockers, ["The web change wraps text in <summary>x</summary>."]);
  assert.ok(asTriage({ ...base, paths: ["web/a</div>.html"], riskReason: "r" }));
  assert.equal(asTriage({ ...base, ready: false, paths: [], riskReason: "r", notReadyReason: "closes </div> early" })?.notReadyReason, "closes </div> early");
});

test("a not-ready or needs-decision triage answer without its reason is malformed", () => {
  const base = { size: "small", paths: [], risk: "low", riskReason: "r" };
  assert.equal(asTriage({ ...base, ready: false }), null);
  assert.equal(asTriage({ ...base, ready: false, notReadyReason: "  " }), null);
  assert.ok(asTriage({ ...base, ready: true }));
});

test("a decision in an answer keeps options as { label, description }, plain text options, and the context", () => {
  const triage = asTriage({
    ready: true, size: "small", paths: [], risk: "high", riskReason: "r",
    questions: [{ question: "Which?", options: [{ label: "A", description: "why a" }, "B: plain", 7], recommendation: "A", context: " Note. " }],
  });
  assert.deepEqual(triage?.decisions?.[0], { question: "Which?", options: [{ label: "A", description: "why a" }, "B: plain"], recommendation: "A", context: "Note." });
  const implement = asImplement({ done: false, summary: "s", risk: "low", needs: "decision", decision: { question: "Q?", options: ["x"], recommendation: "" } });
  assert.deepEqual(implement?.decision, { question: "Q?", options: ["x"], recommendation: "" });
});

test("a triage answer's old `decisions`, `decision` and `hidesDecision` keys are not read", () => {
  const base = { ready: true, size: "small", paths: [] };
  const question = { question: "Which?", options: ["a", "b"], recommendation: "a" };
  assert.equal(asTriage({ ...base, decisions: [question] })?.decisions, undefined);
  assert.equal(asTriage({ ...base, decision: question })?.decisions, undefined);
  assert.ok(asTriage({ ...base, hidesDecision: true }));
  assert.equal(asTriage({ ...base, questions: [question, { ...question, question: " " }] })?.decisions?.length, 1);
});

test("a trailing (recommended) the model wrote in an option label is dropped, and the recommendation still matches its label", () => {
  const triage = asTriage({
    ready: true, size: "small", paths: [],
    questions: [{ question: "Which?", options: [{ label: "Whole numbers (Recommended)", description: "d" }, "Other (RECOMMENDED) "], recommendation: "Whole numbers (recommended)" }],
  });
  assert.deepEqual(triage?.decisions?.[0]?.options, [{ label: "Whole numbers", description: "d" }, "Other"]);
  assert.equal(triage?.decisions?.[0]?.recommendation, "Whole numbers");
});

// Shortened from what real sessions answered: the fields after the summary ran into its string as tool-call markup.
const RUN_INTO_SUMMARY = {
  done: true,
  summary: 'Added src/area.js and its test.</summary>\n<parameter name="decisions">[{"question":"Which value should the test assert?","chosen":"0.06","others":["6"],"why":"The Item defines square metres."}]',
  aboutOthers: [],
};
const QUESTION_INTO_SUMMARY = {
  done: false,
  summary: 'Fixed the docstring. The Item still says 6.</summary>\n<parameter name="question">{"question":"Which value should the Item use?","options":[{"label":"Keep 0.06","description":"Square metres."},{"label":"Return 6","description":"Not square metres."}],"recommendation":"Keep 0.06"}</parameter>\n<parameter name="decisions">[]',
};
const MERGED_AS_INTO_SUMMARY = {
  done: true,
  summary: 'Done on the branch.</summary>\n<parameter name="mergedAs"></parameter>\n<parameter name="decisions">[{"question":"How to update the branch?","chosen":"merge","others":["rebase"],"why":"Keeps the commits."}]',
};

test("an implement answer with fields run into its summary is malformed as it is, and its fields are recovered", () => {
  for (const raw of [RUN_INTO_SUMMARY, QUESTION_INTO_SUMMARY, MERGED_AS_INTO_SUMMARY]) {
    assert.equal(asImplement(raw), null);
    const { value, recovered } = recoverFields(raw);
    assert.ok(recovered.includes("decisions"));
    assert.equal(hasMarkup(value), false);
    const answer = asImplement(value);
    assert.ok(answer);
    assert.doesNotMatch(answer.summary, /parameter|<\/summary>/);
  }
  assert.deepEqual(asImplement(recoverFields(RUN_INTO_SUMMARY).value)?.decisions, [{ question: "Which value should the test assert?", chosen: "0.06", others: ["6"], why: "The Item defines square metres." }]);
  assert.equal(asImplement(recoverFields(RUN_INTO_SUMMARY).value)?.summary, "Added src/area.js and its test.");
  const asked = asImplement(recoverFields(QUESTION_INTO_SUMMARY).value);
  assert.deepEqual(asked?.decision?.options, [{ label: "Keep 0.06", description: "Square metres." }, { label: "Return 6", description: "Not square metres." }]);
  assert.equal(asked?.decision?.recommendation, "Keep 0.06");
  assert.deepEqual(recoverFields(QUESTION_INTO_SUMMARY).recovered, ["question", "decisions"]);
});

test("fields run into a string are left there, and the answer stays malformed, when they cannot all be read", () => {
  // A field the answer already gives is never overwritten.
  const given = { ...RUN_INTO_SUMMARY, decisions: [{ question: "q", chosen: "c" }] };
  assert.deepEqual(recoverFields(given), { value: given, recovered: [] });
  // Broken JSON, text between the blocks, markup before them, or the field itself again.
  for (const summary of [
    'Done.</summary>\n<parameter name="decisions">[{"question":',
    'Done.</summary>\n<parameter name="mergedAs">x</parameter> and more\n<parameter name="decisions">[]',
    'Done.</decisions> then <parameter name="decisions">[]',
    'Done.</summary>\n<parameter name="summary">again',
  ]) {
    const raw = { done: true, summary };
    assert.deepEqual(recoverFields(raw).recovered, [], summary);
    assert.equal(asImplement(recoverFields(raw).value), null, summary);
  }
  // Markup nested in a recovered field is still caught.
  const nested = { done: false, summary: 'S.</summary>\n<parameter name="question">{"question":"Q?</question>","options":[]}' };
  assert.deepEqual(recoverFields(nested).recovered, ["question"]);
  assert.equal(asImplement(recoverFields(nested).value), null);
});

test("a question's or a decision's markup makes an implement answer malformed; an aboutOthers entry with markup is dropped alone", () => {
  assert.equal(asImplement({ done: false, summary: "s", question: { question: 'Which?</question>\n<parameter name="options">["a","b"]', options: [] } }), null);
  assert.equal(asImplement({ done: true, summary: "s", decisions: [{ question: "q", chosen: 'c</chosen><parameter name="why">w' }] }), null);
  const kept = asImplement({ done: true, summary: "s", aboutOthers: [{ item: "A-2", questions: [{ question: 'Q?</question><parameter name="options">[]' }] }] });
  assert.ok(kept);
  assert.equal(kept.aboutOthers, undefined);
});

test("a review answer with markup in a finding is malformed; an HTML closing tag in one is not", () => {
  assert.equal(asReview({ verdict: "approve", findings: [{ severity: "should", text: 'Rename it.</text>\n<parameter name="file">src/a.js' }] }), null);
  assert.equal(asReview({ verdict: "approve", findings: [{ severity: "should", text: "t</severity>" }] }), null);
  assert.equal(asReview({ verdict: "approve", findings: [{ severity: "should", text: "The page closes </summary> early." }] })?.findings.length, 1);
});

test("a triage answer with a field run into another string is recovered", () => {
  const raw = { ready: false, size: "large", paths: [], riskReason: 'r</riskReason>\n<parameter name="notReadyReason">Size is large</notReadyReason>' };
  const { value, recovered } = recoverFields(raw);
  assert.deepEqual(recovered, ["notReadyReason"]);
  assert.equal(asTriage(value)?.notReadyReason, "Size is large");
});

test("a triage's rewrite that changes only whitespace, or only appends the Verification field again, is no change (#171)", () => {
  assert.equal(sameText("One.\n\nTwo. ", "One. Two."), true);
  assert.equal(sameText("One.", "One!"), false);
  assert.equal(changedRewrite("One.\n\nTwo.\n", "One.\nTwo.", undefined), "");
  assert.equal(changedRewrite("", "One.", undefined), "");
  assert.equal(changedRewrite(" One, two. ", "One.", undefined), "One, two.");
  const verification = "The table shows metres.";
  for (const appended of ["Verification: The table shows metres.", "## Verification\nThe table shows  metres.", "**Verification:** The table shows metres."]) {
    assert.equal(changedRewrite(`Show tides.\n\n${appended}`, "Show tides.", verification), "", appended);
  }
  // Cut from a rewrite that changes something else too, so the field is not shown twice.
  assert.equal(changedRewrite("Show tides in metres.\n\nVerification: The table shows metres.", "Show tides.", verification), "Show tides in metres.");
  // A different Verification text is the rewrite's own; a description that already holds it keeps it.
  assert.equal(withoutVerification("Show tides.\nVerification: something else.", verification), "Show tides.\nVerification: something else.");
  assert.equal(changedRewrite("Show tides.\nVerification: The table shows metres.", "Show tides.\nVerification: The table shows metres.", verification), "");
  assert.equal(changedRewrite("Show tides.", "Show tides.\nVerification: The table shows metres.", verification), "Show tides.");
});

// #248: a parked job reads the answers its questions got in the Item's log, from any machine's board.
const ASKED_AT = "2026-11-18T10:00:00.000Z";
const B = { who: "scopesoup", machine: "laptop-b", agent: true };
const decisions = ["Should it do part 1?", "Should it do part 2?"].map((question) => ({ question, options: ["yes", "no"], recommendation: "yes" }));
const parkedJob = (several: boolean): Job => ({
  item: { host: "metaBranch", kind: "work", id: "A-1" }, workspace: "w", branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: ASKED_AT, parks: 2,
    triage: { ready: true, size: "small", paths: [], decisions: several ? decisions : [decisions[0]!] },
  at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: several ? "Triage found 2 decisions" : decisions[0]!.question, at: ASKED_AT }, ask: several ? { is: "questions", list: decisions } : { is: "question", decision: decisions[0]! } },
});
const question = (text: string, set: string, at = ASKED_AT): LogRecord => ({ at, by: B, kind: "question", fields: { question: text, parked: "needs-decision", set } });
const answer = (text: string, fields: Record<string, unknown>): LogRecord => ({ at: "2026-11-18T10:00:30.000Z", by: { who: "Ada", machine: "laptop-a", agent: false }, kind: "answer", fields: { answer: text, ...fields } });
const open = (line: LogRecord): OpenQuestion => ({ at: line.at, by: line.by, question: line.fields.question as string, options: [] });

test("a parked job's questions in the log: open until an answer names them, by its time or its set", () => {
  const set = `2@${ASKED_AT}`;
  const one = question(decisions[0]!.question, set);
  assert.deepEqual(askedInLog(parkedJob(false), { log: [one], openQuestions: [open(one)] }), [{ question: decisions[0]!.question, open: true }]);
  const named = answer("yes", { to: ASKED_AT, toBy: B, toQuestion: decisions[0]!.question });
  assert.deepEqual(askedInLog(parkedJob(false), { log: [one, named], openQuestions: [] }), [{ question: decisions[0]!.question, open: false, answer: { text: "yes", by: "Ada", machine: "laptop-a" } }]);
  const bySet = answer("no", { toSet: set });
  assert.deepEqual(askedInLog(parkedJob(false), { log: [one, bySet], openQuestions: [] })?.[0]?.answer, { text: "no", by: "Ada", machine: "laptop-a" });
});

test("of several questions each is read on its own; another park's lines and other questions do not count", () => {
  const set = `2@${ASKED_AT}`;
  const [first, second] = decisions.map((each) => question(each.question, set));
  const asked = askedInLog(parkedJob(true), { log: [first!, second!, answer("no", { to: ASKED_AT, toQuestion: decisions[1]!.question })], openQuestions: [open(first!)] });
  assert.deepEqual(asked, [{ question: decisions[0]!.question, open: true }, { question: decisions[1]!.question, open: false, answer: { text: "no", by: "Ada", machine: "laptop-a" } }]);
  // An earlier park with the same set (a job made again) that asked something else is not this park's.
  assert.equal(askedInLog(parkedJob(false), { log: [question("Something else?", set), answer("yes", { toSet: set })], openQuestions: [] }), null);
  // Nothing in the log (a GitHub Item, or a post tried again): nothing to read.
  assert.equal(askedInLog(parkedJob(false), { openQuestions: [] }), null);
  assert.equal(askedInLog({ ...parkedJob(false), at: { kind: "parked", step: "triage", parked: { as: "escalated", reason: "GitHub could not be written", at: ASKED_AT, retry: "post", posting: decisions[0]!.question } } }, { log: [first!], openQuestions: [] }), null);
});

test("an answer for a park whose questions were never posted does not release a later park in the same instant (#278)", () => {
  // Park 1 asked at ASKED_AT and was answered from a board (by its set: the store had not read its questions back), but its questions
  // never reached the log; then the job was dropped. The job made again parks in the same instant, asking the same.
  const old = answer("no", { toSet: `1@${ASKED_AT}` });
  const again: Job = { ...parkedJob(false), parks: undefined };
  again.parks = nextPark(again, [old]);
  assert.notEqual(parkSet(again), `1@${ASKED_AT}`, "the later park takes the set the old answer names");
  const asked = askedInLog(again, { log: [old, question(decisions[0]!.question, parkSet(again))], openQuestions: [] });
  assert.equal(asked?.[0]?.answer, undefined, "the old answer releases the later park");
});

test("the next park counts on from the job's own count when its last park left no line in the log (#337 step 5)", () => {
  // A queued or handed-over park writes no question line, and a park's unwritten owed lines go with it: the job's count still holds them.
  const counted: Job = { ...parkedJob(false), parks: 5 };
  assert.equal(nextPark(counted, [question(decisions[0]!.question, `3@${ASKED_AT}`)]), 6);
  // Without its own count, the log's highest set or answered set decides.
  const fresh: Job = { ...parkedJob(false), parks: undefined };
  assert.equal(nextPark(fresh, [question(decisions[0]!.question, `3@${ASKED_AT}`), answer("yes", { toSet: `4@${ASKED_AT}` })]), 5);
  // Another park's line with the job's number but another time is not this park's: the full set is read here.
  const other = question(decisions[0]!.question, `2@2026-11-18T09:00:00.000Z`);
  assert.equal(askedInLog(parkedJob(false), { log: [other], openQuestions: [open(other)] }), null);
});

test("each move builds the case it goes to, keeping what that case carries and nothing else", () => {
  const base = { item: { host: "meta", kind: "work" as const, id: "A-1" }, workspace: "w", branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: "2026-01-01T00:00:00Z" };
  const parked: JobParked = { as: "escalated", reason: "r", at: "t", byStep: true };
  const job: Job = { ...base, at: { kind: "implement", run: { is: "running", session: "s1" }, merge: true } };
  // Parking ends the session; the approval to merge stays for the answer.
  parkJob(job, parked);
  assert.deepEqual(job.at, { kind: "parked", step: "implement", parked, merge: true });
  release(job);
  assert.deepEqual(job.at, { kind: "implement", run: { is: "waiting" }, merge: true });
  // Staying at the step keeps what the step carries; another step does not.
  nextStep(job, "implement", "n");
  assert.deepEqual(job.at, { kind: "implement", run: { is: "waiting", notBefore: "n" }, merge: true });
  nextStep(job, "review", "n");
  assert.deepEqual(job.at, { kind: "review", run: { is: "waiting", notBefore: "n" } });
  // A Merge queue pick over a running review owes the hand-over once the session is over.
  startSession(job, "s2");
  toReview(job, true);
  assert.deepEqual(job.at, { kind: "review", run: { is: "running", session: "s2", owes: "hand-over" } });
  endSession(job);
  assert.deepEqual(job.at, { kind: "hand-over", step: "review" });
  assert.equal(owesHandOver(job), true);
  // A merged job keeps what it was parked as.
  handOverTaken(job);
  parkJob(job, { as: "queued", reason: "q", at: "t" });
  markMerged(job, "abc");
  assert.deepEqual(job.at, { kind: "merged", step: "review", sha: "abc", parked: { as: "queued", reason: "q", at: "t" } });
  assert.equal(shaOf(job), "abc");
});

test("a move asked of a case its callers are never in throws, and leaves the job as it was", () => {
  const base = { item: { host: "meta", kind: "work" as const, id: "A-1" }, workspace: "w", branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: "t" };
  const parked: JobParked = { as: "escalated", reason: "r", at: "t" };
  const cases: Record<string, JobAt> = {
    running: atStep("review", { is: "running", session: "s1" }),
    parked: { kind: "parked", step: "implement", parked },
    owed: { kind: "hand-over", step: "review" },
    merged: { kind: "merged", step: "review", sha: "abc" },
  };
  const impossible: [string, keyof typeof cases, (job: Job) => void][] = [
    ["startSession", "running", (job) => startSession(job, "s2")],
    ["startSession", "parked", (job) => startSession(job, "s2")],
    ["wait", "owed", (job) => wait(job, "n")],
    ["nextStep", "parked", (job) => nextStep(job, "review", "n")],
    ["nextStep", "running", (job) => nextStep(job, "review", "n")],
    ["nextStep", "merged", (job) => nextStep(job, "review", "n")],
    ["nextStep", "owed", (job) => nextStep(job, "review", "n")],
    ["parkJob", "owed", (job) => parkJob(job, parked)],
    ["editParked", "running", (job) => editParked(job, parked)],
    ["editParked", "merged", (job) => editParked(job, parked)],
    ["release", "running", (job) => release(job)],
    ["toTriage", "owed", (job) => toTriage(job)],
    ["toReview", "merged", (job) => toReview(job, true)],
    ["oweHandOver", "parked", (job) => oweHandOver(job)],
    ["markMerged", "merged", (job) => markMerged(job, "def")],
    ["oweClose", "parked", (job) => oweClose(job, { sha: "abc" })],
  ];
  for (const [move, from, act] of impossible) {
    const job: Job = { ...base, at: cases[from]! };
    assert.throws(() => act(job), new RegExp(`^Error: ${move}: a job that is `), `${move} on ${from}`);
    assert.equal(job.at, cases[from], `${move} on ${from} leaves the job`);
  }
});

test("a stored job of an older shape is dropped with an event at the tick, and is never read", () => {
  const store = openStore(":memory:");
  const good: Job = { item: { host: "meta", kind: "work", id: "A-1" }, workspace: "w", branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: "t", at: atStep("triage") };
  store.setValue("orchestrator.jobs", JSON.stringify({ "meta:work:A-1": good, "meta:work:A-2": { item: { host: "meta", kind: "work", id: "A-2" }, workspace: "w", branch: "scopesoup/A-2", step: "implement", sessionId: "s", failures: 0, fixRounds: 0, startedAt: "t" } }));
  assert.deepEqual(Object.keys(loadJobs(store)), ["meta:work:A-1"]);
  // A save before the tick keeps it, so it is not lost without its event.
  saveJobs(store, loadJobs(store));
  assert.ok("meta:work:A-2" in JSON.parse(store.getValue("orchestrator.jobs")!));
  store.tx(() => dropUnreadable(store, "2026-01-01T00:00:00.000Z"));
  assert.deepEqual(Object.keys(JSON.parse(store.getValue("orchestrator.jobs")!)), ["meta:work:A-1"]);
  assert.deepEqual(store.eventsAfter(0, 10).filter((event) => event.kind === "orchestrator.job_unreadable").map((event) => event.subject), ["meta:work:A-2"]);
  store.close();
});

test("the wait for a written description outlasts a session, a parked state and an owed hand-over, so the next step still waits for it", () => {
  const base = { item: { host: "meta", kind: "work" as const, id: "A-1" }, workspace: "w", branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: "t" };
  const writing = { from: "old-hash", at: "2026-01-01T00:00:00.000Z" };
  const starts: { at: JobAt; leave: (job: Job) => void }[] = [
    { at: atStep("implement", { is: "running", session: "s1" }), leave: endSession },
    { at: { kind: "parked", step: "implement", parked: { as: "escalated", reason: "r", at: "t", byStep: true } }, leave: (job) => release(job) },
    { at: { kind: "hand-over", step: "implement" }, leave: handOverTaken },
  ];
  for (const start of starts) {
    const job: Job = { ...base, at: start.at };
    awaitText(job, writing);
    assert.deepEqual(writingOf(job), writing, start.at.kind);
    start.leave(job);
    assert.deepEqual(job.at, { kind: "implement", run: { is: "waiting", writing } }, start.at.kind);
  }
});

test("a park is answered in the log only once every question of its set is: one answered of two still waits (#271)", () => {
  const set = `2@${ASKED_AT}`;
  const [first, second] = decisions.map((each) => question(each.question, set));
  const toFirst = answer("yes", { to: ASKED_AT, toBy: B, toQuestion: decisions[0]!.question, toSet: set });
  const toSecond = answer("no", { to: ASKED_AT, toBy: B, toQuestion: decisions[1]!.question, toSet: set });
  assert.equal(answeredInLog(parkedJob(true), { log: [first!, second!, toFirst], openQuestions: [open(second!)] }), false);
  assert.equal(answeredInLog(parkedJob(true), { log: [first!, second!, toFirst, toSecond], openQuestions: [] }), true);
  // Its questions not read back yet: answers naming the set, one per question, or one for the whole set.
  assert.equal(answeredInLog(parkedJob(true), { log: [toFirst], openQuestions: [] }), false);
  assert.equal(answeredInLog(parkedJob(true), { log: [toFirst, toSecond], openQuestions: [] }), true);
  assert.equal(answeredInLog(parkedJob(true), { log: [answer("go on", { toSet: set })], openQuestions: [] }), true);
});

test("a wait answered on another machine says when the work goes on, and only a person's line is an answer (#390)", () => {
  const at = "2026-11-18T10:00:00.000Z";
  const by = { who: "scopesoup", agent: true, machine: "laptop-a" };
  const ada = { who: "Ada", agent: false, machine: "laptop-b" };
  const park = (step: "triage" | "implement", over: Partial<Job> = {}, more: object = {}): Job => ({
    item: { host: "meta", kind: "work", id: "A-1" }, workspace: "w", branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: at, parks: 1,
    at: { kind: "parked", step, parked: { as: "escalated", reason: "Which?", at, ...(step === "implement" ? { byStep: true } : {}) }, ...more } as JobAt, ...over,
  });
  const log: LogRecord[] = [{ at, by, kind: "question", fields: { question: "Which?", set: `1@${at}` } }, { at, by: ada, kind: "answer", fields: { answer: "This one.", to: at, toBy: by, toSet: `1@${at}` } }];
  const says = (job: Job): string | undefined => answeredElsewhere(job, { log, openQuestions: [] }, "scopesoup@laptop-a");
  const failing = (lastError: string): Partial<Job> => ({ unpushed: { since: at, lastError } as Job["unpushed"] });
  assert.equal(says(park("implement")), "Ada answered on laptop-b: This one. The work goes on at the next look.");
  assert.equal(says(park("implement", failing("no network"))), "Ada answered on laptop-b: This one. The work goes on at the next look.", "the step goes on with its work here");
  assert.match(says(park("triage", failing("no network")))!, /This one\. The work goes on once scopesoup\/A-1 is pushed from here\.$/);
  assert.match(says(park("implement", failing(`${CHECKED_OUT} w2`)))!, /once a person has mended scopesoup\/A-1 here and it is pushed\.$/);
  assert.match(says(park("implement", {}, { keeps: { is: "wrapping", session: "s1" } }))!, /once the agent here has wrapped up\.$/);

  const job = park("triage", {}, { parked: { as: "needs-decision", reason: "Split it.", at }, ask: { is: "restructuring", proposal: { id: "r1", reason: "Split it.", ops: [] } } });
  const ended = (who: LogRecord["by"], fields: object) => answeredElsewhere(job, { log: [{ at, by, kind: "question", fields: { question: "Split it.", set: `1@${at}`, proposal: { id: "r1" } } }, { at, by: who, kind: "answer", fields: { to: at, toBy: by, ...fields } }], openQuestions: [] }, "scopesoup@laptop-a");
  assert.match(ended(ada, { answer: "Rejected.", proposal: "rejected" })!, /^Ada answered on laptop-b: Rejected\. /);
  assert.equal(ended({ ...by, machine: "laptop-b" }, { answer: "Ended." }), undefined, "Scope Soup ended it");
});

test("an answer that goes on with the implementor here does not wait for a person to mend a conflicting push (#490)", () => {
  const at = "2026-11-18T10:00:00.000Z";
  const conflicting = { since: at, lastError: `${MERGE_CONFLICTS} merging the remote's scopesoup/A-1 into this one conflicts` };
  const job = (parked: JobParked, step: "implement" | "review", over: Partial<Job> = {}): Job => ({
    item: { host: "meta", kind: "work", id: "A-1" }, workspace: "w", branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: at, parks: 1,
    at: { kind: "parked", step, parked }, unpushed: conflicting, review: { verdict: "approve", findings: [] }, reviewedHead: "h1", head: "h1", ...over,
  });
  const review = (over: Partial<Job> = {}): Job => job({ as: "needs-review", reason: "Approve, or write findings.", at }, "review", over);
  const key = "meta:work:A-1";
  // A person's review: findings and Approve both go back to the implementor here, which merges the remote's branch; Approve does not
  // hand a revision without the other machine's work to the merge queue.
  assert.equal(answerWaitsFor(review()), undefined);
  for (const [answer, told] of [["Rename it.", /Rename it\./], ["Approve", /approved the change, but another machine pushed work/]] as const) {
    const jobs = { [key]: review() };
    assert.ok(releaseIn(jobs, key, "Ada", "go-on", answer), answer);
    assert.equal(stepAt(jobs[key]!), "implement", answer);
    assert.match(jobs[key]!.resumeWith ?? "", told);
    assert.equal(jobs[key]!.personApproved, undefined);
  }
  // A resumed implement step goes on here too; a hand-over tried again, a start over, or a branch checked out elsewhere still waits.
  assert.equal(answerWaitsFor(job({ as: "escalated", reason: "Which?", at, byStep: true }, "implement")), undefined);
  assert.equal(answerWaitsFor(job({ as: "escalated", reason: "Failed.", at, retry: "hand-over" }, "implement")), "mended-push");
  assert.equal(answerWaitsFor(review(), "start-over"), "mended-push");
  assert.equal(answerWaitsFor(review({ unpushed: { since: at, lastError: `${CHECKED_OUT} w2` } })), "mended-push");
  // A push that fails otherwise still holds back an Approve, which hands over before any claim.
  assert.equal(answerWaitsFor(review({ unpushed: { since: at, lastError: "no network" } })), "push");

  // No wait without someone asked to act (#490): a park whose push a person must mend is their turn on the board at once; a
  // conflict its answer takes to the implementor is not (its question is the turn); any other failure after 10 minutes.
  const soon = "2026-11-18T10:01:00.000Z";
  const late = "2026-11-18T10:11:00.000Z";
  assert.deepEqual(pushNotice(job({ as: "escalated", reason: "Failed.", at, retry: "hand-over" }, "implement"), soon, null), { since: at, error: conflicting.lastError });
  assert.ok(pushNotice(review({ unpushed: { since: at, lastError: `${CHECKED_OUT} w2` } }), soon, null));
  assert.equal(pushNotice(review(), soon, null), undefined);
  assert.equal(pushNotice(review(), late, null), undefined);
  assert.equal(pushNotice(review({ unpushed: { since: at, lastError: "no network" } }), soon, null), undefined);
  assert.ok(pushNotice(review({ unpushed: { since: at, lastError: "no network" } }), late, null));
  // Not parked, a step's next session merges it: shown after 10 minutes, as before.
  assert.equal(pushNotice({ ...review(), at: atStep("implement") }, soon, null), undefined);
});

test("a parked state has only the fields of its case (#444 part 3)", () => {
  const at = "2026-11-20T10:00:00Z";
  const valid: JobParked[] = [
    { as: "queued", reason: "r", at },
    { as: "not-ready", reason: "r", at, verdict: true },
    { as: "needs-decision", reason: "r", at, byStep: true, questions: ["c1"], texts: [{ question: "q", n: 1 }], askedAt: at },
    { as: "escalated", reason: "r", at, byStep: true },
    { as: "escalated", reason: "r", at, retry: "hand-over" },
    { as: "escalated", reason: "r", at, byStep: true, retry: "post", posting: "asks" },
  ];
  const invalid: JobParked[] = [
    // @ts-expect-error only triage's not-ready park is its verdict
    { as: "queued", reason: "r", at, verdict: true },
    // @ts-expect-error a person's review is not the implement step's
    { as: "needs-review", reason: "r", at, byStep: true },
    // @ts-expect-error a post tried again keeps the reason it shows once it is through
    { as: "escalated", reason: "r", at, retry: "post" },
    // @ts-expect-error only a park on a decision is posted again
    { as: "needs-decision", reason: "r", at, retry: "post", posting: "asks" },
    // @ts-expect-error a failed hand-over is not the implement step's
    { as: "escalated", reason: "r", at, retry: "hand-over", byStep: true },
    // @ts-expect-error only a question waits on question comments
    { as: "escalated", reason: "r", at, questions: ["c1"] },
  ];
  assert.equal(valid.length + invalid.length, 12);
});
