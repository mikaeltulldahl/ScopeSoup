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
import { agentWords, pastSession, pastSteps, pastStepView, withPastSessions } from "./core/replay.ts";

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

test("a recorded decision is no wait for a person: the card's move is said, and a question asked later is", () => {
  const assumptions = [{ id: "a", at: at(1), question: "Which name?", chosen: "x", others: [], why: "" }];
  const board = (over: Parameters<typeof work>[1]): BoardView => buildBoard(snapshot({ works: [work(1, over)] }), new Date(at(2)));
  const [todo, decided, asks] = [board({}), board({ state: "doing", assumptions }), board({ state: "doing", assumptions, needsDecision: true })];
  assert.deepEqual([todo, decided, asks].map((each) => each.yourTurn.length), [0, 1, 1]);
  assert.deepEqual(happenings(todo, decided).map((each) => each.words), ["moves to In progress"]);
  assert.deepEqual(happenings(decided, asks).map((each) => each.words), ["waits for a person"]);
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

test("nothing can be pressed in the past: the board is inert and stands in for the Overview, with nothing of now beside it", () => {
  const replay = source("Replay.tsx");
  const main = source("main.tsx");
  assert.match(replay, /<div class="past-board" inert>\s*<Overview /);
  assert.match(main, /const past = current\.view === "replay";/);
  assert.match(main, /\{past && <Replay \/>\}/);
  assert.match(main, /\{canWrite && !past && <NewItem \/>\}/, "no New item");
  assert.match(main, /\{!past && <div class="actions">/, "no Sync now or Stop");
  assert.match(main, /\{!past && <>\s*\{pausedList/, "no notices of now");
  assert.doesNotMatch(replay, /\bfetch\(|post[A-Z]|dangerouslySetInnerHTML|itemHref|src=/);
  assert.deepEqual([...replay.matchAll(/href=(\S+)/g)].map((match) => match[1]), ["\"#/\"", "\"#/\""], "Now, and the close of the list of events");
});

test("the controls are symbols, each with a tooltip and a name for screen readers", () => {
  const buttons = [...source("Replay.tsx").matchAll(/\{button\(("[^"]+"|playing[^,]+), ("[^"]+"|playing[^,]+),/g)];
  assert.equal(buttons.length, 5);
  assert.match(source("Replay.tsx"), /title=\{label\} aria-label=\{label\}/);
  assert.match(source("StatusLine.tsx"), /href="#\/replay" title="Rewind: [^"]+" aria-label="Rewind"/);
});

/** Item 1 asked a person two questions, and its triage's `session` line was written in this step. */
const triaged = (): { board: BoardView; works: ReturnType<typeof work>[] } => {
  const works = [work(1, { holder: { actor: { id: "ada@laptop", name: "ada on laptop" } } }), work(2)];
  return { works, board: buildBoard(snapshot({ works }), new Date(at(5))) };
};
const triageLine = { at: at(5), by: { who: "scopesoup", machine: "laptop", agent: true }, kind: "session", role: "triage", model: "haiku", outcome: "succeeded", summary: "Ready, small. 2 questions for a person.", durationMs: 120_000, ready: true, size: "small", sessionId: "s9" };
const triage = { item: "1", fields: triageLine };

test("a session whose line a step wrote shows on its card as at work, where the card was, with its role and model", () => {
  const { board, works } = triaged();
  const past = withPastSessions(board, works, [triage, { ...triage, item: "9" }, { item: "2", fields: { at: at(5), kind: "answer" } }]);
  const card = past.lanes.flatMap((lane) => lane.cards).find((each) => each.key.endsWith(":1"))!;
  assert.deepEqual([card.session?.role, card.session?.model, card.session?.live, card.session?.status, card.session?.startedAt], ["triage", "haiku", true, "running", at(3)]);
  assert.equal(card.lane, board.lanes.flatMap((lane) => lane.cards).find((each) => each.key.endsWith(":1"))!.lane, "it stays in its lane");
  assert.deepEqual(past.agents, [{ key: card.key, role: "triage", model: "haiku", outcome: "succeeded", ready: true, size: "small", questions: 2 }], "an Item not on the board has no line");
  assert.equal(withPastSessions(board, works, []), board);
});

test("the line of what happened says what a session found, once, before what else moved", () => {
  const { board: before, works } = triaged();
  const after = withPastSessions(before, works, [triage]);
  assert.deepEqual(happenings(before, after).map((each) => `${each.what}: ${each.words}`), ["Triage on #1: ready, small, 2 questions"]);
  assert.equal(agentWords({ role: "triage", outcome: "succeeded", ready: false, size: "medium" }), "not ready, medium");
  assert.equal(agentWords({ role: "triage", outcome: "succeeded", ready: true, questions: 1 }), "ready, 1 question");
  assert.equal(agentWords({ role: "implement", outcome: "succeeded" }), "done");
  assert.equal(agentWords({ role: "review", outcome: "failed" }), "failed");
  assert.equal(agentWords({ role: "implement", outcome: "limit" }), "stopped at the usage limit");
  const implement = withPastSessions(before, works, [{ item: "2", fields: { at: at(5), kind: "session", role: "implement", model: "sonnet", outcome: "succeeded", summary: "Wrote it." } }]);
  assert.deepEqual(happenings(before, implement).map((each) => `${each.what}: ${each.words}`), ["Implementor on #2: done"]);
});

test("the clean view keeps the agents' roles and models and drops the names of people and machines", () => {
  const { board, works } = triaged();
  const past = withPastSessions(board, works, [triage]);
  assert.match(JSON.stringify(past), /ada|laptop/);
  const clean = withoutNames(past);
  assert.doesNotMatch(JSON.stringify(clean), /ada|laptop/);
  assert.deepEqual(clean.agents, past.agents);
  assert.equal(clean.lanes.flatMap((lane) => lane.cards).find((each) => each.key.endsWith(":1"))?.session?.model, "haiku");
});

test("a session line is read for its fields only: the summary gives the triage's count of questions and nothing else", () => {
  assert.deepEqual(pastSession("1", triageLine), { item: "1", at: at(5), role: "triage", outcome: "succeeded", model: "haiku", durationMs: 120_000, ready: true, size: "small", questions: 2 });
  assert.equal(pastSession("1", { ...triageLine, kind: "question" }), undefined);
  assert.equal(pastSession("1", { ...triageLine, at: "soon" }), undefined);
  assert.equal(pastSession("1", { ...triageLine, role: "implement", summary: "Asked 3 questions for a person." })?.questions, undefined, "an agent's own summary is not read");
});

test("each step in the list of events says what it did and who did it", () => {
  const step = (fields: Record<string, unknown>) => pastStepView({ commit: "c", at: at(5), items: ["L-1"], lines: [{ item: "L-1", fields }] });
  const person = { who: "Trial Person", machine: "laptop", agent: false };
  const agent = { who: "scopesoup", machine: "laptop", agent: true };
  assert.deepEqual(step(triageLine), { commit: "c", at: at(5), label: "Triage on L-1: ready, small, 2 questions", who: "triage · haiku" });
  assert.deepEqual([step({ by: agent, kind: "question", asks: ["a", "b"] }).label, step({ by: agent, kind: "question" }).who], ["L-1 asks 2 questions", "Scope Soup"]);
  assert.equal(step({ by: agent, kind: "question", asks: ["a", "b", 'Triage proposes a link: L-1 conflicts with L-2 "Tide table".'] }).label, "L-1 asks 2 questions and proposes a link");
  assert.deepEqual([step({ by: person, kind: "answer" }).label, step({ by: person, kind: "answer" }).who], ["L-1 answered", "Trial Person"]);
  assert.equal(step({ by: person, kind: "edited", changed: ["state"], state: "todo" }).label, "L-1 moved to To do");
  assert.equal(step({ by: person, kind: "edited", changed: ["description"] }).label, "L-1: description edited");
  assert.equal(pastStepView({ commit: "c", at: at(5), items: ["L-1"], lines: [] }).label, "L-1 edited");
});

test("one person's edit is one step in the list of events, with its who: the commit of the Item's file goes with its log line's", () => {
  const person = { who: "Trial Person", machine: "laptop", agent: false };
  const seconds = (s: number) => new Date(Date.parse(at(0)) + s * 1000).toISOString();
  const file = (commit: string, s: number, item = "L-5") => ({ commit, at: seconds(s), items: [item], lines: [] });
  const logged = (commit: string, s: number, changed: string, item = "L-5") => ({ commit, at: seconds(s), items: [item], lines: [{ item, fields: { by: person, kind: "edited", changed: [changed] } }] });
  const steps = [file("a", 0), logged("b", 1, "description"), file("c", 1), logged("d", 2, "related to"), file("e", 60, "L-1"), logged("f", 120, "lane", "L-1"), file("g", 200, "L-2"), logged("h", 201, "lane", "L-3")];
  const rows = pastSteps(steps).map(pastStepView);
  assert.deepEqual(rows.map((row) => [row.commit, row.label, row.who ?? ""]), [
    ["b", "L-5: description edited", "Trial Person"],
    ["d", "L-5: related to edited", "Trial Person"],
    // Too far apart to be one change, and another Item's line: each stays a step.
    ["e", "L-1 edited", ""],
    ["f", "L-1: lane edited", "Trial Person"],
    ["g", "L-2 edited", ""],
    ["h", "L-3: lane edited", "Trial Person"],
  ]);
  // A commit's row names who when any of its lines does.
  const both = pastStepView({ commit: "x", at: at(5), items: ["L-1"], lines: [{ item: "L-1", fields: { kind: "edited", changed: ["title"] } }, { item: "L-1", fields: { by: person, kind: "answer" } }] });
  assert.deepEqual([both.label, both.who], ["L-1 answered", "Trial Person"]);
});
