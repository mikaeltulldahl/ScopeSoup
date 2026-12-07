// A drop at a place in a lane's order (#222, src/server/place.ts): the vote puts the Item exactly there, the others keep their
// order, and a drop past the edge of its group lands at that edge.

import assert from "node:assert/strict";
import { test } from "node:test";
import { T0, work } from "../core/testing.ts";
import { compareItems } from "../orchestrator/candidates.ts";
import type { Jobs, JobStep } from "../orchestrator/jobs.ts";
import { atStep } from "../orchestrator/jobs.ts";
import { refKey } from "../model/types.ts";
import type { WorkItem } from "../model/types.ts";
import { openStore } from "../store/store.ts";
import { memoryRecords } from "../hosts/memoryRecords.ts";
import { besideHost } from "../hosts/records.ts";
import type { BoardView } from "../core/views.ts";
import { random } from "../sim/random.ts";
import { voteToPlace } from "./place.ts";
import { createServer } from "./server.ts";
import { demoItemsHost } from "./demo.ts";
import { itemStamp } from "../core/item-page.ts";


const asJob = (step: JobStep, fields: object) => ({ ...fields, at: atStep(step) });

const TRIAGED = { log: [{ at: "2026-03-02T10:00:00.000Z", by: { who: "scopesoup", agent: true as const }, kind: "session" as const, fields: { role: "triage" } }] };
const triaged = (ids: number[]): Jobs => Object.fromEntries(ids.map((id) => [refKey(work(id).ref), asJob("triage", { triage: { size: id % 2 ? "small" : "large", ready: true, paths: [], hidesDecision: false } })])) as unknown as Jobs;
const sorted = (items: WorkItem[], jobs: Jobs): WorkItem[] => [...items].sort(compareItems(["bug"], jobs, items));
const ids = (items: WorkItem[], jobs: Jobs): string[] => sorted(items, jobs).map((item) => item.ref.id);

/** Drops `id` right above `before` (or last), and gives the order after with the vote set. */
function drop(items: WorkItem[], jobs: Jobs, id: number, before: number | null): { order: string[]; note?: string } {
  const item = items.find((each) => each.ref.id === String(id))!;
  const move = voteToPlace(sorted(items, jobs), item, before === null ? null : refKey(work(before).ref), { all: items, jobs, bugLabels: ["bug"] });
  assert.ok(move.ok);
  const nudged = new Map((move.nudges ?? []).map((nudge) => [nudge.key, nudge.vote]));
  const next = items.map((each) => (each === item ? { ...each, vote: move.vote } : nudged.has(refKey(each.ref)) ? { ...each, vote: nudged.get(refKey(each.ref))! } : each));
  return { order: ids(next, jobs), ...(move.note ? { note: move.note } : {}) };
}

test("place: a drop puts the Item at any place, the others keep their order", () => {
  const items = [work(1, { ...TRIAGED, priority: "major" }), work(2, TRIAGED), work(3, { ...TRIAGED, priority: "critical" }), work(4, { ...TRIAGED, priority: "minor" }), work(5, TRIAGED), work(6, { ...TRIAGED, labels: ["bug"] })];
  const jobs = triaged([1, 2, 3, 4, 5, 6]);
  const start = ids(items, jobs);
  for (const id of start) {
    const others = start.filter((each) => each !== id);
    for (let at = 0; at <= others.length; at++) {
      const before = others[at] === undefined ? null : Number(others[at]);
      const { order, note } = drop(items, jobs, Number(id), before);
      const expected = [...others.slice(0, at), id, ...others.slice(at)];
      assert.deepEqual(order, expected, `${id} above ${before}`);
      assert.equal(note, undefined);
    }
  }
});

test("place: Items with one score and no votes are told apart", () => {
  const items = [work(1), work(2), work(3), work(4)];
  assert.deepEqual(drop(items, {}, 4, 1).order, ["4", "1", "2", "3"]);
  assert.deepEqual(drop(items, {}, 1, null).order, ["2", "3", "4", "1"]);
  assert.deepEqual(drop(items, {}, 1, 4).order, ["2", "3", "1", "4"]);
});

/** Every Item dropped at every place among the others lands exactly there, the others keeping their order. */
function everyPlace(items: WorkItem[], jobs: Jobs): void {
  const start = ids(items, jobs);
  for (const id of start) {
    const others = start.filter((each) => each !== id);
    for (let at = 0; at <= others.length; at++) {
      const before = others[at] === undefined ? null : Number(others[at]);
      assert.deepEqual(drop(items, jobs, Number(id), before).order, [...others.slice(0, at), id, ...others.slice(at)], `${id} above ${before}`);
    }
  }
}

test("place: among Items with one score (votes made them equal), a drop lands exactly at each place; the ones above go up a little", () => {
  // Age gives 0.25 a place: these votes give 1, 2 and 3 one score, so only age orders them, and 4 is 0.01 below them.
  const items = [work(1, { vote: -0.75 }), work(2, { vote: -0.5 }), work(3, { vote: -0.25 }), work(4, { vote: -0.01 }), work(5, { vote: -2 })];
  everyPlace(items, {});
  // 5 between 1 and 2: no vote of its own fits, so 1 goes up just past it.
  const move = voteToPlace(sorted(items, {}), items[4]!, refKey(work(2).ref), { all: items, jobs: {}, bugLabels: ["bug"] });
  assert.ok(move.ok);
  assert.deepEqual(move.nudges?.map((nudge) => nudge.key), [refKey(work(1).ref)]);
  // Three tied with a fourth: the same.
  everyPlace([work(1, { vote: -0.75 }), work(2, { vote: -0.5 }), work(3, { vote: -0.25 }), work(4)], {});
});

test("place: random drops among Items with scores one cent apart or equal land exactly at the slot (seeded)", () => {
  const rounds = process.env.SCOPESOUP_LONG ? 10_000 : 1_000;
  for (const size of [8, 30]) {
    const rng = random(372 + size);
    for (let round = 0; round < rounds; round++) {
      // Age gives 0.25 a place (the oldest most); each vote brings the Item to a score a few cents from 3.17 (sums that are not exact
      // in binary), some with a priority on top.
      const items = Array.from({ length: size }, (_, index) => work(index + 1, { vote: Math.round(317 + rng.int(6) - (size - 1 - index) * 25) / 100, ...(rng.chance(0.3) ? { priority: rng.pick(["major", "minor", "critical"] as const)! } : {}) }));
      const start = ids(items, {});
      const id = start[rng.int(size)]!;
      const others = start.filter((each) => each !== id);
      const at = rng.int(others.length + 1);
      const before = others[at] === undefined ? null : Number(others[at]);
      const said = `size ${size}, round ${round}: ${id} above ${before}`;
      assert.deepEqual(drop(items, {}, Number(id), before).order, [...others.slice(0, at), id, ...others.slice(at)], said);
      // The nudges are written one by one, farthest first: after each, the others are still in their order.
      const move = voteToPlace(sorted(items, {}), items.find((each) => each.ref.id === id)!, before === null ? null : refKey(work(before).ref), { all: items, jobs: {}, bugLabels: ["bug"] });
      assert.ok(move.ok);
      let written = items;
      for (const nudge of move.nudges ?? []) {
        written = written.map((each) => (refKey(each.ref) === nudge.key ? { ...each, vote: nudge.vote } : each));
        assert.deepEqual(ids(written, {}).filter((each) => each !== id), others, `${said}, after nudging ${nudge.key}`);
      }
    }
  }
});

test("place: a drop past the edge of the Item's group lands at that edge, and says so", () => {
  const items = [work(1, TRIAGED), work(2, TRIAGED), work(3), work(4)];
  const jobs = triaged([1, 2]);
  const up = drop(items, jobs, 4, 1);
  assert.deepEqual(up.order, ["1", "2", "4", "3"]);
  assert.match(up.note ?? "", /stays among the Items not triaged yet: it goes first of them/);
  const down = drop(items, jobs, 1, null);
  assert.deepEqual(down.order, ["2", "1", "3", "4"]);
  assert.match(down.note ?? "", /goes last of them/);
});

test("place: an Item moved in from another lane is placed in the order it was not in", () => {
  const items = [work(1), work(2), work(3)];
  const lane = sorted(items.slice(0, 2), {});
  const move = voteToPlace(lane, items[2]!, refKey(work(1).ref), { all: items, jobs: {}, bugLabels: ["bug"] });
  assert.ok(move.ok);
  assert.deepEqual(ids(items.map((each) => (each.ref.id === "3" ? { ...each, vote: move.vote } : each)), {}), ["3", "1", "2"]);
});

test("place on a GitHub Item (vote kept in the records): a drop where it is anyway writes no vote, a move writes one (#312)", async () => {
  const at = "2026-11-22T09:00:00Z";
  const item = (id: string): WorkItem => ({ ref: { host: "github", kind: "work", id }, title: `Tide table ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: at });
  const store = openStore(":memory:");
  for (const id of ["1", "2"]) store.put(item(id), "sync", at);
  const records = memoryRecords(() => at);
  const server = createServer({ store, port: 0, votes: () => besideHost(records.machine("laptop-a"), () => Date.parse(at)).votes });
  const base = (await server.start()).url;
  try {
    const place = async (before: string | null) => {
      const response = await fetch(`${base}/api/item/place`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: "github:work:2", before, lane: "todo" }) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const voted = () => store.eventsOfKinds(["item.voted"], 10).length;
    const same = await place(null);
    assert.deepEqual([same.status, same.body], [200, { ref: "github:work:2", vote: 0 }]);
    assert.equal(voted(), 0);
    const moved = await place("github:work:1");
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.notEqual(moved.body.vote, 0);
    assert.equal(voted(), 1);
    assert.deepEqual(records.of({ host: "github", id: "2" }).map((line) => [line.kind, line.by.who, line.fields.vote]), [["vote", "Ada", moved.body.vote]]);
  } finally {
    await server.stop();
    store.close();
  }
});

test("place on the server: a drop between two Items with one score lands there, the one above it nudged up (#372)", async () => {
  const at = "2026-11-22T09:00:00Z";
  const item = (id: string): WorkItem => ({ ref: { host: "github", kind: "work", id }, title: `Tide table ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: at });
  const store = openStore(":memory:");
  // Age gives 0.25 a place: with these votes the three have one score, and age orders them 1, 2, 3.
  for (const [id, vote] of [["1", -0.5], ["2", -0.25], ["3", 0]] as const) store.put({ ...item(id), ...(vote ? { vote } : {}) }, "sync", at);
  const writes: number[] = [];
  const server = createServer({ store, port: 0, votes: () => ({ setVotes: async (votes) => (writes.push(votes.length), { shared: "shared" }) }) });
  const base = (await server.start()).url;
  try {
    const headers = { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" };
    const order = async () => ((await (await fetch(`${base}/api/board`, { headers })).json()) as BoardView).lanes.find((lane) => lane.lane === "todo")!.cards.map((card) => card.key);
    assert.deepEqual(await order(), ["github:work:1", "github:work:2", "github:work:3"]);
    const response = await fetch(`${base}/api/item/place`, { method: "POST", headers, body: JSON.stringify({ ref: "github:work:3", before: "github:work:2", lane: "todo" }) });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await order(), ["github:work:1", "github:work:3", "github:work:2"]);
    assert.equal(writes.length, 1, "all the drop changes is one write");
  } finally {
    await server.stop();
    store.close();
  }
});

test("place on a host that keeps the vote in the Item (meta branch): a nudged neighbour gets no log line, so its stamp stays (#372)", async () => {
  const store = openStore(":memory:");
  // Votes that give 1, 2 and 3 one score; age orders them 1, 2, 3.
  for (const [id, vote] of [[1, -0.5], [2, -0.25], [3, 0]] as const) store.put(work(id, { log: [], ...(vote ? { vote } : {}) }), "sync", T0);
  const host = demoItemsHost(store);
  const server = createServer({ store, port: 0, items: host });
  const base = (await server.start()).url;
  try {
    const stamp = (id: number) => itemStamp(store.get<WorkItem>(work(id).ref)!);
    const was = [stamp(1), stamp(2)];
    const headers = { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" };
    const response = await fetch(`${base}/api/item/place`, { method: "POST", headers, body: JSON.stringify({ ref: refKey(work(3).ref), before: refKey(work(2).ref), lane: "todo" }) });
    assert.equal(response.status, 200, await response.clone().text());
    const order = ((await (await fetch(`${base}/api/board`, { headers })).json()) as BoardView).lanes.find((lane) => lane.lane === "todo")!.cards.map((card) => card.key);
    assert.deepEqual(order, [1, 3, 2].map((id) => refKey(work(id).ref)));
    assert.notEqual(store.get<WorkItem>(work(1).ref)!.vote ?? 0, -0.5, "1 was nudged");
    assert.deepEqual([stamp(1), stamp(2)], was);
    assert.deepEqual(store.get<WorkItem>(work(3).ref)!.log?.map((line) => line.kind), ["edited"], "the dropped card has its line");
  } finally {
    await server.stop();
    store.close();
  }
});
