// A GitHub Item's links that GitHub has no link for (#368): Related, Conflicts with and Duplicate of on an open issue go in Scope Soup's
// log comment on the issue, the full list of each in a `links` line, so another machine reads them too (decision 115's wait for a
// conflict crosses machines). The real adapter with its conventions on a fake GitHub; nothing reaches the network. Synthetic names.

import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import { conflictsOf, openChildrenOf } from "../core/links.ts";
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
async function machine(fake: ReturnType<typeof fakeIssues>, name: string, change?: (host: ReturnType<typeof createGitHubHost>) => void, syncMs = 0) {
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, login: "scopesoup-bot" });
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, setTimer: () => () => {} });
  await sync.refreshNow();
  const result = validateConfig({ project: "tides", machineName: name, repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  change?.(host);
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  let syncs = 0;
  const server = createServer({ store, port: 0, hostEdit: { host: "github", edit: actions.editItem!, logsLinks: loggedLinkTypes(host.write) }, syncNow: async () => {
    syncs++;
    if (syncMs > 0) await new Promise((resolve) => setTimeout(resolve, syncMs));
    await sync.refreshNow();
  } });
  const base = (await server.start()).url;
  const post = async (path: string, body: unknown): Promise<number> => (await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) })).status;
  const links = async (id: string): Promise<string[]> => ((await (await fetch(`${base}/api/item?ref=github:work:${id}`)).json()) as ItemPage).links.map((link) => `${link.side} ${link.item.ref.id}`).sort();
  const stop = async (): Promise<void> => {
    await server.stop();
    store.close();
  };
  return { store, sync, post, links, stop, syncs: () => syncs };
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

test("a read-back that fails after a blocker is written does not report the write as refused: an event says it, and the next sync reads it", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2]);
  const a = await machine(fake, "laptop-a", (host) => {
    const real = host.work!.getWork.bind(host.work);
    let fails = 1;
    host.work!.getWork = async (ref) => {
      if (fails-- > 0) throw new Error("socket hang up");
      return real(ref);
    };
  });
  try {
    assert.equal(await a.post("/api/item/link", { ref: "github:work:1", add: { type: "blockedBy", item: "2" } }), 200);
    assert.deepEqual([...(fake.blockedBy.get("1") ?? [])], [9002]);
    assert.match(a.store.eventsOfKinds(["orchestrator.host_read_failed"], 10).map((event) => String((event.data as { reason?: string }).reason)).join(" | "), /Could not read 1 back from github after a write: socket hang up/);
    assert.deepEqual(a.store.get<WorkItem>({ host: "github", kind: "work", id: "1" })?.blockedBy.map((each) => each.id), ["2"]);
  } finally {
    await a.stop();
  }
});

test("another log write on the issue does not lose a links line: in this process they take turns, and one from another machine between the write and its read-back is undone", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3]);
  const ref = { host: "github", kind: "work" as const, id: "1" };
  const logOf = (): string[] => (fake.comments.get("1") ?? []).filter((comment) => (comment.body ?? "").includes("Scope Soup's log")).map((comment) => comment.body ?? "");
  // In this process: the tick's line waits before its PATCH while the link is asked for; the link waits for its turn.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const atGate = new Promise<void>((resolve) => (reached = resolve));
  let held = false;
  const slow: typeof fake.fetch = async (url, init) => {
    if (!held && init?.method === "PATCH" && String(url).includes("/issues/comments/")) {
      held = true;
      reached();
      await gate;
    }
    return fake.fetch(url, init);
  };
  const tickHost = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: slow, allowWrites: true, conventions: true, login: "scopesoup-bot" });
  await tickHost.write!.logLine!(ref, { kind: "session", fields: { role: "triage", status: "succeeded" } });
  // Another machine reads the log now and writes it back, stale, right after this machine's next PATCH of it.
  const stale = logOf()[0]!;
  let staleWritten = false;
  const a = await machine({ ...fake, fetch: async (url, init) => {
    const answer = await fake.fetch(url, init);
    if (!staleWritten && held && init?.method === "PATCH" && String(url).includes("/issues/comments/") && String(init.body).includes("conflicts")) {
      staleWritten = true;
      await fake.fetch(url, { ...init, body: JSON.stringify({ body: stale }) });
    }
    return answer;
  } }, "laptop-a");
  try {
    const tickLine = tickHost.write!.logLine!(ref, { kind: "session", fields: { role: "implement", status: "succeeded" } });
    await atGate;
    const link = a.post("/api/item/link", { ref: "github:work:1", add: { type: "conflictsWith", item: "3" } });
    release();
    await tickLine;
    assert.equal(await link, 200);
    assert.ok(staleWritten);
    await a.sync.refreshNow();
    assert.deepEqual(await a.links("1"), ["conflictsWith 3"]);
    assert.equal(logOf().length, 1);
    assert.match(logOf()[0]!, /implement/);
  } finally {
    await a.stop();
  }
});

test("two first log lines at once make one log comment: the second is folded into the first", async () => {
  const fake = fakeIssues("harbour/tides", [1]);
  const host = () => createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, login: "scopesoup-bot" });
  const ref = { host: "github", kind: "work" as const, id: "1" };
  // Two machines' hosts (no shared turn): each reads no log comment, then posts one.
  await Promise.all([host().write!.logLine!(ref, { kind: "session", fields: { role: "triage" } }), host().write!.logLine!(ref, { kind: "session", fields: { role: "review" } })]);
  const log = (fake.comments.get("1") ?? []).filter((comment) => (comment.body ?? "").includes("Scope Soup's log"));
  assert.equal(log.length, 1);
  assert.match(log[0]!.body ?? "", /triage/);
  assert.match(log[0]!.body ?? "", /review/);
});

test("the Edit endpoint's blockers from a store that is behind add to GitHub's and take away only what that store had", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3, 4]);
  const a = await machine(fake, "laptop-a");
  const b = await machine(fake, "laptop-b");
  try {
    assert.equal(await a.post("/api/item/link", { ref: "github:work:1", add: { type: "blockedBy", item: "2" } }), 200);
    assert.equal(await b.post("/api/item/edit", { ref: "github:work:1", blockedBy: ["4"] }), 200);
    assert.deepEqual([...(fake.blockedBy.get("1") ?? [])].sort(), [9002, 9004]);
    // A State menu pick with a blocker goes the same way.
    assert.equal(await b.post("/api/item/edit", { ref: "github:work:1", blockedBy: ["2", "4", "3"] }), 200);
    assert.deepEqual([...(fake.blockedBy.get("1") ?? [])].sort(), [9002, 9003, 9004]);
  } finally {
    await a.stop();
    await b.stop();
  }
});

test("link requests share the syncs after them: each waits for one that began after its write, and those that end while one runs share the next", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3, 4, 5]);
  // A sync that takes longer than a link write, so the later writes end while one runs.
  const a = await machine(fake, "laptop-a", undefined, 300);
  try {
    const before = a.syncs();
    const answers = await Promise.all(["2", "3", "4", "5"].map((id) => a.post("/api/item/link", { ref: "github:work:1", add: { type: "related", item: id } })));
    assert.deepEqual(answers, [200, 200, 200, 200]);
    assert.ok(a.syncs() - before < 4, `${a.syncs() - before} syncs`);
    assert.deepEqual(await a.links("1"), ["related 2", "related 3", "related 4", "related 5"]);
  } finally {
    await a.stop();
  }
});

test("a second log comment with a line that cannot be read is left as it is: nothing is folded or deleted that would lose it", async () => {
  const fake = fakeIssues("harbour/tides", [1]);
  const marker = (lines: unknown[]): string => `**Scope Soup's log**\n\n<!-- scopesoup:log ${JSON.stringify({ v: 1, lines, dropped: 0 })} -->`;
  fake.reply(1, "scopesoup-bot", "NONE", marker([{ at: "2026-11-22T08:00:00.000Z", kind: "session", fields: { role: "triage" } }]));
  fake.reply(1, "scopesoup-bot", "NONE", marker([{ at: "2026-11-22T08:30:00.000Z", kind: "session", fields: { role: "review" } }, { at: 7 }]));
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, login: "scopesoup-bot" });
  await host.write!.logLine!({ host: "github", kind: "work", id: "1" }, { kind: "session", fields: { role: "implement" } });
  const logs = (fake.comments.get("1") ?? []).filter((comment) => (comment.body ?? "").includes("scopesoup:log"));
  assert.equal(logs.length, 2);
  assert.match(logs[0]!.body ?? "", /implement/);
  assert.match(logs[1]!.body ?? "", /"at":7/);
});

test("an Edit is checked whole before it writes: blockers with labels change nothing; a blocker the store has no Item for can be taken away", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3]);
  const a = await machine(fake, "laptop-a");
  try {
    assert.equal(await a.post("/api/item/edit", { ref: "github:work:1", blockedBy: ["2"], labels: ["harbour"] }), 400);
    assert.deepEqual([...(fake.blockedBy.get("1") ?? [])], []);
    // A blocker in another repository, say: the store has no Item for it.
    const one = a.store.get<WorkItem>({ host: "github", kind: "work", id: "1" })!;
    a.store.put({ ...one, blockedBy: [{ host: "github", kind: "work", id: "77" }] }, "sync", one.updatedAt);
    assert.equal(await a.post("/api/item/edit", { ref: "github:work:1", blockedBy: ["3"] }), 200);
    assert.deepEqual([...(fake.blockedBy.get("1") ?? [])], [9003]);
  } finally {
    await a.stop();
  }
});

test("closing the last sub-issue on GitHub frees its parent at the next poll, though GitHub does not touch the parent and the store lacks a sub-issue closed before", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3, 4]);
  for (const child of ["2", "3"]) fake.issues.get(child)!.parent_issue_url = `${ISSUES_API}/repos/harbour/tides/issues/1`;
  const close = (id: string, at: string): void => void Object.assign(fake.issues.get(id)!, { state: "closed", state_reason: "completed", closed_at: at, updated_at: at });
  // Closed before this machine first read the project: an open listing does not have it.
  close("2", "2026-11-20T09:00:00Z");
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, login: "scopesoup-bot" });
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, setTimer: () => () => {} });
  const waits = (): number => {
    const works = store.list<WorkItem>("work");
    return openChildrenOf(works.find((work) => work.ref.id === "1")!, works).count;
  };
  try {
    await sync.refreshNow();
    assert.equal(store.get({ host: "github", kind: "work", id: "2" }), null);
    assert.equal(waits(), 1);
    // A change of an Item with no parent, or a child of which the store has all the others, costs no read of a parent.
    fake.issues.get("4")!.updated_at = "2026-11-22T09:30:00Z";
    fake.clear();
    await sync.refreshNow();
    assert.ok(!fake.calls.includes("GET /repos/harbour/tides/issues/1"));
    close("3", "2026-11-22T10:00:00Z");
    await sync.refreshNow();
    assert.equal(waits(), 0);
    // Opened again: it waits again. Taken out from under it on GitHub: it does not.
    Object.assign(fake.issues.get("3")!, { state: "open", state_reason: "reopened", closed_at: null, updated_at: "2026-11-22T11:00:00Z" });
    await sync.refreshNow();
    assert.equal(waits(), 1);
    Object.assign(fake.issues.get("3")!, { parent_issue_url: null, updated_at: "2026-11-22T12:00:00Z" });
    await sync.refreshNow();
    assert.equal(waits(), 0);
  } finally {
    store.close();
  }
});
