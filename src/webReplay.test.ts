// Playing a recording (web/src/replay.ts), and that nothing can be pressed in the past. Node cannot run the JSX, so the latter reads
// the source of web/src/Replay.tsx and main.tsx.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildBoard } from "./core/board.ts";
import type { BoardView } from "./core/views.ts";
import { at, ref, session, snapshot, work } from "./core/testing.ts";
import { act, AWAY_MS } from "../web/src/lastActed.ts";
import { happenings, startOf, withoutNames } from "../web/src/replay.ts";

/** A frame `minutes` after T0 with the first `done` of 3 Items done and Item 3 being implemented from minute 1. */
const frame = (minutes: number, done: number): { at: string; board: BoardView } => ({
  at: at(minutes),
  board: buildBoard(snapshot({
    works: [1, 2, 3].map((id) => work(id, id <= done ? { state: "done", hostState: "closed" } : { holder: { actor: { id: "ada@laptop", name: "ada on laptop" } } })),
    sessions: minutes >= 1 ? [session("s1", ref("work", 3), { startedAt: at(1), lastEventAt: at(minutes) })] : [],
  }), new Date(at(minutes))),
});

test("what happened is said by card, in the lane's words, naming nobody", () => {
  const [a, b, c] = [frame(0, 0).board, frame(1, 0).board, frame(2, 1).board];
  assert.deepEqual(happenings(a, b).map((each) => [each.what, each.words]), [["#3 Item 3", "an agent writes the change"]]);
  assert.deepEqual(happenings(b, c).map((each) => [each.what, each.words]), [["#1 Item 1", "moves to Done"]]);
  assert.deepEqual(happenings(c, c), []);
});

test("a replay starts after the person was last here, else at the last day of the history", () => {
  const steps = [at(0), at(60), at(25 * 60), at(26 * 60)].map((each) => ({ at: each }));
  assert.equal(startOf(steps, null), 2);
  assert.equal(startOf(steps, Date.parse(at(30))), 1);
  assert.equal(startOf(steps, Date.parse(at(27 * 60))), 3, "nothing since: the newest");
  assert.equal(startOf([{ at: at(0) }, { at: at(5) }], null), 0);
});

test("the time of the last action is kept, and a long pause before one is when the person left", () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) };
  const minute = 60_000;
  assert.equal(act(storage, 1000 * minute), null, "first visit");
  assert.equal(act(storage, 1010 * minute), null, "still here");
  assert.equal(act(storage, 1010 * minute + AWAY_MS + 1), 1010 * minute, "back after a pause");
  assert.equal(act(null, 5), null);
  assert.equal(act({ ...storage, getItem: () => "soon" }, 5), null);
});

test("the clean view has no names of people or machines", () => {
  const board = frame(1, 0).board;
  const card = board.lanes.flatMap((lane) => lane.cards).find((each) => each.key.endsWith(":1"))!;
  assert.match(JSON.stringify(board), /ada|laptop/);
  assert.ok(card.reason !== "");
  assert.doesNotMatch(JSON.stringify(withoutNames(board)), /ada|laptop/);
});

const source = (name: string): string => readFileSync(new URL(`../web/src/${name}`, import.meta.url), "utf8");

test("nothing can be pressed in the past: the board is inert and has the page to itself", () => {
  const replay = source("Replay.tsx");
  assert.match(replay, /<div class="past-board" inert>\s*<Overview /);
  assert.match(source("main.tsx"), /if \(current\.view === "replay"\) return <Replay \/>;/, "no header, Stop, New item or Item page beside it");
  assert.doesNotMatch(replay, /\bfetch\(|post[A-Z]|dangerouslySetInnerHTML|itemHref|src=/);
  assert.deepEqual([...replay.matchAll(/href=(\S+)/g)].map((match) => match[1]), ["\"#/\">Back"]);
});
