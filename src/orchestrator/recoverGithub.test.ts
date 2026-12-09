// Scope Soup's progress on a GitHub Item is its log in the records, and `recover.ts` rebuilds jobs after the store is deleted: from the
// log, and from the comments with the questions and a triage rewrite that waits. The real adapter and host
// actions run on a fake GitHub that keeps issues, comments and labels. Nothing reaches the network. All names are synthetic.

import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { reviewQuestion } from "../core/personReview.ts";
import { linkQuestion } from "../core/questions.ts";
import { askOfParked } from "../core/testing.ts";
import { validateConfig } from "../config/validate.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { readMarker } from "../hosts/github/conventions.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { createServer } from "../server/server.ts";
import { loadSnapshot } from "../server/snapshot.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { Context } from "./context.ts";
import { createLog } from "./context.ts";
import { createHostActions } from "./hostActions.ts";
import type { Jobs } from "./jobs.ts";
import { loadJobs, saveJobs, settledOf, settleRewrite, stepAt, parkedOf, rewriteOf, rewritePosted } from "./jobs.ts";
import { recoverFromLogs, rewriteRounds } from "./recover.ts";

const at = "2026-11-22T09:00:00Z";
const R = "/repos/harbour/tides/issues";
const fake = fakeIssues("harbour/tides", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const records = fake.records.machine("laptop-a");
const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records, login: "scopesoup-bot", now: () => Date.parse(fake.clock) });
const ref = (id: string): Ref => ({ host: "github", kind: "work", id });
const key = (id: string): string => `github:work:${id}`;
const config = (() => {
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
})();
const QUESTION = { question: "Metric or imperial?", options: [{ label: "Metric", description: "Metres." }, { label: "Imperial", description: "Feet." }], recommendation: "Metric" };
const REWRITE = "Show the tide table in metres.";

const actionsOn = (store: Store) => createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config, store });
const writes = (): string[] => fake.calls.filter((call) => !call.startsWith("GET"));
const linesOf = (id: string) => fake.records.of(ref(id));

async function syncInto(into: Store): Promise<WorkItem[]> {
  const items = (await host.work.listWork()).items;
  for (const each of items) into.put(each, "sync", at);
  return items;
}

/** A fresh store synced from GitHub, as after deleting data/, and the recovery the first tick runs. */
async function deletedStore(): Promise<{ store: Store; jobs: Jobs; events: string[] }> {
  const store = openStore(":memory:");
  const items = await syncInto(store);
  const jobs: Jobs = {};
  const events: string[] = [];
  const log = createLog(store, at, () => jobs);
  const ctx = { deps: { store, actions: actionsOn(store) }, config, at, jobs, ...log, commit: (kind: string, reason: string, subject?: string, data?: Record<string, unknown>) => {
    events.push(`${kind}: ${reason}`);
    log.commit(kind, reason, subject, data);
  } } as unknown as Context;
  recoverFromLogs(ctx, items);
  return { store, jobs, events };
}

describe("the log", () => {
  test("each line goes in the record, with no call to GitHub; questions, answers and merges are comments", async () => {
    const actions = actionsOn(openStore(":memory:"));
    fake.clear();
    await actions.appendLog(ref("1"), "session", { role: "triage", outcome: "succeeded", summary: "Fixes #2, asks @kim.", durationMs: 120_000, next: "implement" });
    await actions.appendLog(ref("1"), "revision", { sha: "a".repeat(40), branch: "scopesoup/1" });
    await actions.appendLog(ref("1"), "review", { sha: "a".repeat(40), verdict: "pass", findings: [] });
    await actions.appendLog(ref("1"), "check", { sha: "a".repeat(40), verdict: "pass", command: "pnpm check" });
    await actions.appendLog(ref("1"), "merged", { sha: "a".repeat(40), target: "main" });
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(linesOf("1").map((line) => line.kind), ["session", "revision", "review", "check"]);
    assert.equal(linesOf("1")[0]!.fields.summary, "Fixes #2, asks @kim.");
    const item = await host.work.getWork(ref("1"));
    assert.deepEqual(item?.hostRecord?.log.map((line) => [line.kind, line.by]), ["session", "revision", "review", "check"].map((kind) => [kind, { who: "scopesoup", agent: true, machine: "laptop-a" }]));
  });

  test("a session's summary is cut to 500 characters and a review's findings to 2,000", async () => {
    const actions = actionsOn(openStore(":memory:"));
    await actions.appendLog(ref("2"), "session", { role: "implement", outcome: "succeeded", summary: "x".repeat(4000) });
    await actions.appendLog(ref("2"), "review", { sha: "b".repeat(40), verdict: "fail", findings: Array.from({ length: 20 }, () => "y".repeat(600)) });
    const own = linesOf("2");
    assert.equal((own[0]!.fields.summary as string).length, 500);
    assert.equal((own[1]!.fields.findings as string[]).join("").length, 2000);
  });

  test("a line that cannot be written is orchestrator.host_write_failed and does not stop the step", async () => {
    const store = openStore(":memory:");
    const actions = actionsOn(store);
    records.refuse = "the disk is full.";
    await actions.appendLog(ref("6"), "session", { role: "triage", outcome: "succeeded", summary: "Done." });
    const failed = store.eventsAfter(0, 1000).filter((event) => event.kind === "orchestrator.host_write_failed");
    assert.deepEqual(failed.map((event) => (event.data as { reason: string }).reason), ["Could not write the session line to the log of 6: the disk is full. The step goes on without it."]);
  });
});

describe("recovery from GitHub", () => {
  test("after a store delete, an Item whose last session said next: review resumes at review", async () => {
    // In To do (its label): work under way is never in Backlog (decision 121).
    fake.issues.get("4")!.labels.push("scopesoup:todo");
    const actions = actionsOn(openStore(":memory:"));
    await actions.appendLog(ref("4"), "session", { role: "triage", outcome: "succeeded", summary: "Ready.", next: "implement", size: "small" });
    await actions.appendLog(ref("4"), "revision", { sha: "c".repeat(40), branch: "scopesoup/4" });
    await actions.appendLog(ref("4"), "session", { role: "implement", outcome: "succeeded", summary: "Built it.", next: "review" });
    const { jobs, events } = await deletedStore();
    const job = jobs[key("4")]!;
    assert.equal(stepAt(job), "review");
    // Issue 1's log says its implement step comes next, but it has no To do label: in Backlog no step is rebuilt (#268).
    assert.ok(linesOf("1").length > 0);
    assert.equal(jobs[key("1")], undefined);
    assert.ok(events.some((each) => /^orchestrator\.recover_skipped: Not rebuilt from the item's record and comments on github: 1 is in Backlog, so its implement step does not start again/.test(each)), events.join("\n"));
    assert.equal(job.head, "c".repeat(40));
    assert.equal(job.branch, "scopesoup/4");
    assert.equal(job.triage?.size, "small");
    assert.ok(events.some((each) => each === "orchestrator.recovered: Rebuilt from the item's record and comments on github: the review step starts again"));
  });

  let store: Store;
  let server: ReturnType<typeof createServer>;
  let base: string;
  before(async () => {
    // Item 5 parked on round 2 of its triage (round 1 was answered otherwise), posted as the cycle posts it.
    const first = openStore(":memory:");
    const actions = actionsOn(first);
    first.put((await host.work.getWork(ref("5")))!, "sync", at);
    const old = await actions.postRewrite!(ref("5"), { round: 1, text: "Show the tides in feet." });
    await actions.askQuestions!(ref("5"), [{ ...QUESTION, parked: "needs-decision", step: "triage", rewrite: old!.id }]);
    fake.reply(5, "robin", "OWNER", "A1: Imperial");
    await actions.appendLog(ref("5"), "session", { role: "triage", outcome: "succeeded", summary: "Asks the units.", size: "small" });
    const rewrite = await actions.postRewrite!(ref("5"), { round: 2, text: REWRITE });
    await actions.askQuestions!(ref("5"), [{ ...QUESTION, parked: "needs-decision", step: "triage", rewrite: rewrite!.id }]);
    // Every question of round 2 answered with the recommendation by a reply: the rewrite waits for Accept, and the label stays.
    fake.reply(5, "robin", "OWNER", "A: Metric");
    first.close();
  });

  test("with the store deleted while a rewrite waits, one sync rebuilds the same rewrite, round and questions, and Accept still works", async () => {
    const recovered = await deletedStore();
    store = recovered.store;
    saveJobs(store, recovered.jobs);
    const job = loadJobs(store)[key("5")]!;
    const comments = fake.comments.get("5")!;
    const rewriteId = String(comments.filter((comment) => readMarker(comment.body)?.kind === "rewrite").at(-1)!.id);
    assert.equal(stepAt(job), "triage");
    assert.equal(rewriteRounds(store.get<WorkItem>(job.item)), 2);
    assert.deepEqual(rewriteOf(job), { original: "Show the tides.", text: REWRITE, questions: [QUESTION], round: 2 });
    assert.equal(parkedOf(job)?.as, "needs-decision");
    assert.equal(rewritePosted(job)?.id, rewriteId);
    assert.equal(rewritePosted(job)?.questions.length, 1);
    assert.doesNotMatch(parkedOf(job)?.reason ?? "", /no longer known/);
    // The board reads it from the job.
    const parked = loadSnapshot(store, new Date().toISOString()).parked?.find((each) => each.subject.id === "5");
    const { rewrite } = askOfParked(parked, "rewrite");
    assert.deepEqual([rewrite.text, rewrite.round, rewrite.questions.map((each) => each.question)], [REWRITE, 2, [QUESTION.question]]);
    assert.deepEqual(fake.issues.get("5")!.labels.map((label) => (typeof label === "string" ? label : label.name)), ["scopesoup:needs-decision"]);

    const actions = actionsOn(store);
    server = createServer({
      store, port: 0,
      questions: { host: "github", answer: actions.answerQuestion!, checkRewrite: actions.checkRewrite! },
      description: { host: "github", replace: actions.replaceDescription! },
      syncNow: async () => void (await syncInto(store)),
    });
    base = (await server.start()).url;
    try {
      fake.clear();
      const response = await fetch(`${base}/api/rewrite`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key("5"), parkedAt: parkedOf(job)!.at, answers: ["Metric"], action: "accept" }) });
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(await response.json(), { recorded: true, settled: "accepted", written: true });
      assert.equal(fake.issues.get("5")!.body, REWRITE);
      // The question had its answer from the reply: only the rewrite's answer is posted, then the label goes.
      assert.deepEqual(writes().filter((call) => !call.includes("/comments/")), [`PATCH ${R}/5`, `POST ${R}/5/comments`, `DELETE ${R}/5/labels/scopesoup%3Aneeds-decision`]);
      assert.deepEqual(fake.issues.get("5")!.labels, []);
      assert.equal(readMarker(fake.comments.get("5")!.at(-1)!.body)!.data.proposal, "accepted");
      assert.equal(linesOf("5").at(-1)!.kind, "edited");
    } finally {
      await server.stop();
      store.close();
    }
  });

  test("a rewrite whose body changed since is rebuilt with the current body as its original, and the parked Item says so", async () => {
    const actions = actionsOn(openStore(":memory:"));
    const rewrite = await actions.postRewrite!(ref("6"), { round: 1, text: "Show the tides, kindly." });
    assert.ok(rewrite);
    const issue = fake.issues.get("6")!;
    issue.body = "Show the tides, edited by a person.";
    issue.updated_at = fake.clock;
    const { jobs } = await deletedStore();
    const job = jobs[key("6")]!;
    assert.deepEqual(rewriteOf(job), { original: "Show the tides, edited by a person.", text: "Show the tides, kindly.", questions: [], round: 1 });
    assert.match(parkedOf(job)?.reason ?? "", /The description the rewrite read is no longer known: the current one is shown as the original\.$/);
  });

  test("a rebuilt rewrite's link proposal is a link again, so an accept writes it and a close of the other Item withdraws it (decision 184)", async () => {
    const actions = actionsOn(openStore(":memory:"));
    const rewrite = await actions.postRewrite!(ref("4"), { round: 1, text: "Show the tides by day." });
    const question = { question: linkQuestion("4", "blockedBy", "3", "Tide units"), options: [{ label: "Accept", description: "The link is kept." }, { label: "Reject", description: "No link." }], recommendation: "Accept", context: "Needs the units." };
    await actions.askQuestions!(ref("4"), [{ ...question, parked: "needs-decision", step: "triage", rewrite: rewrite!.id }]);
    const { jobs } = await deletedStore();
    assert.deepEqual(rewriteOf(jobs[key("4")])?.questions.map((each) => each.link), [{ type: "blockedBy", item: ref("3"), reason: "Needs the units." }]);
  });

  test("a rebuilt rewrite's duplicate question still closes the Item: the answer settles the rewrite and triage does not run again (#390)", async () => {
    const actions = actionsOn(openStore(":memory:"));
    const rewrite = await actions.postRewrite!(ref("3"), { round: 1, text: "Show the tides by week." });
    const close = "Close 3 as a duplicate of 2";
    const question = { question: linkQuestion("3", "duplicateOf", "2", "Tide weeks"), options: [{ label: "Accept", description: "The link is kept." }, { label: close, description: "The link is kept, and 3 is closed." }, { label: "Reject", description: "No link." }], recommendation: "Accept" };
    await actions.askQuestions!(ref("3"), [{ ...question, parked: "needs-decision", step: "triage", rewrite: rewrite!.id }]);
    const { store, jobs } = await deletedStore();
    saveJobs(store, jobs);
    const settled = settleRewrite(store, ref("3"), [`${close}: The link is kept, and 3 is closed.`], "reject", "Ada", at, parkedOf(jobs[key("3")])!.at);
    assert.deepEqual(settled, { settled: "rejected" });
    assert.deepEqual(settledOf(loadJobs(store)[key("3")])?.stop, { answer: close, duplicateOf: ref("2") });
  });

  test("a rewrite the work went past is not waited on again after a store delete: its triage ran again with the answer and the work went on (#458)", async () => {
    fake.issues.get("7")!.labels.push("scopesoup:todo");
    const actions = actionsOn(openStore(":memory:"));
    const old = await actions.postRewrite!(ref("7"), { round: 1, text: "Show the tides in feet." });
    await actions.askQuestions!(ref("7"), [{ ...QUESTION, parked: "needs-decision", step: "triage", rewrite: old!.id }]);
    // The session that asked writes its line after the post, naming no next step.
    await actions.appendLog(ref("7"), "session", { role: "triage", outcome: "succeeded", summary: "Asks the units.", size: "small" });
    // Answered otherwise than recommended: the rewrite comment stays unanswered, and the triage runs again with the answer. That one
    // found nothing to ask or rewrite, so nothing was posted, and the work went on to review.
    fake.reply(7, "robin", "OWNER", "A1: Imperial");
    await actions.appendLog(ref("7"), "session", { role: "triage", outcome: "succeeded", summary: "Ready, small.", size: "small", next: "implement" });
    await actions.appendLog(ref("7"), "revision", { sha: "d".repeat(40), branch: "scopesoup/7" });
    await actions.appendLog(ref("7"), "session", { role: "implement", outcome: "succeeded", summary: "Built it in feet.", next: "review" });
    const { jobs, events } = await deletedStore();
    const job = jobs[key("7")]!;
    assert.equal(parkedOf(job), undefined, events.join("\n"));
    assert.equal(stepAt(job), "review");
    assert.equal(job.head, "d".repeat(40));
  });

  test("a person's review is a question comment: after a store delete it waits again; answered, Approve hands that revision over and findings go to the implementor (decision 221)", async () => {
    const sha = "e".repeat(40);
    // The question names the revision, as the cycle's does.
    const reviewed = async (id: string): Promise<string> => {
      fake.issues.get(id)!.labels.push("scopesoup:todo");
      const actions = actionsOn(openStore(":memory:"));
      await actions.appendLog(ref(id), "session", { role: "triage", outcome: "succeeded", summary: "Ready, small.", size: "small", next: "implement" });
      await actions.appendLog(ref(id), "revision", { sha, branch: `scopesoup/${id}` });
      await actions.appendLog(ref(id), "session", { role: "implement", outcome: "succeeded", summary: "Built it.", next: "review" });
      await actions.appendLog(ref(id), "review", { sha, verdict: "pass", findings: [] });
      const asked = await actions.askQuestions!(ref(id), [{ ...reviewQuestion(`The reviewer approved scopesoup/${id} at ${sha.slice(0, 7)}. A person reviews it before the merge queue.`), parked: "needs-review", step: "review" }]);
      await actions.appendLog(ref(id), "session", { role: "review", outcome: "succeeded", summary: "approve" });
      return asked!.ids[0]!;
    };
    const comment = await reviewed("8");
    let { jobs } = await deletedStore();
    assert.equal(parkedOf(jobs[key("8")])?.as, "needs-review");
    assert.deepEqual(parkedOf(jobs[key("8")])?.questions, [comment]);
    assert.equal(stepAt(jobs[key("8")]!), "review");
    fake.reply(8, "robin", "OWNER", "A1: Approve");
    ({ jobs } = await deletedStore());
    assert.equal(jobs[key("8")]?.at.kind, "hand-over");
    assert.equal(jobs[key("8")]?.personApproved, sha);

    await reviewed("9");
    fake.reply(9, "robin", "OWNER", "A1: Rename the table.");
    ({ jobs } = await deletedStore());
    assert.equal(stepAt(jobs[key("9")]!), "implement");
    assert.equal(parkedOf(jobs[key("9")]), undefined);
    assert.match(jobs[key("9")]?.resumeWith ?? "", /asks for these changes:\nRename the table\./);
  });

  test("a person's review read back fails closed: not without an approving review of the newest revision, a board move is that move, and an answer about an older revision is not taken (decision 221)", async () => {
    const sha = "e".repeat(40);
    const newer = "f".repeat(40);
    const actions = actionsOn(openStore(":memory:"));
    const upTo = async (id: string, verdict: string): Promise<void> => {
      fake.issues.get(id)!.labels.push("scopesoup:todo");
      await actions.appendLog(ref(id), "session", { role: "triage", outcome: "succeeded", summary: "Ready, small.", size: "small", next: "implement" });
      await actions.appendLog(ref(id), "revision", { sha, branch: `scopesoup/${id}` });
      await actions.appendLog(ref(id), "session", { role: "implement", outcome: "succeeded", summary: "Built it.", next: "review" });
      await actions.appendLog(ref(id), "review", { sha, verdict, findings: [] });
      await actions.askQuestions!(ref(id), [{ ...reviewQuestion(`The reviewer approved scopesoup/${id} at ${sha.slice(0, 7)}.`), parked: "needs-review", step: "review" }]);
    };
    // An open review comment whose revision has no passing review: reviewed again, no person's review rebuilt on it.
    await upTo("10", "fail");
    // Answered by board moves.
    await upTo("11", "pass");
    fake.reply(11, "robin", "OWNER", "A1: To the merge queue");
    await upTo("12", "pass");
    fake.reply(12, "robin", "OWNER", "A1: Review again");
    // Approved for the older revision; a newer one was reviewed since, and its person's review not asked yet.
    await upTo("13", "pass");
    fake.reply(13, "robin", "OWNER", "A1: Approve");
    await actions.appendLog(ref("13"), "revision", { sha: newer, branch: "scopesoup/13" });
    await actions.appendLog(ref("13"), "review", { sha: newer, verdict: "pass", findings: [] });
    // A move needs no approved revision: Implement anyway, Put back in To do and Triage again, on a review that did not pass, are that move.
    await upTo("14", "fail");
    fake.reply(14, "robin", "OWNER", "A1: Implement anyway");
    await upTo("15", "fail");
    fake.reply(15, "robin", "OWNER", "A1: Put back in To do");
    await upTo("16", "fail");
    fake.reply(16, "robin", "OWNER", "A1: Triage again");
    const { jobs } = await deletedStore();
    assert.equal(parkedOf(jobs[key("10")]), undefined);
    assert.equal(stepAt(jobs[key("10")]!), "review");
    assert.equal(jobs[key("11")]?.at.kind, "hand-over");
    assert.equal(jobs[key("11")]?.personApproved, sha);
    assert.equal(stepAt(jobs[key("12")]!), "review");
    assert.equal(jobs[key("12")]?.resumeWith, undefined);
    assert.equal(jobs[key("13")]?.personApproved, undefined);
    assert.equal(stepAt(jobs[key("14")]!), "implement");
    assert.equal(jobs[key("14")]?.resumeWith, undefined);
    for (const id of ["15", "16"]) {
      assert.equal(stepAt(jobs[key(id)]!), "triage", id);
      assert.equal(parkedOf(jobs[key(id)]), undefined, id);
      assert.equal(jobs[key(id)]?.resumeWith, undefined, id);
    }
  });
});
