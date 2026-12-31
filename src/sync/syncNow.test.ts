// Sync now's rounds (syncNow.ts). That a press reaches another machine's Item: src/syncNow.slow.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createSyncNow } from "./syncNow.ts";

function rig(withinMs = 60_000) {
  const said: string[] = [];
  const answers: (() => void)[] = [];
  let now = 0;
  let most = 0;
  const syncNow = createSyncNow({
    withinMs,
    fetch: async () => {
      said.push("fetch");
      most = Math.max(most, ++now);
      await new Promise<void>((done) => answers.push(done));
      now--;
    },
    late: (ms) => void said.push(`late ${ms}`),
    refresh: async () => void said.push("refresh"),
  });
  return { said, answers, syncNow, most: () => most };
}

const settle = () => new Promise<void>((done) => setImmediate(done));

test("the remote is fetched first, and the hosts are read after it", async () => {
  const { said, answers, syncNow } = rig();
  const done = syncNow();
  await settle();
  assert.deepEqual(said, ["fetch"]);
  answers[0]!();
  await done;
  assert.deepEqual(said, ["fetch", "refresh"]);
});

test("several presses in a row: one fetch at a time, and all that come while it runs share the next (#594)", async () => {
  const { said, answers, syncNow, most } = rig();
  const first = syncNow();
  const more = [syncNow(), syncNow(), syncNow()];
  await settle();
  assert.equal(answers.length, 1, "nothing beside the running one");
  answers[0]!();
  await first;
  await settle();
  assert.equal(answers.length, 2);
  answers[1]!();
  await Promise.all(more);
  assert.deepEqual(said, ["fetch", "refresh", "fetch", "refresh"]);
  assert.equal(most(), 1);
  // A later press is a round of its own.
  const again = syncNow();
  await settle();
  answers[2]!();
  await again;
  assert.equal(said.length, 6);
});

test("a remote that does not answer: it is said, the hosts are read without it, and a press meanwhile starts no second fetch", async () => {
  const { said, answers, syncNow } = rig(20);
  const done = syncNow();
  while (!said.includes("refresh")) await new Promise<void>((next) => setTimeout(next, 5));
  assert.deepEqual(said, ["fetch", "late 20", "refresh"]);
  void syncNow();
  await settle();
  assert.equal(answers.length, 1);
  answers[0]!();
  await done;
  assert.deepEqual(said.slice(0, 4), ["fetch", "late 20", "refresh", "refresh"], "read again once it came through");
  await settle();
  answers[1]!();
});

test("a fetch or a read that throws ends its round and not the button", async () => {
  let fetches = 0;
  const syncNow = createSyncNow({
    fetch: async () => { fetches++; throw new Error("no git"); },
    late: () => assert.fail("it answered"),
    refresh: async () => { throw new Error("no store"); },
  });
  await syncNow();
  await syncNow();
  assert.equal(fetches, 2);
});
