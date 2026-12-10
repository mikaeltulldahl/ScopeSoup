// The meta branch's history for Replay (history.ts): the commits that changed an Item, and the Items as they were in one.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createMetaBranchHost } from "./adapter.ts";
import { MAX_STEPS } from "./history.ts";
import { createTestRepo, itemMd, jsonl } from "./testRepo.ts";

const REF = "refs/scopesoup/meta";
const repo = createTestRepo();
after(() => repo.cleanup());
const agent = { who: "implementer", machine: "desk", agent: true };
const one = itemMd("A-1", "Tide table", "todo");
const created = { at: "2026-11-18T09:00:00Z", by: { who: "ada", agent: false }, kind: "created" };
const claimed = { at: "2026-11-18T10:00:00Z", by: agent, kind: "claimed", until: "2026-11-18T12:00:00Z" };
const commits = [
  repo.commit(REF, { "items/A-1/item.md": one, "items/A-1/log.jsonl": jsonl(created) }, "2026-11-18T09:00:00Z"),
  repo.commit(REF, { "items/A-1/item.md": one, "items/A-1/log.jsonl": jsonl(created), settings: "{}" }, "2026-11-18T09:30:00Z"),
  repo.commit(REF, { "items/A-1/item.md": itemMd("A-1", "Tide table", "doing"), "items/A-1/log.jsonl": jsonl(created, claimed), settings: "{}" }, "2026-11-18T10:00:00Z"),
];
const other = repo.commit("refs/heads/elsewhere", { "items/B-1/item.md": itemMd("B-1", "Not here", "todo") }, "2026-11-18T11:00:00Z");

test("each commit that changed an Item is a step with its time, oldest first; others are not", async () => {
  const { history } = createMetaBranchHost({ repoDir: repo.dir });
  assert.deepEqual((await history.steps()).map(({ commit, at }) => ({ commit, at })), [{ commit: commits[0], at: "2026-11-18T09:00:00.000Z" }, { commit: commits[2], at: "2026-11-18T10:00:00.000Z" }]);
  assert.ok(MAX_STEPS >= 1000);
});

test("the Items as they were in a step, with who held them; only a commit of the meta ref's history is read", async () => {
  const { history } = createMetaBranchHost({ repoDir: repo.dir });
  const first = await history.at(commits[0]!);
  const then = await history.at(commits[2]!);
  assert.deepEqual(first?.works.map((work) => [work.ref.id, work.state, work.holder]), [["A-1", "todo", undefined]]);
  assert.deepEqual(then?.works.map((work) => [work.state, work.holder?.actor.name]), [["doing", "implementer on desk"]]);
  assert.equal(then?.at, "2026-11-18T10:00:00.000Z");
  for (const commit of [other, "--output=x", commits[0]!.slice(0, 12), "HEAD"]) assert.equal(await history.at(commit), null, commit);
  assert.deepEqual(await createMetaBranchHost({ repoDir: repo.dir, ref: "refs/scopesoup/none" }).history.steps(), []);
});

test("a step has the Items its commit changed and the log lines it added; the board at it the same lines", async () => {
  const own = createTestRepo();
  try {
    const session = { at: "2026-11-18T10:05:00Z", by: agent, kind: "session", role: "triage", model: "haiku", outcome: "succeeded", summary: "Ready, small. 2 questions for a person.", durationMs: 60_000, ready: true, size: "small" };
    const commits = [
      own.commit(REF, { "items/A-1/item.md": one, "items/A-1/log.jsonl": jsonl(created) }, "2026-11-18T09:00:00Z"),
      own.commit(REF, { "items/A-1/item.md": one, "items/A-1/log.jsonl": jsonl(created, session) }, "2026-11-18T10:05:00Z"),
      own.commit(REF, { "items/A-1/item.md": itemMd("A-1", "Tide table", "doing"), "items/A-1/log.jsonl": jsonl(created, session) }, "2026-11-18T10:06:00Z"),
    ];
    const { history } = createMetaBranchHost({ repoDir: own.dir });
    const steps = await history.steps();
    assert.deepEqual(steps.map((step) => [step.commit, step.items, step.lines.map((line) => [line.item, line.fields.kind])]), [
      [commits[0], ["A-1"], [["A-1", "created"]]],
      [commits[1], ["A-1"], [["A-1", "session"]]],
      [commits[2], ["A-1"], []],
    ]);
    assert.deepEqual(steps[1]?.lines[0]?.fields, session);
    const [first, ended, edited] = await Promise.all(commits.map((commit) => history.at(commit)));
    assert.deepEqual(first?.lines.map((line) => line.fields.kind), ["created"]);
    assert.deepEqual(ended?.lines, [{ item: "A-1", fields: session }]);
    assert.deepEqual(edited?.lines, []);
  } finally {
    own.cleanup();
  }
});
