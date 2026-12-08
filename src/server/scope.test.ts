// A person sees and sets an Item's size and paths on its page (#369): `POST /api/item/scope` writes a `scope` line where triage's answers
// are (the meta branch's log, Scope Soup's log on a GitHub or Jira issue), the page shows what is in use and whose, and a later triage that
// differs is only a proposal. A size other than large ends triage's "too large" park. Real meta refs, the fake GitHub and the fake Jira;
// synthetic names.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { ItemPage } from "../core/views.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { writable } from "../hosts/jira/testHost.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import { createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { Host } from "../ports/host.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { jobScope, logOf, TOO_LARGE } from "../orchestrator/scope.ts";
import { createHostActions } from "../orchestrator/hostActions.ts";
import { atStep, loadJobs, parkedOf, parkJob, saveJobs, stepAt } from "../orchestrator/jobs.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { workspaceKey } from "../orchestrator/paths.ts";
import { openStore } from "../store/store.ts";
import type { Store } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createServer } from "./server.ts";
import type { ScopeSoupServer } from "./server.ts";

const headers = (person: string) => ({ "Content-Type": "application/json", "X-ScopeSoup-Person": encodeURIComponent(person) });

interface Board {
  store: Store;
  server: ScopeSoupServer;
  base: string;
  stop(): Promise<void>;
}

async function post(b: Board, body: unknown, person = "ines"): Promise<{ status: number; message: string }> {
  const response = await fetch(`${b.base}/api/item/scope`, { method: "POST", headers: headers(person), body: JSON.stringify(body) });
  const answer = (await response.json()) as { message?: string; error?: { message: string } };
  return { status: response.status, message: answer.error?.message ?? answer.message ?? "" };
}

const scopeOf = async (b: Board, key: string): Promise<ItemPage["scope"]> => ((await (await fetch(`${b.base}/api/item?ref=${key}`, { headers: headers("ines") })).json()) as ItemPage).scope;

/** A triage's session line, as Scope Soup writes it, straight to the host's log. */
const triageFields = (size: string, paths: string[]) => ({ role: "triage", outcome: "succeeded", summary: `Ready, ${size}.`, ready: true, size, paths });

describe("an Item's size and paths on its page (#369)", { concurrency: 3 }, () => {
  test("meta branch: shown, set by a person, a later triage only proposes, Accept takes it; a person's medium ends the too-large park", async () => {
    const repo = createTestRepo();
    repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-12-01T08:00:00Z");
    let tick = 0;
    const clock = (): string => new Date(Date.parse("2026-12-01T09:00:00Z") + 60_000 * tick++).toISOString();
    const host = createMetaBranchHost({ repoDir: repo.dir, allowWrites: true, remote: null, person: { name: "Test Person", email: "test.person@example.invalid" }, machine: "laptop-a", idPrefix: "A", now: clock });
    const store = openStore(":memory:");
    const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
    const server = createServer({ store, port: 0, now: () => new Date(clock()), machine: "laptop-a", items: { host: "metaBranch", write: host.write!, work: host.work }, syncNow: () => sync.refreshNow() });
    const b: Board = { store, server, base: (await server.start()).url, stop: async () => {} };
    const ref: Ref = { host: "metaBranch", kind: "work", id: "A-1" };
    const key = "metaBranch:work:A-1";
    try {
      assert.equal((await fetch(`${b.base}/api/items`, { method: "POST", headers: headers("ines"), body: JSON.stringify({ title: "Dredge the channel" }) })).status, 200);
      // Before a triage: nothing yet, and a person may set it.
      assert.deepEqual(await scopeOf(b, key), { paths: [], from: "none", canEdit: true });
      // Triage said large and named a path; it parked the Item as too large (its job here).
      await host.write!.appendLog!(ref, { kind: "session", by: { who: "scopesoup", agent: true }, fields: triageFields("large", ["src/channel"]) });
      const job: Job = { item: ref, workspace: workspaceKey(ref), branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: clock(), at: atStep("triage") };
      job.triage = { ready: true, size: "large", paths: ["src/channel"], hidesDecision: false };
      parkJob(job, { as: "not-ready", reason: TOO_LARGE, at: clock(), verdict: true });
      saveJobs(store, { [key]: job });
      await sync.refreshNow();
      assert.deepEqual(await scopeOf(b, key), { size: "large", paths: ["src/channel"], from: "triage", canEdit: true });

      // ines says medium, and names another path: in the log as hers, in use, and the park is over.
      const set = await post(b, { ref: key, size: "medium", paths: ["src/channel", " web/map "] });
      assert.equal(set.status, 200, set.message);
      assert.match(set.message, /ines set A-1's size to medium and its paths to src\/channel, web\/map\. It is no longer held for a split: its implement step is next\./);
      const line = (await host.work.getWork(ref))!.log!.findLast((each) => each.kind === "scope")!;
      assert.deepEqual([line.kind, line.by.who, line.fields.size, line.fields.paths], ["scope", "ines", "medium", ["src/channel", "web/map"]]);
      assert.deepEqual(await scopeOf(b, key), { size: "medium", paths: ["src/channel", "web/map"], from: "person", by: "ines", canEdit: true });
      const after = loadJobs(store)[key]!;
      assert.equal(parkedOf(after), undefined);
      assert.equal(stepAt(after), "implement");
      // The log's answer closes what the park asked.
      assert.ok((await host.work.getWork(ref))!.log!.some((each) => each.kind === "answer" && /no longer held for a split/.test(String(each.fields.answer))));

      // A later triage says large again: a proposal beside hers, which holds nothing.
      await host.write!.appendLog!(ref, { kind: "session", by: { who: "scopesoup", agent: true }, fields: triageFields("large", ["src/channel"]) });
      await sync.refreshNow();
      assert.deepEqual(await scopeOf(b, key), { size: "medium", paths: ["src/channel", "web/map"], from: "person", by: "ines", proposal: { size: "large", paths: ["src/channel"] }, canEdit: true });
      // Accept: jonas writes triage's values as his.
      assert.equal((await post(b, { ref: key, size: "large", paths: ["src/channel"] }, "jonas")).status, 200);
      assert.deepEqual(await scopeOf(b, key), { size: "large", paths: ["src/channel"], from: "person", by: "jonas", canEdit: true });

      // Held for a split with no job here, and a question of someone else's is open too: a smaller size ends only the question about the split.
      saveJobs(store, {});
      const ask = (who: string, question: string, set?: string) => host.write!.appendLog!(ref, { kind: "question", by: { who, agent: true }, fields: { question, ...(set ? { set, parked: "not-ready" } : {}) } });
      await ask("helper", "Which buoy is it?");
      await ask("scopesoup", TOO_LARGE, "1@2026-12-01T09:30:00.000Z");
      await sync.refreshNow();
      assert.equal((await host.work.getWork(ref))!.openQuestions?.length, 2);
      assert.equal((await post(b, { ref: key, size: "small" })).status, 200);
      assert.deepEqual((await host.work.getWork(ref))!.openQuestions?.map((each) => each.question), ["Which buoy is it?"]);

      // Held for a split again, and two people set it smaller at once: one answer in the log, not two.
      const again: Job = { ...job, at: atStep("triage") };
      parkJob(again, { as: "not-ready", reason: TOO_LARGE, at: clock() });
      saveJobs(store, { [key]: again });
      const answers = async () => (await host.work.getWork(ref))!.log!.filter((each) => each.kind === "answer" && /no longer held for a split/.test(String(each.fields.answer))).length;
      const before = await answers();
      const both = await Promise.all([post(b, { ref: key, size: "small" }), post(b, { ref: key, size: "medium" }, "jonas")]);
      assert.deepEqual(both.map((each) => each.status), [200, 200]);
      assert.equal(await answers(), before + 1);
      assert.equal(parkedOf(loadJobs(store)[key]!), undefined);

      // Refused: a size that is none of the three, and a request without a person.
      assert.equal((await post(b, { ref: key, size: "huge" })).status, 400);
      assert.equal((await fetch(`${b.base}/api/item/scope`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ref: key, size: "small" }) })).status, 400);
    } finally {
      await server.stop();
      await host.stop();
      store.close();
      repo.cleanup();
    }
  });

  /** A board over an issue host with writes on: the person's line goes through the host actions into the issue's record. */
  async function issueBoard(host: Host, now?: () => Date): Promise<Board & { read(): Promise<void> }> {
    const store = openStore(":memory:");
    const sync = createSync({ store, hosts: [host], intervalMs: 60_000, ...(now ? { now } : {}), setTimer: () => () => {} });
    await sync.refreshNow();
    const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
    if (!result.ok) assert.fail(result.errors.join("\n"));
    const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
    assert.ok(actions.writeScope, "the host has records");
    const server = createServer({ store, port: 0, ...(now ? { now } : {}), hostEdit: { host: host.info.id, edit: actions.editItem!, scope: actions.writeScope }, syncNow: () => sync.refreshNow() });
    return { store, server, base: (await server.start()).url, stop: async () => { await server.stop(); store.close(); }, read: () => sync.refreshNow() };
  }

  test("GitHub: the person's line goes in the issue's record, names them, and another machine reads it", async () => {
    const fake = fakeIssues("harbour/tides", [1, 2]);
    const github = () => createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
    const b = await issueBoard(github());
    try {
      const set = await post(b, { ref: "github:work:1", size: "small", paths: ["src/tides"] });
      assert.equal(set.status, 200, set.message);
      assert.equal(fake.comments.get("1"), undefined);
      assert.deepEqual(await scopeOf(b, "github:work:1"), { size: "small", paths: ["src/tides"], from: "person", by: "ines", canEdit: true });
      // A closing word or a mention in a path stays as given, for the same-files wait and the fence.
      const awkward = ["src/resolve", "packages/@acme/ui", "src/core/fix.ts"];
      assert.equal((await post(b, { ref: "github:work:1", size: "small", paths: awkward })).status, 200);
      assert.deepEqual((await scopeOf(b, "github:work:1"))?.paths, awkward);
      assert.deepEqual(jobScope(undefined, logOf(b.store.get<WorkItem>({ host: "github", kind: "work", id: "1" }))).paths, awkward);
      // A size alone keeps the paths.
      assert.equal((await post(b, { ref: "github:work:1", size: "medium" })).status, 200);
      assert.deepEqual(await scopeOf(b, "github:work:1"), { size: "medium", paths: awkward, from: "person", by: "ines", canEdit: true });
      assert.equal((await post(b, { ref: "github:work:1", size: "small", paths: ["src/tides"] })).status, 200);
      // Another machine, with its own store, reads the same.
      const other = await issueBoard(github());
      try {
        assert.deepEqual(await scopeOf(other, "github:work:1"), { size: "small", paths: ["src/tides"], from: "person", by: "ines", canEdit: true });
      } finally {
        await other.stop();
      }
    } finally {
      await b.stop();
    }
  });

  test("Jira: the person's line goes in the issue's record", async () => {
    const w = writable("cloud");
    const b = await issueBoard(w.host, () => new Date(w.clock.ms));
    try {
      const set = await post(b, { ref: "jira:work:DEMO-3", size: "large", paths: ["src/cards", "web/board"] });
      assert.equal(set.status, 200, set.message);
      assert.deepEqual(await scopeOf(b, "jira:work:DEMO-3"), { size: "large", paths: ["src/cards", "web/board"], from: "person", by: "ines", canEdit: true });
    } finally {
      await b.stop();
    }
  });
});
