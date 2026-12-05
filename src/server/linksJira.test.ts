// A Jira Item's links on its page (#368): Related and Duplicate of are issue links on Jira ("Relates", "Duplicate"), added, removed and
// read back through `POST /api/item/link`; Conflicts with stays in Scope Soup's record. The real adapter on the fake Jira; synthetic data.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { ItemPage } from "../core/views.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { Writable } from "../hosts/jira/testHost.ts";
import { createHostActions } from "../orchestrator/hostActions.ts";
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
  const server = createServer({ store, port: 0, now: () => new Date(w.clock.ms), hostEdit: { host: "jira", edit: actions.editItem!, links: w.write.keepsLinks! }, syncNow: () => sync.refreshNow() });
  return { w, store, server, base: (await server.start()).url };
}

const post = async (b: Board, body: unknown): Promise<{ status: number; message: string }> => {
  const response = await fetch(`${b.base}/api/item/link`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
  const answer = (await response.json()) as { message?: string; error?: { message: string } };
  return { status: response.status, message: answer.error?.message ?? answer.message ?? "" };
};
const page = async (b: Board, id: string): Promise<ItemPage> => (await (await fetch(`${b.base}/api/item?ref=jira:work:${id}`)).json()) as ItemPage;
const links = async (b: Board, id: string): Promise<string[]> => (await page(b, id)).links.filter((link) => link.side !== "blockedBy" && link.side !== "blocks").map((link) => `${link.side} ${link.item.ref.id} ${link.kept}`).sort();
/** The issue's links of `type` as the fake Jira keeps them: the other issue, and `>` when this issue is the outward side. */
const onJira = (b: Board, id: string, type: string): string[] =>
  (b.w.fake.issues.get(id)?.fields.issuelinks ?? []).filter((link) => link.type.name === type).map((link) => (link.outwardIssue ? `>${link.outwardIssue.key}` : `<${link.inwardIssue?.key}`)).sort();

for (const deployment of ["cloud", "datacenter"] as const) {
  describe(`links of a Jira ${deployment} Item (#368)`, { concurrency: 2 }, () => {
    test("Related is a Relates link: added, read from both issues, removed from either; the re-read must show it", async () => {
      const b = await board(deployment);
      try {
        assert.deepEqual((await page(b, "DEMO-3")).canLink?.keeps, ["blockedBy", "blocks", "related", "duplicateOf"]);
        // DEMO-1 and DEMO-2 are related already on Jira.
        assert.deepEqual(await links(b, "DEMO-1"), ["related DEMO-2 host"]);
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

    test("Duplicate of is a Duplicate link on an open issue, added and removed; Conflicts with stays in Scope Soup's record", async () => {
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
        assert.deepEqual(await links(b, "DEMO-5"), ["conflictsWith DEMO-3 scopesoup"]);
        assert.equal((b.w.fake.issues.get("DEMO-5")?.fields.issuelinks ?? []).length, 0);
      } finally {
        await b.server.stop();
        b.store.close();
      }
    });
  });
}
