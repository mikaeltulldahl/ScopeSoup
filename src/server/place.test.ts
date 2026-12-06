// A drop at a place in a lane's order (#222, src/server/place.ts): the vote puts the Item exactly there, the others keep their
// order, and a drop past the edge of its group lands at that edge.

import assert from "node:assert/strict";
import { test } from "node:test";
import { work } from "../core/testing.ts";
import { compareItems } from "../orchestrator/candidates.ts";
import type { Jobs, JobStep } from "../orchestrator/jobs.ts";
import { atStep } from "../orchestrator/jobs.ts";
import { refKey } from "../model/types.ts";
import type { WorkItem } from "../model/types.ts";
import { openStore } from "../store/store.ts";
import { setVote } from "../store/votes.ts";
import type { BoardView } from "../core/views.ts";
import { voteToPlace } from "./place.ts";
import { createServer } from "./server.ts";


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

test("place on a GitHub Item (vote kept in the store): a drop where it is anyway writes no vote, a move writes one (#312)", async () => {
  const at = "2026-11-22T09:00:00Z";
  const item = (id: string): WorkItem => ({ ref: { host: "github", kind: "work", id }, title: `Tide table ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: at });
  const store = openStore(":memory:");
  for (const id of ["1", "2"]) store.put(item(id), "sync", at);
  const server = createServer({ store, port: 0 });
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
  } finally {
    await server.stop();
    store.close();
  }
});

test("place on the server: a drop between two Items with one score lands there, the one above it nudged up (#372)", async () => {
  const at = "2026-11-22T09:00:00Z";
  const item = (id: string): WorkItem => ({ ref: { host: "github", kind: "work", id }, title: `Tide table ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: at });
  const store = openStore(":memory:");
  for (const id of ["1", "2", "3"]) store.put(item(id), "sync", at);
  // Age gives 0.25 a place: with these votes the three have one score, and age orders them 1, 2, 3.
  setVote(store, item("1").ref, -0.5, "Ada", at);
  setVote(store, item("2").ref, -0.25, "Ada", at);
  const server = createServer({ store, port: 0 });
  const base = (await server.start()).url;
  try {
    const headers = { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" };
    const order = async () => ((await (await fetch(`${base}/api/board`, { headers })).json()) as BoardView).lanes.find((lane) => lane.lane === "todo")!.cards.map((card) => card.key);
    assert.deepEqual(await order(), ["github:work:1", "github:work:2", "github:work:3"]);
    const response = await fetch(`${base}/api/item/place`, { method: "POST", headers, body: JSON.stringify({ ref: "github:work:3", before: "github:work:2", lane: "todo" }) });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await order(), ["github:work:1", "github:work:3", "github:work:2"]);
  } finally {
    await server.stop();
    store.close();
  }
});
