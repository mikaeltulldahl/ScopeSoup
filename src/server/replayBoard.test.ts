// GET /api/replay/board (#454): the board as it was at a step of the meta branch, from a real history of one Item whose change the
// reviewer approves. An approval alone is not the merge queue (#520).

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { BoardView } from "../core/views.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/adapter.ts";
import { createTestRepo, itemMd, jsonl } from "../hosts/metaBranch/testRepo.ts";
import { openStore } from "../store/store.ts";
import { createServer } from "./server.ts";

const REF = "refs/scopesoup/meta";
const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const repo = createTestRepo();
const store = openStore(":memory:");
const server = createServer({ store, port: 0, replay: createMetaBranchHost({ repoDir: repo.dir }).history });
let base: string;

before(async () => {
  base = (await server.start()).url;
});
after(async () => {
  await server.stop();
  store.close();
  repo.cleanup();
});

let minute = 0;
const log: object[] = [];
/** One more line in the Item's log, in a commit of its own, a minute after the one before. */
function step(kind: string, fields: object = {}, by: object = { who: "scopesoup", machine: "desk", agent: true }): string {
  const at = new Date(Date.UTC(2026, 10, 18, 9, minute++)).toISOString();
  log.push({ at, by, kind, ...fields });
  return repo.commit(REF, { "items/A-1/item.md": itemMd("A-1", "Tide table", "doing"), "items/A-1/log.jsonl": jsonl(...log) }, at);
}
async function shown(commit: string): Promise<{ lane: string | null; actor: string; reason: string; waiting: number; yourTurn: number }> {
  // A connection of its own: `step` blocks this process while git runs, and the server may close an idle one just as it is used again.
  const response = await fetch(`${base}/api/replay/board?commit=${commit}`, { headers: { connection: "close" } });
  assert.equal(response.status, 200);
  const board = (await response.json()) as BoardView;
  const [card, ...more] = board.lanes.flatMap((lane) => lane.cards);
  assert.ok(card && more.length === 0);
  return { lane: card.lane, actor: card.actor, reason: card.reason, waiting: board.queue.waiting.length, yourTurn: board.yourTurn.length };
}
const session = (role: string, next?: string): string => step("session", { role, outcome: "succeeded", summary: "Done.", ...(next ? { next } : {}) });
const asksReview = (sha: string, set: string): string =>
  step("question", { question: `The reviewer approved scopesoup/A-1 at ${sha.slice(0, 7)}. A person reviews it before the merge queue: the project's setting is that a person reviews every change.`, options: [{ label: "Approve", description: "into the merge queue" }], parked: "needs-review", set });

test("an approved change is in the merge queue in Rewind only once nothing else has it: not while the implementor fixes findings, nor while a person reviews it", async () => {
  step("created", {}, { who: "ada", agent: false });
  session("triage", "implement");
  step("revision", { sha: SHA1, branch: "scopesoup/A-1" });
  session("implement", "review");

  // Approved with a finding the implementor fixes first: In review between two sessions, as the live board has it.
  step("review", { sha: SHA1, verdict: "pass", findings: ["[should] Name the unit."] });
  const fixing = await shown(session("review", "implement"));
  assert.deepEqual([fixing.lane, fixing.waiting], ["in-review", 0]);

  // Approved, and a person reviews it: everyone's turn.
  step("revision", { sha: SHA2, branch: "scopesoup/A-1" });
  session("implement", "review");
  step("review", { sha: SHA2, verdict: "pass", findings: [] });
  const set = "1@2026-11-18T09:08:30.000Z";
  asksReview(SHA2, set);
  const asked = await shown(session("review"));
  assert.deepEqual([asked.lane, asked.actor, asked.waiting, asked.yourTurn], ["in-review", "anyone", 0, 1]);
  assert.match(asked.reason, /^Review the change: The reviewer approved scopesoup\/A-1 at 2222222\./);

  // The person approved: in the queue.
  const queued = await shown(step("answer", { answer: "Approve", toSet: set }, { who: "ada", machine: "desk", agent: false }));
  assert.deepEqual([queued.lane, queued.reason, queued.waiting, queued.yourTurn], ["queued", "approved; waiting in the queue (position 1 of 1)", 1, 0]);
});

test("a person's findings on the approved change take it out of the merge queue in Rewind", async () => {
  const set = "2@2026-11-18T09:30:00.000Z";
  asksReview(SHA2, set);
  const found = await shown(step("answer", { answer: "Name the harbour too.", toSet: set }, { who: "ada", machine: "desk", agent: false }));
  assert.deepEqual([found.lane, found.waiting, found.yourTurn], ["in-review", 0, 0]);
});
