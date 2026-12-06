// A GitHub Item's links that GitHub has no link for (#368): Related, Conflicts with and Duplicate of on an open issue go in Scope Soup's
// log comment on the issue, the full list of each in a `links` line, so another machine reads them too (decision 115's wait for a
// conflict crosses machines). The real adapter with its conventions on a fake GitHub; nothing reaches the network. Synthetic names.

import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import { conflictsOf } from "../core/links.ts";
import type { ItemPage } from "../core/views.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { WorkItem } from "../model/types.ts";
import { createHostActions, loggedLinkTypes } from "../orchestrator/hostActions.ts";
import { type Job, loadJobs, saveJobs, settledOf } from "../orchestrator/jobs.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createServer } from "./server.ts";

test("Related and Conflicts with on GitHub are a links line in Scope Soup's log comment: shown as kept there, read by another machine, removed from either Item", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3]);
  const github = () => createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, login: "scopesoup-bot" });
  const host = github();
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, setTimer: () => () => {} });
  await sync.refreshNow();
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  assert.deepEqual(loggedLinkTypes(host.write), ["related", "conflictsWith", "duplicateOf"]);
  const server = createServer({ store, port: 0, hostEdit: { host: "github", edit: actions.editItem!, logsLinks: loggedLinkTypes(host.write) }, syncNow: () => sync.refreshNow() });
  const base = (await server.start()).url;
  const post = async (body: unknown): Promise<number> => (await fetch(`${base}/api/item/link`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) })).status;
  const links = async (id: string): Promise<string[]> => ((await (await fetch(`${base}/api/item?ref=github:work:${id}`)).json()) as ItemPage).links.map((link) => `${link.side} ${link.item.ref.id} ${link.kept}`).sort();
  try {
    assert.equal(await post({ ref: "github:work:1", add: { type: "related", item: "2" } }), 200);
    assert.equal(await post({ ref: "github:work:1", add: { type: "conflictsWith", item: "#3" } }), 200);
    assert.deepEqual(await links("1"), ["conflictsWith 3 log", "related 2 log"]);
    assert.deepEqual(await links("3"), ["conflictsWith 1 log"]);
    const log = (fake.comments.get("1") ?? []).find((comment) => (comment.body ?? "").includes("Scope Soup's log"))?.body ?? "";
    assert.match(log, /links: related to #2; conflicts with #3; duplicate of none\./);

    // Another machine, with a store of its own, reads them from the issue.
    const other = openStore(":memory:");
    try {
      await createSync({ store: other, hosts: [github()], intervalMs: 60_000, setTimer: () => () => {} }).refreshNow();
      const works = other.list<WorkItem>("work");
      const of = (id: string): string[] => conflictsOf(works.find((work) => work.ref.id === id)!, works, []).map((ref) => ref.id);
      assert.deepEqual([of("1"), of("3"), of("2")], [["3"], ["1"], []]);
    } finally {
      other.close();
    }

    // A change to another Item replaces the link in one line; a remove from the other Item takes it away.
    assert.equal(await post({ ref: "github:work:1", remove: { type: "related", item: "2" }, add: { type: "related", item: "3" } }), 200);
    assert.equal(await post({ ref: "github:work:3", remove: { type: "conflictsWith", item: "1" } }), 200);
    assert.deepEqual(await links("1"), ["related 3 log"]);
    assert.deepEqual(await links("2"), []);
  } finally {
    await server.stop();
    store.close();
  }
});

// One machine of a board on a shared fake GitHub, its store synced once at the start.
async function machine(fake: ReturnType<typeof fakeIssues>, name: string) {
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, login: "scopesoup-bot" });
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, setTimer: () => () => {} });
  await sync.refreshNow();
  const result = validateConfig({ project: "tides", machineName: name, repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  const server = createServer({ store, port: 0, hostEdit: { host: "github", edit: actions.editItem!, logsLinks: loggedLinkTypes(host.write) }, syncNow: () => sync.refreshNow() });
  const base = (await server.start()).url;
  const post = async (path: string, body: unknown): Promise<number> => (await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) })).status;
  const links = async (id: string): Promise<string[]> => ((await (await fetch(`${base}/api/item?ref=github:work:${id}`)).json()) as ItemPage).links.map((link) => `${link.side} ${link.item.ref.id}`).sort();
  const stop = async (): Promise<void> => {
    await server.stop();
    store.close();
  };
  return { store, sync, post, links, stop };
}

test("a machine whose store is behind GitHub adds to the links there: it keeps the other machine's links line entries and blockers", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3, 4, 5]);
  const a = await machine(fake, "laptop-a");
  const b = await machine(fake, "laptop-b");
  try {
    assert.equal(await a.post("/api/item/link", { ref: "github:work:1", add: { type: "related", item: "2" } }), 200);
    assert.equal(await a.post("/api/item/link", { ref: "github:work:1", add: { type: "blockedBy", item: "4" } }), 200);
    // b has not synced since: its store has none of these.
    assert.equal(await b.post("/api/item/link", { ref: "github:work:1", add: { type: "conflictsWith", item: "3" } }), 200);
    assert.equal(await b.post("/api/item/link", { ref: "github:work:1", add: { type: "blockedBy", item: "5" } }), 200);
    assert.deepEqual([...(fake.blockedBy.get("1") ?? [])].sort(), [9004, 9005]);
    await a.sync.refreshNow();
    assert.deepEqual(await a.links("1"), ["blockedBy 4", "blockedBy 5", "conflictsWith 3", "related 2"]);
    assert.deepEqual(await b.links("1"), ["blockedBy 4", "blockedBy 5", "conflictsWith 3", "related 2"]);
  } finally {
    await a.stop();
    await b.stop();
  }
});

test("an accepted blocker joins a blocker GitHub already has: the existing one stays, and the Item waits on the accepted one", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3]);
  const other = await machine(fake, "laptop-b");
  const a = await machine(fake, "laptop-a");
  const ref = (id: string) => ({ host: "github", kind: "work" as const, id });
  try {
    assert.equal(await other.post("/api/item/link", { ref: "github:work:1", add: { type: "blockedBy", item: "2" } }), 200);
    const at = "2026-11-18T09:00:00.000Z";
    const question = { question: "Triage proposes a link: 1 blocked by 3.", options: [{ label: "Accept", description: "Add it." }, { label: "Reject", description: "Leave it." }], recommendation: "Accept", link: { type: "blockedBy" as const, item: ref("3") } };
    const job = {
      item: ref("1"), workspace: "w", branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: at,
      triage: { ready: true, size: "small", paths: [], hidesDecision: false, decision: question, decisions: [question], rewrite: "" },
      at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: "", text: "", questions: [question], round: 1 } } },
    } as unknown as Job;
    a.store.tx(() => saveJobs(a.store, { ...loadJobs(a.store), ["github:work:1"]: job }));
    assert.equal(await a.post("/api/rewrite", { ref: "github:work:1", parkedAt: at, answers: ["Accept"], action: "accept" }), 200);
    assert.deepEqual([...(fake.blockedBy.get("1") ?? [])].sort(), [9002, 9003]);
    assert.deepEqual(settledOf(loadJobs(a.store)["github:work:1"])?.accepted?.map((link) => link.item.id), ["3"]);
    assert.deepEqual(a.store.get<WorkItem>(ref("1"))?.blockedBy.map((each) => each.id).sort(), ["2", "3"]);
  } finally {
    await a.stop();
    await other.stop();
  }
});
