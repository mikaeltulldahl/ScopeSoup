// A question another Item's triage asked is that question, everywhere a person meets it (#515): no rewrite to accept where none was made.
// Played through the real server and tick, on the meta branch and on GitHub. (Jira: `src/orchestrator/tick.test.ts`.)

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ActivityView, StatusView } from "../core/views.ts";
import { askOf, loadJobs, parkedOf, parkSet, saveJobs } from "../orchestrator/jobs.ts";
import { SimWorld } from "./world.ts";

const asked = (question: string) => ({ question, options: [{ label: "yes", text: "go ahead" }, { label: "no", text: "leave it" }], recommendation: "yes" });
const QUESTIONS = ["Two decimals?", "Round half up?"];

/** Ticks and syncs until `done`, at most a few times. */
async function until(w: SimWorld, done: () => boolean): Promise<void> {
  for (let i = 0; i < 6 && !done(); i++) {
    await w.apply({ kind: "clock", ms: 5000 });
    await w.sync();
    await w.apply({ kind: "tick" });
  }
  await w.sync();
  assert.ok(done());
}

/** The first Item's triage asked `questions` about the second, which had no triage. */
async function world(on: "metaBranch" | "github", questions: string[]): Promise<{ w: SimWorld; a: string; b: string; key: string }> {
  const w = new SimWorld({ items: 2, level: 1, slots: 1, ...(on === "github" ? { on } : {}) });
  await w.init(2);
  const [one, two] = w.items().map((each) => each.ref.id) as [string, string];
  await until(w, () => (w.liveFor(one) ?? w.liveFor(two)) !== undefined);
  const [a, b] = w.liveFor(one) ? [one, two] : [two, one];
  w.runner.end(w.liveFor(a)!, "succeeded", { ready: true, size: "small", paths: ["src/a.ts"], questions: [], aboutOthers: [{ item: b, questions: questions.map(asked) }] });
  await until(w, () => askOf(w.jobs()[w.key(b)]) !== undefined);
  return { w, a, b, key: w.key(b) };
}

const get = async <T>(w: SimWorld, path: string): Promise<T> => (await w.request("GET", path)).json as T;

describe("a question from another Item's triage (#515)", { concurrency: 2 }, () => {
  for (const on of ["metaBranch", "github"] as const) for (const questions of [QUESTIONS.slice(0, 1), QUESTIONS]) {
    test(`${on}: ${questions.length} asked, shown and answered as questions, and the triage runs with the answers`, async () => {
      const { w, a, b, key } = await world(on, questions);
      const several = questions.length > 1;
      const words = several ? `Answer 2 of 2 questions from the triage of ${a}: Two decimals?` : `Answer the question from the triage of ${a}: Two decimals?`;
      const status = await get<StatusView>(w, "/api/status");
      assert.deepEqual(status.yourTurn.filter((each) => each.ref === key).map((each) => each.reason), [words]);
      const page = (await w.page(b))!;
      const ask = page.parked?.ask;
      assert.deepEqual(ask?.is === "question" ? [ask.decision.question] : ask?.is === "questions" ? ask.list.map((each) => each.question) : ask?.is, questions.map((each) => `${each} (asked by triage of ${a})`));

      // Nothing about a rewrite can be sent, and the answers are taken as answers.
      const refused = await w.request("POST", "/api/rewrite", { ref: key, parkedAt: page.parked!.at, answers: questions.map(() => "yes"), action: "accept" }, b);
      assert.equal(refused.status, 409);
      const got = await w.request("POST", "/api/answers", { ref: key, parkedAt: page.parked!.at, answers: questions.map((_, question) => ({ answer: "no", ...(several ? { question } : {}) })) }, b);
      assert.deepEqual([got.status, (got.json as { released: boolean }).released], [200, true], JSON.stringify(got.json));
      await until(w, () => w.liveFor(b) !== undefined);
      const { session, request } = w.runner.live.get(w.liveFor(b)!)!;
      assert.equal(session.role, "triage");
      assert.match(JSON.stringify(request.vars), /Two decimals\?.*no/);

      const activity = JSON.stringify((await get<ActivityView>(w, "/api/activity")).rows.filter((row) => JSON.stringify(row).includes(key)));
      assert.match(activity, on === "github" ? /Asked (a question|2 questions)/ : /Two decimals\?/);
      assert.doesNotMatch(activity, /rewrite/);
      assert.deepEqual((await w.readHost()).get(key)?.openQuestions ?? [], []);
    });
  }

  test("an Item parked in the old way, as a rewrite that changes nothing, is still answered", async () => {
    const { w, a, b, key } = await world("metaBranch", QUESTIONS.slice(0, 1));
    // As version 0.12.0 wrote it: the job asks a rewrite, and the log has one line for it.
    const jobs = loadJobs(w.store);
    const job = jobs[key]!;
    const body = (w.items().find((each) => each.ref.id === b)!.body ?? "").trim();
    const { decision } = askOf(job) as Extract<ReturnType<typeof askOf>, { is: "question" }>;
    assert.ok(job.at.kind === "parked");
    job.at = { ...job.at, ask: { is: "rewrite", rewrite: { original: body, text: body, questions: [decision], round: 1, askedBy: [`triage of ${a}`] } } };
    const set = parkSet(job);
    const at = parkedOf(job)!;
    job.parks = (job.parks ?? 0) + 1;
    await w.apply({ kind: "clock", ms: 5000 });
    await w.host.write!.appendLog!(w.ref(b), { kind: "answer", by: { who: "scopesoup", agent: true }, fields: { answer: "Asked anew.", toSet: set } });
    await w.host.write!.appendLog!(w.ref(b), { kind: "question", by: { who: "scopesoup", agent: true }, fields: { question: at.reason, parked: "needs-decision", set: parkSet(job), rewrite: 1, asks: [decision.question] } });
    saveJobs(w.store, jobs);
    await w.sync();
    const page = (await w.page(b))!;
    assert.equal(page.parked?.ask?.is, "rewrite");
    const got = await w.request("POST", "/api/rewrite", { ref: key, parkedAt: page.parked!.at, answers: ["yes"], action: "accept" }, b);
    assert.equal(got.status, 200, JSON.stringify(got.json));
    await until(w, () => w.liveFor(b) !== undefined);
    assert.equal(w.runner.live.get(w.liveFor(b)!)!.session.role, "triage");
  });
});
