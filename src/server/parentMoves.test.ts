// A parent's move takes its open children with it (#362), against a real temporary repository whose meta branch is written by the
// meta branch host. All names and texts are synthetic.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { BoardView, ItemPage } from "../core/views.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { MetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";
import { loadJobs, saveJobs, atStep, pickedFor } from "../orchestrator/jobs.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { childPlan, openDescendants } from "./moves.ts";

let repo: TestRepo;
let host: MetaBranchHost;
let store: Store;
let server: ScopeSoupServer;
let readOnly: ScopeSoupServer;
let base: string;
let readOnlyBase: string;
let agentsBase: string;
let agents: ScopeSoupServer;
let tick = 0;
let refresh: () => Promise<unknown>;
const clock = (): string => new Date(Date.parse("2026-11-18T09:00:00Z") + 60_000 * tick++).toISOString();

before(async () => {
  repo = createTestRepo();
  repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  host = createMetaBranchHost({ repoDir: repo.dir, allowWrites: true, remote: null, person: { name: "Test Person", email: "test.person@example.invalid" }, machine: "laptop-a", idPrefix: "A", now: clock });
  store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
  refresh = () => sync.refreshNow();
  server = createServer({ store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => sync.refreshNow() });
  readOnly = createServer({ store, port: 0 });
  // The same Items on a server that runs agents (a configuration, level 3): the moves of the State menu.
  agents = createServer({ store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => sync.refreshNow(), configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 3 }) });
  agentsBase = (await agents.start()).url;
  base = (await server.start()).url;
  readOnlyBase = (await readOnly.start()).url;
});

after(async () => {
  await server.stop();
  await readOnly.stop();
  await agents.stop();
  await host.stop();
  store.close();
  repo.cleanup();
});

async function post(path: string, body: unknown, origin?: string, at = base): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(at + path, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada", ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const getJson = async <T>(path: string, at = base): Promise<T> => (await (await fetch(at + path)).json()) as T;


const pageOf = (ref: string) => getJson<ItemPage>(`/api/item?ref=${ref}`, agentsBase);
const ids = (list: unknown): string[] => (list as string[]).slice().sort();

/** An Item (a child of `parent` when given) made on the meta branch, in Backlog. */
async function make(title: string, parent?: Ref): Promise<{ ref: Ref; key: string }> {
  const made = await host.write!.createWork!({ title, ...(parent ? { parent } : {}) });
  await refresh();
  return { ref: made.work, key: `metaBranch:work:${made.work.id}` };
}

async function pick(key: string, steps: object[], extra: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  return post("/api/item/pick", { ref: key, seen: (await pageOf(key)).item.stamp, steps, ...extra }, undefined, agentsBase);
}

test("a parent moved to To do takes its open children, the whole subtree, and not the done one; a child moves alone", async () => {
  const parent = await make("Fit the shelves");
  const one = await make("Cut the boards", parent.ref);
  const two = await make("Sand the boards", parent.ref);
  const grand = await make("Buy sandpaper", two.ref);
  const done = await make("Measure the wall", parent.ref);
  await host.write!.editWork!(done.ref, { state: "done" });
  await refresh();

  // A child alone moves alone.
  assert.equal((await pick(one.key, [{ kind: "lane", lane: "todo" }])).status, 200);
  assert.equal((await pageOf(two.key)).lane, "backlog");
  assert.equal((await pageOf(parent.key)).lane, "backlog");
  assert.equal((await pageOf(one.key)).lane, "todo");
  // Back to Backlog for the next step.
  assert.equal((await pick(one.key, [{ kind: "lane", lane: "backlog" }])).status, 200);

  const moved = await pick(parent.key, [{ kind: "lane", lane: "todo" }]);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(ids((moved.body.children as { moved: string[] }).moved), ids([one.ref.id, two.ref.id, grand.ref.id]));
  // In To do; one with an open child of its own waits on it there, in Blocked (decision 175).
  for (const each of [parent, one, two, grand]) assert.ok(["todo", "blocked"].includes((await pageOf(each.key)).lane ?? ""), each.key);
  assert.equal((await pageOf(parent.key)).lane, "blocked");
  assert.notEqual((await pageOf(done.key)).lane, "todo");
  const history = store.eventsOfKinds(["person.moved"], 20).map((event) => String((event.data as { reason?: string }).reason));
  assert.ok(history.some((text) => /moved .* to To do; its open children: .*came along/.test(text) && text.includes(grand.ref.id)), history.join(" | "));
});

test("the plan for a child: a held one stays with why, one already there is skipped, one under way is never moved (#362)", () => {
  const child = (over: Partial<WorkItem> = {}): WorkItem => ({ ref: { host: "metaBranch", kind: "work", id: "C-1" }, title: "Child", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: "2026-11-18T09:00:00Z", ...over });
  const at = Date.parse("2026-11-18T09:00:00Z");
  assert.deepEqual(childPlan("todo", child({ backlog: true, holder: { actor: { id: "ada", name: "Ada" } } }), false, at), { stays: "held by Ada" });
  assert.deepEqual(childPlan("todo", child({ backlog: true }), false, at), { steps: [{ kind: "lane", lane: "todo" }] });
  assert.deepEqual(childPlan("todo", child(), false, at), { already: true });
  assert.deepEqual(childPlan("todo", child(), true, at), { already: true });
  assert.deepEqual(childPlan("todo", child({ backlog: true }), true, at), { stays: "under way in Backlog" });
  assert.deepEqual(childPlan("triage", child(), true, at), { stays: "under way" });
  assert.deepEqual(childPlan("triage", child({ backlog: true }), false, at), { steps: [{ kind: "move", to: "triage" }] });
  assert.deepEqual(childPlan("backlog", child({ backlog: true }), false, at), { already: true });
  assert.deepEqual(childPlan("backlog", child(), true, at), { stays: "under way" });
  assert.deepEqual(childPlan("backlog", child(), false, at), { steps: [{ kind: "lane", lane: "backlog" }] });
  assert.deepEqual(openDescendants([child(), child({ ref: { host: "metaBranch", kind: "work", id: "C-2" }, parent: child().ref }), child({ ref: { host: "metaBranch", kind: "work", id: "C-3" }, parent: child().ref, state: "done" })], child().ref).map((each) => each.ref.id), ["C-2"]);
});

test("a parent put back in Backlog leaves a child under way running, with no question, and takes the idle one", async () => {
  const parent = await make("Tile the floor");
  const running = await make("Lay the tiles", parent.ref);
  const idle = await make("Order the grout", parent.ref);
  assert.equal((await pick(parent.key, [{ kind: "lane", lane: "todo" }])).status, 200);
  saveJobs(store, { ...loadJobs(store), [running.key]: { item: running.ref, workspace: "w", branch: "scopesoup/x", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("implement", { is: "running", session: "s9" }) } });

  const moved = await pick(parent.key, [{ kind: "lane", lane: "backlog" }]);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const children = moved.body.children as { moved: string[]; stayed: { item: string; why: string }[] };
  assert.deepEqual(children.moved, [idle.ref.id]);
  assert.deepEqual(children.stayed, [{ item: running.ref.id, why: "under way" }]);
  assert.equal((await pageOf(parent.key)).lane, "backlog");
  assert.equal((await pageOf(idle.key)).lane, "backlog");
  assert.notEqual((await pageOf(running.key)).lane, "backlog");
  assert.ok(loadJobs(store)[running.key], "its job runs on");
  assert.equal(pickedFor(loadJobs(store)[running.key], "todo"), undefined);
});

test("a parent moved to To do or to triage leaves a child under way running and takes the others (#362)", async () => {
  const parent = await make("Plant the hedge");
  const running = await make("Dig the trench", parent.ref);
  const idle = await make("Order the plants", parent.ref);
  saveJobs(store, { ...loadJobs(store), [running.key]: { item: running.ref, workspace: "w", branch: "scopesoup/x", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("implement", { is: "running", session: "s9" }) } });
  await refresh();

  const toTodo = await pick(parent.key, [{ kind: "lane", lane: "todo" }]);
  assert.equal(toTodo.status, 200, JSON.stringify(toTodo.body));
  assert.deepEqual((toTodo.body.children as { moved: string[] }).moved, [idle.ref.id]);
  assert.equal((await pageOf(idle.key)).lane, "todo");
  assert.ok(loadJobs(store)[running.key], "its job runs on");
  assert.equal(pickedFor(loadJobs(store)[running.key], "todo"), undefined);

  // Triage again on a parent in Backlog (no job of its own): the child under way stays, the idle one goes to triage.
  const other = await make("Mulch the beds");
  const busy = await make("Spread the mulch", other.ref);
  const waiting = await make("Buy the mulch", other.ref);
  saveJobs(store, { ...loadJobs(store), [busy.key]: { item: busy.ref, workspace: "w2", branch: "scopesoup/y", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("implement", { is: "running", session: "s10" }) } });
  await refresh();
  const again = await pick(other.key, [{ kind: "move", to: "triage" }]);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const children = again.body.children as { moved: string[]; stayed: { item: string; why: string }[] };
  assert.deepEqual(children.stayed, [{ item: busy.ref.id, why: "under way" }]);
  assert.deepEqual(children.moved, [waiting.ref.id]);
  assert.equal(loadJobs(store)[waiting.key]?.pick?.to, "triage");
  assert.equal(loadJobs(store)[busy.key]?.pick, undefined);
});

async function edit(key: string, lane: "backlog" | "todo"): Promise<{ status: number; body: Record<string, unknown> }> {
  return post("/api/item/edit", { ref: key, seen: (await pageOf(key)).item.stamp, lane }, undefined, agentsBase);
}

test("the State menu's lane edit to Backlog takes the idle child and leaves a running child where it is (J5, #390)", async () => {
  const parent = await make("Paint the fence");
  const running = await make("Sand the fence", parent.ref);
  const idle = await make("Buy the paint", parent.ref);
  assert.equal((await pick(parent.key, [{ kind: "lane", lane: "todo" }])).status, 200);
  saveJobs(store, { ...loadJobs(store), [running.key]: { item: running.ref, workspace: "w", branch: "scopesoup/x", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("implement", { is: "running", session: "s9" }) } });
  await refresh();

  const moved = await edit(parent.key, "backlog");
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const children = moved.body.children as { moved: string[]; stayed: { item: string; why: string }[] };
  assert.deepEqual(children.moved, [idle.ref.id]);
  assert.deepEqual(children.stayed, [{ item: running.ref.id, why: "under way" }]);
  assert.equal((await pageOf(parent.key)).lane, "backlog");
  assert.equal((await pageOf(idle.key)).lane, "backlog");
  assert.notEqual((await pageOf(running.key)).lane, "backlog");
  assert.ok(loadJobs(store)[running.key], "its job runs on");
});

test("the State menu's lane edit to To do takes the idle child and leaves a running child where it is (J5, #390)", async () => {
  const parent = await make("Oil the deck");
  const running = await make("Clean the deck", parent.ref);
  const idle = await make("Buy the oil", parent.ref);
  saveJobs(store, { ...loadJobs(store), [running.key]: { item: running.ref, workspace: "w", branch: "scopesoup/x", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("implement", { is: "running", session: "s9" }) } });
  await refresh();
  const runningLane = (await pageOf(running.key)).lane;

  const moved = await edit(parent.key, "todo");
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual((moved.body.children as { moved: string[] }).moved, [idle.ref.id]);
  // In To do, where it waits on its open children (decision 175).
  assert.equal((await pageOf(parent.key)).lane, "blocked");
  assert.equal((await pageOf(idle.key)).lane, "todo");
  assert.equal((await pageOf(running.key)).lane, runningLane);
  assert.ok(loadJobs(store)[running.key], "its job runs on");
});

test("a move over the API to To do takes the idle child as a pick does, and leaves a running child where it is; one to triage is the parent's alone (J5, J1, #390)", async () => {
  const at = "2026-11-18T09:00:00Z";
  const move = async (key: string, to: string) => post("/api/item/move", { ref: key, to, seen: (await pageOf(key)).item.stamp }, undefined, agentsBase);
  const parent = await make("Mend the gate");
  const running = await make("Straighten the hinge", parent.ref);
  const idle = await make("Buy the screws", parent.ref);
  // The parent in To do with its triage done, and the children still in Backlog: added after its move there.
  await host.write!.editWork!(parent.ref, { lane: "todo" });
  saveJobs(store, {
    ...loadJobs(store),
    [parent.key]: { item: parent.ref, workspace: "w3", branch: "scopesoup/p", failures: 0, fixRounds: 0, startedAt: at, at: atStep("implement") },
    [running.key]: { item: running.ref, workspace: "w4", branch: "scopesoup/r", failures: 0, fixRounds: 0, startedAt: at, at: atStep("implement", { is: "running", session: "s11" }) },
  });
  await refresh();
  assert.equal((await pageOf(idle.key)).lane, "backlog");

  const moved = await move(parent.key, "todo");
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.match(String(moved.body.message), /back in To do/);
  assert.deepEqual(moved.body.children, { moved: [idle.ref.id], stayed: [{ item: running.ref.id, why: "under way in Backlog" }] });
  assert.equal((await pageOf(idle.key)).lane, "todo");
  assert.equal(pickedFor(loadJobs(store)[running.key], "todo"), undefined, "its job runs on");

  const other = await make("Grease the lock");
  const waiting = await make("Buy the grease", other.ref);
  const again = await move(other.key, "triage");
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.children, undefined);
  assert.equal(loadJobs(store)[waiting.key], undefined, "no triage starts on a Backlog child nobody asked for");

  // A refused move moves no child.
  const refused = await move(parent.key, "merge-queue");
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.children, undefined);
});

test("a child given to the parent on another machine, read in by the parent's own move, goes along too (J5, #390)", async () => {
  const parent = await make("Seal the roof");
  const late = await make("Buy the sealant");
  // Written on the meta branch and not read here yet: the store still has it without a parent.
  await host.write!.editWork!(late.ref, { parent: parent.ref });
  assert.equal(store.get<WorkItem>(late.ref)?.parent, undefined);
  const moved = await pick(parent.key, [{ kind: "lane", lane: "todo" }]);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.children, { moved: [late.ref.id], stayed: [] });
  assert.equal((await pageOf(late.key)).lane, "todo");
});

test("a parent moved to To do takes a Backlog child whose own triage is over, and leaves one whose triage runs (J5, #390)", async () => {
  const at = "2026-11-18T09:00:00Z";
  const parent = await make("Clear the gutter");
  const triaged = await make("Buy the ladder", parent.ref);
  const running = await make("Rent the skip", parent.ref);
  const base = { failures: 0, fixRounds: 0, startedAt: at };
  saveJobs(store, {
    ...loadJobs(store),
    [triaged.key]: { ...base, item: triaged.ref, workspace: "w5", branch: "scopesoup/t", at: atStep("implement") },
    [running.key]: { ...base, item: running.ref, workspace: "w6", branch: "scopesoup/u", at: atStep("triage", { is: "running", session: "s12" }) },
  });
  assert.equal((await pageOf(triaged.key)).lane, "backlog");

  const moved = await edit(parent.key, "todo");
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  // The running one is named, so a person knows why the parent waits.
  assert.deepEqual(moved.body.children, { moved: [triaged.ref.id], stayed: [{ item: running.ref.id, why: "under way in Backlog" }] });
  const said = store.eventsAfter(0, 100_000).filter((event) => event.subject === parent.key && event.kind === "person.moved").at(-1);
  assert.match(String((said?.data as { reason?: string }).reason), new RegExp(`${running.ref.id} stayed \\(under way in Backlog\\)`));
  assert.equal((await pageOf(triaged.key)).lane, "todo");
  assert.ok(loadJobs(store)[triaged.key], "its triage is kept");
  assert.equal((await pageOf(running.key)).lane, "backlog");
});

test("a parent in Backlog whose work is dropped stays there, and so do its children; with the lane to To do they go along (J5, #390)", async () => {
  const drop = { kind: "move", to: "todo" };
  const family = async (title: string) => {
    const parent = await make(title);
    const kid = await make(`${title}, part one`, parent.ref);
    saveJobs(store, { ...loadJobs(store), [parent.key]: { item: parent.ref, workspace: "w7", branch: "scopesoup/v", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("triage") } });
    return { parent, kid };
  };
  const sent = {
    move: async (key: string) => post("/api/item/move", { ref: key, to: "todo" }, undefined, agentsBase),
    pick: async (key: string) => pick(key, [drop]),
  };
  for (const [name, send] of Object.entries(sent)) {
    const { parent, kid } = await family(`Wash the van by ${name}`);
    const dropped = await send(parent.key);
    assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
    assert.equal(dropped.body.children, undefined, name);
    assert.equal((await pageOf(parent.key)).lane, "backlog", name);
    assert.equal((await pageOf(kid.key)).lane, "backlog", name);
  }
  const { parent, kid } = await family("Wax the van");
  const moved = await pick(parent.key, [drop, { kind: "lane", lane: "todo" }]);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.children, { moved: [kid.ref.id], stayed: [] });
});
