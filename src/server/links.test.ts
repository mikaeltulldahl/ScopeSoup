// The Item page's relationships and hierarchy (#368, #365): a person adds, changes and removes links of any type and the parent,
// written to the meta branch of a real temporary repository; a triage's proposal shows only on its own Item and, accepted, on both.
// All names and texts are synthetic.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ItemPage } from "../core/views.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { MetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import type { Decision, Job } from "../orchestrator/jobs.ts";
import { loadJobs, saveJobs } from "../orchestrator/jobs.ts";
import { readLinks } from "../store/links.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";

const META = "refs/scopesoup/meta";
let repo: TestRepo;
let host: MetaBranchHost;
let store: Store;
let server: ScopeSoupServer;
let base: string;
let tick = 0;
const clock = (): string => new Date(Date.parse("2026-11-18T09:00:00Z") + 60_000 * tick++).toISOString();

before(async () => {
  repo = createTestRepo();
  repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  host = createMetaBranchHost({ repoDir: repo.dir, allowWrites: true, remote: null, person: { name: "Test Person", email: "test.person@example.invalid" }, machine: "laptop-a", idPrefix: "A", now: clock });
  store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
  server = createServer({ store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => sync.refreshNow() });
  base = (await server.start()).url;
});

after(async () => {
  await server.stop();
  await host.stop();
  store.close();
  repo.cleanup();
});

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const page = async (ref: string): Promise<ItemPage> => (await (await fetch(`${base}/api/item?ref=${ref}`)).json()) as ItemPage;
const make = async (title: string, extra: Record<string, unknown> = {}): Promise<string> => {
  const made = await post("/api/items", { title, ...extra });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return made.body.ref as string;
};
const idOf = (ref: string): string => ref.split(":").pop()!;
const header = (ref: string): string => repo.git(["show", `${META}:items/${idOf(ref)}/item.md`]);
const linksOn = async (ref: string): Promise<string[]> => (await page(ref)).links.map((link) => `${link.side} ${link.item.ref.id}${link.kept === "scopesoup" ? " (scopesoup)" : ""}${link.by ? ` by ${link.by}` : ""}`);

test("a person adds, changes and removes every link type; each is on the meta branch and reads from both Items", async () => {
  const a = await make("Tide table");
  const b = await make("Harbour list");
  const c = await make("Wind arrows");
  for (const [type, other] of [["blockedBy", b], ["related", c], ["conflictsWith", b], ["duplicateOf", c]] as const) {
    const added = await post("/api/item/link", { ref: a, add: { type, item: idOf(other) } });
    assert.equal(added.status, 200, JSON.stringify(added.body));
  }
  // Blocks is the other side of Blocked by: written on the other Item.
  assert.equal((await post("/api/item/link", { ref: c, add: { type: "blocks", item: idOf(b) } })).status, 200);
  assert.match(header(a), new RegExp(`^blockedBy: ${idOf(b)}$`, "m"));
  assert.match(header(a), new RegExp(`^related: ${idOf(c)}$`, "m"));
  assert.match(header(a), new RegExp(`^conflictsWith: ${idOf(b)}$`, "m"));
  assert.match(header(a), new RegExp(`^duplicateOf: ${idOf(c)}$`, "m"));
  assert.match(header(b), new RegExp(`^blockedBy: ${idOf(c)}$`, "m"));
  assert.deepEqual(await linksOn(a), [`blockedBy ${idOf(b)} by Ada`, `related ${idOf(c)} by Ada`, `conflictsWith ${idOf(b)} by Ada`, `duplicateOf ${idOf(c)} by Ada`]);
  assert.deepEqual(await linksOn(b), [`blockedBy ${idOf(c)} by Ada`, `blocks ${idOf(a)} by Ada`, `conflictsWith ${idOf(a)} by Ada`]);
  assert.deepEqual(await linksOn(c), [`related ${idOf(a)} by Ada`, `duplicatedBy ${idOf(a)} by Ada`, `blocks ${idOf(b)} by Ada`]);
  assert.deepEqual((await page(a)).canLink?.keeps, ["blockedBy", "blocks", "duplicateOf", "conflictsWith", "related"]);

  // A change is a remove and an add in one request; Related is removed from either Item.
  assert.equal((await post("/api/item/link", { ref: a, remove: { type: "conflictsWith", item: idOf(b) }, add: { type: "related", item: idOf(b) } })).status, 200);
  assert.equal((await post("/api/item/link", { ref: c, remove: { type: "related", item: idOf(a) } })).status, 200);
  assert.equal((await post("/api/item/link", { ref: a, remove: { type: "duplicateOf", item: idOf(c) } })).status, 200);
  assert.deepEqual(await linksOn(a), [`blockedBy ${idOf(b)} by Ada`, `related ${idOf(b)} by Ada`]);
  assert.doesNotMatch(header(a), /duplicateOf|conflictsWith/);
  assert.equal(readLinks(store).length, 3);
});

test("links that would make a ring, link an Item to itself or name an unknown Item are refused, and nothing is written", async () => {
  const a = await make("Moon phase");
  const b = await make("Sunrise times");
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "blockedBy", item: idOf(b) } })).status, 200);
  const ring = await post("/api/item/link", { ref: b, add: { type: "blockedBy", item: idOf(a) } });
  assert.equal(ring.status, 409);
  assert.match(String((ring.body.error as { message: string }).message), /would make the two wait on each other/);
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "blocks", item: idOf(b) } })).status, 409);
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "related", item: idOf(a) } })).status, 400);
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "related", item: "A-999" } })).status, 404);
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "parentOf", item: idOf(b) } })).status, 400);
  assert.doesNotMatch(header(b), /blockedBy/);
});

test("the parent: set when made, changed, removed on the Item page; a loop is refused; the parent's page lists its children", async () => {
  const top = await make("First-run screens");
  const other = await make("Settings screens");
  const child = await make("Welcome tour", { parent: idOf(top) });
  const grandchild = await make("Tour illustration", { parent: idOf(child) });
  assert.equal((await post("/api/items", { title: "Orphan", parent: "A-999" })).status, 404);
  assert.match(header(child), new RegExp(`^parent: ${idOf(top)}$`, "m"));
  const topPage = await page(top);
  assert.deepEqual(topPage.children.map((each) => [each.ref.id, each.title, each.state]), [[idOf(child), "Welcome tour", "todo"]]);
  assert.equal((await page(grandchild)).item.parent?.ref.id, idOf(child));

  // A loop: the Item under its own grandchild, or under itself.
  const loop = await post("/api/item/edit", { ref: top, parent: idOf(grandchild) });
  assert.equal(loop.status, 409, JSON.stringify(loop.body));
  assert.equal((await post("/api/item/edit", { ref: top, parent: idOf(top) })).status, 409);
  assert.doesNotMatch(header(top), /^parent:/m);

  assert.equal((await post("/api/item/edit", { ref: child, parent: idOf(other) })).status, 200);
  assert.deepEqual((await page(other)).children.map((each) => each.ref.id), [idOf(child)]);
  assert.deepEqual((await page(top)).children, []);
  assert.equal((await post("/api/item/edit", { ref: child, parent: "" })).status, 200);
  assert.doesNotMatch(header(child), /^parent:/m);
  assert.equal((await page(child)).item.parent, undefined);
});

test("a triage's proposal shows only on its own Item; accepted, the link is written and shows on both, made by triage", async () => {
  const a = await make("Offline table", { body: "Show the last table." });
  const b = await make("Offline harbour");
  const subject = { host: "metaBranch", kind: "work" as const, id: idOf(a) };
  const other = { host: "metaBranch", kind: "work" as const, id: idOf(b) };
  const at = clock();
  const question: Decision = {
    question: `Triage proposes a link: ${idOf(a)} is blocked by ${idOf(b)} "Offline harbour".`,
    options: [{ label: "Accept", description: "The link is kept." }, { label: "Reject", description: "No link." }],
    recommendation: "Accept", context: "Needs the harbour first.",
    link: { type: "blockedBy", item: other, reason: "Needs the harbour first." },
  };
  const job: Job = {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], hidesDecision: false, decision: question, decisions: [question], rewrite: "Show the last table fetched." },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: "Show the last table.", text: "Show the last table fetched.", questions: [question], round: 1 } } },
  };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [a]: job }));

  const asked = await page(a);
  assert.deepEqual(asked.proposals.map((each) => [each.index, each.type, each.item.ref.id, each.reason]), [[0, "blockedBy", idOf(b), "Needs the harbour first."]]);
  assert.deepEqual(asked.links, []);
  assert.deepEqual((await page(b)).proposals, []);

  const accepted = await post("/api/rewrite", { ref: a, parkedAt: at, answers: ["Accept"], action: "accept" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.match(header(a), new RegExp(`^blockedBy: ${idOf(b)}$`, "m"));
  assert.deepEqual(await linksOn(a), [`blockedBy ${idOf(b)} by triage, accepted by Ada`]);
  assert.deepEqual(await linksOn(b), [`blocks ${idOf(a)} by triage, accepted by Ada`]);
  assert.equal((await page(a)).links[0]?.reason, "Needs the harbour first.");
});
