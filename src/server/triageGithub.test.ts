// On a GitHub Item each triage round's rewrite is a comment, and a proposed restructuring is a question comment. A person's
// Accept, Edit and Reject are answer comments, written through by the real adapter on a fake GitHub that keeps its issues,
// comments, labels and sub-issues. Nothing reaches the network. All names are synthetic.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { ItemPage } from "../core/views.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { readMarker } from "../hosts/github/conventions.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { RestructureOp } from "../model/restructure.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { createHostActions, loggedLinkTypes } from "../orchestrator/hostActions.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { keepingAnswers, loadJobs, saveJobs, parkedOf, atStep, rewriteOf, settledOf } from "../orchestrator/jobs.ts";
import { TooLarge } from "../ports/host.ts";
import { knownAnswers } from "../store/answers.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";

const at = "2026-11-22T09:00:00Z";
const R = "/repos/harbour/tides/issues";
const LABEL_PATH = `${R}/%s/labels/scopesoup%3Aneeds-decision`;
const fake = fakeIssues("harbour/tides", [1, 2, 3, 4, 5]);
const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
const ref = (id: string): Ref => ({ host: "github", kind: "work", id });
const key = (id: string): string => `github:work:${id}`;
const QUESTION = { question: "Metric or imperial?", options: [{ label: "Metric", description: "Metres." }, { label: "Imperial", description: "Feet." }], recommendation: "Metric" };
const REWRITE = "Show the tide table in metres.";
/** Three new Items under the triaged one. */
const opsUnder = (parent: string): RestructureOp[] => ([["heights", "Read the heights."], ["times", "Read the times."], ["chart", "Draw the chart."]] as const).flatMap(([name, description]) => [
  { op: "create" as const, item: `new-${name}`, title: `Tide ${name} (${parent})`, description, verification: `The ${name} show.` },
  { op: "link" as const, item: `new-${name}`, type: "parent" as const, to: parent },
]);
const REASON = "Triage proposes 3 new Items.";

let store: Store;
let server: ScopeSoupServer;
let base: string;
let actions: ReturnType<typeof createHostActions>;
const config = (() => {
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
})();

/** Everything GitHub has, into `into`: what the server's sync does. */
async function syncInto(into: Store): Promise<void> {
  for (const each of (await host.work.listWork()).items) into.put(each, "sync", at);
}

function serverOn(into: Store, acts: ReturnType<typeof createHostActions>): ScopeSoupServer {
  return createServer({
    store: into, port: 0,
    questions: { host: "github", answer: acts.answerQuestion!, checkRewrite: acts.checkRewrite! },
    description: { host: "github", replace: acts.replaceDescription! },
    hostEdit: { host: "github", edit: acts.editItem!, logsLinks: loggedLinkTypes(host.write) },
    restructure: [{ host: "github", write: host.write!, read: (asked) => host.work.getWork(asked), verificationInBody: true, issueNumbers: true }],
    syncNow: () => syncInto(into),
  });
}

before(async () => {
  store = openStore(":memory:");
  actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config, store });
  server = serverOn(store, actions);
  base = (await server.start()).url;
});

after(async () => {
  await server.stop();
  store.close();
});

const jobFor = (id: string, over: Partial<Job>): Job => ({ item: ref(id), workspace: `/srv/clone-${id}`, branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: at, at: atStep("triage"), ...over });

/** Item `id` parked on round 1 of its triage, posted as the cycle does: the rewrite comment, then its question. */
async function rewriteParked(id: string): Promise<{ rewrite: string; question: string }> {
  store.put((await host.work.getWork(ref(id)))!, "sync", at);
  const rewrite = await actions.postRewrite!(ref(id), { round: 1, text: REWRITE });
  const asked = await actions.askQuestions!(ref(id), [{ ...QUESTION, parked: "needs-decision", step: "triage", rewrite: rewrite!.id, keeps: keepingAnswers(QUESTION) }]);
  const job = jobFor(id, ({
    at: {
      kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at },
      ask: { is: "rewrite", rewrite: { original: "Show the tides.", text: REWRITE, questions: [QUESTION], round: 1 }, posted: { id: rewrite!.id, questions: asked!.ids } },
    },
    triage: { ready: true, size: "small", paths: [], decisions: [QUESTION], rewrite: REWRITE },
  }));
  saveJobs(store, { ...loadJobs(store), [key(id)]: job });
  return { rewrite: rewrite!.id, question: asked!.ids[0]! };
}

const post = (url: string, body: Record<string, unknown>, where = base) => fetch(`${where}${url}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
/** A person's decision on the restructuring the Item's page shows. */
const decide = async (id: string, action: string, where = base) => {
  const shown = (await (await fetch(`${where}/api/item?ref=${key(id)}`)).json()) as ItemPage;
  return post("/api/proposal", { ref: key(id), id: shown.proposal?.id, action }, where);
};
const writes = (): string[] => fake.calls.filter((call) => !call.startsWith("GET"));
const lastMarker = (id: string) => readMarker(fake.comments.get(id)!.at(-1)!.body)!;
const errorCode = async (response: Response): Promise<string> => ((await response.json()) as { error: { code: string } }).error.code;

describe("triage rewrites and restructurings as comments", () => {
  test("Accept: the body is checked, then PATCHed, then an answer comment to the question and one to the rewrite with proposal accepted", async () => {
    const { rewrite, question } = await rewriteParked("1");
    fake.clear();
    const response = await post("/api/rewrite", { ref: key("1"), parkedAt: at, answers: ["Metric"], action: "accept" });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { recorded: true, settled: "accepted", written: true });
    // The body, the answer, the rewrite's answer; the label goes only with the rewrite settled.
    assert.deepEqual(writes(), [`PATCH ${R}/1`, `POST ${R}/1/comments`, `POST ${R}/1/comments`, `DELETE ${LABEL_PATH.replace("%s", "1")}`]);
    assert.equal(fake.issues.get("1")!.body, REWRITE);
    const comments = fake.comments.get("1")!;
    assert.deepEqual(fake.records.of({ host: "github", id: "1" }).map((line) => [line.kind, line.fields]), [
      ["edited", { changed: ["description"], via: "triage, round 1", wasSha: createHash("sha256").update("Show the tides.").digest("hex") }],
    ]);
    assert.deepEqual([readMarker(comments.at(-2)!.body)!.data.to, readMarker(comments.at(-2)!.body)!.data.answer], [Number(question), "Metric"]);
    const decided = lastMarker("1");
    assert.equal(decided.kind, "answer");
    assert.equal(decided.data.to, Number(rewrite));
    assert.equal(decided.data.proposal, "accepted");
    assert.equal(settledOf(loadJobs(store)[key("1")])?.as, "accepted");
    // Nothing kept in the store's answers: the answers are read from the markers.
    assert.equal(store.getValue("person.answers"), null);
    assert.deepEqual(knownAnswers(store).filter((each) => each.subject.id === "1").map((each) => [each.question, each.answer]), [
      ["Metric or imperial?", "Metric"],
      ["Triage rewrite, round 1", "Accepted the triage's rewrite: the description above is the new text."],
    ]);
  });

  test("Accept of a rewrite whose comment was deleted on GitHub is refused, and the board reads the issue again at once (#543)", async () => {
    const { rewrite } = await rewriteParked("3");
    await syncInto(store);
    const waiting = () => store.get<WorkItem>(ref("3"))?.hostRecord?.rewrite?.id;
    assert.equal(waiting(), rewrite);
    fake.deleteComment(Number(rewrite));
    const refused = await post("/api/rewrite", { ref: key("3"), parkedAt: at, answers: ["Metric"], action: "accept" });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: { message: string } }).error.message, /is gone \(it may have been deleted\)/);
    assert.equal(waiting(), undefined);
  });

  test("Accept after a person edited the body is a 409 BODY_CHANGED; nothing is written, the new body is in the store, and Edit still settles it", async () => {
    const { rewrite } = await rewriteParked("2");
    const issue = fake.issues.get("2")!;
    issue.body = "Show the tides, in feet please.";
    issue.updated_at = "2026-11-22T10:00:00Z";
    fake.clear();
    const refused = await post("/api/rewrite", { ref: key("2"), parkedAt: at, answers: ["Metric"], action: "accept" });
    assert.equal(refused.status, 409);
    assert.equal(await errorCode(refused), "BODY_CHANGED");
    assert.deepEqual(writes(), []);
    assert.equal(issue.body, "Show the tides, in feet please.");
    assert.equal(parkedOf(loadJobs(store)[key("2")])?.as, "needs-decision");
    // The board shows the new body next to the rewrite.
    assert.equal(store.get<WorkItem>(ref("2"))?.body, "Show the tides, in feet please.");

    const edited = await post("/api/rewrite", { ref: key("2"), parkedAt: at, answers: ["Metric"], action: "edit", text: "Show the tide table in metres and feet." });
    assert.equal(edited.status, 200, await edited.clone().text());
    assert.equal(issue.body, "Show the tide table in metres and feet.");
    assert.deepEqual([lastMarker("2").data.to, lastMarker("2").data.proposal], [Number(rewrite), "edited"]);
  });

  test("Accept is refused on what the board read: the store knows the body changed, though GitHub reads as the rewrite did when asked (#452)", async () => {
    await rewriteParked("2");
    const issue = fake.issues.get("2")!;
    const was = issue.body;
    issue.body = "Show the tides, in feet please.";
    issue.updated_at = "2026-11-22T10:00:00Z";
    await syncInto(store);
    issue.body = was;
    fake.clear();
    const shown = (await (await fetch(`${base}/api/item?ref=${key("2")}`)).json()) as ItemPage;
    assert.match(shown.reason, /^Edit or reject the rewrite of the description/);
    // Only the board's own check can refuse here: GitHub's check would pass, so a write would follow without it.
    const refused = await post("/api/rewrite", { ref: key("2"), parkedAt: at, answers: ["Metric"], action: "accept" });
    assert.equal(refused.status, 409);
    assert.equal(await errorCode(refused), "BODY_CHANGED");
    assert.deepEqual(writes(), []);
    assert.equal(issue.body, was);
  });

  test("Reject posts an answer comment with proposal rejected and leaves the body", async () => {
    const { rewrite } = await rewriteParked("3");
    fake.clear();
    const response = await post("/api/rewrite", { ref: key("3"), parkedAt: at, answers: ["Metric"], action: "reject" });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { recorded: true, settled: "rejected" });
    assert.ok(!writes().some((call) => call.startsWith("PATCH")));
    assert.equal(fake.issues.get("3")!.body, "Show the tides.");
    assert.deepEqual([lastMarker("3").data.to, lastMarker("3").data.proposal], [Number(rewrite), "rejected"]);
    // Pressing again: the rewrite has its answer.
    const again = await post("/api/rewrite", { ref: key("3"), parkedAt: at, answers: ["Metric"], action: "reject" });
    assert.equal(again.status, 409);
  });

  test("a restructuring too large for a comment posts nothing", async () => {
    fake.clear();
    const huge = [{ op: "create" as const, item: "new-1", title: "All of it", description: "Tides. ".repeat(9000), verification: "" }];
    await assert.rejects(actions.askQuestions!(ref("5"), [{ question: `Proposed restructuring: ${REASON}`, options: [], parked: "needs-decision", step: "triage", proposal: { id: "abc12345", reason: REASON, ops: huge } }]), TooLarge);
    assert.deepEqual(writes(), []);
  });

  test("with the store deleted mid-restructuring, the next Accept makes no Item again and adds only the missing links", async () => {
    store.put((await host.work.getWork(ref("4")))!, "sync", at);
    const asked = await actions.askQuestions!(ref("4"), [{ question: `Proposed restructuring: ${REASON}`, options: [], parked: "needs-decision", step: "triage", proposal: { id: "abc12345", reason: REASON, ops: opsUnder("4") } }]);
    assert.deepEqual(readMarker(fake.comments.get("4")!.at(-1)!.body)!.data.proposal, { id: "abc12345", reason: REASON, ops: opsUnder("4") });
    saveJobs(store, { ...loadJobs(store), [key("4")]: jobFor("4", ({ at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: REASON, at, questions: asked!.ids, askedAt: asked!.at }, ask: { is: "restructuring", proposal: { id: "abc12345", reason: REASON, ops: opsUnder("4") } } } })) });

    // All three are created, but GitHub takes only the first one's link.
    let links = 0;
    fake.onCall = (call) => {
      if (call === `POST ${R}/4/sub_issues` && ++links === 1) fake.refusesSubIssues = true;
    };
    const first = await decide("4", "accept");
    fake.onCall = undefined;
    fake.refusesSubIssues = false;
    assert.equal(first.status, 502);
    assert.equal(await errorCode(first), "RESTRUCTURE_INCOMPLETE");
    assert.deepEqual([...fake.issues.keys()], ["1", "2", "3", "4", "5", "6", "7", "8"]);
    assert.match(fake.issues.get("6")!.body ?? "", /Item new-heights of restructuring abc12345 of #4\.$/);

    // The store is deleted: a new one is synced from GitHub, with no job.
    const fresh = openStore(":memory:");
    await syncInto(fresh);
    assert.equal(fresh.get<WorkItem>(ref("4"))?.openQuestions?.[0]?.proposal?.ops.length, 6);
    const freshActions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config, store: fresh });
    const second = serverOn(fresh, freshActions);
    const url = (await second.start()).url;
    try {
      fake.clear();
      const done = await decide("4", "accept", url);
      assert.equal(done.status, 200, await done.clone().text());
      assert.deepEqual(((await done.json()) as { created: string[] }).created, [key("6"), key("7"), key("8")]);
      // #7 and #8 are linked; nothing is made.
      assert.deepEqual(writes(), [`POST ${R}/4/sub_issues`, `POST ${R}/4/sub_issues`, `POST ${R}/4/comments`, `DELETE ${LABEL_PATH.replace("%s", "4")}`]);
      assert.deepEqual([...fake.issues.keys()], ["1", "2", "3", "4", "5", "6", "7", "8"]);
      for (const [child, name] of [["6", "heights"], ["7", "times"], ["8", "chart"]] as const) {
        assert.equal(fake.issues.get(child)!.parent_issue_url, `${ISSUES_API}${R}/4`);
        assert.match(fake.issues.get(child)!.body ?? "", new RegExp(`Item new-${name} of restructuring abc12345 of #4\.$`));
      }
      assert.deepEqual([lastMarker("4").data.to, lastMarker("4").data.proposal], [Number(asked!.ids[0]), "accepted"]);
      assert.equal(fresh.getValue("person.answers"), null);
      assert.match(knownAnswers(fresh).find((each) => each.subject.id === "4")?.question ?? "", /^Proposed restructuring: /);
    } finally {
      await second.stop();
      fresh.close();
    }
  });

  test("Reject of a restructuring posts an answer comment with proposal rejected and un-parks the Item", async () => {
    store.put((await host.work.getWork(ref("5")))!, "sync", at);
    const ops = opsUnder("5");
    const asked = await actions.askQuestions!(ref("5"), [{ question: `Proposed restructuring: ${REASON}`, options: [], parked: "needs-decision", step: "triage", proposal: { id: "abc12345", reason: REASON, ops } }]);
    saveJobs(store, { ...loadJobs(store), [key("5")]: jobFor("5", ({ at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: REASON, at, questions: asked!.ids, askedAt: asked!.at }, ask: { is: "restructuring", proposal: { id: "abc12345", reason: REASON, ops } } } })) });
    const response = await decide("5", "reject");
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { recorded: true, released: true });
    assert.deepEqual([lastMarker("5").data.to, lastMarker("5").data.proposal], [Number(asked!.ids[0]), "rejected"]);
    assert.equal(loadJobs(store)[key("5")], undefined);
    assert.equal(store.getValue("person.answers"), null);
  });
});

// The triage's label changes go with its rewrite: Accept applies them with one call per label, Reject applies none.
describe("label changes in a triage rewrite on GitHub", () => {
  const gh = fakeIssues("harbour/tides", [11, 12, 13, 14, 15]);
  const ghHost = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: gh.fetch, allowWrites: true, conventions: true, records: gh.records.machine("laptop-a"), login: "scopesoup-bot" });
  let db: Store;
  let acts: ReturnType<typeof createHostActions>;
  let board: ScopeSoupServer;
  let url: string;
  const CHANGE = { add: ["bug"], remove: ["question"] };
  let aiLabel: string | undefined;
  const labelsOf = (id: string): string[] => gh.issues.get(id)!.labels.map((label) => (typeof label === "string" ? label : label.name));
  const labelWrites = (): string[] => gh.calls.filter((call) => /\/labels/.test(call) && !call.startsWith("GET") && !call.includes("scopesoup"));

  before(async () => {
    for (const name of ["bug", "question", "scopesoup:assumption"]) gh.labels.add(name);
    for (const id of ["11", "12", "13", "14", "15"]) gh.issues.get(id)!.labels.push({ name: "question" });
    db = openStore(":memory:");
    acts = createHostActions({ host: ghHost, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => (aiLabel ? { ...config, labels: { aiGenerated: aiLabel } } : config), store: db });
    board = createServer({
      store: db, port: 0,
      questions: { host: "github", answer: acts.answerQuestion!, checkRewrite: acts.checkRewrite! },
      description: { host: "github", replace: acts.replaceDescription! },
      labels: { host: "github", change: acts.changeLabels! },
      aiLabel: () => aiLabel,
      syncNow: async () => {
        for (const each of (await ghHost.work.listWork()).items) db.put(each, "sync", at);
      },
    });
    url = (await board.start()).url;
  });

  after(async () => {
    await board.stop();
    db.close();
  });

  /** Item `id` parked on a rewrite (no questions) proposing +bug, −question, posted as the cycle posts it. */
  async function proposing(id: string): Promise<string> {
    db.put((await ghHost.work.getWork(ref(id)))!, "sync", at);
    const rewrite = await acts.postRewrite!(ref(id), { round: 1, text: REWRITE, labels: CHANGE });
    saveJobs(db, { ...loadJobs(db), [key(id)]: jobFor(id, ({
      at: {
        kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at },
        ask: { is: "rewrite", rewrite: { original: "Show the tides.", text: REWRITE, questions: [], round: 1, labels: CHANGE }, posted: { id: rewrite!.id, questions: [] } },
      },
      triage: { ready: true, size: "small", paths: [], rewrite: REWRITE },
    })) });
    return rewrite!.id;
  }

  test("Accept applies the description and +bug, −question together: exactly one add and one remove call, then the re-read", async () => {
    const rewrite = await proposing("11");
    assert.deepEqual(readMarker(gh.comments.get("11")!.at(-1)!.body)?.data.labels, CHANGE);
    gh.clear();
    const response = await post("/api/rewrite", { ref: key("11"), parkedAt: at, answers: [], action: "accept" }, url);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { recorded: true, settled: "accepted", written: true, labels: { added: ["bug"], removed: ["question"] } });
    assert.deepEqual(labelWrites(), [`POST ${R}/11/labels`, `DELETE ${R}/11/labels/question`]);
    assert.deepEqual(gh.sent.find((each) => each.call === `POST ${R}/11/labels`)?.body, { labels: ["bug"] });
    // A re-read follows the label calls.
    const after = gh.calls.slice(gh.calls.indexOf(`DELETE ${R}/11/labels/question`) + 1);
    assert.ok(after.includes(`GET ${R}/11`), gh.calls.join("\n"));
    assert.deepEqual(labelsOf("11"), ["bug"]);
    assert.equal(gh.issues.get("11")!.body, REWRITE);
    const decided = readMarker(gh.comments.get("11")!.at(-1)!.body)!;
    assert.deepEqual([decided.data.to, decided.data.proposal], [Number(rewrite), "accepted"]);
    assert.match(String(decided.data.answer), /Labels: \+bug, −question\.$/);
    assert.deepEqual(db.get<WorkItem>(ref("11"))?.labels, ["bug"]);
  });

  test("Accept with the AI label on: the label is made in the repository and put on the Item, beside the rewrite's own label changes", async () => {
    aiLabel = "ai-generated";
    try {
      await proposing("15");
      const response = await post("/api/rewrite", { ref: key("15"), parkedAt: at, answers: [], action: "accept" }, url);
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(labelsOf("15").sort(), ["ai-generated", "bug"]);
      assert.equal(gh.labels.has("ai-generated"), true);
      assert.equal(gh.issues.get("15")!.body, REWRITE);
    } finally {
      aiLabel = undefined;
    }
  });

  test("Reject leaves the labels and the description unchanged", async () => {
    await proposing("12");
    gh.clear();
    const response = await post("/api/rewrite", { ref: key("12"), parkedAt: at, answers: [], action: "reject" }, url);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(labelWrites(), []);
    assert.deepEqual(labelsOf("12"), ["question"]);
    assert.equal(gh.issues.get("12")!.body, "Show the tides.");
  });

  test("labels a person changed after the rewrite stay as they set them: an add already there and a remove already gone are no-ops", async () => {
    await proposing("13");
    const issue = gh.issues.get("13")!;
    issue.labels = [{ name: "bug" }];
    gh.clear();
    const response = await post("/api/rewrite", { ref: key("13"), parkedAt: at, answers: [], action: "accept" }, url);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(labelWrites(), []);
    assert.deepEqual(labelsOf("13"), ["bug"]);
  });

  test("Edit lets a person change the labels with the description; scopesoup:* is never applied", async () => {
    await proposing("14");
    gh.clear();
    const response = await post("/api/rewrite", { ref: key("14"), parkedAt: at, answers: [], action: "edit", text: "Show the tides in metres.", labels: { add: ["bug", "scopesoup:assumption"], remove: [] } }, url);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(labelWrites(), [`POST ${R}/14/labels`]);
    assert.deepEqual(labelsOf("14"), ["question", "bug"]);
    assert.equal(gh.issues.get("14")!.body, "Show the tides in metres.");
  });
});

describe("scopesoup:needs-decision while a triage rewrite waits for an answer", () => {
  const gh = fakeIssues("harbour/tides", [21, 22, 23, 24, 25]);
  const ghHost = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: gh.fetch, allowWrites: true, conventions: true, records: gh.records.machine("laptop-a"), login: "scopesoup-bot" });
  let db: Store;
  let acts: ReturnType<typeof createHostActions>;
  let board: ScopeSoupServer;
  let url: string;
  const LABEL = "scopesoup:needs-decision";
  const labelled = (id: string): boolean => gh.issues.get(id)!.labels.some((label) => (typeof label === "string" ? label : label.name) === LABEL);

  before(async () => {
    db = openStore(":memory:");
    acts = createHostActions({ host: ghHost, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config, store: db });
    board = createServer({
      store: db, port: 0,
      questions: { host: "github", answer: acts.answerQuestion!, checkRewrite: acts.checkRewrite! },
      description: { host: "github", replace: acts.replaceDescription! },
      syncNow: async () => {
        for (const each of (await ghHost.work.listWork()).items) db.put(each, "sync", at);
      },
    });
    url = (await board.start()).url;
  });

  after(async () => {
    await board.stop();
    db.close();
  });

  /** Item `id` parked on round 1 of its triage with a changed description, posted as the cycle posts it: the rewrite, then its questions. */
  async function parkedJob(id: string, questions: (typeof QUESTION)[]): Promise<string[]> {
    db.put((await ghHost.work.getWork(ref(id)))!, "sync", at);
    const rewrite = await acts.postRewrite!(ref(id), { round: 1, text: REWRITE });
    const asked = questions.length > 0 ? await acts.askQuestions!(ref(id), questions.map((each) => ({ ...each, parked: "needs-decision", step: "triage", rewrite: rewrite!.id, keeps: keepingAnswers(each) }))) : null;
    saveJobs(db, { ...loadJobs(db), [key(id)]: jobFor(id, ({
      at: {
        kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at },
        ask: { is: "rewrite", rewrite: { original: "Show the tides.", text: REWRITE, questions, round: 1 }, posted: { id: rewrite!.id, questions: asked?.ids ?? [] } },
      },
      triage: { ready: true, size: "small", paths: [], decisions: questions, rewrite: REWRITE },
    })) });
    return asked?.ids ?? [];
  }

  for (const action of ["accept", "edit", "reject"] as const) {
    test(`a rewrite with no question puts the label on; ${action} takes it off`, async () => {
      const id = { accept: "21", edit: "22", reject: "23" }[action];
      await parkedJob(id, []);
      assert.ok(labelled(id), "the label is on once the rewrite is posted");
      // The board agrees with GitHub: the Item waits for an answer, also with no question.
      assert.equal((await ghHost.work.getWork(ref(id)))?.needsDecision, true);
      const response = await post("/api/rewrite", { ref: key(id), parkedAt: at, answers: [], action, ...(action === "edit" ? { text: "Show the tide table in metres, please." } : {}) }, url);
      assert.equal(response.status, 200, await response.clone().text());
      assert.ok(!labelled(id), "the label is off once the rewrite is settled");
      assert.equal((await ghHost.work.getWork(ref(id)))?.needsDecision, undefined);
    });
  }

  test("a rewrite with one question: the answer leaves the label on until Accept", async () => {
    const [question] = await parkedJob("24", [QUESTION]);
    assert.ok(labelled("24"));
    await acts.answerQuestion!(ref("24"), question!, { answer: "Metric", textHash: "x" });
    assert.ok(labelled("24"), "answered with the recommendation, the rewrite still waits");
    assert.equal((await ghHost.work.getWork(ref("24")))?.needsDecision, true);
    const response = await post("/api/rewrite", { ref: key("24"), parkedAt: at, answers: ["Metric"], action: "accept" }, url);
    assert.equal(response.status, 200, await response.clone().text());
    assert.ok(!labelled("24"));
  });

  test("a rewrite with one question: the answer leaves the label on until Reject", async () => {
    const [question] = await parkedJob("25", [QUESTION]);
    await acts.answerQuestion!(ref("25"), question!, { answer: "Metric", textHash: "x" });
    assert.ok(labelled("25"));
    const response = await post("/api/rewrite", { ref: key("25"), parkedAt: at, answers: ["Metric"], action: "reject" }, url);
    assert.equal(response.status, 200, await response.clone().text());
    assert.ok(!labelled("25"));
  });
});
