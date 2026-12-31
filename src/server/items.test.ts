// Creating and editing items from the board, against a real temporary repository whose meta
// branch is written by the meta branch host. All names and texts are synthetic.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { BoardView, DropView, ItemPage } from "../core/views.ts";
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
import { foreignChanges, readyItems } from "../orchestrator/candidates.ts";
import type { Change, WorkItem } from "../model/types.ts";
import { dropVerdict } from "../../web/src/drag.ts";
import { currentState, stateOptions } from "../../web/src/stateMenu.ts";
import { THEMES } from "../../web/src/theme.ts";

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

test("an item made on the board is on the meta branch, on the board and on its page with its log", async () => {
  const made = await post("/api/items", { title: "Paint the fence", body: "# Plan\n\n- sand it\n- paint it", verification: "No bare wood is left.", labels: "garden, paint", blockedBy: [] }, base);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.ref, "metaBranch:work:A-1");
  assert.match(repo.git(["cat-file", "-p", "refs/scopesoup/meta:items/A-1/item.md"]), /title: Paint the fence/);

  const board = await getJson<BoardView>("/api/board");
  assert.equal(board.canWrite, true);
  assert.ok(board.lanes.some((lane) => lane.cards.some((card) => card.key === "metaBranch:work:A-1" && card.title === "Paint the fence")));

  const page = await getJson<ItemPage>("/api/item?ref=metaBranch:work:A-1");
  assert.equal(page.canEdit, true);
  assert.equal(page.item.verification, "No bare wood is left.");
  assert.deepEqual(page.item.labels, ["garden", "paint"]);
  assert.deepEqual(page.history.map((line) => [line.kind, line.by.name, line.text]), [["created", "Ada on laptop-a", "Created the item."]]);
});

test("an edit shows on the item page and in its log; an edit that changes nothing writes nothing", async () => {
  const second = await post("/api/items", { title: "Buy paint" });
  assert.equal(second.body.ref, "metaBranch:work:A-2");
  const edited = await post("/api/item/edit", { ref: "metaBranch:work:A-1", title: "Paint the front fence", state: "doing", blockedBy: ["A-2"], labels: ["garden", "paint"] });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));

  const page = await getJson<ItemPage>("/api/item?ref=metaBranch:work:A-1");
  assert.equal(page.item.title, "Paint the front fence");
  assert.equal(page.item.state, "doing");
  assert.deepEqual(page.blockedBy.map((other) => other.key), ["metaBranch:work:A-2"]);
  // The blockers are written as link changes first, in the turn for links (#377), then the rest.
  assert.deepEqual(page.history.map((line) => line.text ?? line.kind), ["Created the item.", "Changed blocked by.", "Changed title, state."]);

  const before = repo.git(["rev-parse", "refs/scopesoup/meta"]);
  const same = await post("/api/item/edit", { ref: "metaBranch:work:A-1", title: "Paint the front fence", state: "doing" });
  assert.deepEqual(same.body, { ref: "metaBranch:work:A-1", unchanged: true });
  assert.equal(repo.git(["rev-parse", "refs/scopesoup/meta"]), before);
});

test("the Item page's Abandon and Reopen send only the state, and the log says so", async () => {
  const ref = "metaBranch:work:A-2";
  assert.equal((await post("/api/item/edit", { ref, state: "abandoned" })).status, 200);
  const abandoned = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  assert.equal(abandoned.item.state, "abandoned");
  assert.equal(abandoned.item.title, "Buy paint");
  assert.equal(abandoned.history.at(-1)?.text, "Changed state.");
  assert.equal((await post("/api/item/edit", { ref, state: "todo" })).status, 200);
  const reopened = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  assert.equal(reopened.item.state, "todo");
  // The State menu sends what its page saw: an Item changed since is refused, not overwritten.
  const stale = await post("/api/item/edit", { ref, state: "done", seen: abandoned.item.stamp });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal((await getJson<ItemPage>(`/api/item?ref=${ref}`)).item.state, "todo");
  assert.equal((await post("/api/item/edit", { ref, state: "done", seen: reopened.item.stamp })).status, 200);
  assert.equal((await post("/api/item/edit", { ref, state: "todo" })).status, 200);
});

test("bad input, another origin and a read-only host are refused", async () => {
  assert.equal((await post("/api/items", { title: "  " })).status, 400);
  assert.equal((await post("/api/items", { title: "Odd", blockedBy: ["../x"] })).status, 400);
  assert.equal((await post("/api/item/edit", { ref: "metaBranch:work:A-1", state: "finished" })).status, 400);
  assert.equal((await post("/api/item/edit", { ref: "metaBranch:work:Z-9", title: "x" })).status, 404);
  assert.equal((await post("/api/items", { title: "From elsewhere" }, "http://elsewhere.invalid")).status, 403);

  assert.equal((await post("/api/items", { title: "Nope" }, undefined, readOnlyBase)).status, 403);
  assert.equal((await post("/api/item/edit", { ref: "metaBranch:work:A-1", title: "Nope" }, undefined, readOnlyBase)).status, 403);
  assert.equal((await getJson<BoardView>("/api/board", readOnlyBase)).canWrite, false);
  assert.equal((await getJson<ItemPage>("/api/item?ref=metaBranch:work:A-1", readOnlyBase)).canEdit, false);
  assert.equal(repo.git(["ls-tree", "--name-only", "refs/scopesoup/meta:items"]), "A-1\nA-2");
});

test("priority: set on creation, edited, cleared, logged and shown on the card; a bad one is refused", async () => {
  const made = await post("/api/items", { title: "Fix the gate", priority: "critical" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ref = made.body.ref as string;
  assert.match(repo.git(["cat-file", "-p", `refs/scopesoup/meta:items/${ref.split(":")[2]}/item.md`]), /priority: critical/);
  const board = await getJson<BoardView>("/api/board");
  assert.equal(board.lanes.flatMap((lane) => lane.cards).find((card) => card.key === ref)?.priority, "critical");

  assert.equal((await post("/api/item/edit", { ref, priority: "blocker" })).status, 200);
  let page = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  assert.equal(page.item.priority, "blocker");
  assert.equal(page.history.at(-1)?.text, "Changed priority.");
  assert.deepEqual((await post("/api/item/edit", { ref, priority: "blocker" })).body, { ref, unchanged: true });

  assert.equal((await post("/api/item/edit", { ref, priority: "" })).status, 200);
  page = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  assert.equal(page.item.priority, undefined);

  assert.equal((await post("/api/items", { title: "X", priority: "urgent" })).status, 400);
  assert.equal((await post("/api/item/edit", { ref, priority: "urgent" })).status, 400);
});

test("Abandoned picked over a running session marks its job for the tick to end that session now (#156)", async () => {
  const made = await post("/api/items", { title: "Oil the hinges", body: "", verification: "", labels: "", blockedBy: [] });
  const ref = made.body.ref as string;
  const page = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  saveJobs(store, { [ref]: { item: page.item.ref, workspace: "w", branch: "scopesoup/x", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("implement", { is: "running", session: "s9" }) } });
  const picked = await post("/api/item/pick", { ref, seen: page.item.stamp, steps: [{ kind: "state", state: "abandoned" }] });
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  assert.deepEqual([loadJobs(store)[ref]?.pick?.by, loadJobs(store)[ref]?.pick?.to, typeof loadJobs(store)[ref]?.pick?.ending], ["Ada", "abandoned", "string"]);
  assert.match(String((store.eventsOfKinds(["person.moved"], 5)[0]?.data as { reason?: string }).reason), /the implementor's session is ended now/);
});

test("a To do move writes its restart to the Item's log, counting the work lines in the write (#277)", async () => {
  const made = await post("/api/items", { title: "Tide table", todo: true });
  const ref = made.body.ref as string;
  const id = ref.split(":")[2]!;
  const scopesoup = { who: "scopesoup", agent: true };
  await host.write!.appendLog!({ host: "metaBranch", kind: "work", id }, { kind: "session", by: scopesoup, fields: { role: "triage", sessionId: "s1", next: "implement" } });
  await host.write!.appendLog!({ host: "metaBranch", kind: "work", id }, { kind: "session", by: scopesoup, fields: { role: "implement", sessionId: "s2", next: "review" } });
  await refresh();
  const page = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  saveJobs(store, { ...loadJobs(store), [ref]: { item: page.item.ref, workspace: "w3", branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("review") } });
  const moved = await post("/api/item/move", { ref, to: "todo" }, undefined, agentsBase);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const lines = repo.git(["cat-file", "-p", `refs/scopesoup/meta:items/${id}/log.jsonl`]).trim().split(/\r?\n/).map((text) => JSON.parse(text) as Record<string, unknown>);
  const restart = lines.at(-1)!;
  assert.deepEqual([restart.kind, restart.restart, restart.after, restart.via, (restart.by as { who: string }).who], ["edited", "todo", 2, "Put back in To do", "Ada"]);
});

test("a move to To do of a Backlog Item with nothing under way is refused with the pick that does it, and that pick works (#529)", async () => {
  const ref = (await post("/api/items", { title: "Tide poster" })).body.ref as string;
  await refresh();
  const refused = await post("/api/item/move", { ref, to: "todo" }, undefined, agentsBase);
  assert.equal(refused.status, 409);
  const { message } = refused.body.error as { message: string };
  assert.match(message, /it is in Backlog with nothing under way/);
  const [, path, step] = /POST (\S+) the step (\{.*\})/.exec(message) ?? [];
  assert.ok(path && step, message);
  const page = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  const picked = await post(path, { ref, seen: page.item.stamp, steps: [JSON.parse(step)] }, undefined, agentsBase);
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  await refresh();
  assert.equal((await getJson<ItemPage>(`/api/item?ref=${ref}`)).lane, "todo");
  // In To do there is nothing to change.
  assert.match(((await post("/api/item/move", { ref, to: "todo" }, undefined, agentsBase)).body.error as { message: string }).message, /nothing under way to drop/);
});

// A lane edit to Backlog drops the job as a To do move does, so it writes the same restart: a machine that rebuilds the job from the log
// starts the Item again, not at the hand-over its last session named (#337, multiplayer seed 40).
test("a lane edit to Backlog that drops a job writes its restart to the Item's log (#337)", async () => {
  const made = await post("/api/items", { title: "Tide chart", todo: true });
  const ref = made.body.ref as string;
  const id = ref.split(":")[2]!;
  const scopesoup = { who: "scopesoup", agent: true };
  await host.write!.appendLog!({ host: "metaBranch", kind: "work", id }, { kind: "session", by: scopesoup, fields: { role: "triage", sessionId: "s1", next: "implement" } });
  await refresh();
  const page = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  saveJobs(store, { ...loadJobs(store), [ref]: { item: page.item.ref, workspace: "w4", branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("review") } });
  const moved = await post("/api/item/edit", { ref, lane: "backlog" }, undefined, agentsBase);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(pickedFor(loadJobs(store)[ref], "todo"), "Ada");
  const lines = repo.git(["cat-file", "-p", `refs/scopesoup/meta:items/${id}/log.jsonl`]).trim().split(/\r?\n/).map((text) => JSON.parse(text) as Record<string, unknown>);
  const restart = lines.find((line) => line.restart !== undefined);
  assert.deepEqual([restart?.kind, restart?.restart, restart?.after, restart?.via], ["edited", "todo", 1, "Put back in Backlog"]);
});

// A restart the log does not take leaves the Item as it was: the job is not dropped, and the edit tried again writes it (#337).
test("a lane edit to Backlog whose restart could not be written changes nothing, and a retry writes it (#337)", async () => {
  const made = await post("/api/items", { title: "Tide almanac", todo: true });
  const ref = made.body.ref as string;
  const id = ref.split(":")[2]!;
  await host.write!.appendLog!({ host: "metaBranch", kind: "work", id }, { kind: "session", by: { who: "scopesoup", agent: true }, fields: { role: "triage", sessionId: "s1", next: "implement" } });
  await refresh();
  const page = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  saveJobs(store, { ...loadJobs(store), [ref]: { item: page.item.ref, workspace: "w5", branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("review") } });
  const write = host.write!;
  const appendLog = write.appendLog!;
  write.appendLog = async (...args) => {
    if ((args[1].fields as { restart?: unknown }).restart !== undefined) throw new Error("the remote did not answer");
    return appendLog(...args);
  };
  try {
    const refused = await post("/api/item/edit", { ref, lane: "backlog" }, undefined, agentsBase);
    assert.equal(refused.status, 502, JSON.stringify(refused.body));
  } finally {
    write.appendLog = appendLog;
  }
  assert.equal(pickedFor(loadJobs(store)[ref], "todo"), undefined, "the job is not dropped");
  assert.notEqual((await getJson<ItemPage>(`/api/item?ref=${ref}`)).lane, "backlog");
  const moved = await post("/api/item/edit", { ref, lane: "backlog" }, undefined, agentsBase);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(pickedFor(loadJobs(store)[ref], "todo"), "Ada");
  const lines = repo.git(["cat-file", "-p", `refs/scopesoup/meta:items/${id}/log.jsonl`]).trim().split(/\r?\n/).map((text) => JSON.parse(text) as Record<string, unknown>);
  assert.equal(lines.filter((line) => line.restart === "todo").length, 1);
});

test("Backlog and To do (#221): a new Item is in Backlog, Create in To do is not; Backlog drops the work; Implement anyway moves it to To do", async () => {
  const backlog = await post("/api/items", { title: "Tide graph" });
  const now = await post("/api/items", { title: "Tide graph now", todo: true });
  const pageOf = (ref: unknown) => getJson<ItemPage>(`/api/item?ref=${String(ref)}`);
  assert.deepEqual([(await pageOf(backlog.body.ref)).lane, (await pageOf(now.body.ref)).lane], ["backlog", "todo"]);
  assert.match(repo.git(["cat-file", "-p", `refs/scopesoup/meta:items/${String(backlog.body.ref).split(":")[2]}/item.md`]), /lane: backlog/);

  // To do with a job (a triage nobody asked for in person): Backlog drops it first, then writes the lane.
  const ref = now.body.ref as string;
  const page = await pageOf(ref);
  saveJobs(store, { [ref]: { item: page.item.ref, workspace: "w", branch: "scopesoup/x", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("triage") } });
  const moved = await post("/api/item/pick", { ref, seen: page.item.stamp, steps: [{ kind: "move", to: "todo" }, { kind: "lane", lane: "backlog" }] }, undefined, agentsBase);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(pickedFor(loadJobs(store)[ref], "todo"), "Ada");
  assert.equal((await pageOf(ref)).lane, "backlog");
  // The lane edit alone drops a job too.
  const other = backlog.body.ref as string;
  const otherPage = await pageOf(other);
  saveJobs(store, { ...loadJobs(store), [other]: { item: otherPage.item.ref, workspace: "w2", branch: "scopesoup/y", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("triage") } });
  assert.equal((await post("/api/item/edit", { ref: other, lane: "todo" }, undefined, agentsBase)).status, 200);
  assert.equal((await post("/api/item/edit", { ref: other, lane: "backlog" }, undefined, agentsBase)).status, 200);
  assert.equal(pickedFor(loadJobs(store)[other], "todo"), "Ada");

  // Implement anyway on a Backlog Item: work under way, so it moves to To do.
  saveJobs(store, { [other]: { item: otherPage.item.ref, workspace: "w2", branch: "scopesoup/y", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: "Triage: not ready.", at: "2026-11-18T09:00:00Z", verdict: true } } } });
  const anyway = await post("/api/item/move", { ref: other, to: "implement" }, undefined, agentsBase);
  assert.equal(anyway.status, 200, JSON.stringify(anyway.body));
  assert.equal(pickedFor(loadJobs(store)[other], "implement"), "Ada");
  assert.equal((await pageOf(other)).lane, "todo");
  assert.match(String((store.eventsOfKinds(["person.moved"], 5)[0]?.data as { reason?: string }).reason), /moved from Backlog to To do: Ada's Implement anyway/);
});

test("an Item sent to Backlog from In review comes out of it: To do is offered to the menu and to a drag, and the agents take it up again", async () => {
  const made = await post("/api/items", { title: "Mend the net", todo: true });
  const ref = made.body.ref as string;
  const id = ref.split(":")[2]!;
  await host.write!.appendLog!({ host: "metaBranch", kind: "work", id }, { kind: "revision", by: { who: "scopesoup", agent: true }, fields: { sha: "a".repeat(40), branch: `scopesoup/${id}` } });
  await refresh();
  const dropOf = () => getJson<DropView>(`/api/item/drop?ref=${ref}`, agentsBase);
  const theme = THEMES.default.words;
  const todoOf = (drop: DropView) => stateOptions(drop, theme).find((option) => option.key === "todo")!;
  const pick = async (key: "todo" | "backlog") => {
    const drop = await dropOf();
    const option = stateOptions(drop, theme).find((each) => each.key === key)!;
    assert.equal(option.why, undefined);
    const picked = await post("/api/item/pick", { ref, seen: drop.item.stamp, steps: option.steps }, undefined, agentsBase);
    assert.equal(picked.status, 200, JSON.stringify(picked.body));
  };
  const jobs = loadJobs(store);
  saveJobs(store, { ...jobs, [ref]: { item: { host: "metaBranch", kind: "work", id }, workspace: "w9", branch: `scopesoup/${id}`, head: "a".repeat(40), failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("review") } });
  await pick("backlog");
  // The tick then drops the job; the change stays, and so does its card.
  const { [ref]: _dropped, ...rest } = loadJobs(store);
  saveJobs(store, rest);
  const stranded = await dropOf();
  assert.deepEqual([stranded.lane, stranded.item.backlog], ["in-review", true]);
  assert.equal((await getJson<ItemPage>(`/api/item?ref=${ref}`, agentsBase)).reason, "in Backlog: waits for a person to move it to To do");
  const verdict = dropVerdict(stateOptions(stranded, theme), currentState(stranded), "todo");
  assert.ok(verdict.ok && verdict.option, "a drag to To do is taken");
  const ready = () => readyItems(store.list<WorkItem>("work"), foreignChanges(store.list<Change>("change")), loadJobs(store), clock()).ready.some((each) => each.ref.id === id);
  assert.equal(ready(), false);
  await pick("todo");
  assert.equal((await dropOf()).item.backlog, undefined);
  assert.equal(ready(), true, "the next tick starts it");
  assert.equal(todoOf(await dropOf()).why, "in To do already");
});

test("a drag from Backlog to To do, dropped where the order puts it, logs only the lane change (#312)", async () => {
  await post("/api/items", { title: "Rake the leaves", todo: true });
  const moved = await post("/api/items", { title: "Sweep the path" });
  const ref = moved.body.ref as string;
  const page = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  // The board's drop: the lane step through the Undo wait, then the place (last in To do, where its score puts it).
  const picked = await post("/api/item/pick", { ref, seen: page.item.stamp, steps: [{ kind: "lane", lane: "todo" }] });
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  const before = repo.git(["rev-parse", "refs/scopesoup/meta"]);
  const placed = await post("/api/item/place", { ref, before: null, lane: "todo" });
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  assert.equal(placed.body.vote, 0);
  assert.equal(repo.git(["rev-parse", "refs/scopesoup/meta"]), before);
  const after = await getJson<ItemPage>(`/api/item?ref=${ref}`);
  assert.equal(after.lane, "todo");
  assert.deepEqual(after.history.map((line) => line.text), ["Created the item.", "Changed lane."]);
});
