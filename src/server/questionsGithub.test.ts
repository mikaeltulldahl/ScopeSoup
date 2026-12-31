// On a GitHub Item the questions are comments and the answers are answer comments, written through by the real
// adapter on a fake GitHub that keeps its issues, comments and labels. Nothing reaches the network. All names are synthetic.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import { reusableAnswer } from "../core/answerReuse.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { answerBody, readMarker } from "../hosts/github/conventions.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { createHostActions } from "../orchestrator/hostActions.ts";
import type { Decision, Job } from "../orchestrator/jobs.ts";
import { loadJobs, postingReason, saveJobs, parkedOf, questionsSettled, releaseIn } from "../orchestrator/jobs.ts";
import { readOwedLabels } from "../orchestrator/owedLabels.ts";
import { reviewQuestion } from "../core/personReview.ts";
import type { ItemPage } from "../core/views.ts";
import { knownAnswers } from "../store/answers.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";

const at = "2026-11-22T09:00:00Z";
const R = "/repos/harbour/tides/issues";
const LABEL = "scopesoup:needs-decision";
const fake = fakeIssues("harbour/tides", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
const hostOf = (now?: () => number) => createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot", ...(now ? { now } : {}) });
const ref = (id: string): Ref => ({ host: "github", kind: "work", id });
const key = (id: string): string => `github:work:${id}`;
const DECISIONS: Decision[] = [
  { question: "Round up or down?", options: [{ label: "down", description: "as the tables do" }, { label: "up", description: "safer" }], recommendation: "down" },
  { question: "Which unit?", options: ["metres", "feet"], recommendation: "metres" },
];
const asking = DECISIONS.map((each) => ({ ...each, parked: "needs-decision", step: "triage" }));

let store: Store;
let server: ScopeSoupServer;
let base: string;
let actions: ReturnType<typeof createHostActions>;

before(async () => {
  store = openStore(":memory:");
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  actions = createHostActions({ host: hostOf(), git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  server = createServer({ store, port: 0, questions: { host: "github", answer: actions.answerQuestion! } });
  base = (await server.start()).url;
});

after(async () => {
  await server.stop();
  store.close();
});

/** Item `id` parked on the two triage questions, posted as comments. */
async function parkedJob(id: string): Promise<Job> {
  const asked = await actions.askQuestions!(ref(id), asking);
  assert.ok(asked);
  const job: Job = {
    item: ref(id), workspace: `/srv/clone-${id}`, branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], decisions: DECISIONS }, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Two questions.", at, questions: asked.ids, askedAt: asked.at }, ask: { is: "questions", list: DECISIONS } }
  };
  saveJobs(store, { ...loadJobs(store), [key(id)]: job });
  return job;
}

const answer = (body: Record<string, unknown>) => fetch(`${base}/api/answer`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
const labels = (id: string): string[] => fake.issues.get(id)!.labels.map((label) => (typeof label === "string" ? label : label.name));
const item = (id: string): WorkItem => store.get<WorkItem>(ref(id))!;

describe("questions and answers as comments", () => {
  test("asking posts the label first, then one numbered comment per question with its marker; numbers are never reused", async () => {
    fake.clear();
    await parkedJob("1");
    assert.deepEqual(fake.calls.filter((call) => !call.startsWith("GET")), ["POST /repos/harbour/tides/labels", `POST ${R}/1/labels`, `POST ${R}/1/comments`, `POST ${R}/1/comments`]);
    const [first, second] = fake.comments.get("1")!;
    assert.match(first!.body!, /^\*\*Q1: Round up or down\?\*\*\n\n- \*\*down\*\* \(recommended\): as the tables do\n- \*\*up\*\*: safer\n\nAnswer on Scope Soup's board, or reply here with `A1: <your answer>`\./);
    assert.deepEqual(readMarker(second!.body)?.data, { v: 1, n: 2, question: "Which unit?", options: ["metres", "feet"], recommendation: "metres", parked: "needs-decision", step: "triage" });
    assert.deepEqual(labels("1"), [LABEL]);
    // The re-read is in the store at once.
    assert.deepEqual(item("1").openQuestions?.map((each) => each.question), ["Round up or down?", "Which unit?"]);
    assert.equal(item("1").needsDecision, true);
    // Asked again on the same issue: Q3, not Q1.
    const again = await actions.askQuestions!(ref("1"), [{ question: "And the rounding of half?", options: [], parked: "needs-decision", step: "implement" }]);
    assert.equal(readMarker(fake.comments.get("1")!.at(-1)!.body)?.data.n, 3);
    fake.deleteComment(Number(again!.ids[0]));
  });

  test("the board's answer is an answer comment; a second answer is a 409; the last one un-parks the Item and removes the label", async () => {
    const job = await parkedJob("2");
    fake.clear();
    const first = await answer({ ref: key("2"), answer: "down", question: 0, parkedAt: at });
    assert.equal(first.status, 200, await first.clone().text());
    assert.deepEqual(await first.json(), { recorded: true, released: false, open: 1 });
    const posted = fake.sent.find((each) => each.call === `POST ${R}/2/comments`)!.body as { body: string };
    const marker = readMarker(posted.body)!;
    assert.equal(marker.kind, "answer");
    assert.equal(marker.data.to, Number(parkedOf(job)!.questions![0]));
    assert.equal(marker.data.answer, "down");
    assert.equal(marker.data.n, 1);
    assert.equal(typeof marker.data.textHash, "string");
    assert.deepEqual(marker.data.options, ["down: as the tables do", "up: safer"]);
    assert.match(posted.body, /^\*\*A1:\*\* down/);
    assert.deepEqual(labels("2"), [LABEL]);

    const twice = await answer({ ref: key("2"), answer: "up", question: 0, parkedAt: at });
    assert.equal(twice.status, 409);
    assert.equal(((await twice.json()) as { error: { code: string } }).error.code, "ALREADY_ANSWERED");
    // An `A1:` reply to the answered question is a plain comment.
    fake.reply(2, "kim", "COLLABORATOR", "A1: up after all");
    store.put((await hostOf().work.getWork(ref("2")))!, "sync", at);
    assert.deepEqual(item("2").answers?.map((each) => each.answer), ["down"]);

    const last = await answer({ ref: key("2"), answer: "metres", question: 1, parkedAt: at });
    assert.deepEqual(await last.json(), { recorded: true, released: true, open: 0 });
    assert.equal(loadJobs(store)[key("2")], undefined);
    assert.deepEqual(labels("2"), []);
    // Nothing kept in the store's answers: the answers are the comments, and reuse reads them.
    assert.equal(store.getValue("person.answers"), null);
    assert.deepEqual(knownAnswers(store).filter((each) => each.subject.id === "2").map((each) => each.answer), ["down", "metres"]);
    assert.equal(reusableAnswer(knownAnswers(store), item("2"), { question: "Should the amounts round down or up?", options: DECISIONS[0]!.options })?.answer, "down");
  });

  test("an answer GitHub has counts though the label stays: the Item goes on, and the label's failure is an event (#588)", async () => {
    await parkedJob("3");
    fake.dropsLabels = true;
    const response = await answer({ ref: key("3"), answer: "down", question: 0, parkedAt: at });
    // The label goes with the last answer only.
    assert.equal(response.status, 200);
    const last = await answer({ ref: key("3"), answer: "metres", question: 1, parkedAt: at });
    fake.dropsLabels = false;
    assert.deepEqual(await last.json(), { recorded: true, released: true, open: 0 });
    const failed = store.eventsAfter(0, 10_000).filter((event) => event.kind === "orchestrator.host_write_failed" && event.subject === key("3"));
    assert.equal(failed.length, 1);
    assert.match((failed[0]!.data as { reason: string }).reason, /is on github and counts, .*label scopesoup:needs-decision not removed/);
    assert.equal(loadJobs(store)[key("3")], undefined);
    // The job went with the answer, so a later tick takes the label off (`retryOwedLabels`).
    assert.deepEqual(readOwedLabels(store).map((each) => each.item.id), ["3"]);
    assert.deepEqual(knownAnswers(store).filter((each) => each.subject.id === "3").map((each) => each.answer), ["down", "metres"]);
  });

  test("questions not posted yet (the host failed for a reason that can change) are nobody's turn, and an answer to one is refused as before (#452)", async () => {
    const job: Job = {
      item: ref("1"), workspace: "/srv/clone-1", branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: at,
      triage: { ready: true, size: "small", paths: [], decisions: DECISIONS },
      at: { kind: "parked", step: "triage", parked: { as: "escalated", reason: postingReason("github", "GitHub 502 Bad Gateway.", "The questions were: Round up or down? Which unit?"), at, retry: "post", posting: "Two questions." }, ask: { is: "questions", list: DECISIONS } },
    };
    saveJobs(store, { ...loadJobs(store), [key("1")]: job });
    const shown = (await (await fetch(`${base}/api/item?ref=${key("1")}`)).json()) as ItemPage;
    assert.equal(shown.actor, "nobody");
    assert.equal(shown.parked?.ask?.is, "posting");
    assert.match(shown.reason, /^The questions could not be posted on github yet; Scope Soup tries again at each tick by itself\. The last failure: GitHub 502 Bad Gateway\.$/);
    // This is what a button would have sent; the page offers none.
    const first = await answer({ ref: key("1"), answer: "down", question: 0, parkedAt: at });
    assert.deepEqual([first.status, ((await first.json()) as { error: { code: string } }).error.code], [409, "NO_OPEN_QUESTIONS"]);
    const rewrite = await fetch(`${base}/api/rewrite`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key("1"), parkedAt: at, answers: [], action: "accept" }) });
    assert.equal(rewrite.status, 409);
    saveJobs(store, Object.fromEntries(Object.entries(loadJobs(store)).filter(([each]) => each !== key("1"))));
  });

  test("deleting the store and syncing brings back the open questions and every answer", async () => {
    const fresh = openStore(":memory:");
    for (const each of (await hostOf().work.listWork()).items) fresh.put(each, "sync", at);
    const one = fresh.get<WorkItem>(ref("1"))!;
    assert.deepEqual(one.openQuestions?.map((each) => each.question), ["Round up or down?", "Which unit?"]);
    assert.equal(one.needsDecision, true);
    const two = fresh.get<WorkItem>(ref("2"))!;
    assert.equal(two.openQuestions, undefined);
    assert.deepEqual(two.answers?.map((each) => [each.question, each.answer, each.by]), [["Round up or down?", "down", "Ada"], ["Which unit?", "metres", "Ada"]]);
    assert.ok(two.answers?.every((each) => each.textHash && each.options?.length === 2));
    const three = fresh.get<WorkItem>(ref("3"))!;
    assert.deepEqual(three.answers?.map((each) => each.answer), ["down", "metres"]);
    assert.deepEqual(knownAnswers(fresh).map((each) => `${each.subject.id} ${each.answer}`), ["2 down", "2 metres", "3 down", "3 metres"]);
    fresh.close();
  });

  test("a reply whose author's push rights could not be read counts at a later poll once they may be asked again, though no comment changed (#482)", async () => {
    await actions.askQuestions!(ref("6"), [asking[0]!]);
    let clock = Date.parse(at);
    const host = hostOf(() => clock);
    const first = await host.work.listWork();
    assert.deepEqual(first.items.find((each) => each.ref.id === "6")?.openQuestions?.map((each) => each.question), ["Round up or down?"]);
    fake.permissions.set("mender", "write");
    fake.reply(6, "mender", "NONE", "A1: down");
    fake.fail((call) => call.includes("/collaborators/mender/"), 502);
    // Another issue changes later, so the next poll's listing does not bring issue 6 again by itself.
    fake.reply(5, "passer-by", "NONE", "Plain talk.");
    const second = await host.work.listWork(first.cursor);
    assert.equal(second.items.find((each) => each.ref.id === "6")?.answers, undefined);
    const asked = (): number => fake.calls.filter((call) => call.includes("/collaborators/mender/")).length;
    assert.equal(asked(), 1);
    // Before its wait is over, the next poll neither asks again nor reads issue 6 for it.
    clock += 1000;
    const third = await host.work.listWork(second.cursor);
    assert.equal(asked(), 1);
    assert.equal(third.items.find((each) => each.ref.id === "6")?.answers, undefined);
    clock += 60_000;
    const fourth = await host.work.listWork(third.cursor);
    assert.deepEqual(fourth.items.find((each) => each.ref.id === "6")?.answers?.map((each) => [each.answer, each.by]), [["down", "mender"]]);
  });

  test("an issue deleted while a reply's push rights could not be read leaves the board, and the polls go on (#482)", async () => {
    await actions.askQuestions!(ref("7"), [asking[0]!]);
    let clock = Date.parse(at);
    const host = hostOf(() => clock);
    const first = await host.work.listWork();
    first.taken?.();
    fake.permissions.set("fixer", "write");
    fake.reply(7, "fixer", "NONE", "A1: up");
    fake.fail((call) => call.includes("/collaborators/fixer/"), 502);
    const second = await host.work.listWork(first.cursor);
    second.taken?.();
    assert.equal(second.items.find((each) => each.ref.id === "7")?.answers, undefined);
    fake.deleteIssue(7);
    clock += 60_000;
    const third = await host.work.listWork(second.cursor);
    third.taken?.();
    assert.deepEqual(third.removed?.filter((each) => each.id === "7").map((each) => each.id), ["7"]);
    // It is not looked for again.
    fake.clear();
    clock += 60_000;
    await host.work.listWork(third.cursor);
    assert.deepEqual(fake.calls.filter((call) => call.includes(`${R}/7`)), []);
  });

  test("while GitHub refuses to say who has push rights, the polls do not ask again for the while, and it is said once (#482)", async () => {
    await actions.askQuestions!(ref("8"), [asking[0]!]);
    let clock = Date.parse(at);
    const warned: string[] = [];
    const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot", now: () => clock, onRightsRefused: (line) => warned.push(line) });
    fake.reply(8, "deckhand", "NONE", "A1: up");
    fake.reply(8, "bosun", "NONE", "A1: down");
    fake.fail((call) => /\/collaborators\/(deckhand|bosun)\//.test(call), 403, { times: 2 });
    fake.clear();
    let cursor = (await host.work.listWork()).cursor;
    for (const step of [1000, 30_000, 60_000]) {
      clock += step;
      cursor = (await host.work.listWork(cursor)).cursor;
    }
    assert.equal(fake.calls.filter((call) => /\/collaborators\/(deckhand|bosun)\//.test(call)).length, 2);
    assert.equal(warned.length, 1);
  });

  test("a board answer or a withdrawal is not written over a reply whose author's push rights could not be read now: it is tried again later (#482)", async () => {
    const asked = await actions.askQuestions!(ref("9"), [asking[0]!]);
    let clock = Date.parse(at);
    const write = hostOf(() => clock).write!;
    fake.permissions.set("mate", "write");
    fake.reply(9, "mate", "NONE", "A1: up");
    fake.fail((call) => call.includes("/collaborators/mate/"), 502);
    const posts = (): number => fake.calls.filter((call) => call === `POST ${R}/9/comments`).length;
    const before = posts();
    await assert.rejects(write.answerQuestion!(ref("9"), asked!.ids[0]!, { answer: "down" }), { name: "UnsureLater" });
    // Settling waits for nothing: a reply not counted only leaves the question open, and the label with it.
    await write.settleQuestions!(ref("9"));
    assert.ok(fake.issues.get("9")!.labels.some((label) => (typeof label === "string" ? label : label.name) === LABEL));
    await assert.rejects(write.withdrawQuestions!(ref("9"), []), { name: "UnsureLater" });
    assert.equal(posts(), before);
    // Once the rights can be read, the reply is the answer.
    clock += 60_000;
    await assert.rejects(write.answerQuestion!(ref("9"), asked!.ids[0]!, { answer: "down" }), { name: "AlreadyAnswered" });
    assert.equal(posts(), before);
  });

  test("an issue with no question, read again for a reply's push rights that could not be read, leaves the board once deleted (#482)", async () => {
    let clock = Date.parse(at);
    const host = hostOf(() => clock);
    const first = await host.work.listWork();
    fake.permissions.set("crew", "write");
    fake.reply(10, "crew", "NONE", "A1: up");
    fake.fail((call) => call.includes("/collaborators/crew/"), 502);
    const second = await host.work.listWork(first.cursor);
    assert.equal(second.items.find((each) => each.ref.id === "10")?.openQuestions, undefined);
    fake.deleteIssue(10);
    clock += 60_000;
    const third = await host.work.listWork(second.cursor);
    assert.deepEqual(third.removed?.filter((each) => each.id === "10").map((each) => each.id), ["10"]);
  });

  test("after a refusal of someone's push rights, an issue with no question is not read again for it (#482)", async () => {
    let clock = Date.parse(at);
    const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot", now: () => clock, onRightsRefused: () => undefined });
    const first = await host.work.listWork();
    first.taken?.();
    fake.reply(11, "lookout", "NONE", "A1: up");
    fake.fail((call) => call.includes("/collaborators/lookout/"), 403, { times: 100 });
    const second = await host.work.listWork(first.cursor);
    second.taken?.();
    // Another issue changes later, so the next poll's listing does not bring issue 11 again by itself.
    fake.reply(5, "passer-by", "NONE", "More plain talk.");
    const third = await host.work.listWork(second.cursor);
    third.taken?.();
    fake.clear();
    clock += 10 * 60_000;
    await host.work.listWork(third.cursor);
    assert.deepEqual(fake.calls.filter((call) => call.startsWith(`GET ${R}/11`)), []);
  });

  test("after a refusal of someone's push rights, an issue whose rewrite waits with no question is read again for it (#497)", async () => {
    let clock = Date.parse(at);
    const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot", now: () => clock, onRightsRefused: () => undefined });
    const posted = await host.write!.postRewrite!(ref("12"), { round: 1, text: "Show the tides in metres.\n\n## Verification\n\nThe table says m." });
    const first = await host.work.listWork();
    assert.equal(first.items.find((each) => each.ref.id === "12")?.hostRecord?.rewrite?.id, posted!.id);
    // Another machine's person decides it on their board, under their own login.
    fake.permissions.set("skipper", "write");
    fake.reply(12, "skipper", "NONE", answerBody(Number(posted!.id), undefined, { answer: "Accept", by: "skipper", proposal: "accepted" }));
    fake.fail((call) => call.includes("/collaborators/skipper/"), 403);
    const second = await host.work.listWork(first.cursor);
    assert.equal(second.items.find((each) => each.ref.id === "12")?.answers, undefined);
    // Another issue changes later, so the next poll's listing does not bring issue 12 again by itself.
    fake.reply(5, "passer-by", "NONE", "Yet more plain talk.");
    const third = await host.work.listWork(second.cursor);
    clock += 10 * 60_000;
    const fourth = await host.work.listWork(third.cursor);
    assert.deepEqual(fourth.items.find((each) => each.ref.id === "12")?.answers?.map((each) => [each.answer, each.by, each.proposal]), [["Accept", "skipper", "accepted"]]);
  });

  test("a reply answers only from a person with push rights: not a read-only member, a triager, a bot or a stranger; rights are asked once a while (#482)", async () => {
    await actions.askQuestions!(ref("5"), [asking[0]!]);
    fake.permissions.set("reader", "read");
    fake.permissions.set("sorter", "triage");
    fake.permissions.set("helper[bot]", "write");
    fake.reply(5, "reader", "MEMBER", "A1: up");
    fake.reply(5, "sorter", "COLLABORATOR", "A1: up");
    fake.reply(5, "helper[bot]", "NONE", "A1: up").user!.type = "Bot";
    fake.reply(5, "passer-by", "NONE", "A1: up");
    const read = async (): Promise<WorkItem> => (await hostOf().work.listWork()).items.find((each) => each.ref.id === "5")!;
    const before = await read();
    assert.deepEqual(before.openQuestions?.map((each) => each.question), ["Round up or down?"]);
    assert.equal(before.answers, undefined);
    fake.permissions.set("keeper", "maintain");
    fake.reply(5, "keeper", "NONE", "A1: down");
    fake.clear();
    const host = hostOf();
    const after = (await host.work.listWork()).items.find((each) => each.ref.id === "5")!;
    assert.deepEqual(after.answers?.map((each) => [each.answer, each.by]), [["down", "keeper"]]);
    assert.equal(after.openQuestions, undefined);
    // The same host asks each login once, and not the bot.
    await host.work.listWork();
    const asked = fake.calls.filter((call) => call.includes("/permission"));
    assert.deepEqual([...new Set(asked)].length, asked.length);
    assert.ok(!asked.some((call) => call.includes("helper")));
  });

  test("a person's review answered on the board while the push fails: the answer is on GitHub, and the job goes on from it once the push went through (#482)", async () => {
    const head = "4".repeat(40);
    const reason = "The reviewer approved scopesoup/4. A person reviews it before the merge queue.";
    const asked = await actions.askQuestions!(ref("4"), [{ ...reviewQuestion(reason), parked: "needs-review", step: "review" }]);
    const job: Job = {
      item: ref("4"), workspace: "/srv/clone-4", branch: "scopesoup/4", failures: 0, fixRounds: 0, startedAt: at, head, reviewedHead: head,
      triage: { ready: true, size: "small", paths: [] }, implement: { done: true, summary: "Built." }, review: { verdict: "approve", findings: [] },
      unpushed: { since: at, lastError: "the remote did not answer" },
      at: { kind: "parked", step: "review", parked: { as: "needs-review", reason, at, questions: asked!.ids, askedAt: asked!.at } },
    };
    saveJobs(store, { ...loadJobs(store), [key("4")]: job });
    const reply = await answer({ ref: key("4"), answer: "Approve" });
    assert.equal(reply.status, 200, await reply.clone().text());
    assert.equal(((await reply.json()) as { released: boolean }).released, false);
    assert.equal(item("4").answers?.at(-1)?.review, true);
    // The push went through: the tick's look at the question comment (`followQuestions`) releases it with the answer.
    const waiting = loadJobs(store)[key("4")]!;
    assert.equal(parkedOf(waiting)?.as, "needs-review");
    delete waiting.unpushed;
    const settled = questionsSettled(waiting, item("4"));
    assert.equal(settled?.withdrawn, false);
    const jobs = { [key("4")]: waiting };
    assert.ok(releaseIn(jobs, key("4"), "scopesoup", "go-on", "Approve"));
    assert.equal(jobs[key("4")]?.at.kind, "hand-over");
    assert.equal(jobs[key("4")]?.personApproved, head);
  });
});
