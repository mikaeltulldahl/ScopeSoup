// A remote that does not answer (#589): a server that takes the connection and says nothing, as a hung network does. No real host.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { reachingGit } from "./process.ts";
import { fetchMain } from "./worktree.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import { createReach, remoteAsked } from "../hosts/reach.ts";
import { silentRemote } from "../hosts/silentRemote.ts";

const cleanups: (() => void)[] = [];
after(() => cleanups.reverse().forEach((cleanup) => cleanup()));

const never = (): Promise<never> => new Promise(() => undefined);
const ok = { code: 0 };
const ORIGIN = { key: "the address", name: "origin", command: "fetch" };
const wait = (ms: number): Promise<void> => new Promise((next) => setTimeout(next, ms));

describe("reach", { concurrency: 4 }, () => {
  test("the remote a git command asks is named; a command that asks none names none", () => {
    assert.equal(remoteAsked(["-c", "push.gpgSign=false", "push", "--quiet", "origin", "a:b"]), "origin");
    assert.equal(remoteAsked(["ls-remote", "--heads", "other", "refs/heads/x"]), "other");
    assert.equal(remoteAsked(["clone", "--quiet", "--origin", "origin", "the-address", "folder"]), "the-address");
    assert.equal(remoteAsked(["rev-parse", "origin/main"]), null);
  });

  test("a fetch from a remote that hangs ends, nothing is asked during the pause, and it works again after it", async () => {
    const origin = createTestRepo();
    cleanups.push(() => origin.cleanup());
    const tip = origin.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
    const clone = cloneTestRepo(origin);
    cleanups.push(() => clone.cleanup());
    const silent = await silentRemote();
    cleanups.push(silent.close);
    let now = 0;
    const git = reachingGit(createReach({ now: () => now, checkMs: 100, answerMs: 1500, pauseMs: 1000 }));
    clone.git(["remote", "set-url", "origin", silent.url]);
    await assert.rejects(fetchMain(git, clone.dir, "main", "origin"), /origin did not answer within 2 s/);
    const asked = silent.asked();
    assert.equal(asked, 2, "the fetch and one question beside it");
    // The pause: a fetch and a push fail at once, without a connection.
    now = 999;
    await assert.rejects(fetchMain(git, clone.dir, "main", "origin"), /did not answer/);
    assert.equal((await git(["push", "origin", "HEAD:refs/heads/x"], clone.dir)).code, 1);
    assert.equal(silent.asked(), asked);
    // What asks no remote goes on, and so does another repository, whose `origin` is another one.
    assert.equal((await git(["rev-parse", "--git-dir"], clone.dir)).code, 0);
    const other = cloneTestRepo(origin);
    cleanups.push(() => other.cleanup());
    assert.equal(await fetchMain(git, other.dir, "main", "origin"), tip);
    // After the pause it is asked again, and no command waits for that.
    now = 1000;
    const before = Date.now();
    await assert.rejects(fetchMain(git, clone.dir, "main", "origin"), /did not answer/);
    assert.ok(Date.now() - before < 1000, "waited for the question");
    clone.git(["remote", "set-url", "origin", origin.dir]);
    assert.equal(await fetchMain(git, clone.dir, "main", "origin"), tip);
    clone.git(["remote", "set-url", "origin", silent.url]);
    await git.stop();
    const last = silent.asked();
    assert.match((await git(["fetch", "origin"], other.dir)).stderr, /stopping/);
    assert.equal(silent.asked(), last);
  });

  test("a command that takes long goes on while the remote answers", async () => {
    let asked = 0;
    const reach = createReach({ checkMs: 5 });
    const done = await reach.guard(ORIGIN, async () => ++asked > 0, async (hold) => {
      hold.end = () => assert.fail("ended");
      while (asked < 3) await new Promise((next) => setTimeout(next, 5));
      return ok;
    });
    assert.equal(done, ok);
  });

  test("a command on a dead connection ends at its limit though the remote answers others, and the next one runs", async () => {
    const reach = createReach({ checkMs: 5, limitMs: (command) => (command === "fetch" ? 40 : 60_000) });
    const hung = reach.guard(ORIGIN, async () => true, (hold) => new Promise<{ code: number }>((_, refuse) => (hold.end = (why) => refuse(new Error(why)))));
    await assert.rejects(hung, /was ended: it took longer than/);
    assert.equal(await reach.guard(ORIGIN, never, async () => ok), ok);
  });

  test("a command that succeeds answers for the remote, though the question beside it gets no answer", async () => {
    const reach = createReach({ checkMs: 5 });
    let unanswered: (said: boolean) => void = () => undefined;
    let asked = false;
    const probe = (): Promise<boolean> => ((asked = true), new Promise((said) => (unanswered = said)));
    await reach.guard(ORIGIN, probe, async () => {
      while (!asked) await wait(5);
      return ok;
    });
    unanswered(false);
    await wait(1);
    assert.equal(await reach.guard(ORIGIN, never, async () => ok), ok);
  });

  test("after the pause the remote is asked once, beside the commands, which run again when it has answered", async () => {
    let now = 0;
    let answers = false;
    let asked = 0;
    const reach = createReach({ now: () => now, checkMs: 5, pauseMs: 1000 });
    const probe = async (): Promise<boolean> => (asked++, answers);
    const hung = reach.guard(ORIGIN, probe, (hold) => new Promise<{ code: number }>((_, refuse) => (hold.end = (why) => refuse(new Error(why)))));
    await assert.rejects(hung, /was ended: origin did not answer/);
    // Another remote is another matter.
    assert.equal(await reach.guard({ ...ORIGIN, key: "elsewhere" }, never, async () => ok), ok);
    let ran = 0;
    const run = async (): Promise<{ code: number }> => (ran++, ok);
    const both = async (): Promise<string[]> => {
      const got = await Promise.allSettled([reach.guard(ORIGIN, probe, run), reach.guard(ORIGIN, probe, run)]);
      await wait(1);
      return got.map((each) => each.status);
    };
    asked = 0;
    for (const [at, questions] of [[999, 0], [1000, 1], [1999, 1], [2000, 2]] as const) {
      now = at;
      answers = at === 2000;
      assert.deepEqual([await both(), asked, ran], [["rejected", "rejected"], questions, 0], `at ${at}`);
    }
    assert.deepEqual([await both(), asked, ran], [["fulfilled", "fulfilled"], 2, 2]);
  });
});
