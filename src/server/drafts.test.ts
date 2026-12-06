// Approve and Deny of draft Items (decision 172) over HTTP. On a meta branch project Approve clears the mark; on a GitHub project it
// moves the draft there (one issue, made only then) and keeps its link to the Item it was proposed from; Deny closes it as abandoned,
// in History. All names are synthetic; the meta branch is the simulator's in memory and GitHub is the fake one.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildActivity } from "../core/activity.ts";
import type { BoardView, ItemPage } from "../core/views.ts";
import { createGitHubHost } from "../hosts/github/index.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Host } from "../ports/host.ts";
import { proposeDrafts } from "../orchestrator/drafts.ts";
import { MetaRemote, metaHost } from "../sim/metaHost.ts";
import { readLinks } from "../store/links.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { DraftsPort } from "./drafts.ts";
import { createServer } from "./server.ts";

const AT = "2026-11-25T10:00:00.000Z";

/** A board over the store, with the drafts on an in-memory meta branch; `syncNow` reads every host into the store. */
async function setUp(options: { moveTo?: (meta: Host) => DraftsPort["moveTo"]; approveOff?: string; hosts?: Host[] } = {}) {
  const store = openStore(":memory:");
  const meta = metaHost({ remote: new MetaRemote(), machine: "laptop-a", idPrefix: "D", now: () => AT });
  const hosts = [meta, ...(options.hosts ?? [])];
  const syncNow = async () => {
    for (const host of hosts) for (const work of (await host.work!.listWork()).items) store.put(work, "sync", AT);
  };
  const moveTo = options.moveTo?.(meta);
  const server = createServer({
    store, port: 0, syncNow,
    drafts: { host: meta.info.id, write: meta.write!, ...(moveTo ? { moveTo } : {}), ...(options.approveOff ? { approveOff: options.approveOff } : {}) },
  });
  const base = (await server.start()).url;
  const call = async (path: string, person?: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers: Record<string, string> = person ? { "X-ScopeSoup-Person": person } : {};
    const response = await fetch(base + path, body === undefined ? { headers } : { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const propose = async (from: Ref, titles: string[]) => {
    const made = await proposeDrafts(store, { host: meta.info.id, write: meta.write!, read: (ref) => meta.work!.getWork(ref) }, from, "reviewer", titles.map((title) => ({ title, description: `Why ${title}.`, verification: "It is done." })), { at: AT, actor: "orchestrator" });
    return made.made.map((each) => refKey(each.ref));
  };
  return { store, meta, call, propose, syncNow, stop: () => server.stop() };
}

const activity = (store: Store) => buildActivity({ works: store.list<WorkItem>("work"), changes: [], sessions: [], batches: [], events: store.eventsAfter(0, 1000), settings: [] }, AT).rows.map((row) => `${row.who}: ${row.text}`);

describe("draft Items on a meta branch project", { concurrency: 1 }, () => {
  test("a draft is in every person's Your turn and opens its Item page; Approve needs a person and clears the mark; the link stays", async () => {
    const s = await setUp();
    try {
      const source: Ref = { host: "metaBranch", kind: "work", id: "A-1" };
      s.store.put({ ref: source, title: "Parse tide tables", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT }, "sync", AT);
      const [key] = await s.propose(source, ["Tidy the parser"]);
      for (const person of ["mira", "ola"]) {
        const board = (await s.call("/api/board", person)).body as unknown as BoardView;
        assert.deepEqual(board.yourTurn.map((card) => [card.key, card.reason]), [[key, "Approve, edit or deny this draft the reviewer of A-1 proposed"]]);
      }
      const page = (await s.call(`/api/item?ref=${encodeURIComponent(key!)}`, "mira")).body as unknown as ItemPage;
      assert.deepEqual([page.item.draft?.role, page.item.draft && "key" in page.item.draft.from ? page.item.draft.from.key : undefined], ["reviewer", refKey(source)]);
      assert.equal((await s.call("/api/item/draft", undefined, { ref: key, action: "approve" })).status, 400);
      const done = await s.call("/api/item/draft", "mira", { ref: key, action: "approve" });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      const approved = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!;
      assert.deepEqual([approved.draft, approved.backlog, approved.state, approved.proposedBy?.item.id], [undefined, true, "todo", "A-1"]);
      const after = (await s.call(`/api/item?ref=${encodeURIComponent(key!)}`, "mira")).body as unknown as ItemPage;
      assert.deepEqual(after.links.map((link) => [link.side, link.item.label, link.by]), [["related", "A-1", "the reviewer, which proposed this draft"]]);
      const again = await s.call("/api/item/draft", "ola", { ref: key, action: "deny" });
      assert.deepEqual([again.status, (again.body.error as { code: string }).code], [409, "NOT_A_DRAFT"]);
      assert.ok(activity(s.store).includes("mira: Approved the draft: Tidy the parser"), activity(s.store).join("\n"));
    } finally {
      await s.stop();
    }
  });

  test("Deny closes it as abandoned, in its history and in History; a pick to start or claim a draft is refused", async () => {
    const s = await setUp();
    try {
      const [key, other] = await s.propose({ host: "metaBranch", kind: "work", id: "A-1" }, ["Document the cache", "Split the importer"]);
      const page = (await s.call(`/api/item?ref=${encodeURIComponent(other!)}`, "mira")).body as unknown as ItemPage;
      const pick = await s.call("/api/item/pick", "mira", { ref: other, seen: page.item.stamp, steps: [{ kind: "move", to: "triage" }] });
      assert.deepEqual([pick.status, (pick.body.error as { message: string }).message], [409, "D-2 is a draft: approve it first."]);
      const denied = await s.call("/api/item/draft", "ola", { ref: key, action: "deny" });
      assert.equal(denied.status, 200, JSON.stringify(denied.body));
      const closed = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!;
      assert.deepEqual([closed.state, closed.draft], ["abandoned", undefined]);
      assert.match(closed.history?.at(-1)?.text ?? "", /^Changed state \(draft denied\)\./);
      assert.ok(activity(s.store).includes("ola: Denied the draft: Document the cache"), activity(s.store).join("\n"));
      assert.equal((await s.call("/api/item/draft", "ola", { ref: "metaBranch:work:nope", action: "deny" })).status, 404);
    } finally {
      await s.stop();
    }
  });
});

describe("draft Items on a GitHub project", { concurrency: 1 }, () => {
  const github = () => {
    const fake = fakeIssues("harbour/tides", [7]);
    Object.assign(fake.issues.get("7")!, { title: "Parse tide tables" });
    const host = createGitHubHost({ token: "ghp-synthetic", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, machine: "laptop-a" });
    return { fake, host };
  };

  test("nothing reaches GitHub before Approve; Approve makes exactly one issue, closes the draft and keeps the link to its source", async () => {
    const { fake, host } = github();
    const links: [string, string][] = [];
    const s = await setUp({ hosts: [host], moveTo: () => ({ kind: "github", host, link: async (item, source) => void links.push([refKey(item), refKey(source)]) }) });
    try {
      await s.syncNow();
      const issues = fake.issues.size;
      const [key] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser"]);
      assert.equal(fake.issues.size, issues, "a draft is not on GitHub");
      assert.equal(fake.calls.some((call) => call.startsWith("POST")), false);
      const done = await s.call("/api/item/draft", "mira", { ref: key, action: "approve" });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(fake.issues.size, issues + 1, "exactly one issue");
      const made = done.body.ref as string;
      const issue = fake.issues.get(made.split(":").pop()!)!;
      assert.equal(issue.title, "Tidy the parser");
      assert.match(issue.body ?? "", /Found while working on #7\./);
      assert.match(issue.body ?? "", /Moved from Scope Soup's meta branch: Item D-1\.$/);
      assert.deepEqual(links, [[made, "github:work:7"]]);
      assert.deepEqual(readLinks(s.store).map((link) => [link.from, link.type, link.to]), [[made, "related", "github:work:7"]]);
      const draft = s.store.list<WorkItem>("work").find((work) => refKey(work.ref) === key)!;
      assert.deepEqual([draft.state, draft.draft], ["abandoned", undefined]);
      // Approve again: it is no draft any more, and nothing more is made.
      assert.equal((await s.call("/api/item/draft", "mira", { ref: key, action: "approve" })).status, 409);
      assert.equal(fake.issues.size, issues + 1);
    } finally {
      await s.stop();
    }
  });

  test("with writes off on GitHub, Approve says why and Deny still works", async () => {
    const s = await setUp({ approveOff: "Approve moves a draft to GitHub, and writes there are off." });
    try {
      const [key] = await s.propose({ host: "github", kind: "work", id: "7" }, ["Tidy the parser"]);
      const refused = await s.call("/api/item/draft", "mira", { ref: key, action: "approve" });
      assert.deepEqual([refused.status, (refused.body.error as { code: string }).code], [403, "READ_ONLY"]);
      assert.equal((await s.call("/api/item/draft", "mira", { ref: key, action: "deny" })).status, 200);
    } finally {
      await s.stop();
    }
  });
});
