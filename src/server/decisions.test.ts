// Answering a question from an item's log and settling a conflict, from the item page, against a
// real temporary repository whose meta branch is written by two meta branch hosts (two machines).
// All names and texts are synthetic.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ItemPage } from "../core/views.ts";
import type { WorkItem } from "../model/types.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { MetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { createTestRepo, itemMd } from "../hosts/metaBranch/testRepo.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { knownAnswers, loadAnswers } from "../store/answers.ts";
import { reusableAnswer } from "../core/answerReuse.ts";
import { askOfParked } from "../core/testing.ts";
import type { Ask, Job } from "../orchestrator/jobs.ts";
import { loadJobs, saveJobs, stepAt, parkedOf, parkSet, writingOf, rewriteOf, settledOf } from "../orchestrator/jobs.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";

const META = "refs/scopesoup/meta";
const person = { name: "Test Person", email: "test.person@example.invalid" };
let repo: TestRepo;
let host: MetaBranchHost;
let other: MetaBranchHost;
let store: Store;
let refresh: () => Promise<void>;
let server: ScopeSoupServer;
let base: string;
let tick = 0;
const clock = (): string => new Date(Date.parse("2026-11-18T09:00:00Z") + 60_000 * tick++).toISOString();

before(async () => {
  repo = createTestRepo();
  repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  host = createMetaBranchHost({ repoDir: repo.dir, allowWrites: true, remote: null, person, machine: "laptop-a", idPrefix: "A", now: clock });
  other = createMetaBranchHost({ repoDir: repo.dir, allowWrites: true, remote: null, person, machine: "laptop-b", idPrefix: "B", now: clock });
  store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
  refresh = () => sync.refreshNow();
  server = createServer({ store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: refresh });
  base = (await server.start()).url;
});

after(async () => {
  await server.stop();
  await host.stop();
  await other.stop();
  store.close();
  repo.cleanup();
});

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const page = async (ref: string): Promise<ItemPage> => (await (await fetch(`${base}/api/item?ref=${ref}`)).json()) as ItemPage;

test("a question another machine wrote in the log is a person's turn with its options; the answer names it and the turn goes away", async () => {
  const made = await post("/api/items", { title: "Pick a fence colour" });
  const ref = made.body.ref as string;
  await other.write!.appendLog!({ host: "metaBranch", kind: "work", id: "A-1" }, {
    kind: "question",
    by: { who: "planner", agent: true },
    fields: { question: "Which colour?", options: ["green", "white"], recommendation: "green" },
  });
  await refresh();

  const asked = await page(ref);
  assert.equal(asked.actor, "anyone");
  assert.equal(asked.decision.needed, true);
  assert.doesNotMatch(asked.decision.words, /on the host/);
  assert.equal(asked.questions.length, 1);
  const question = asked.questions[0]!;
  assert.equal(question.question, "Which colour?");
  assert.deepEqual(question.options, ["green", "white"]);
  assert.equal(question.recommendation, "green");
  assert.equal(question.by.machine, "laptop-b");

  const answered = await post("/api/answer", { ref, answer: "green", to: question.at });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(answered.body.logged, true);
  const log = repo.git(["cat-file", "-p", `${META}:items/A-1/log.jsonl`]).split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const last = log[log.length - 1]!;
  assert.equal(last.kind, "answer");
  assert.equal(Date.parse(last.to as string), Date.parse(question.at));
  assert.deepEqual(last.toBy, question.by);

  const after = await page(ref);
  assert.deepEqual(after.questions, []);
  assert.notEqual(after.actor, "anyone");
});

test("an item in conflict shows both versions; keeping one settles exactly the versions shown", async () => {
  const made = await post("/api/items", { title: "Mend the gate" });
  const ref = made.body.ref as string;
  // A version from another machine, put aside beside item.md as a merge would.
  const theirs = itemMd("A-2", "Mend the old gate", "todo");
  const blob = repo.git(["hash-object", "-w", "--stdin"], theirs);
  const files: Record<string, { mode: string; sha: string }> = {};
  for (const line of repo.git(["ls-tree", "-r", META]).split("\n")) {
    const [meta, path] = line.split("\t") as [string, string];
    const [mode, , sha] = meta.split(" ") as [string, string, string];
    files[path] = { mode, sha };
  }
  files[`items/A-2/item.conflict-${blob.slice(0, 12)}.md`] = { mode: "100644", sha: blob };
  repo.commit(META, files, "2026-11-18T10:00:00Z");
  await refresh();

  const shown = await page(ref);
  assert.equal(shown.actor, "anyone");
  assert.ok(shown.conflict, "the page carries the conflict");
  assert.match(shown.conflict.current ?? "", /title: Mend the gate/);
  assert.deepEqual(shown.conflict.aside.map((version) => [version.id, version.text]), [[blob, theirs]]);

  assert.equal((await post("/api/item/resolve", { ref, text: "not an item", supersedes: [blob] })).status, 400);
  assert.equal((await post("/api/item/resolve", { ref, text: theirs, supersedes: [] })).status, 400);
  const settled = await post("/api/item/resolve", { ref, text: theirs, supersedes: shown.conflict.aside.map((version) => version.id) });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  assert.equal(settled.body.conflict, false);
  assert.equal(repo.git(["ls-tree", "--name-only", `${META}:items/A-2`]), "item.md\nlog.jsonl");

  const after = await page(ref);
  assert.equal(after.item.title, "Mend the old gate");
  assert.equal(after.conflict, undefined);
  assert.notEqual(after.actor, "anyone");
});

// --- proposed rewrites of an item's text: removed, an old one is still read ---

/** An item with an old rewrite proposal in its log, written by another machine as the orchestrator wrote it earlier. */
async function proposed(title: string): Promise<{ ref: string; id: string }> {
  const made = await post("/api/items", { title, body: "Paint the fence white.", verification: "Look at it." });
  const ref = made.body.ref as string;
  const id = ref.split(":")[2]!;
  await other.write!.appendLog!({ host: "metaBranch", kind: "work", id }, {
    kind: "question",
    by: { who: "scopesoup", agent: true },
    fields: { question: "A review session proposes a new description for the item: wrong colour.", proposal: { description: "Paint the fence green.", reason: "A person said green." }, parked: "needs-decision" },
  });
  await refresh();
  return { ref, id };
}

test("an old proposed rewrite in an item's log is read without error, kept in the log, and no longer waits for an answer", async () => {
  const { ref } = await proposed("Fence colour");
  const shown = await page(ref);
  assert.equal(shown.proposal, undefined);
  assert.deepEqual(shown.questions, []);
  assert.equal(shown.decision.needed, false);
  assert.equal(shown.item.body?.trim(), "Paint the fence white.");
  const work = store.list<WorkItem>("work").find((each) => each.ref.id === ref.split(":")[2]);
  assert.ok(work?.log?.some((line) => line.kind === "question" && typeof line.fields.proposal === "object"), "the line is still in the log");
  assert.equal((await post("/api/proposal", { ref, id: "abc12345-0", action: "accept" })).status, 404);
});

test("a decision on a proposal is refused for a bad action and when none is waiting", async () => {
  const made = await post("/api/items", { title: "Nothing proposed" });
  const ref = made.body.ref as string;
  assert.equal((await post("/api/proposal", { ref, id: "abc12345-0", action: "accept" })).status, 404);
  assert.equal((await post("/api/proposal", { ref, id: "abc12345-0", action: "maybe" })).status, 400);
  assert.equal((await post("/api/proposal", { ref, action: "accept" })).status, 400, "a decision names the list it is on");
  assert.equal((await post("/api/proposal", { ref: "metaBranch:work:nope", id: "abc12345-0", action: "reject" })).status, 404);
});

test("a triage's rewrite: keeping the recommendation accepts it in one action, the description changes and the old text stays in the history", async () => {
  const made = await post("/api/items", { title: "Tide table units", body: "Tide table units." });
  const ref = made.body.ref as string;
  const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
  const at = clock();
  const question = { question: "Metric or imperial?", options: [{ label: "Metric", description: "Metres." }, { label: "Imperial", description: "Feet." }], recommendation: "Metric" };
  const job: Job = {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], decisions: [question], rewrite: "Show the tide table in metres." },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1: a rewrite of the description and 1 question waits for an answer: 1. Metric or imperial?", at }, ask: { is: "rewrite", rewrite: { original: "Tide table units.", text: "Show the tide table in metres.", questions: [question], round: 1 } } }
  };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: job }));

  const shown = await page(ref);
  assert.equal(askOfParked(shown.parked, "rewrite").rewrite.text, "Show the tide table in metres.");
  assert.equal(askOfParked(shown.parked, "rewrite").rewrite.questions[0]?.recommendation, "Metric");

  assert.equal((await post("/api/rewrite", { ref, parkedAt: at, answers: [], action: "accept" })).status, 400);
  assert.equal((await post("/api/rewrite", { ref, parkedAt: "2020-01-01T00:00:00Z", answers: ["Metric"], action: "accept" })).status, 409);
  const accepted = await post("/api/rewrite", { ref, parkedAt: at, answers: ["Metric"], action: "accept" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.settled, "accepted");
  assert.equal(accepted.body.written, true);

  const after = await page(ref);
  assert.equal(after.item.body?.trim(), "Show the tide table in metres.");
  assert.ok(after.history.some((line) => /Changed description \(triage, round 1\)\. Before: Tide table units\./.test(line.text)), JSON.stringify(after.history));
  assert.deepEqual(after.answers.map((each) => each.question), ["Metric or imperial?", "Triage rewrite, round 1"]);
  assert.equal(after.parked, undefined);
  assert.equal(settledOf(loadJobs(store)[ref])?.as, "accepted");
  // Answered once: a second press finds no rewrite.
  assert.equal((await post("/api/rewrite", { ref, parkedAt: at, answers: ["Metric"], action: "accept" })).status, 409);
});

test("meta branch: a parked rewrite's question answered by its index is recorded in the log and the store, and the rewrite stays parked, as on GitHub and Jira (#444, #459)", async () => {
  const made = await post("/api/items", { title: "Tide heights", body: "Tide heights." });
  const ref = made.body.ref as string;
  const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
  const at = clock();
  const questions = [
    { question: "Metric or imperial?", options: [{ label: "Metric", description: "Metres." }, { label: "Imperial", description: "Feet." }], recommendation: "Metric" },
    { question: "Round up or down?", options: [{ label: "down", description: "as the tables do" }, { label: "up", description: "safer" }], recommendation: "down" },
  ];
  const job: Job = {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], decisions: questions, rewrite: "Show the tide heights in metres." },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: "Tide heights.", text: "Show the tide heights in metres.", questions, round: 1 } } },
  };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: job }));
  const answered = await post("/api/answers", { ref, parkedAt: at, answers: [{ question: 1, answer: "up: safer" }] });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(answered.body.recorded, true);
  assert.equal(answered.body.released, false);
  // In the log, naming the rewrite's question by its text and the park's set: no question line of the log is closed by it.
  const line = store.get<WorkItem>(subject)?.log?.filter((each) => each.kind === "answer").pop();
  assert.deepEqual([line?.fields.answer, line?.fields.toSet, line?.fields.toQuestion], ["up: safer", parkSet(job), "Round up or down?"]);
  assert.deepEqual(loadAnswers(store).filter((each) => each.answer === "up: safer").map((each) => each.question), ["Round up or down?"]);
  // The rewrite waits as it did, for its decision.
  assert.equal(rewriteOf(loadJobs(store)[ref])?.round, 1);
  assert.equal(parkedOf(loadJobs(store)[ref])?.at, at);
  // The same answer sent again is not recorded twice; another one to the same question is refused, as is a question the rewrite does not have.
  const again = await post("/api/answers", { ref, parkedAt: at, answers: [{ question: 1, answer: "up: safer" }] });
  assert.deepEqual([again.status, again.body.already], [200, true]);
  const other = await post("/api/answers", { ref, parkedAt: at, answers: [{ question: 1, answer: "down" }] });
  assert.deepEqual([other.status, (other.body.error as { code: string }).code], [409, "ALREADY_ANSWERED"]);
  const past = await post("/api/answers", { ref, parkedAt: at, answers: [{ question: 2, answer: "down" }] });
  assert.deepEqual([past.status, (past.body.error as { code: string }).code], [409, "NO_OPEN_QUESTIONS"]);
  assert.equal(loadAnswers(store).filter((each) => each.question === "Round up or down?").length, 1);
  // The page shows the answer given, and the decision takes it: one answer per question. One that contradicts it is refused.
  await refresh();
  const shown = askOfParked((await page(ref)).parked, "rewrite").rewrite.questions.map((each) => each.answer);
  assert.deepEqual(shown, [undefined, "up: safer"]);
  const contradicting = await post("/api/rewrite", { ref, parkedAt: at, answers: ["Metric", "down"], action: "accept" });
  assert.deepEqual([contradicting.status, (contradicting.body.error as { code: string }).code], [409, "ALREADY_ANSWERED"]);
  // The same answer (by its option's label) is taken; not the recommendation, so the triage runs again, and the answer is kept once.
  const decided = await post("/api/rewrite", { ref, parkedAt: at, answers: ["Metric", "up"], action: "accept" });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  assert.equal(decided.body.rerun, true);
  await refresh();
  assert.deepEqual(knownAnswers(store).filter((each) => each.question === "Round up or down?").map((each) => each.answer), ["up: safer"]);
});

test("meta branch: a rewrite's question answered by index in the log, which this store does not have, is answered all the same (#444)", async () => {
  const made = await post("/api/items", { title: "Tide depths", body: "Tide depths." });
  const ref = made.body.ref as string;
  const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
  const at = clock();
  const questions = [{ question: "Chart datum?", options: [{ label: "Lowest", description: "Lowest tide." }, { label: "Mean", description: "Mean sea level." }], recommendation: "Lowest" }];
  const job: Job = {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], decisions: questions, rewrite: "Show depths below chart datum." },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: "Tide depths.", text: "Show depths below chart datum.", questions, round: 1 } } },
  };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: job }));
  // Written to the log, and the store lost it (a crash before the settle, or a lost store).
  await host.write!.appendLog!(subject, { kind: "answer", by: { who: "Ada", agent: false }, fields: { answer: "Mean", toSet: parkSet(job), toQuestion: "Chart datum?" } });
  await refresh();
  const other = await post("/api/answers", { ref, parkedAt: at, answers: [{ question: 0, answer: "Lowest" }] });
  assert.deepEqual([other.status, (other.body.error as { code: string }).code], [409, "ALREADY_ANSWERED"]);
  const again = await post("/api/answers", { ref, parkedAt: at, answers: [{ question: 0, answer: "Mean" }] });
  assert.deepEqual([again.status, again.body.already], [200, true]);
  assert.equal(store.get<WorkItem>(subject)?.log?.filter((each) => each.kind === "answer").length, 1);
});

test("another answer to a rewrite is recorded and sends the item back to its triage; the description is not changed", async () => {
  const made = await post("/api/items", { title: "Harbour names", body: "Harbour names." });
  const ref = made.body.ref as string;
  const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
  const at = clock();
  const question = { question: "Local names?", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], recommendation: "Yes" };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: "Harbour names.", text: "Show local harbour names.", questions: [question], round: 1 } } }
  } }));
  const answered = await post("/api/rewrite", { ref, parkedAt: at, answers: ["No, the official ones"], action: "accept" });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(answered.body.rerun, true);
  const stored = loadJobs(store)[ref]!;
  assert.deepEqual([stepAt(stored), parkedOf(stored), rewriteOf(stored)], ["triage", undefined, undefined]);
  const after = await page(ref);
  assert.equal(after.item.body?.trim(), "Harbour names.");
  assert.deepEqual(after.answers.map((each) => `${each.question}: ${each.answer}`), ["Local names?: No, the official ones"]);
});

test("meta branch: Accept is refused when another machine changed the description since the rewrite, and this board has not read it (#285)", async () => {
  const made = await post("/api/items", { title: "Tide colours", body: "Tide colours." });
  const ref = made.body.ref as string;
  const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
  const at = clock();
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], rewrite: "Colour the tide table by height." },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1: a rewrite of the description waits for a person to accept, edit or reject.", at }, ask: { is: "rewrite", rewrite: { original: "Tide colours.", text: "Colour the tide table by height.", questions: [], round: 1 } } }
  } }));
  // A person on another machine answered the park with their own text: the description changed there, and this board's store has not
  // read it yet.
  await other.write!.editWork!(subject, { body: "Colour the tide table blue at high water." });
  const reading = createServer({ store, port: 0, items: { host: "metaBranch", write: host.write!, work: host.work! }, syncNow: refresh });
  const url = (await reading.start()).url;
  try {
    const response = await fetch(`${url}/api/rewrite`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref, parkedAt: at, answers: [], action: "accept" }) });
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.equal((body.error as { code: string }).code, "BODY_CHANGED");
  } finally {
    await reading.stop();
  }
  await refresh();
  const after = await page(ref);
  assert.equal(after.item.body?.trim(), "Colour the tide table blue at high water.");
  // Nothing was answered in the log either: no answer line names the park.
  const log = repo.git(["cat-file", "-p", `${META}:items/${subject.id}/log.jsonl`]).split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(log.filter((line) => line.kind === "answer").length, 0);
});

/** A meta-branch Item labelled `question` parked on a rewrite that proposes +bug, −question. */
async function labelRewrite(title: string): Promise<{ ref: string; at: string }> {
  const made = await post("/api/items", { title, body: `${title}.`, labels: "question, harbour" });
  const ref = made.body.ref as string;
  const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
  const at = clock();
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], rewrite: `${title}, in metres.` },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1: a rewrite of the description waits for a person to accept, edit or reject. Labels: +bug, −question.", at }, ask: { is: "rewrite", rewrite: { original: `${title}.`, text: `${title}, in metres.`, questions: [], round: 1, labels: { add: ["bug"], remove: ["question"] } } } }
  } }));
  return { ref, at };
}

test("meta branch: Accept writes the description and the label changes to the Item in one edit; other labels stay", async () => {
  const { ref, at } = await labelRewrite("Tide heights");
  assert.deepEqual(askOfParked((await page(ref)).parked, "rewrite").rewrite.labels, { add: ["bug"], remove: ["question"] });
  const accepted = await post("/api/rewrite", { ref, parkedAt: at, answers: [], action: "accept" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.body.labels, { added: ["bug"], removed: ["question"] });
  const after = await page(ref);
  assert.equal(after.item.body?.trim(), "Tide heights, in metres.");
  assert.deepEqual(after.item.labels, ["harbour", "bug"]);
});

test("meta branch: Accept that writes the description waits for it to be read back; one that writes only labels does not", async () => {
  const { ref, at } = await labelRewrite("Tide ranges");
  const accepted = await post("/api/rewrite", { ref, parkedAt: at, answers: [], action: "accept" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.ok(writingOf(loadJobs(store)[ref]));
  assert.equal(store.eventsAfter(0, 10_000).filter((event) => event.kind === "orchestrator.text_wait" && event.subject === ref).length, 1);

  const labelsOnly = await labelRewrite("Tide lows");
  store.tx(() => {
    const jobs = loadJobs(store);
    rewriteOf(jobs[labelsOnly.ref])!.text = "Tide lows.";
    saveJobs(store, jobs);
  });
  const settled = await post("/api/rewrite", { ref: labelsOnly.ref, parkedAt: labelsOnly.at, answers: [], action: "accept" });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  assert.deepEqual(settled.body.labels, { added: ["bug"], removed: ["question"] });
  assert.equal(writingOf(loadJobs(store)[labelsOnly.ref]), undefined);
});

test("meta branch: Reject leaves the labels and the description unchanged", async () => {
  const { ref, at } = await labelRewrite("Tide times");
  const rejected = await post("/api/rewrite", { ref, parkedAt: at, answers: [], action: "reject" });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  const after = await page(ref);
  assert.equal(after.item.body?.trim(), "Tide times.");
  assert.deepEqual(after.item.labels, ["question", "harbour"]);
});

test("two log questions answered with one Send are one commit on the meta branch, and both close", async () => {
  const made = await post("/api/items", { title: "Pick a gate latch" });
  const ref = made.body.ref as string;
  const id = ref.split(":").pop()!;
  for (const question of ["Which latch?", "Which height?"]) {
    await other.write!.appendLog!({ host: "metaBranch", kind: "work", id }, { kind: "question", by: { who: "planner", agent: true }, fields: { question, options: ["low", "high"] } });
  }
  await refresh();
  const asked = await page(ref);
  assert.equal(asked.questions.length, 2);
  const commits = () => Number(repo.git(["rev-list", "--count", META]).trim());
  const before = commits();
  const sent = await post("/api/answers", { ref, answers: asked.questions.map((question, index) => ({ to: question.at, answer: index === 0 ? "low" : "At hand height, as written" })) });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.logged, true);
  assert.equal(commits(), before + 1);
  const log = repo.git(["cat-file", "-p", `${META}:items/${id}/log.jsonl`]).split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(log.slice(-2).map((line) => [line.kind, line.answer]), [["answer", "low"], ["answer", "At hand height, as written"]]);
  assert.deepEqual((await page(ref)).questions, []);
});

test("an answer the item's log does not take is not recorded: the store is never its only copy (#238)", async () => {
  const made = await post("/api/items", { title: "Pick a gate" });
  const ref = made.body.ref as string;
  const id = ref.split(":").pop()!;
  await other.write!.appendLog!({ host: "metaBranch", kind: "work", id }, { kind: "question", by: { who: "planner", agent: true }, fields: { question: "Which gate?", options: ["wood", "iron"], recommendation: "wood" } });
  await refresh();
  const failing = { ...host.write!, appendLog: async () => { throw new Error("the remote did not answer"); }, appendLogs: async () => { throw new Error("the remote did not answer"); } };
  const down = createServer({ store, port: 0, items: { host: "metaBranch", write: failing }, syncNow: refresh });
  const url = (await down.start()).url;
  try {
    const response = await fetch(`${url}/api/answer`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref, answer: "wood" }) });
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(response.status, 502, JSON.stringify(body));
    assert.equal((body.error as { code?: string } | undefined)?.code ?? body.code, "WRITE_REFUSED");
  } finally {
    await down.stop();
  }
  assert.deepEqual(loadAnswers(store).filter((answer) => answer.subject.id === id), []);
  assert.equal((await page(ref)).questions.length, 1);
});

test("an answer sent again after it was recorded is not refused, and one the Item moved away from during the log write is still recorded (#238)", async () => {
  const made = await post("/api/items", { title: "Pick a roof" });
  const ref = made.body.ref as string;
  const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
  const at = clock();
  const parkedJob = (when: string): Job => ({
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at, at: { kind: "parked", step: "implement", parked: { as: "escalated", reason: "Nothing to change.", at: when } }
});
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: parkedJob(at) }));
  const first = await post("/api/answer", { ref, answer: "Go on with tiles.", parkedAt: at });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // The reply was lost and the page sends it again: recorded already, so it is not refused.
  const again = await post("/api/answer", { ref, answer: "Go on with tiles.", parkedAt: at });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.already, true);
  assert.equal(loadAnswers(store).filter((answer) => answer.subject.id === subject.id && answer.answer === "Go on with tiles.").length, 1);

  // The Item parks again while the log write is under way: the log has the answer, so the store records it too.
  const later = clock();
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: parkedJob(later) }));
  const moving = {
    ...host.write!,
    appendLog: async (...args: Parameters<NonNullable<NonNullable<typeof host.write>["appendLog"]>>) => {
      store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: parkedJob(clock()) }));
      return host.write!.appendLog!(...args);
    },
  };
  const racing = createServer({ store, port: 0, items: { host: "metaBranch", write: moving }, syncNow: refresh });
  const url = (await racing.start()).url;
  try {
    const response = await fetch(`${url}/api/answer`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref, answer: "Slate after all.", parkedAt: later }) });
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.stale, "parked-changed");
    assert.equal(body.released, false);
  } finally {
    await racing.stop();
  }
  assert.ok(loadAnswers(store).some((answer) => answer.subject.id === subject.id && answer.answer === "Slate after all."));
  assert.ok(parkedOf(loadJobs(store)[ref]), "the job is left as it is");
});

test("meta branch: an answer is reused on every machine that reads the log, a rewrite's answers too, while the Item's text is the same (#390)", async () => {
  const made = await post("/api/items", { title: "Tide units", body: "Show heights." });
  const ref = made.body.ref as string;
  const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
  const options = [{ label: "metres", description: "SI" }, { label: "feet", description: "old charts" }];
  await other.write!.appendLog!(subject, { kind: "question", by: { who: "scopesoup", agent: true }, fields: { question: "Which unit?", options, recommendation: "metres", parked: "needs-decision" } });
  await refresh();
  assert.equal((await post("/api/answer", { ref, answer: "metres: SI", to: (await page(ref)).questions[0]!.at })).status, 200);
  const at = clock();
  const question = { question: "Round the heights?", options: ["up", "down"], recommendation: "up" };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: "Show heights.", text: "Show heights.", questions: [question], round: 1 } } },
  } }));
  assert.equal((await post("/api/rewrite", { ref, parkedAt: at, answers: ["up"], action: "accept" })).status, 200);
  // Another machine's store has the Item as its sync read it, and no answers of its own.
  const there = openStore(":memory:");
  const read = (await other.work!.getWork(subject))!;
  there.put(read, "sync", at);
  assert.equal(reusableAnswer(knownAnswers(there), read, { question: "In what unit are they shown?", options })?.answer, "metres: SI");
  assert.equal(reusableAnswer(knownAnswers(there), read, question)?.answer, "up");
  assert.equal(reusableAnswer(knownAnswers(there), { ...read, body: "Show other heights." }, question), undefined);
  there.close();
});

test("meta branch: a wait answered on another machine's board is nobody's turn here before the tick, and takes no second answer (#390)", async () => {
  const board = createServer({ store, port: 0, machine: "laptop-a", items: { host: "metaBranch", write: host.write!, work: host.work! }, syncNow: refresh });
  const url = (await board.start()).url;
  const send = async (path: string, body: unknown): Promise<[number, { code?: string; message?: string }]> => {
    const response = await fetch(url + path, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Bo" }, body: JSON.stringify(body) });
    return [response.status, ((await response.json()) as { error?: { code: string; message: string } }).error ?? {}];
  };
  const pageOn = async (ref: string): Promise<ItemPage> => (await (await fetch(`${url}/api/item?ref=${ref}`)).json()) as ItemPage;
  const one = { question: "Which unit?", options: ["metres", "feet"], recommendation: "metres" };
  const two = { question: "Round the heights?", options: ["up", "down"], recommendation: "up" };
  const reason = "Triage, round 1.";
  const asks: [Ask, string[], string, (at: string) => unknown][] = [
    [{ is: "question", decision: one }, [one.question], "/api/answer", (at) => ({ parkedAt: at, answer: "feet" })],
    [{ is: "questions", list: [one, two] }, [one.question, two.question], "/api/answers", (at) => ({ parkedAt: at, answers: [{ question: 1, answer: "down" }] })],
    [{ is: "rewrite", rewrite: { original: "Show heights.", text: "Show the heights.", questions: [], round: 1 } }, [reason], "/api/rewrite", (at) => ({ parkedAt: at, answers: [], action: "accept" })],
  ];
  try {
    for (const [ask, questions, path, body] of asks) {
      const made = await post("/api/items", { title: `Tide ${ask.is}`, body: "Show heights." });
      const ref = made.body.ref as string;
      const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
      const at = clock();
      const job: Job = { item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at, parks: 1, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: ask.is === "question" ? "It asked." : reason, at }, ask } };
      store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: job }));
      for (const question of questions) await host.write!.appendLog!(subject, { kind: "question", by: { who: "scopesoup", agent: true }, fields: { question, options: [], parked: "needs-decision", set: parkSet(job) } });
      await refresh();
      assert.equal((await pageOn(ref)).actor, "anyone", ask.is);
      for (const [index, question] of questions.entries()) {
        await other.write!.appendLog!(subject, { kind: "answer", by: { who: "Ada", agent: false }, fields: { answer: `Her answer ${index + 1}`, toSet: parkSet(job), toQuestion: question } });
        await refresh();
        // One of two answered there is shown as answered, and the other is still asked.
        if (index < questions.length - 1) assert.deepEqual(askOfParked((await pageOn(ref)).parked, "questions").list.map((each) => each.answer), ["Her answer 1", undefined]);
      }
      const shown = await pageOn(ref);
      assert.equal(shown.actor, "nobody", ask.is);
      assert.match(shown.parked!.reason, /^Ada answered on laptop-b: Her answer 1/);
      assert.deepEqual(shown.parked!.ask, { is: "answered-elsewhere" }, ask.is);
      const [status, error] = await send(path, { ref, ...(body(at) as object) });
      assert.deepEqual([status, error.code], [409, "ALREADY_ANSWERED"], ask.is);
      assert.match(error.message!, /Ada answered on laptop-b: Her answer 1/);
    }
  } finally {
    await board.stop();
  }
});

/** A meta-branch Item whose description a person edited after its triage wrote a rewrite; this board has read the edit (#452). */
async function editedRewrite(title: string): Promise<{ ref: string; at: string; subject: { host: string; kind: "work"; id: string } }> {
  const made = await post("/api/items", { title, body: `${title}.` });
  const ref = made.body.ref as string;
  const subject = { host: "metaBranch", kind: "work" as const, id: ref.split(":").pop()! };
  const at = clock();
  store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], rewrite: `${title}, clearly.` },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: `${title}.`, text: `${title}, clearly.`, questions: [], round: 1 } } }
  } }));
  await host.write!.editWork!(subject, { body: `${title}, as a person wrote it.` });
  await refresh();
  return { ref, at, subject };
}

test("a description edited since the rewrite: the page says to edit or reject, Accept is refused as the page's rule says, Edit and Reject work (#452)", async () => {
  const { ref, at } = await editedRewrite("Tide gauges");
  const shown = await page(ref);
  assert.equal(shown.item.body?.trim(), "Tide gauges, as a person wrote it.");
  assert.equal(askOfParked(shown.parked, "rewrite").description, "changed");
  assert.equal(shown.reason, "Edit or reject the rewrite of the description (triage, round 1); the description changed since the rewrite was written");
  // The server refuses what the page does not offer, and records nothing.
  const refused = await post("/api/rewrite", { ref, parkedAt: at, answers: [], action: "accept" });
  assert.deepEqual([refused.status, (refused.body.error as { code: string }).code], [409, "BODY_CHANGED"]);
  assert.ok(parkedOf(loadJobs(store)[ref]));
  // Edit decides it with the new text in view.
  const edited = await post("/api/rewrite", { ref, parkedAt: at, answers: [], action: "edit", text: "Tide gauges, as both of us wrote it." });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.settled, "edited");
  await refresh();
  assert.equal((await page(ref)).item.body?.trim(), "Tide gauges, as both of us wrote it.");
});

test("a description edited since the rewrite: Reject keeps the person's text (#452)", async () => {
  const { ref, at } = await editedRewrite("Tide clocks");
  const rejected = await post("/api/rewrite", { ref, parkedAt: at, answers: [], action: "reject" });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.settled, "rejected");
  await refresh();
  assert.equal((await page(ref)).item.body?.trim(), "Tide clocks, as a person wrote it.");
});
