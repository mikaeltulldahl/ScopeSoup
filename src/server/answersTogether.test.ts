// The board sends an Item's answers together: one POST /api/answers, one answer comment with `A1:` and `A2:` lines on
// GitHub (the real adapter on a fake GitHub), one transaction in the store, and the Item picked up once. All names are synthetic.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import { T0, work } from "../core/testing.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { writable } from "../hosts/jira/testHost.ts";
import { readMarker } from "../hosts/github/conventions.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { createHostActions } from "../orchestrator/hostActions.ts";
import type { Decision, Job } from "../orchestrator/jobs.ts";
import { loadJobs, saveJobs, parkedOf, atStep, answeredOf, rewriteOf, rewritePosted, settledOf } from "../orchestrator/jobs.ts";
import { loadAnswers } from "../store/answers.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";

const at = "2026-11-22T09:00:00Z";
const R = "/repos/harbour/tides/issues";
const fake = fakeIssues("harbour/tides", [1, 2, 3]);
const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
const ref = (id: string): Ref => ({ host: "github", kind: "work", id });
const key = (id: string): string => `github:work:${id}`;
const DECISIONS: Decision[] = [
  { question: "Round up or down?", options: [{ label: "down", description: "as the tables do" }, { label: "up", description: "safer" }], recommendation: "down" },
  { question: "Which unit?", options: [{ label: "metres", description: "SI" }, { label: "feet", description: "old charts" }], recommendation: "metres", multiSelect: true },
];

let store: Store;
let server: ScopeSoupServer;
let base: string;
let actions: ReturnType<typeof createHostActions>;

before(async () => {
  store = openStore(":memory:");
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  server = createServer({
    store, port: 0,
    questions: { host: "github", answer: actions.answerQuestion!, answerMany: actions.answerQuestions!, checkRewrite: actions.checkRewrite! },
    description: { host: "github", replace: actions.replaceDescription! },
  });
  base = (await server.start()).url;
});

after(async () => {
  await server.stop();
  store.close();
});

const jobFor = (item: Ref, over: Partial<Job>): Job => ({ item, workspace: `/srv/clone-${item.id}`, branch: `scopesoup/${item.id}`, failures: 0, fixRounds: 0, startedAt: at, at: atStep("triage"), ...over });

/** GitHub Item `id` parked on the two triage questions, posted as comments. */
async function parkedJob(id: string): Promise<string[]> {
  const asked = await actions.askQuestions!(ref(id), DECISIONS.map((each) => ({ ...each, parked: "needs-decision", step: "triage" })));
  saveJobs(store, {
    ...loadJobs(store),
    [key(id)]: jobFor(ref(id), ({
      at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Two questions.", at, questions: asked!.ids, askedAt: asked!.at }, ask: { is: "questions", list: DECISIONS } },
      triage: { ready: true, size: "small", paths: [], decisions: DECISIONS },
    })),
  });
  return asked!.ids;
}

const post = (path: string, body: Record<string, unknown>) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
const answerComments = (id: string) => fake.sent.filter((each) => each.call === `POST ${R}/${id}/comments`).map((each) => (each.body as { body: string }).body);
const released = (since: number) => store.eventsAfter(since, 100).filter((event) => event.kind === "orchestrator.job_released");

describe("answers sent together on GitHub", () => {
  test("two answers, one an Other text, go up as one comment with A1 and A2, and the Item is picked up once", async () => {
    const ids = await parkedJob("1");
    fake.clear();
    const since = store.lastSeq();
    const response = await post("/api/answers", { ref: key("1"), parkedAt: at, answers: [{ question: 0, answer: "down: as the tables do" }, { question: 1, answer: "metres; fathoms, for the old harbour charts" }] });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { recorded: true, released: true, open: 0 });
    const posted = answerComments("1");
    assert.equal(posted.length, 1);
    assert.match(posted[0]!, /^\*\*A1:\*\* down: as the tables do\n\n\*\*A2:\*\* metres; fathoms, for the old harbour charts\n\n<!-- scopesoup:answer /);
    const marker = readMarker(posted[0]!)!;
    assert.deepEqual((marker.data.answers as { to: number; n: number; answer: string }[]).map((each) => [each.to, each.n, each.answer]), [
      [Number(ids[0]), 1, "down: as the tables do"],
      [Number(ids[1]), 2, "metres; fathoms, for the old harbour charts"],
    ]);
    // Read back as the answer to each question; the Item no longer waits, and its triage starts once.
    const item = store.get<WorkItem>(ref("1"))!;
    assert.deepEqual(item.answers?.map((each) => [each.to, each.answer]), [[ids[0], "down: as the tables do"], [ids[1], "metres; fathoms, for the old harbour charts"]]);
    assert.equal(item.openQuestions, undefined);
    assert.equal(loadJobs(store)[key("1")], undefined);
    assert.equal(released(since).length, 1);
    assert.deepEqual(store.eventsAfter(since, 100).filter((event) => event.kind === "person.answered").length, 2);
  });

  test("a partial Send answers one question; the other stays open and is answered later on its own", async () => {
    const ids = await parkedJob("2");
    fake.clear();
    const first = await post("/api/answers", { ref: key("2"), parkedAt: at, answers: [{ question: 1, answer: "feet: old charts" }] });
    assert.deepEqual(await first.json(), { recorded: true, released: false, open: 1 });
    assert.equal(answerComments("2").length, 1);
    assert.deepEqual(store.get<WorkItem>(ref("2"))!.openQuestions?.map((each) => each.id), [ids[0]]);
    assert.equal(parkedOf(loadJobs(store)[key("2")])?.as, "needs-decision");
    // Two answers to one question in one Send, or one already answered, are refused, and nothing is posted.
    fake.clear();
    const twice = await post("/api/answers", { ref: key("2"), parkedAt: at, answers: [{ question: 0, answer: "down" }, { question: 0, answer: "up" }] });
    assert.equal(twice.status, 400);
    const again = await post("/api/answers", { ref: key("2"), parkedAt: at, answers: [{ question: 0, answer: "down" }, { question: 1, answer: "metres" }] });
    assert.equal(again.status, 409);
    assert.deepEqual(answerComments("2"), []);
    const last = await post("/api/answers", { ref: key("2"), parkedAt: at, answers: [{ question: 0, answer: "up" }] });
    assert.deepEqual(await last.json(), { recorded: true, released: true, open: 0 });
  });

  test("a rewrite settled with its questions answered is one comment: the answers and the decision on the rewrite", async () => {
    store.put((await host.work.getWork(ref("3")))!, "sync", at);
    const question = { question: "Metric or imperial?", options: [{ label: "Metric", description: "Metres." }, { label: "Imperial", description: "Feet." }], recommendation: "Metric" };
    const rewrite = await actions.postRewrite!(ref("3"), { round: 1, text: "Show the tides in metres." });
    const asked = await actions.askQuestions!(ref("3"), [{ ...question, parked: "needs-decision", step: "triage", rewrite: rewrite!.id }]);
    saveJobs(store, {
      ...loadJobs(store),
      [key("3")]: jobFor(ref("3"), ({
        at: {
          kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at },
          ask: { is: "rewrite", rewrite: { original: fake.issues.get("3")!.body ?? "", text: "Show the tides in metres.", questions: [question], round: 1 }, posted: { id: rewrite!.id, questions: asked!.ids } },
        },
        triage: { ready: true, size: "small", paths: [], decisions: [question], rewrite: "Show the tides in metres." },
      })),
    });
    fake.clear();
    const response = await post("/api/rewrite", { ref: key("3"), parkedAt: at, answers: ["Metric"], action: "reject" });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { recorded: true, settled: "rejected" });
    const posted = answerComments("3");
    assert.equal(posted.length, 1);
    const entries = readMarker(posted[0]!)!.data.answers as { to: number; answer: string; proposal?: string }[];
    assert.deepEqual(entries.map((each) => [each.to, each.proposal ?? null]), [[Number(asked!.ids[0]), null], [Number(rewrite!.id), "rejected"]]);
    assert.equal(settledOf(loadJobs(store)[key("3")])?.as, "rejected");
  });
});

describe("answers sent together in Scope Soup's store", () => {
  const DECIDE: Decision[] = [
    { question: "Paint or stain?", options: ["paint", "stain"], recommendation: "paint" },
    { question: "Which side first?", options: ["north", "south"], recommendation: "north" },
  ];
  const parkedHere = (id: number): string => {
    const item = work(id, { title: "Mend the fence" });
    store.put(item, "sync", T0);
    const k = refKey(item.ref);
    saveJobs(store, { ...loadJobs(store), [k]: jobFor(item.ref, ({ at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Two questions.", at: T0 }, ask: { is: "questions", list: DECIDE } }, triage: { ready: true, size: "small", paths: [], decisions: DECIDE } })) });
    return k;
  };

  test("both answers are recorded in one transaction and the Item is released once; an Other text is kept as written", async () => {
    const k = parkedHere(41);
    const since = store.lastSeq();
    const response = await post("/api/answers", { ref: k, parkedAt: T0, answers: [{ question: 0, answer: "stain" }, { question: 1, answer: "Whichever side is dry first" }] });
    assert.deepEqual([response.status, await response.json()], [200, { recorded: true, released: true, open: 0 }]);
    assert.deepEqual(loadAnswers(store).filter((each) => refKey(each.subject) === k).map((each) => each.answer), ["stain", "Whichever side is dry first"]);
    assert.equal(released(since).length, 1);
    assert.equal(loadJobs(store)[k], undefined);
  });

  test("a refused answer in a Send rolls back the others; a partial Send leaves the rest open", async () => {
    const k = parkedHere(42);
    assert.deepEqual(await (await post("/api/answers", { ref: k, parkedAt: T0, answers: [{ question: 0, answer: "paint" }] })).json(), { recorded: true, released: false, open: 1 });
    const refused = await post("/api/answers", { ref: k, parkedAt: T0, answers: [{ question: 1, answer: "north" }, { question: 0, answer: "stain" }] });
    assert.equal(refused.status, 409);
    assert.deepEqual(loadAnswers(store).filter((each) => refKey(each.subject) === k).map((each) => each.answer), ["paint"]);
    assert.deepEqual(answeredOf(loadJobs(store)[k])?.map((each) => each.index), [0]);
  });
});

describe("a parked rewrite's question answered by its index (#459)", () => {
  const QUESTIONS: Decision[] = [
    { question: "Metric or imperial?", options: [{ label: "Metric", description: "Metres." }, { label: "Imperial", description: "Feet." }], recommendation: "Metric" },
    { question: "Round up or down?", options: [{ label: "down", description: "as the tables do" }, { label: "up", description: "safer" }], recommendation: "down" },
  ];
  for (const on of ["github", "jira"] as const) {
    test(`${on}: question 1 with parkedAt goes to the rewrite's second question comment, as \`to\` does, and the rewrite stays parked`, async () => {
      const own = openStore(":memory:");
      const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
      if (!result.ok) assert.fail(result.errors.join("\n"));
      let subject: Ref;
      let onHost: ReturnType<typeof createHostActions>;
      let read: (item: Ref) => Promise<WorkItem | null>;
      if (on === "github") {
        const gh = fakeIssues("harbour/tides", [5]);
        const ghHost = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: gh.fetch, allowWrites: true, conventions: true, records: gh.records.machine("laptop-a"), login: "scopesoup-bot" });
        onHost = createHostActions({ host: ghHost, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store: own });
        subject = ref("5");
        read = (item) => ghHost.work.getWork(item);
      } else {
        const jira = writable("cloud");
        onHost = createHostActions({ host: jira.host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store: own });
        subject = (await jira.write.createWork!({ title: "Tide table in metres", body: "Show the tides.", lane: "todo" })).work;
        read = (item) => jira.host.work.getWork(item);
      }
      own.put((await read(subject))!, "sync", at);
      const rewrite = await onHost.postRewrite!(subject, { round: 1, text: "Show the tides in metres." });
      const asked = await onHost.askQuestions!(subject, QUESTIONS.map((each) => ({ ...each, parked: "needs-decision" as const, step: "triage" as const, rewrite: rewrite!.id })));
      own.put((await read(subject))!, "sync", at);
      saveJobs(own, {
        [refKey(subject)]: jobFor(subject, {
          at: {
            kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at },
            ask: { is: "rewrite", rewrite: { original: "Show the tides.", text: "Show the tides in metres.", questions: QUESTIONS, round: 1 }, posted: { id: rewrite!.id, questions: asked!.ids } },
          },
          triage: { ready: true, size: "small", paths: [], decisions: QUESTIONS, rewrite: "Show the tides in metres." },
        }),
      });
      const board = createServer({ store: own, port: 0, questions: { host: on, answer: onHost.answerQuestion!, answerMany: onHost.answerQuestions!, checkRewrite: onHost.checkRewrite! } });
      const url = (await board.start()).url;
      try {
        const response = await fetch(`${url}/api/answers`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: refKey(subject), parkedAt: at, answers: [{ question: 1, answer: "up: safer" }] }) });
        assert.equal(response.status, 200, await response.clone().text());
        assert.deepEqual(await response.json(), { recorded: true, released: false });
        own.put((await read(subject))!, "sync", at);
        const item = own.get<WorkItem>(subject)!;
        assert.deepEqual(item.answers?.map((each) => [each.to, each.answer]), [[asked!.ids[1], "up: safer"]]);
        assert.deepEqual(item.openQuestions?.map((each) => each.id), [asked!.ids[0]]);
        // The rewrite waits as it did: its questions are followed by the tick, as replies on the host are.
        assert.equal(rewritePosted(loadJobs(own)[refKey(subject)])?.id, rewrite!.id);
        // A question the rewrite does not have is refused, as before.
        const past = await fetch(`${url}/api/answers`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: refKey(subject), parkedAt: at, answers: [{ question: 2, answer: "down" }] }) });
        assert.equal(past.status, 409);
      } finally {
        await board.stop();
        own.close();
      }
    });
  }
});

describe("GitHub: what one answer path checks as the meta branch does (#444)", () => {
  const QUESTION: Decision = { question: "Metric or imperial?", options: [{ label: "Metric", description: "Metres." }, { label: "Imperial", description: "Feet." }], recommendation: "Metric" };
  const board = async (ids: number[]) => {
    const own = openStore(":memory:");
    const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
    if (!result.ok) assert.fail(result.errors.join("\n"));
    const gh = fakeIssues("harbour/tides", ids);
    const ghHost = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: gh.fetch, allowWrites: true, conventions: true, records: gh.records.machine("laptop-a"), login: "scopesoup-bot" });
    const onHost = createHostActions({ host: ghHost, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store: own });
    const server = createServer({ store: own, port: 0, questions: { host: "github", answer: onHost.answerQuestion!, answerMany: onHost.answerQuestions!, checkRewrite: onHost.checkRewrite! } });
    const url = (await server.start()).url;
    const send = (path: string, body: Record<string, unknown>) => fetch(`${url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
    const read = async (id: string) => own.put((await ghHost.work.getWork(ref(id)))!, "sync", at);
    return { own, gh, onHost, send, read, stop: async () => { await server.stop(); own.close(); } };
  };
  const codeOf = async (response: Response) => [response.status, ((await response.json()) as { error?: { code: string } }).error?.code];

  test("a rewrite decided on GitHub asks nothing: an answer that names no question is refused, and nothing is posted", async () => {
    const b = await board([7]);
    try {
      await b.read("7");
      const rewrite = await b.onHost.postRewrite!(ref("7"), { round: 1, text: "Show the tides in metres." });
      const asked = await b.onHost.askQuestions!(ref("7"), [{ ...QUESTION, parked: "needs-decision", step: "triage", rewrite: rewrite!.id }]);
      saveJobs(b.own, {
        [key("7")]: jobFor(ref("7"), {
          at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: "", text: "Show the tides in metres.", questions: [QUESTION], round: 1 }, posted: { id: rewrite!.id, questions: asked!.ids } } },
          triage: { ready: true, size: "small", paths: [], decisions: [QUESTION], rewrite: "Show the tides in metres." },
        }),
      });
      // Decided on another board: the question and the rewrite have their answers on GitHub.
      await b.onHost.answerQuestions!(ref("7"), [{ to: asked!.ids[0]!, answer: { answer: "Metric" } }, { to: rewrite!.id, answer: { answer: "Rejected the triage's rewrite.", proposal: "rejected" } }]);
      await b.read("7");
      b.gh.clear();
      assert.deepEqual(await codeOf(await b.send("/api/answer", { ref: key("7"), answer: "Go on with it." })), [409, "ALREADY_ANSWERED"]);
      assert.deepEqual(b.gh.sent.filter((each) => each.call.startsWith("POST ")), []);
    } finally {
      await b.stop();
    }
  });

  test("a stale page's answer to a question answered already is refused as answered, as on the meta branch", async () => {
    const b = await board([8]);
    try {
      await b.read("8");
      const asked = await b.onHost.askQuestions!(ref("8"), DECISIONS.map((each) => ({ ...each, parked: "needs-decision" as const, step: "triage" as const })));
      saveJobs(b.own, {
        [key("8")]: jobFor(ref("8"), {
          at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Two questions.", at, questions: asked!.ids, askedAt: asked!.at }, ask: { is: "questions", list: DECISIONS } },
          triage: { ready: true, size: "small", paths: [], decisions: DECISIONS },
        }),
      });
      assert.equal((await b.send("/api/answers", { ref: key("8"), parkedAt: at, answers: [{ question: 0, answer: "down" }] })).status, 200);
      assert.deepEqual(await codeOf(await b.send("/api/answers", { ref: key("8"), parkedAt: "2026-11-22T08:00:00Z", answers: [{ question: 0, answer: "up" }] })), [409, "ALREADY_ANSWERED"]);
      assert.deepEqual(await codeOf(await b.send("/api/answers", { ref: key("8"), parkedAt: "2026-11-22T08:00:00Z", answers: [{ question: 1, answer: "metres" }] })), [409, "PARKED_CHANGED"]);
    } finally {
      await b.stop();
    }
  });
});
