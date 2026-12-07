// A Jira Item's links on its page (#368): Related and Duplicate of are issue links on Jira ("Relates", "Duplicate"), added, removed and
// read back through `POST /api/item/link`; Conflicts with, which Jira has no link for, goes in Scope Soup's log on the issue, where every
// machine reads it. The real adapter on the fake Jira; synthetic data.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { ItemPage } from "../core/views.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { Writable } from "../hosts/jira/testHost.ts";
import { conflictsOf, openChildrenOf } from "../core/links.ts";
import type { WorkItem } from "../model/types.ts";
import { createHostActions, loggedLinkTypes } from "../orchestrator/hostActions.ts";
import { openStore } from "../store/store.ts";
import type { Store } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createServer } from "./server.ts";
import type { ScopeSoupServer } from "./server.ts";

interface Board {
  w: Writable;
  store: Store;
  server: ScopeSoupServer;
  base: string;
}

async function board(deployment: "cloud" | "datacenter"): Promise<Board> {
  const w = writable(deployment);
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [w.host], intervalMs: 60_000, now: () => new Date(w.clock.ms), setTimer: () => () => {} });
  await sync.refreshNow();
  const result = validateConfig({ project: "demo", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const actions = createHostActions({ host: w.host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  const server = createServer({ store, port: 0, now: () => new Date(w.clock.ms), hostEdit: { host: "jira", edit: actions.editItem!, links: w.write.keepsLinks!, logsLinks: loggedLinkTypes(w.write) }, syncNow: () => sync.refreshNow() });
  return { w, store, server, base: (await server.start()).url };
}

const post = async (b: Board, body: unknown): Promise<{ status: number; message: string }> => {
  const response = await fetch(`${b.base}/api/item/link`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
  const answer = (await response.json()) as { message?: string; error?: { message: string } };
  return { status: response.status, message: answer.error?.message ?? answer.message ?? "" };
};
const page = async (b: Board, id: string): Promise<ItemPage> => (await (await fetch(`${b.base}/api/item?ref=jira:work:${id}`)).json()) as ItemPage;
const links = async (b: Board, id: string): Promise<string[]> => (await page(b, id)).links.filter((link) => !["blockedBy", "blocks", "parent", "child"].includes(link.side)).map((link) => `${link.side} ${link.item.ref.id} ${link.kept}`).sort();
/** The issue's links of `type` as the fake Jira keeps them: the other issue, and `>` when this issue is the outward side. */
const onJira = (b: Board, id: string, type: string): string[] =>
  (b.w.fake.issues.get(id)?.fields.issuelinks ?? []).filter((link) => link.type.name === type).map((link) => (link.outwardIssue ? `>${link.outwardIssue.key}` : `<${link.inwardIssue?.key}`)).sort();

for (const deployment of ["cloud", "datacenter"] as const) {
  describe(`links of a Jira ${deployment} Item (#368)`, { concurrency: 2 }, () => {
    test("Related is a Relates link: added, read from both issues, removed from either; the re-read must show it", async () => {
      const b = await board(deployment);
      try {
        assert.deepEqual((await page(b, "DEMO-3")).canLink?.keeps, ["blockedBy", "blocks", "related", "duplicateOf", "conflictsWith"]);
        // DEMO-1 and DEMO-2 are related already on Jira.
        assert.deepEqual(await links(b, "DEMO-1"), ["related DEMO-2 host"]);
        // The parent field is a link too (decision 175).
        assert.deepEqual((await page(b, "DEMO-5")).links.filter((link) => link.side === "parent").map((link) => link.item.ref.id), ["DEMO-1"]);
        const added = await post(b, { ref: "jira:work:DEMO-3", add: { type: "related", item: "DEMO-5" } });
        assert.equal(added.status, 200, added.message);
        assert.deepEqual(onJira(b, "DEMO-3", "Relates"), [">DEMO-5"]);
        assert.deepEqual(await links(b, "DEMO-3"), ["related DEMO-5 host"]);
        assert.deepEqual(await links(b, "DEMO-5"), ["related DEMO-3 host"]);
        // Removed from the other issue.
        assert.equal((await post(b, { ref: "jira:work:DEMO-5", remove: { type: "related", item: "DEMO-3" } })).status, 200);
        assert.deepEqual(onJira(b, "DEMO-3", "Relates"), []);
        assert.deepEqual(await links(b, "DEMO-3"), []);
      } finally {
        await b.server.stop();
        b.store.close();
      }
    });

    test("Duplicate of is a Duplicate link on an open issue, added and removed; Conflicts with is in Scope Soup's log, read on another machine too", async () => {
      const b = await board(deployment);
      try {
        const added = await post(b, { ref: "jira:work:DEMO-5", add: { type: "duplicateOf", item: "DEMO-3" } });
        assert.equal(added.status, 200, added.message);
        assert.deepEqual(onJira(b, "DEMO-5", "Duplicate"), [">DEMO-3"]);
        assert.deepEqual(onJira(b, "DEMO-3", "Duplicate"), ["<DEMO-5"]);
        assert.deepEqual(await links(b, "DEMO-5"), ["duplicateOf DEMO-3 host"]);
        assert.deepEqual(await links(b, "DEMO-3"), ["duplicatedBy DEMO-5 host"]);
        assert.equal((await page(b, "DEMO-5")).item.state, "todo");
        assert.equal((await post(b, { ref: "jira:work:DEMO-5", remove: { type: "duplicateOf", item: "DEMO-3" } })).status, 200);
        assert.deepEqual(onJira(b, "DEMO-5", "Duplicate"), []);
        assert.deepEqual(await links(b, "DEMO-5"), []);

        assert.equal((await post(b, { ref: "jira:work:DEMO-5", add: { type: "conflictsWith", item: "DEMO-3" } })).status, 200);
        assert.deepEqual(await links(b, "DEMO-5"), ["conflictsWith DEMO-3 log"]);
        assert.deepEqual(await links(b, "DEMO-3"), ["conflictsWith DEMO-5 log"]);
        assert.equal((b.w.fake.issues.get("DEMO-5")?.fields.issuelinks ?? []).length, 0);
        // Writing the property may not change the issue's `updated`, which another machine's listing goes by: a comment does (#377).
        assert.match(JSON.stringify(b.w.fake.comments["DEMO-5"] ?? []), /links of this issue that Jira has no link for: conflicts with DEMO-3/);
        // A request that changes nothing in the line writes no line and no comment; a comment that fails leaves the link written, with
        // an event that says so (#377).
        const comments = (): number => (b.w.fake.comments["DEMO-5"] ?? []).length;
        const had = comments();
        assert.equal((await post(b, { ref: "jira:work:DEMO-5", add: { type: "conflictsWith", item: "DEMO-3" } })).status, 200);
        assert.equal(comments(), had);
        b.w.fake.fail(/\/issue\/DEMO-5\/comment$/, 500, 1, "POST");
        assert.equal((await post(b, { ref: "jira:work:DEMO-5", add: { type: "conflictsWith", item: "DEMO-2" } })).status, 200);
        assert.deepEqual(await links(b, "DEMO-5"), ["conflictsWith DEMO-2 log", "conflictsWith DEMO-3 log"]);
        assert.equal(comments(), had);
        assert.match(b.store.eventsOfKinds(["orchestrator.host_write_failed"], 10).map((event) => String((event.data as { reason?: string }).reason)).join(" | "), /The links of DEMO-5 are in its log, but the comment .* could not be posted/);
        assert.equal((await post(b, { ref: "jira:work:DEMO-5", remove: { type: "conflictsWith", item: "DEMO-2" } })).status, 200);
        // Another machine, with a store of its own, reads it from the issue: its first implement step waits the same (decision 115).
        const other = openStore(":memory:");
        try {
          await createSync({ store: other, hosts: [b.w.host], intervalMs: 60_000, now: () => new Date(b.w.clock.ms), setTimer: () => () => {} }).refreshNow();
          const works = other.list<WorkItem>("work");
          const of = (id: string): string[] => conflictsOf(works.find((work) => work.ref.id === id)!, works, []).map((ref) => ref.id);
          assert.deepEqual([of("DEMO-5"), of("DEMO-3")], [["DEMO-3"], ["DEMO-5"]]);
        } finally {
          other.close();
        }
        assert.equal((await post(b, { ref: "jira:work:DEMO-3", remove: { type: "conflictsWith", item: "DEMO-5" } })).status, 200);
        assert.deepEqual(await links(b, "DEMO-5"), []);
      } finally {
        await b.server.stop();
        b.store.close();
      }
    });

    test("a parent Jira cannot keep is in Scope Soup's log (decision 175): set, changed, removed; the parent waits on it, and an Item never has two", async () => {
      const b = await board(deployment);
      const { fake } = b.w;
      const parent = async (id: string): Promise<string[]> => (await page(b, id)).links.filter((link) => link.side === "parent").map((link) => `${link.item.ref.id} ${link.kept}`);
      const onHost = (id: string): string | undefined => fake.issues.get(id)!.fields.parent?.key;
      const waits = (id: string): number => {
        const works = b.store.list<WorkItem>("work");
        return openChildrenOf(works.find((work) => work.ref.id === id)!, works).count;
      };
      try {
        const task = (await b.w.write.createWork!({ title: "Tide graph", lane: "todo" })).work.id;
        const other = (await b.w.write.createWork!({ title: "Moon phase", lane: "todo" })).work.id;
        const epic = (await b.w.another("laptop-b", { issueType: "Epic" }).write!.createWork!({ title: "An epic", lane: "todo" })).work.id;
        for (const id of [task, other, epic]) b.store.put((await b.w.host.work.getWork(b.w.ref(id)))!, "sync", new Date(b.w.clock.ms).toISOString());
        const ref = `jira:work:${task}`;
        // A Conflicts with in the same line stays, whichever is written last.
        assert.equal((await post(b, { ref, add: { type: "conflictsWith", item: "DEMO-3" } })).status, 200);
        // Set: a Task cannot be under a Task.
        const set = await post(b, { ref, add: { type: "parent", item: other } });
        assert.equal(set.status, 200, set.message);
        assert.equal(onHost(task), undefined);
        assert.deepEqual(await parent(task), [`${other} log`]);
        assert.deepEqual((await page(b, other)).links.map((link) => `${link.side} ${link.item.ref.id} ${link.kept}`), [`child ${task} log`]);
        assert.match(JSON.stringify(fake.comments[task] ?? []), new RegExp(`child of ${other}`));
        assert.equal(waits(other), 1);
        assert.equal((await post(b, { ref, add: { type: "conflictsWith", item: "DEMO-2" } })).status, 200);
        assert.deepEqual(await parent(task), [`${other} log`]);
        assert.deepEqual(await links(b, task), ["conflictsWith DEMO-2 log", "conflictsWith DEMO-3 log"]);
        // Two parents are refused as on any host.
        assert.equal((await post(b, { ref, add: { type: "parent", item: "DEMO-3" } })).status, 409);
        // Changed from one Jira cannot keep to another.
        assert.equal((await post(b, { ref, remove: { type: "parent", item: other }, add: { type: "parent", item: "DEMO-3" } })).status, 200);
        assert.deepEqual([await parent(task), waits(other)], [["DEMO-3 log"], 0]);
        // Any other failure is an error, and the parent stays.
        fake.fail(new RegExp(`/issue/${task}$`), 503, 1, "PUT");
        assert.equal((await post(b, { ref, remove: { type: "parent", item: "DEMO-3" }, add: { type: "parent", item: other } })).status, 400);
        assert.deepEqual(await parent(task), ["DEMO-3 log"]);
        if (deployment === "cloud") {
          // To one Jira keeps (a Task under an Epic): the log's is cleared. Back: Jira's is.
          const kept = await post(b, { ref, remove: { type: "parent", item: "DEMO-3" }, add: { type: "parent", item: epic } });
          assert.equal(kept.status, 200, kept.message);
          assert.deepEqual([onHost(task), await parent(task)], [epic, [`${epic} host`]]);
          assert.equal((await b.w.write.editWork!(b.w.ref(task), { parent: null })) !== undefined, true);
          assert.equal((await b.w.host.work.getWork(b.w.ref(task)))?.parent, undefined);
          await b.w.write.editWork!(b.w.ref(task), { parent: b.w.ref(epic) });
          await b.w.write.editWork!(b.w.ref(task), { parent: b.w.ref(other) });
          assert.equal(onHost(task), undefined);
          assert.equal((await b.w.host.work.getWork(b.w.ref(task)))?.parent?.id, other);
          // A parent set on Jira itself wins over the log's, and removing it clears both.
          fake.issues.get(task)!.fields.parent = { id: "1", key: epic, fields: {} } as never;
          const read = (await b.w.host.work.getWork(b.w.ref(task)))!;
          assert.deepEqual([read.parent?.id, read.parentInLog], [epic, undefined]);
        } else await b.w.write.editWork!(b.w.ref(task), { parent: b.w.ref(other) });
        await b.w.write.editWork!(b.w.ref(task), { parent: null });
        assert.equal((await b.w.host.work.getWork(b.w.ref(task)))?.parent, undefined);
        assert.equal(onHost(task), undefined);
        // A parent that is not there is refused, not kept in the log.
        await assert.rejects(b.w.write.editWork!(b.w.ref(task), { parent: b.w.ref("DEMO-999") }), /Could not find issue/);
        assert.equal((await b.w.host.work.getWork(b.w.ref(task)))?.parent, undefined);
      } finally {
        await b.server.stop();
        b.store.close();
      }
    });
  });
}
