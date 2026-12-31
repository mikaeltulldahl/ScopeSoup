// A GitHub Item's links that GitHub has no link for (#368): Related, Conflicts with and Duplicate of on an open issue go in Scope Soup's
// records of the issue, the full list of each in a `links` line, so another machine reads them too (#187's wait for a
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
import { arrives, signal } from "../testing/arrives.ts";
import { createServer } from "./server.ts";

test("Related and Conflicts with on GitHub are a links line in the issue's record, with no comment: shown as kept there, read by another machine, removed from either Item", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3]);
  const github = (machine = "laptop-a") => createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine(machine), login: "scopesoup-bot" });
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
    assert.equal(fake.comments.get("1"), undefined);

    // Another machine, with a store of its own, reads them.
    const other = openStore(":memory:");
    try {
      await createSync({ store: other, hosts: [github("laptop-b")], intervalMs: 60_000, setTimer: () => () => {} }).refreshNow();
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
async function machine(fake: ReturnType<typeof fakeIssues>, name: string, change?: (host: ReturnType<typeof createGitHubHost>) => void, slow: { edited?: () => void; beforeSync?: () => Promise<void> } = {}) {
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine(name), login: "scopesoup-bot" });
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, setTimer: () => () => {} });
  await sync.refreshNow();
  const result = validateConfig({ project: "tides", machineName: name, repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  change?.(host);
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  let syncs = 0;
  const edit: NonNullable<typeof actions.editItem> = async (...args) => {
    const done = await actions.editItem!(...args);
    slow.edited?.();
    return done;
  };
  const server = createServer({ store, port: 0, hostEdit: { host: "github", edit, logsLinks: loggedLinkTypes(host.write) }, syncNow: async () => {
    syncs++;
    await slow.beforeSync?.();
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
      triage: { ready: true, size: "small", paths: [], decisions: [question], rewrite: "" },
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
  // The first sync goes on once the four links are written, so the later writes end while it runs.
  const written = signal();
  let edits = 0;
  const a = await machine(fake, "laptop-a", undefined, {
    edited: () => {
      if (++edits === 4) written.come();
    },
    beforeSync: () => arrives("the four links", written.came),
  });
  try {
    const before = a.syncs();
    const answers = await Promise.all(["2", "3", "4", "5"].map((id) => a.post("/api/item/link", { ref: "github:work:1", add: { type: "related", item: id } })));
    assert.deepEqual(answers, [200, 200, 200, 200]);
    assert.equal(edits, 4);
    assert.ok(a.syncs() - before < 4, `${a.syncs() - before} syncs`);
    assert.deepEqual(await a.links("1"), ["related 2", "related 3", "related 4", "related 5"]);
  } finally {
    await a.stop();
  }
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

test("an issue reopened on GitHub that closes a ring of waits: the board says the Items wait on each other and which link to remove, until it is removed (#422)", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3, 4]);
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, setTimer: () => () => {} });
  await sync.refreshNow();
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("; "));
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  const server = createServer({ store, port: 0, hostEdit: { host: "github", edit: actions.editItem!, logsLinks: loggedLinkTypes(host.write) }, syncNow: () => sync.refreshNow() });
  const base = (await server.start()).url;
  const post = async (path: string, body: unknown): Promise<{ status: number; error?: { code: string; message: string } }> => {
    const response = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
    return { status: response.status, ...((await response.json()) as object) };
  };
  const link = async (id: string, change: Record<string, unknown>): Promise<void> => assert.equal((await post("/api/item/link", { ref: `github:work:${id}`, ...change })).status, 200);
  const shown = async (id: string): Promise<Pick<ItemPage, "actor" | "waits" | "reason" | "ring">> => {
    const { actor, waits, reason, ring } = (await (await fetch(`${base}/api/item?ref=github:work:${id}`)).json()) as ItemPage;
    return { actor, ...(waits ? { waits } : {}), reason, ...(ring ? { ring } : {}) };
  };
  try {
    for (const id of ["1", "2", "3", "4"]) assert.equal((await post("/api/item/edit", { ref: `github:work:${id}`, lane: "todo" })).status, 200);
    await link("1", { add: { type: "blockedBy", item: "2" } });
    await link("2", { add: { type: "blockedBy", item: "3" } });
    await link("4", { add: { type: "blockedBy", item: "1" } });
    assert.equal((await post("/api/item/edit", { ref: "github:work:2", state: "done" })).status, 200);
    await link("3", { add: { type: "blockedBy", item: "1" } });
    const refused = await post("/api/item/edit", { ref: "github:work:2", state: "todo" });
    assert.deepEqual([refused.status, refused.error?.code], [409, "RING"]);
    assert.equal(fake.issues.get("2")!.state, "closed");

    fake.reopen(2);
    // Changed in #459: Scope Soup's close took `scopesoup:todo` off, so a reopen on GitHub alone is in Backlog; the person puts To do back
    // there too, so #2 is in To do as before.
    fake.issues.get("2")!.labels.push({ name: "scopesoup:todo" });
    await sync.refreshNow();
    const words = '#1, #2 and #3 wait on each other for good (#1 blocked by #2, #2 blocked by #3, #3 blocked by #1). Remove one of these links, such as "#3 blocked by #1".';
    for (const id of ["1", "2", "3"]) assert.deepEqual(await shown(id), { actor: "anyone", waits: "a link to remove", reason: words, ring: words }, id);
    // One that waits on the ring is not in it.
    assert.deepEqual(await shown("4"), { actor: "nobody", reason: "blocked by #1" });
    await link("3", { remove: { type: "blockedBy", item: "1" } });
    assert.deepEqual(await shown("1"), { actor: "nobody", reason: "blocked by #2" });
  } finally {
    await server.stop();
    store.close();
  }
});

test("closing the last sub-issue on GitHub frees its parent at the next poll, though GitHub does not touch the parent and the store lacks a sub-issue closed before", async () => {
  const fake = fakeIssues("harbour/tides", [1, 2, 3, 4]);
  for (const child of ["2", "3"]) fake.issues.get(child)!.parent_issue_url = `${ISSUES_API}/repos/harbour/tides/issues/1`;
  const close = (id: string, at: string): void => void Object.assign(fake.issues.get(id)!, { state: "closed", state_reason: "completed", closed_at: at, updated_at: at });
  // Closed before this machine first read the project: an open listing does not have it.
  close("2", "2026-11-20T09:00:00Z");
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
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
