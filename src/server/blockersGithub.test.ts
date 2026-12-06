// A GitHub Item's page shows the Items it blocks from GitHub's `dependencies/blocking`, with one request when it opens,
// and the board's change of its blockers is written through as dependencies. The real adapter on a fake GitHub; nothing
// reaches the network. All names are synthetic.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { ItemPage } from "../core/views.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { createHostActions } from "../orchestrator/hostActions.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";

const at = "2026-11-22T09:00:00Z";
const R = "/repos/harbour/tides/issues";
const fake = fakeIssues("harbour/tides", [1, 2, 3, 4]);
const work = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: { host: "github", kind: "work", id }, title: `Tide table ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: at, ...over });
const ref = (id: string): Ref => ({ host: "github", kind: "work", id });

let store: Store;
let server: ScopeSoupServer;
let base: string;

before(async () => {
  store = openStore(":memory:");
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true });
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  server = createServer({ store, port: 0, hostEdit: { host: "github", edit: actions.editItem! }, blocking: { host: "github", list: (item) => host.blocking(item) } });
  base = (await server.start()).url;
});

after(async () => {
  await server.stop();
  store.close();
});

const page = async (key: string): Promise<ItemPage> => (await (await fetch(`${base}/api/item?ref=${key}`)).json()) as ItemPage;

describe("a GitHub Item's dependencies on the board", () => {
  test("the page shows the Items it blocks as GitHub says, with one request", async () => {
    for (const id of ["1", "2", "3"]) store.put(work(id), "sync", at);
    // The store does not know yet that 2 is blocked by 1; GitHub does.
    fake.blockedBy.set("2", new Set([9001]));
    fake.clear();
    const shown = await page("github:work:1");
    assert.deepEqual(shown.blocks.map((other) => other.key), ["github:work:2"]);
    assert.deepEqual(fake.calls, [`GET ${R}/1/dependencies/blocking?per_page=100`]);
  });

  test("the board's change of the blockers adds and removes dependencies", async () => {
    store.put(work("4", { blockedBy: [ref("3")] }), "sync", at);
    fake.blockedBy.set("4", new Set([9003]));
    fake.clear();
    const response = await fetch(`${base}/api/item/edit`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: "github:work:4", blockedBy: ["#1"] }) });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(fake.calls.filter((call) => !call.startsWith("GET")), [`POST ${R}/4/dependencies/blocked_by`, `DELETE ${R}/4/dependencies/blocked_by/9003`]);
    assert.deepEqual([...fake.blockedBy.get("4")!], [9001]);
  });

  test("a change GitHub answers OK to but does not keep is refused, writes orchestrator.host_write_failed and leaves the store", async () => {
    store.put(work("3"), "sync", at);
    fake.dropsDependencies = true;
    const response = await fetch(`${base}/api/item/edit`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: "github:work:3", blockedBy: ["2"] }) });
    fake.dropsDependencies = false;
    assert.equal(response.status, 400);
    assert.match(((await response.json()) as { error: { message: string } }).error.message, /blocked by #2 not added/);
    const failed = store.eventsAfter(0, 10_000).filter((event) => event.kind === "orchestrator.host_write_failed" && event.subject === "github:work:3");
    assert.equal(failed.length, 1);
    assert.deepEqual(store.get<WorkItem>(ref("3"))?.blockedBy, []);
  });
});

const postJson = async (path: string, body: unknown): Promise<{ status: number; message: string }> => {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
  const answer = (await response.json()) as { message?: string; error?: { message: string } };
  return { status: response.status, message: answer.error?.message ?? answer.message ?? "" };
};

describe("a GitHub Item's links and parent on its page (#368, #365)", () => {
  test("Blocked by and Blocks are dependencies on GitHub; Related is kept in Scope Soup's record, and the page says where each is kept", async () => {
    for (const id of ["1", "2", "3", "4"]) store.put(work(id), "sync", at);
    fake.blockedBy.clear();
    fake.clear();
    assert.equal((await postJson("/api/item/link", { ref: "github:work:1", add: { type: "blocks", item: "#2" } })).status, 200);
    assert.deepEqual(fake.calls.filter((call) => !call.startsWith("GET")), [`POST ${R}/2/dependencies/blocked_by`]);
    assert.equal((await postJson("/api/item/link", { ref: "github:work:1", add: { type: "related", item: "3" } })).status, 200);
    assert.equal(fake.calls.filter((call) => !call.startsWith("GET")).length, 1, "Related writes nothing on GitHub");
    const shown = await page("github:work:1");
    assert.deepEqual(shown.canLink?.keeps, ["blockedBy", "blocks"]);
    assert.deepEqual(shown.links.map((link) => [link.side, link.item.ref.id, link.kept]).sort(), [["blocks", "2", "host"], ["related", "3", "scopesoup"]]);
    assert.deepEqual((await page("github:work:3")).links.filter((link) => link.side === "related").map((link) => [link.item.ref.id, link.kept]), [["1", "scopesoup"]]);
  });

  test("the parent is a sub-issue: set, moved with replace_parent and removed; GitHub's refusal is said as it came", async () => {
    for (const id of ["1", "2", "3"]) store.put(work(id), "sync", at);
    for (const issue of fake.issues.values()) issue.parent_issue_url = null;
    fake.clear();
    // The parent is a link (decision 175): added, edited (a remove and an add in one request) and removed.
    assert.equal((await postJson("/api/item/link", { ref: "github:work:3", add: { type: "parent", item: "1" } })).status, 200);
    store.put(work("3", { parent: ref("1") }), "sync", at);
    assert.equal((await postJson("/api/item/link", { ref: "github:work:3", remove: { type: "parent", item: "1" }, add: { type: "parent", item: "#2" } })).status, 200);
    store.put(work("3", { parent: ref("2") }), "sync", at);
    assert.equal((await postJson("/api/item/link", { ref: "github:work:2", remove: { type: "child", item: "3" } })).status, 200);
    store.put(work("3"), "sync", at);
    assert.deepEqual(fake.sent.filter((each) => each.call.includes("sub_issue")), [
      { call: `POST ${R}/1/sub_issues`, body: { sub_issue_id: 9003 } },
      { call: `POST ${R}/2/sub_issues`, body: { sub_issue_id: 9003, replace_parent: true } },
      { call: `DELETE ${R}/2/sub_issue`, body: { sub_issue_id: 9003 } },
    ]);
    fake.refusesSubIssues = true;
    const refused = await postJson("/api/item/link", { ref: "github:work:3", add: { type: "parent", item: "1" } });
    fake.refusesSubIssues = false;
    assert.equal(refused.status, 400);
    assert.match(refused.message, /Resource not accessible by personal access token/);
    // A loop is refused before anything is sent.
    store.put(work("1", { parent: ref("3") }), "sync", at);
    fake.clear();
    assert.equal((await postJson("/api/item/link", { ref: "github:work:3", add: { type: "parent", item: "1" } })).status, 409);
    assert.deepEqual(fake.calls.filter((call) => !call.startsWith("GET")), []);
  });
});
