// The orchestrator's progress and the answers kept in the items' logs (meta branch), and read
// back after the local store is deleted. A real temporary repository holds the meta branch; the
// runner is a fake, so no agent is started. All names and texts are synthetic.

import { KEYS } from "../store/keys.ts";
import { setRolesForTest } from "../store/control.ts";
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { itemTextHash } from "../core/answerReuse.ts";
import { askOfParked } from "../core/testing.ts";
import { fixedConfig } from "../config/loader.ts";
import type { ProjectConfig } from "../config/types.ts";
import { validateConfig } from "../config/validate.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { MetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { TestClone, TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { LogRecord, Ref, Session, SessionStatus, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { createServer } from "../server/server.ts";
import { loadSnapshot } from "../server/snapshot.ts";
import { addAnswer, knownAnswers } from "../store/answers.ts";
import { openStore } from "../store/store.ts";
import type { Store } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createHostActions } from "./hostActions.ts";
import { askOf, jobQuestions, loadJobs, owesHandOver, parkedOf, stepAt } from "./jobs.ts";
import type { Job } from "./jobs.ts";
import { restructuringOf } from "./restructure.ts";
import type { AgentRunner, SessionRequest } from "./ports.ts";
import { jobFromLog, restartedSince, rewriteRounds } from "./recover.ts";
import { sessionResultKey } from "./runner.ts";
import { TOO_LARGE } from "./scope.ts";
import { tick } from "./tick.ts";

/** The one question a parked job asks, if it asks one. */
const askedDecision = (job: Job | null | undefined) => { const ask = askOf(job); return ask?.is === "question" ? ask.decision : undefined; };

const repos: TestRepo[] = [];
const clones: TestClone[] = [];
const hosts: MetaBranchHost[] = [];
after(async () => {
  for (const host of hosts) await host.stop();
  for (const repo of [...clones, ...repos]) repo.cleanup();
});

const CONFIG: ProjectConfig = (() => {
  const result = validateConfig({
    project: "synthetic", machineName: "laptop-a", repoPath: "/srv/clone", level: 3,
    rules: { riskClasses: { on: true, reason: "test", effects: [{ name: "changes the database schema", paths: ["**/migrations/**"] }] } },
  }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
})();

const META = "refs/scopesoup/meta";
const SHA1 = "1111111111111111111111111111111111111111";
const TRIAGE_OK = { ready: true, size: "small", paths: ["src/a.ts"], risk: "low", riskReason: "plain code" };
const IMPLEMENT_OK = { done: true, summary: "Added the parser.", risk: "low", riskReason: "plain code" };
const REVIEW_OK = { verdict: "approve", findings: [], risk: "low", riskReason: "plain code" };

/**
 * One clock per project, read by its host's writes and by every laptop's ticks, as on one machine: each read is a millisecond later. A
 * line a tick owes carries the tick's time, so the two must agree for the log's order (#337 step 3).
 */
const clocks = new Map<MetaBranchHost, { ms: number }>();

/** A meta branch with one item, written by a meta branch host with writes on. */
async function project(): Promise<{ host: MetaBranchHost; item: Ref }> {
  const repo = createTestRepo();
  repos.push(repo);
  repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  const clock = { ms: Date.parse("2026-11-18T09:00:00Z") };
  const host = createMetaBranchHost({
    repoDir: repo.dir, allowWrites: true, remote: null, person: { name: "Test Person", email: "test.person@example.invalid" }, machine: "laptop-a", idPrefix: "A",
    now: () => new Date(clock.ms++).toISOString(),
  });
  hosts.push(host);
  clocks.set(host, clock);
  const made = await host.write!.createWork!({ title: "Write the parser", lane: "todo" });
  return { host, item: made.work };
}

interface Laptop {
  store: Store;
  requests: SessionRequest[];
  /** Syncs the meta branch into the store, then ticks. */
  run(): Promise<void>;
  /** Ends the running session of the item, ticks, waits past the continuation delay and ticks again. */
  end(status: SessionStatus, output: unknown): Promise<void>;
  sync(): Promise<void>;
}

/** Scope Soup started on a new local store, as after deleting data/. */
function start(host: MetaBranchHost): Laptop {
  const store = openStore(":memory:");
  // As after a person pressed Start agents and Start merge queue.
  setRolesForTest(store, "started");
  store.setValue(KEYS.mergeQueue, "started");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
  const clock = clocks.get(host)!;
  clock.ms = Math.max(clock.ms, Date.parse("2026-11-18T10:00:00Z"));
  const now = (): string => new Date(clock.ms++).toISOString();
  const requests: SessionRequest[] = [];
  let running: Session | null = null;
  let count = 0;
  const runner: AgentRunner = {
    async start(request) {
      running = { ref: { host: "scopesoup", kind: "session", id: `s${++count}` }, role: request.role, subject: request.subject, status: "running", attempt: request.attempt, startedAt: now(), model: `model-of-${request.role}`, ...(request.role === "review" ? { headAtStart: SHA1 } : {}) };
      requests.push(request);
      store.put(running, "orchestrator", now());
      return running;
    },
    async reconcile() {},
    stopAll: () => 0,
    running: () => (running ? 1 : 0),
    takeWorkspace: async () => null,
    async releaseWorkspace() {},
    async deleteBranch() {},
    changedPaths: async () => ["src/parser.ts"],
    head: async () => SHA1,
    // The remote's main does not contain the branch: nothing here is merged by a session.
    fetchMain: async () => ({ repo: "/srv/clone", main: "0".repeat(40) }),
    contains: async () => false,
  };
  const actions = createHostActions({ host, git: async () => ({ code: 1, stdout: "", stderr: "not used" }), config: () => CONFIG, store });
  const deps = { store, runner, config: fixedConfig(CONFIG), actions, now };
  const laptop: Laptop = {
    store, requests,
    sync: () => sync.refreshNow(),
    async run() {
      await sync.refreshNow();
      await tick(deps);
    },
    async end(status, output) {
      const session = running;
      if (!session) assert.fail("no session is running");
      running = null;
      clock.ms += 60_000;
      store.setValue(sessionResultKey(session.ref.id), JSON.stringify({ output }));
      store.put({ ...session, status, finishedAt: now(), endReason: status }, "orchestrator", now());
      await laptop.run();
      clock.ms += 1000;
      await laptop.run();
    },
  };
  return laptop;
}

const kinds = (store: Store, item: Ref): string[] => (store.get<WorkItem>({ ...item })?.log ?? []).map((line) => line.kind);

describe("recover", { concurrency: 4 }, () => {
test("an item run to reviewed is found where it was after the local store is deleted, without a new session", async () => {
  const { host, item } = await project();
  const key = refKey(item);
  const first = start(host);
  await first.run();
  assert.equal(first.requests.length, 1);
  await first.end("succeeded", TRIAGE_OK);
  await first.end("succeeded", IMPLEMENT_OK);
  await first.end("succeeded", REVIEW_OK);
  // Approved below level 4: the implementor is resumed to merge it; here it opens a pull request instead.
  await first.end("succeeded", { ...IMPLEMENT_OK, mergedAs: "https://git.example.invalid/team/project/pull/1" });
  assert.deepEqual(first.requests.map((request) => request.role), ["triage", "implement", "review", "implement"]);
  assert.equal(parkedOf(loadJobs(first.store)[key])?.as, "handed-over");
  await first.sync();
  assert.deepEqual(kinds(first.store, item), ["session", "revision", "session", "review", "session", "question", "session"]);
  const log = first.store.get<WorkItem>(item)?.log ?? [];
  const sessions = log.filter((line) => line.kind === "session").map((line) => [line.fields.role, line.fields.outcome, line.fields.next ?? null]);
  assert.deepEqual(sessions, [["triage", "succeeded", "implement"], ["implement", "succeeded", "review"], ["review", "succeeded", "implement"], ["implement", "succeeded", null]]);
  assert.deepEqual(log.find((line) => line.kind === "review")?.fields.verdict, "pass");

  const second = start(host);
  await second.run();
  assert.equal(second.requests.length, 0, "no new session");
  const job = loadJobs(second.store)[key];
  assert.equal(parkedOf(job)?.as, "handed-over");
  assert.equal(job?.branch, "scopesoup/A-1");
  assert.ok(second.store.eventsAfter(0, 1000).some((event) => event.kind === "orchestrator.recovered" && event.subject === key));
  await second.run();
  assert.equal(second.requests.length, 0);
});

test("the reviewer's word on a person's review criterion goes into the log with the review, so a deleted store reads it back (#462)", async () => {
  const { host, item } = await project();
  const first = start(host);
  await first.run();
  await first.end("succeeded", TRIAGE_OK);
  await first.end("succeeded", IMPLEMENT_OK);
  await first.end("succeeded", { ...REVIEW_OK, person: "It changes production code." });
  await first.sync();
  const log = first.store.get<WorkItem>(item)?.log ?? [];
  assert.equal(log.find((line) => line.kind === "review")?.fields.person, "It changes production code.");
  assert.equal(jobFromLog(first.store.get<WorkItem>(item)!)?.review?.person, "It changes production code.");
  // Below level 4 nobody asked the reviewer the criterion: none is logged as asked.
  assert.equal(log.find((line) => line.kind === "review")?.fields.criterion, undefined);
  const asked = [...log.filter((line) => line.kind !== "review"), { ...log.find((line) => line.kind === "review")!, fields: { ...log.find((line) => line.kind === "review")!.fields, criterion: "production code" } }];
  assert.equal(jobFromLog({ ...first.store.get<WorkItem>(item)!, log: asked })?.personAsked, "production code");
});

test("a pending question and its later answer both survive the deleted local store", async () => {
  const { host, item } = await project();
  const key = refKey(item);
  const first = start(host);
  await first.run();
  await first.end("succeeded", { ...TRIAGE_OK, questions: [{ question: "Letters or digits in ids?", options: ["letters", "digits"], recommendation: "letters" }] });
  assert.equal(parkedOf(loadJobs(first.store)[key])?.as, "needs-decision");

  // Deleted: the item still waits, with its question, and nothing is started.
  const second = start(host);
  await second.run();
  assert.equal(second.requests.length, 0);
  const parked = loadSnapshot(second.store, new Date().toISOString()).parked?.find((each) => refKey(each.subject) === key);
  assert.equal(parked?.as, "needs-decision");
  assert.deepEqual(askOfParked(parked, "question").decision, { question: "Letters or digits in ids?", options: ["letters", "digits"], recommendation: "letters" });
  const asked = second.store.get<WorkItem>(item)?.openQuestions?.[0];
  assert.equal(asked?.question, "Letters or digits in ids?");

  // A person answers on the board: the answer goes into the log, naming the question.
  const server = createServer({ store: second.store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => second.sync() });
  const base = (await server.start()).url;
  try {
    const response = await fetch(`${base}/api/answer`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key, answer: "letters" }) });
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.released, true);
    assert.equal(body.logged, true);
  } finally {
    await server.stop();
  }
  const answerLine = second.store.get<WorkItem>(item)?.log?.find((line) => line.kind === "answer");
  assert.equal(Date.parse(String(answerLine?.fields.to)), Date.parse(asked?.at ?? ""));
  assert.deepEqual(answerLine?.fields.toBy, asked?.by);
  assert.equal(second.store.get<WorkItem>(item)?.openQuestions, undefined);

  // Deleted again: the answer is back, and the item starts over with it in the prompt.
  const third = start(host);
  await third.run();
  const answers = knownAnswers(third.store);
  assert.deepEqual(answers.map((answer) => [answer.answer, answer.question]), [["letters", "Letters or digits in ids?"]]);
  assert.equal(third.requests.length, 1);
  assert.equal(third.requests[0]?.role, "triage");
  // In the earlier rounds, after the triage that asked it (#176).
  assert.match(third.requests[0]?.vars.history ?? "", /Triage 1: [^\n]*\nA person answered "Letters or digits in ids\?": letters\n/);
});

/** The Item's text changed on two machines: `text` is put aside beside `item.md`, as a merge does. Returns the version's id. */
function putAside(host: MetaBranchHost, id: string, text: string): string {
  const repo = repos[hosts.indexOf(host)]!;
  const blob = repo.git(["hash-object", "-w", "--stdin"], text);
  const files: Record<string, { mode: string; sha: string }> = {};
  for (const line of repo.git(["ls-tree", "-r", META]).split("\n")) {
    const [meta, path] = line.split("\t") as [string, string];
    const [mode, , sha] = meta.split(" ") as [string, string, string];
    files[path] = { mode, sha };
  }
  repo.commit(META, { ...files, [`items/${id}/item.conflict-${blob.slice(0, 12)}.md`]: { mode: "100644", sha: blob } }, "2026-11-18T10:00:00Z");
  return blob;
}

/** A person settles the conflict on the board of `laptop` with the version `text`. */
async function settle(laptop: Laptop, host: MetaBranchHost, item: Ref, text: string, supersedes: string): Promise<void> {
  const server = createServer({ store: laptop.store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => laptop.sync() });
  const base = (await server.start()).url;
  try {
    const response = await fetch(`${base}/api/item/resolve`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: refKey(item), text, supersedes: [supersedes] }) });
    assert.equal(response.status, 200, await response.text());
  } finally {
    await server.stop();
  }
}

const settlings = (laptop: Laptop, item: Ref) => (laptop.store.get<WorkItem>(item)?.log ?? []).filter((line) => String(line.fields.changed).startsWith("the text, settling")).map((line) => line.fields.state);

test("a conflict settled with the open version of an Item closed meanwhile: its questions reach a person, and no session runs until the answer (#677)", async () => {
  const { host, item } = await project();
  const open = repos[hosts.indexOf(host)]!.git(["cat-file", "-p", `${META}:items/${item.id}/item.md`]);
  const laptop = start(host);
  await laptop.sync();
  await host.write!.editWork!(item, { state: "abandoned" });
  await host.write!.appendLog!(item, { kind: "edited", by: { who: "Kim", agent: false }, fields: { changed: ["state"], state: "abandoned" } });
  const aside = putAside(host, item.id, open);
  await laptop.sync();
  await settle(laptop, host, item, open, aside);
  await laptop.run();
  assert.deepEqual(settlings(laptop, item), ["todo"]);
  assert.deepEqual(laptop.requests.map((each) => each.role), ["triage"]);
  await laptop.end("succeeded", { ...TRIAGE_OK, questions: [{ question: "Letters or digits in ids?", options: ["letters", "digits"], recommendation: "letters" }] });
  assert.deepEqual(laptop.store.get<WorkItem>(item)?.openQuestions?.map((each) => each.question), ["Letters or digits in ids?"]);
  assert.equal(parkedOf(loadJobs(laptop.store)[refKey(item)])?.as, "needs-decision");
  for (let round = 0; round < 3; round++) await laptop.run();
  assert.equal(laptop.requests.length, 1, "nothing runs while it waits for the answer");
});

test("a conflict settled says the state only when the log has another: closed by the chosen version, or nothing (#677)", async () => {
  const { host, item } = await project();
  const laptop = start(host);
  const file = () => repos[hosts.indexOf(host)]!.git(["cat-file", "-p", `${META}:items/${item.id}/item.md`]);
  await laptop.sync();
  const text = file();
  await settle(laptop, host, item, text, putAside(host, item.id, text.replace("Write the parser", "Write a parser")));
  const closed = text.replace("state: todo", "state: abandoned");
  await settle(laptop, host, item, closed, putAside(host, item.id, closed));
  await laptop.sync();
  assert.deepEqual(settlings(laptop, item), [undefined, "abandoned"]);
  assert.equal(laptop.store.get<WorkItem>(item)?.state, "abandoned");
});

test("a settling that meets another machine's choice says no state: the Item keeps the other's until a person settles again (#677)", async () => {
  for (const [first, second] of [["abandoned", "todo"], ["todo", "abandoned"]] as const) {
    const origin = createTestRepo();
    repos.push(origin);
    origin.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
    origin.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
    const on = (machine: string, idPrefix: string): MetaBranchHost => {
      const clone = cloneTestRepo(origin);
      clones.push(clone);
      const clock = { ms: Date.parse("2026-11-18T09:00:00Z") };
      const host = createMetaBranchHost({ repoDir: clone.dir, allowWrites: true, remote: "origin", person: { name: "Test Person", email: "test.person@example.invalid" }, machine, idPrefix, now: () => new Date(clock.ms++).toISOString() });
      hosts.push(host);
      clocks.set(host, clock);
      return host;
    };
    const [a, b] = [on("laptop-a", "A"), on("laptop-b", "B")];
    const item = (await a.write!.createWork!({ title: "Write the parser", lane: "todo" })).work;
    await b.writer!.share();
    await a.write!.editWork!(item, { title: "Title from a" });
    await b.write!.editWork!(item, { title: "Title from b" });
    await a.writer!.share();
    const [onA, onB] = [start(a), start(b)];
    await onA.sync();
    await onB.sync();
    // Both saw the one conflict; laptop-b settles it before it read what laptop-a chose.
    const [seenA, seenB] = [await a.writer!.versions(item.id), await b.writer!.versions(item.id)];
    const text = (title: string, state: string) => seenA.itemMd!.replace(/title: .*/, `title: ${title}`).replace("state: todo", `state: ${state}`);
    await settle(onA, a, item, text("Chosen on a", first), seenA.aside[0]!.blob);
    await settle(onB, b, item, text("Chosen on b", second), seenB.aside[0]!.blob);
    await onB.sync();
    assert.equal((await b.writer!.versions(item.id)).aside.length, 1, "the two choices conflict");
    assert.equal(onB.store.get<WorkItem>(item)?.state, first);
    assert.deepEqual(settlings(onB, item), [first === "todo" ? undefined : first, undefined]);
  }
});

test("an answer given after the store was lost and before the read-back does not keep the log's answers out (#238)", async () => {
  const { host, item } = await project();
  const first = start(host);
  await first.run();
  await first.end("succeeded", { ...TRIAGE_OK, questions: [{ question: "Letters or digits in ids?", options: ["letters", "digits"], recommendation: "letters" }] });
  const asked = first.store.get<WorkItem>(item)?.openQuestions?.[0];
  await host.write!.appendLog!(item, { kind: "answer", by: { who: "Ada", agent: false }, fields: { answer: "letters", to: asked!.at } });

  // Deleted: a person answers on this laptop before its first tick read the log back.
  const second = start(host);
  await second.sync();
  addAnswer(second.store, { subject: item, answer: "Keep it short.", by: "Ada", at: "2026-11-18T11:00:00.000Z" });
  await second.run();
  assert.deepEqual(knownAnswers(second.store).map((answer) => answer.answer), ["letters", "Keep it short."]);

  // The same answer in the store and the log, timed by the server and by the host: one answer, not two.
  const third = start(host);
  await third.sync();
  addAnswer(third.store, { subject: item, answer: "letters", question: "Letters or digits in ids?", by: "Ada", at: "2026-11-18T08:59:59.123Z" });
  await third.run();
  assert.deepEqual(knownAnswers(third.store).map((answer) => answer.answer), ["letters"]);
});

test("an answer a person gave on one machine's board is an answer on every machine once it synced (#242)", async () => {
  const { host, item } = await project();
  const first = start(host);
  await first.run();
  await first.end("succeeded", { ...TRIAGE_OK, questions: [{ question: "Letters or digits in ids?", options: ["letters", "digits"], recommendation: "letters" }] });

  // Another machine on the same meta branch, with its own store: the person answers on its board.
  const second = start(host);
  await second.run();
  const server = createServer({ store: second.store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => second.sync() });
  const base = (await server.start()).url;
  try {
    const response = await fetch(`${base}/api/answer`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: refKey(item), answer: "digits" }) });
    assert.equal(response.status, 200, await response.text());
  } finally {
    await server.stop();
  }

  // The first machine kept its store: its next sync reads the answer from the log, as the one machine that took it has it.
  await first.sync();
  const answers = (laptop: Laptop) => knownAnswers(laptop.store).map((answer) => [answer.answer, answer.question]);
  assert.deepEqual(answers(first), [["digits", "Letters or digits in ids?"]]);
  assert.deepEqual(answers(second), answers(first));
});

test("three open triage questions all wait again after a deleted store; the first answer does not release the item, the third does", async () => {
  const { host, item } = await project();
  const key = refKey(item);
  const first = start(host);
  await first.run();
  const decisions = [
    { question: "Letters or digits in ids?", options: ["letters", "digits"], recommendation: "letters" },
    { question: "Keep the old parser?", options: ["keep", "drop"], recommendation: "drop" },
    { question: "Log parse errors?", options: ["yes", "no"], recommendation: "yes" },
  ];
  await first.end("succeeded", { ...TRIAGE_OK, questions: decisions });
  assert.equal(parkedOf(loadJobs(first.store)[key])?.as, "needs-decision");
  await first.sync();
  assert.equal(first.store.get<WorkItem>(item)?.openQuestions?.length, 3);

  // Deleted: all three questions wait again, in the order triage gave them.
  const second = start(host);
  await second.run();
  assert.equal(second.requests.length, 0);
  const job = loadJobs(second.store)[key];
  assert.equal(parkedOf(job)?.as, "needs-decision");
  assert.deepEqual(jobQuestions(job!).map((each) => each.question), decisions.map((each) => each.question));
  const parked = loadSnapshot(second.store, new Date().toISOString()).parked?.find((each) => refKey(each.subject) === key);
  assert.deepEqual(askOfParked(parked, "questions").list.map((each) => each.question), decisions.map((each) => each.question));
  assert.equal(parked?.at, parkedOf(job)?.at);

  // A person answers on the board, as the page does: by index, naming the parked state it read.
  const server = createServer({ store: second.store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => second.sync() });
  const base = (await server.start()).url;
  const answer = async (question: number, text: string): Promise<Record<string, unknown>> => {
    const response = await fetch(`${base}/api/answer`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key, answer: text, question, parkedAt: parked?.at }) });
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  try {
    assert.equal((await answer(0, "letters")).released, false);
    assert.equal(parkedOf(loadJobs(second.store)[key])?.as, "needs-decision");
    assert.equal((await answer(1, "drop")).released, false);
    assert.equal((await answer(2, "yes")).released, true);
  } finally {
    await server.stop();
  }
  assert.equal(loadJobs(second.store)[key], undefined);
  await second.sync();
  assert.equal(second.store.get<WorkItem>(item)?.openQuestions, undefined);
});

const line = (kind: string, fields: Record<string, unknown>, at = "2026-11-18T09:00:00.000Z"): LogRecord => ({ at, by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind, fields });
const workItem = (log: LogRecord[]): WorkItem => ({ ref: { host: "metaBranch", kind: "work", id: "A-9" }, title: "Synthetic", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: "2026-11-18T09:00:00Z", log });

test("a log read back: mid-session starts that step again, a new item and a person's lines give no job", () => {
  const mid = jobFromLog(workItem([
    line("session", { role: "implement", outcome: "succeeded", summary: "Added it.", next: "review" }),
    line("revision", { sha: SHA1, branch: "scopesoup/A-9" }),
  ]));
  assert.equal(stepAt(mid!), "review");
  assert.equal(mid?.implement?.summary, "Added it.");
  assert.equal(mid?.head, SHA1);
  assert.equal(parkedOf(mid), undefined);
  assert.equal(jobFromLog(workItem([])), null);
  assert.equal(jobFromLog(workItem([{ ...line("session", { role: "triage", next: "implement" }), by: { who: "robin", agent: false } }])), null);
  assert.equal(jobFromLog({ ...workItem([line("session", { role: "triage", next: "implement" })]), state: "done" }), null);
});

test("a log read back: an approving review's findings keep their severity, so its `should` findings leave it approved (#482)", () => {
  const reviewed = (lines: LogRecord[]) => jobFromLog(workItem([
    line("session", { role: "implement", outcome: "succeeded", summary: "Added it.", next: "review" }), line("revision", { sha: SHA1, branch: "scopesoup/A-9" }), ...lines,
  ]))!;
  const one = reviewed([line("review", { sha: SHA1, verdict: "pass", findings: ["[should] src/a.ts: rename it", "older line, no mark"] })]);
  assert.deepEqual(one.review?.findings.map((each) => each.severity), ["should", "must"]);
  const roles = reviewed([
    line("reviewer", { sha: SHA1, reviewer: "style", focus: "k1", verdict: "pass", findings: ["[should] rename it"] }),
    line("review", { sha: SHA1, verdict: "pass", findings: ["[should] (style) rename it"] }),
  ]);
  assert.deepEqual(roles.review?.findings.map((each) => [each.severity, each.text]), [["should", "(style) [should] rename it"]]);
});

test("two questions of one park with another line of the same second between them both wait again (#390)", () => {
  const set = "6@2026-11-18T09:00:00.000Z";
  const asked = ["Feet or metres?", "Knots or km/h?"].map((question, n) => line("question", { question, options: [{ label: "a", description: "" }], recommendation: "a", parked: "needs-decision", set }, `2026-11-18T09:00:00.00${n}Z`));
  const released = line("released", { reason: "It waits for a person's answers." });
  const openQuestions = asked.map(({ at, by, fields }) => ({ at, by, set, question: String(fields.question), options: [{ label: "a", description: "" }], recommendation: "a" }));
  const job = jobFromLog({ ...workItem([asked[0]!, released, asked[1]!]), openQuestions });
  assert.deepEqual(jobQuestions(job!).map((each) => each.question), ["Feet or metres?", "Knots or km/h?"]);
});

test("a rebuilt wait is for the question that stands, not for a later one of a machine that had lost the Item (#628)", () => {
  const asked = line("question", { question: "How big?", parked: "escalated", step: "implement", set: "1@a" }, "2026-11-18T10:00:00.000Z");
  const late = { ...line("question", { question: "Metres or feet?", parked: "escalated", step: "implement", set: "1@b" }, "2026-11-18T10:30:00.000Z"), by: { who: "scopesoup", machine: "laptop-b", agent: true } };
  const open = [asked, late].map(({ at, by, fields }) => ({ at, by, set: String(fields.set), question: String(fields.question), options: [], ...(by.machine === "laptop-b" ? { late: true as const } : {}) }));
  const job = jobFromLog({ ...workItem([asked, late]), openQuestions: open });
  assert.equal(parkedOf(job)?.reason, "How big?");
  const alone = jobFromLog({ ...workItem([late]), openQuestions: open.slice(1) });
  assert.equal(parkedOf(alone)?.reason, "Metres or feet?", "the machine that took the Item asks nothing, and may be gone");
});

test("a log whose last review sent the change back to the implementor is read back with the findings for it", () => {
  const back = jobFromLog(workItem([
    line("session", { role: "implement", outcome: "succeeded", summary: "Added it.", next: "review" }),
    line("revision", { sha: SHA1, branch: "scopesoup/A-9" }),
    line("review", { sha: SHA1, verdict: "fail", findings: ["[must] src/a.ts: Off by one."] }),
    line("session", { role: "review", outcome: "succeeded", summary: "changes, 1 finding(s)", next: "implement" }),
  ]));
  assert.equal(stepAt(back!), "implement");
  assert.equal(back?.resumeWith, "The reviewer asked for these changes:\n- [must] src/a.ts: Off by one.\nFix them and commit.");
});

test("an answered question of the implement step, or a smaller size for a split, is read back at implement, as the machine that asked goes on (#437)", () => {
  const set = "1@2026-11-18T10:05:00.000Z";
  const b = { who: "scopesoup", machine: "laptop-b", agent: true };
  const person = { who: "robin", agent: false };
  const asked = line("question", { question: "The implement step failed 3 times.", parked: "escalated", set, step: "implement" });
  const failed = line("session", { role: "implement", outcome: "failed", summary: "It crashed." });
  const answer = { ...line("answer", { answer: "Go on.", toSet: set }), by: person };
  const before = [line("session", { role: "triage", outcome: "succeeded", summary: "Ready.", ready: true, size: "small", next: "implement" })];
  const stepOf = (log: LogRecord[]): string | undefined => { const job = jobFromLog(workItem(log)); return job ? stepAt(job) : undefined; };
  assert.equal(stepOf([...before, asked, failed, answer]), "implement");
  // Work went on since, a person closed and reopened it, or Scope Soup itself ended the question: not that answer's step.
  assert.equal(stepOf([...before, asked, failed, answer, { ...line("session", { role: "implement", outcome: "succeeded", summary: "Done." }), by: b }]), undefined);
  assert.equal(stepOf([...before, asked, failed, { ...line("edited", { state: "abandoned" }), by: person }, { ...line("edited", { state: "todo" }), by: person }]), undefined);
  assert.equal(stepOf([...before, asked, failed, line("answer", { answer: "A-1 was put back in Backlog", toSet: set })]), undefined);
  // Triage's own question: the answer is for triage.
  assert.equal(stepOf([...before, line("question", { question: "Which one?", parked: "needs-decision", set }), line("session", { role: "triage", outcome: "succeeded", summary: "One question.", ready: true }), answer]), undefined);
  // In a fix round the findings go with it.
  const sha = "a".repeat(40);
  const review = [line("revision", { sha, branch: "scopesoup/A-1" }), line("review", { sha, verdict: "fail", findings: ["[must] The tide is off by one."] }), line("session", { role: "review", outcome: "succeeded", summary: "changes", next: "implement" })];
  assert.match(jobFromLog(workItem([...before, ...review, asked, failed, answer]))?.resumeWith ?? "", /The tide is off by one/);
  // Held for a split: the size in use decides.
  const split = [line("question", { question: TOO_LARGE, parked: "not-ready", set }), line("session", { role: "triage", outcome: "succeeded", summary: "Ready, large.", ready: true, size: "large" }), answer];
  const sized = (size: string): LogRecord => ({ ...line("scope", { size, paths: [] }), by: person });
  assert.equal(stepOf(split), undefined, "an answer asks triage again");
  assert.equal(stepOf([...split, sized("small")]), "implement");
  assert.equal(stepOf([...split, sized("large")]), undefined);
});

test("a wrap-up another machine wrote late does not say where the Item is: the machine that took over had gone on (#437)", () => {
  const b = { who: "scopesoup", machine: "laptop-b", agent: true };
  const sha = "a".repeat(40);
  const asked = line("session", { role: "implement", outcome: "succeeded", summary: "Need to ask." });
  const wrapUp = line("session", { role: "implement", outcome: "succeeded", summary: "Half of it.", wrapUp: true });
  const since = [line("session", { role: "implement", outcome: "succeeded", summary: "All of it.", next: "review" }), line("revision", { sha, branch: "scopesoup/A-1" }), line("review", { sha, verdict: "pass" }), line("session", { role: "review", outcome: "succeeded", summary: "approve" })].map((each) => ({ ...each, by: b }));
  assert.equal(owesHandOver(jobFromLog(workItem([asked, ...since, wrapUp]))!), true, "approved work is handed over, not built again");
  // Its own wrap-up, also with another machine's triage between by the clocks (seed 41).
  const triaged = { ...line("session", { role: "triage", outcome: "succeeded", summary: "Blocked." }), by: b };
  for (const log of [[asked, wrapUp], [asked, triaged, wrapUp]]) {
    const own = jobFromLog(workItem(log));
    assert.deepEqual([own && stepAt(own), /Half of it/.test(own?.resumeWith ?? "")], ["implement", true]);
  }
});

test("a failed hand-over is read back at the step whose work it hands over, not at triage (#437)", () => {
  const stuck = line("question", { question: "Could not hand it over.", parked: "escalated", set: "1@2026-11-18T10:05:00.000Z", retry: "hand-over" });
  for (const role of ["implement", "review"]) {
    const read = workItem([line("session", { role: "triage", outcome: "succeeded", summary: "Ready.", next: "implement" }), stuck, line("session", { role, outcome: "succeeded", summary: "Done." })]);
    const job = jobFromLog({ ...read, openQuestions: [{ question: "Could not hand it over.", options: [], at: stuck.at, by: stuck.by, set: "1@2026-11-18T10:05:00.000Z" }] });
    assert.deepEqual([job && stepAt(job), parkedOf(job)?.retry], [role, "hand-over"]);
  }
});

test("a person's review answered before the store was lost is read back: findings go to the implementor, Approve to the hand-over, whatever the setting (#462)", () => {
  const set = "1@2026-11-18T10:05:00.000Z";
  const person = { who: "robin", agent: false };
  const reviewed = [
    line("session", { role: "implement", outcome: "succeeded", summary: "Added it.", next: "review" }),
    line("revision", { sha: SHA1, branch: "scopesoup/A-9" }),
    line("review", { sha: SHA1, verdict: "pass", findings: [], person: "It changes production code." }),
    line("session", { role: "review", outcome: "succeeded", summary: "approve" }),
  ];
  // The reviewer's word on the criterion is read back with the review.
  assert.equal(jobFromLog(workItem(reviewed))?.review?.person, "It changes production code.");
  const asked = line("question", { question: "The reviewer approved scopesoup/A-9. A person reviews it before the merge queue.", parked: "needs-review", set, options: [{ label: "Approve", description: "into the merge queue" }] });
  const answer = (text: string): LogRecord => ({ ...line("answer", { answer: text, toSet: set }), by: person });
  const findings = jobFromLog(workItem([...reviewed, asked, answer("Do not merge this yet: the column name is wrong.")]));
  assert.deepEqual([findings && stepAt(findings), owesHandOver(findings!)], ["implement", false]);
  assert.match(findings?.resumeWith ?? "", /A person reviewed the change the reviewer approved, and asks for these changes:\nDo not merge this yet: the column name is wrong\./);
  const approved = jobFromLog(workItem([...reviewed, asked, answer("Approve: into the merge queue")]));
  assert.deepEqual([approved && owesHandOver(approved), approved?.personApproved], [true, SHA1]);
});

test("an approval the work was dropped after is not handed over again: a triage since starts it as new (#268)", () => {
  const reviewed = [
    line("session", { role: "implement", outcome: "succeeded", summary: "Added it.", next: "review" }),
    line("revision", { sha: SHA1, branch: "scopesoup/A-9" }),
    line("review", { sha: SHA1, verdict: "pass", findings: [] }),
    line("session", { role: "review", outcome: "succeeded", summary: "approve" }),
  ];
  assert.equal(owesHandOver(jobFromLog(workItem(reviewed))), true);
  // A person put it back in To do; its triage ran again and found it blocked (no step next).
  assert.equal(jobFromLog(workItem([...reviewed, line("session", { role: "triage", outcome: "succeeded", summary: "Blocked by A-1." })])), null);
});

test("a person's To do or Triage move since the last work is read back: the item starts as new, or at triage (#277)", () => {
  const ran = [
    line("session", { role: "triage", outcome: "succeeded", summary: "Ready.", next: "implement" }, "2026-11-18T09:00:00.000Z"),
    line("revision", { sha: SHA1, branch: "scopesoup/A-9" }, "2026-11-18T09:10:00.000Z"),
    line("session", { role: "implement", outcome: "succeeded", summary: "Added it.", next: "review" }, "2026-11-18T09:10:00.000Z"),
  ];
  // The board had read the two session lines.
  const restart = (to: string, after = 2, at = "2026-11-18T09:20:00.000Z"): LogRecord => ({ at, by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: to, after, via: "board" } });
  assert.equal(stepAt(jobFromLog(workItem(ran))!), "review");
  // Put back in To do on another machine: the step the last session named does not start again.
  assert.equal(jobFromLog(workItem([...ran, restart("todo")])), null);
  const triage = jobFromLog(workItem([...ran, restart("triage")]));
  assert.deepEqual([stepAt(triage!), triage?.head, triage?.implement, triage?.startedAt], ["triage", undefined, undefined, "2026-11-18T09:20:00.000Z"]);
  // A session after it ends it: what that session named starts.
  const after = line("session", { role: "triage", outcome: "succeeded", summary: "Ready.", next: "implement" }, "2026-11-18T09:30:00.000Z");
  assert.equal(stepAt(jobFromLog(workItem([...ran, restart("todo"), after]))!), "implement");
  // So too a session written after it on a machine whose clock is behind, which folds before it: the log has one more session line.
  const behind = line("session", { role: "triage", outcome: "succeeded", summary: "Ready.", next: "implement" }, "2026-11-18T09:15:00.000Z");
  assert.equal(stepAt(jobFromLog(workItem([...ran, behind, restart("todo")]))!), "implement");
  // And a session line in the same instant as the one the board had read, by the same machine.
  assert.equal(stepAt(jobFromLog(workItem([...ran, restart("todo"), line("session", { role: "triage", outcome: "succeeded", summary: "Ready.", next: "implement" }, "2026-11-18T09:10:00.000Z")]))!), "implement");
  // A person's hand-back ends it too.
  const handback: LogRecord = { at: "2026-11-18T09:40:00.000Z", by: { who: "robin", machine: "laptop-b", agent: false }, kind: "revision", fields: { sha: SHA1, branch: "scopesoup/A-9", handback: true } };
  assert.equal(restartedSince(workItem([...ran, restart("todo")]))?.to, "todo");
  assert.equal(restartedSince(workItem([...ran, restart("todo"), handback])), undefined);
  // A reviewed change that had not merged is not handed over after a To do.
  const reviewed = [...ran, line("review", { sha: SHA1, verdict: "pass", findings: [] }, "2026-11-18T09:15:00.000Z"), line("session", { role: "review", outcome: "succeeded", summary: "approve" }, "2026-11-18T09:15:00.000Z")];
  assert.equal(owesHandOver(jobFromLog(workItem(reviewed))), true);
  assert.equal(jobFromLog(workItem([...reviewed, restart("todo", 3)])), null);
});

test("the rewrite rounds are read from the Item: the highest round its question lines or host record name, across jobs (#337 step 5)", () => {
  assert.equal(rewriteRounds(workItem([])), 0);
  // Meta branch: each rewrite's question line names its round; a person's question line or a round that is not a number does not count.
  const rounds = [line("question", { question: "Triage, round 1.", parked: "needs-decision", set: "1@x", rewrite: 1 }), line("question", { question: "Triage, round 2.", parked: "needs-decision", set: "2@x", rewrite: 2 }), line("question", { question: "Not ready.", parked: "not-ready", set: "3@x" })];
  assert.equal(rewriteRounds(workItem(rounds)), 2);
  assert.equal(rewriteRounds(workItem([...rounds, { ...line("question", { question: "?", rewrite: 9 }), by: { who: "robin", agent: false } }, line("question", { question: "?", rewrite: "7" })])), 2);
  // An issue host: its rewrite comments, or the waiting one's round.
  const record = { log: [], dropped: 0, rewriteRounds: 2, rewriteQuestions: [] };
  assert.equal(rewriteRounds({ ...workItem([]), hostRecord: record }), 2);
  assert.equal(rewriteRounds({ ...workItem([]), hostRecord: { ...record, rewrite: { id: "c", round: 3, at: "2026-11-18T09:00:00.000Z", text: "T.", bodyKnown: true, questions: [] } } }), 3);
});

test("of several restart lines any that holds counts, not only the one that folds last; the newest that holds says where (#277)", () => {
  const session = (at: string): LogRecord => line("session", { role: "triage", outcome: "succeeded", summary: "Ready.", next: "implement" }, at);
  const restart = (to: string, after: number, at: string): LogRecord => ({ at, by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", fields: { changed: ["work"], restart: to, after, via: "board" } });
  // Skew: a board whose clock is ahead put it back in To do after the first session (after 1); a second session ran; then a board whose
  // clock is behind put it back in To do again (after 2). That one folds before the first, which no longer holds; it still does.
  const skew = [session("2026-11-18T09:00:00.000Z"), session("2026-11-18T09:10:00.000Z"), restart("todo", 2, "2026-11-18T09:20:00.000Z"), restart("todo", 1, "2026-11-18T09:30:00.000Z")];
  assert.equal(restartedSince(workItem(skew))?.to, "todo");
  assert.equal(jobFromLog(workItem(skew)), null);
  // A stale board: a To do after both sessions (after 2), then a Triage from a board that had read only the first (after 1), folding later.
  const stale = [session("2026-11-18T09:00:00.000Z"), session("2026-11-18T09:10:00.000Z"), restart("todo", 2, "2026-11-18T09:20:00.000Z"), restart("triage", 1, "2026-11-18T09:25:00.000Z")];
  assert.equal(restartedSince(workItem(stale))?.to, "todo");
  // Both hold: the newest in the fold says where.
  const both = [session("2026-11-18T09:00:00.000Z"), restart("todo", 1, "2026-11-18T09:20:00.000Z"), restart("triage", 1, "2026-11-18T09:25:00.000Z")];
  assert.equal(restartedSince(workItem(both))?.to, "triage");
  // A session after all of them ends every one.
  assert.equal(restartedSince(workItem([...both, session("2026-11-18T09:40:00.000Z")])), undefined);
});

test("a passing review whose revision line was lost (a host outage) still hands over the revision it names (#268)", () => {
  const job = jobFromLog(workItem([
    line("session", { role: "triage", outcome: "succeeded", summary: "Ready.", next: "implement" }),
    line("review", { sha: SHA1, verdict: "pass", findings: [] }),
    line("session", { role: "review", outcome: "succeeded", summary: "approve" }),
  ]));
  assert.deepEqual([owesHandOver(job), job?.head, job?.reviewedHead], [true, SHA1, SHA1]);
});

test("a parked decision read back from the log keeps its options as { label, description } and its context", () => {
  const at = "2026-11-18T09:05:00.000Z";
  const by = { who: "scopesoup", machine: "laptop-a", agent: true };
  const options = [{ label: "Keep", description: "less work" }, { label: "Drop", description: "cleaner" }];
  const item: WorkItem = {
    ...workItem([line("question", { question: "Keep it?", options, recommendation: "Keep", context: "Also check the budget line.", parked: "needs-decision" }, at)]),
    openQuestions: [{ at, by, question: "Keep it?", options, recommendation: "Keep", context: "Also check the budget line." }],
  };
  const job = jobFromLog(item);
  assert.equal(parkedOf(job)?.as, "needs-decision");
  assert.deepEqual(askedDecision(job), { question: "Keep it?", options, recommendation: "Keep", context: "Also check the budget line." });
  const plain = jobFromLog({ ...item, openQuestions: [{ at, by, question: "Keep it?", options: ["Keep", "Drop"] }] });
  assert.deepEqual(askedDecision(plain), { question: "Keep it?", options: ["Keep", "Drop"], recommendation: "" });
});

test("an item left parked on an old proposed rewrite (removed) is not held by it: a new store starts it at triage", async () => {
  const { host, item } = await project();
  // The question line the orchestrator wrote earlier, still open in the log.
  await host.write!.appendLog!(item, {
    kind: "question",
    by: { who: "scopesoup", agent: true },
    fields: { question: "A triage session proposes a new description for the item: Letters were never meant to be parsed.", proposal: { description: "Parse digits only.", reason: "Letters were never meant to be parsed." }, parked: "needs-decision" },
  });
  const laptop = start(host);
  await laptop.run();
  const read = laptop.store.get<WorkItem>(item);
  assert.equal(read?.openQuestions, undefined, "the old rewrite is not an open question");
  assert.ok(read?.log?.some((line) => line.kind === "question"), "the line stays in the log");
  assert.equal(laptop.requests.length, 1);
  assert.equal(laptop.requests[0]?.role, "triage");
});

test("a proposed restructuring waits across a deleted store, with its operations", async () => {
  const { host, item } = await project();
  const key = refKey(item);
  const ops = [{ op: "create", item: "new-1", title: "Second half", description: "Do the rest.", verification: "All works." }, { op: "link", item: "new-1", type: "related", to: item.id }, { op: "edit", item: item.id, title: "First half" }];
  const first = start(host);
  await first.run();
  await first.end("succeeded", { ...TRIAGE_OK, restructure: { reason: "Two changes.", ops } });
  assert.equal(parkedOf(loadJobs(first.store)[key])?.as, "needs-decision");

  const second = start(host);
  await second.run();
  assert.equal(second.requests.length, 0, "nothing is started while the restructuring waits");
  // Each edit names the text it was proposed on, so a newer one is still not overwritten.
  const parked = ops.map((op) => (op.op === "edit" ? { ...op, seen: itemTextHash(second.store.get<WorkItem>(item)!) } : op));
  assert.deepEqual(restructuringOf(loadJobs(second.store)[key])?.ops, parked);
  assert.deepEqual(second.store.get<WorkItem>(item)?.openQuestions?.[0]?.proposal?.ops, parked);
});

test("an implementer's question with options survives a deleted store, and the answer resumes the item", async () => {
  const { host, item } = await project();
  const key = refKey(item);
  const first = start(host);
  await first.run();
  await first.end("succeeded", TRIAGE_OK);
  await first.end("succeeded", { ...IMPLEMENT_OK, done: false, needs: "decision", blockedReason: "x", decision: { question: "Digits or letters?", options: ["digits", "letters"], recommendation: "digits" } });
  assert.equal(parkedOf(loadJobs(first.store)[key])?.as, "needs-decision");

  const second = start(host);
  await second.run();
  assert.equal(second.requests.length, 0);
  const asked = second.store.get<WorkItem>(item)?.openQuestions?.[0];
  assert.deepEqual([asked?.question, asked?.options, asked?.recommendation], ["Digits or letters?", ["digits", "letters"], "digits"]);
  const server = createServer({ store: second.store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => second.sync() });
  const base = (await server.start()).url;
  try {
    const response = await fetch(`${base}/api/answer`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key, answer: "digits" }) });
    assert.equal(response.status, 200);
  } finally {
    await server.stop();
  }
  await second.run();
  assert.equal(second.requests.length, 1);
  // In the earlier rounds, after the implement session that asked it (#176).
  assert.match(second.requests[0]?.vars.history ?? "", /Implement 1: [^\n]*\nA person answered "Digits or letters\?": digits\n/);
});
});

test("a store lost in the middle of a round of review roles: the roles' verdicts on the newest revision are read back, older rounds' not (#463)", () => {
  const SHA2 = "2".repeat(40);
  const line = (kind: string, fields: Record<string, unknown>): LogRecord => ({ at: "2026-11-18T09:00:00.000Z", by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind, fields });
  const workItem = (log: LogRecord[]): WorkItem => ({ ref: { host: "metaBranch", kind: "work", id: "A-9" }, title: "Synthetic", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: "2026-11-18T09:00:00Z", log });
  const job = jobFromLog(workItem([
    line("session", { role: "implement", outcome: "succeeded", summary: "Added it.", next: "review" }),
    line("revision", { sha: SHA1, branch: "scopesoup/A-9" }),
    line("reviewer", { sha: SHA1, reviewer: "security", verdict: "fail", findings: ["[must] src/a.ts: Quote it."] }),
    line("reviewer", { sha: SHA1, reviewer: "style", verdict: "pass", findings: [] }),
    line("review", { sha: SHA1, verdict: "fail", findings: ["[must] src/a.ts: (security) Quote it."] }),
    line("session", { role: "review", reviewer: "style", outcome: "succeeded", summary: "approve, 0 findings", next: "implement" }),
    line("session", { role: "implement", outcome: "succeeded", summary: "Quoted.", next: "review" }),
    line("revision", { sha: SHA2, branch: "scopesoup/A-9" }),
    line("reviewer", { sha: SHA2, reviewer: "security", focus: "k1", verdict: "pass", findings: ["[should] Name it."], person: "no" }),
    line("session", { role: "review", reviewer: "security", outcome: "succeeded", summary: "approve, 1 finding", next: "review" }),
  ]));
  assert.equal(stepAt(job!), "review");
  assert.equal(job?.fixRounds, 1, "a round counts once, by its own line");
  assert.deepEqual(job?.reviewers, [{ role: "security", key: "k1", head: SHA2, review: { verdict: "approve", findings: [{ severity: "should", text: "Name it." }], person: "no" } }]);
});

test("a store lost after a round of review roles asked for changes: every role's must findings go to the implementor, from the roles' own lines (#463)", () => {
  const line = (kind: string, fields: Record<string, unknown>): LogRecord => ({ at: "2026-11-18T09:00:00.000Z", by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind, fields });
  const workItem = (log: LogRecord[]): WorkItem => ({ ref: { host: "metaBranch", kind: "work", id: "A-9" }, title: "Synthetic", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: "2026-11-18T09:00:00Z", log });
  const many = Array.from({ length: 20 }, (_, n) => `[must] src/a.ts: Quote input ${n + 1}.`);
  const job = jobFromLog(workItem([
    line("session", { role: "implement", outcome: "succeeded", summary: "Added it.", next: "review" }),
    line("revision", { sha: SHA1, branch: "scopesoup/A-9" }),
    line("reviewer", { sha: SHA1, reviewer: "security", focus: "k1", verdict: "fail", findings: many }),
    line("reviewer", { sha: SHA1, reviewer: "style", focus: "k2", verdict: "fail", findings: ["[must] Rename x."] }),
    // The round's own line holds 20 findings: the style role's must finding is not among them.
    line("review", { sha: SHA1, verdict: "fail", findings: many.map((text) => text.replace("src/a.ts: ", "src/a.ts: (security) ")) }),
    line("session", { role: "review", reviewer: "style", outcome: "succeeded", summary: "changes, 1 finding", next: "implement" }),
  ]));
  assert.equal(stepAt(job!), "implement");
  assert.match(job?.resumeWith ?? "", /\(style\) \[must\] Rename x\./);
  assert.match(job?.resumeWith ?? "", /\(security\) \[must\] src\/a\.ts: Quote input 20\./);
});
