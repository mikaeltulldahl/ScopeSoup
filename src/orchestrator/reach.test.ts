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

describe("reach", { concurrency: 4 }, () => {
  test("the remote a git command asks is named; a command that asks none names none", () => {
    assert.equal(remoteAsked(["-c", "push.gpgSign=false", "push", "--quiet", "origin", "a:b"]), "origin");
    assert.equal(remoteAsked(["ls-remote", "--heads", "other", "refs/heads/x"]), "other");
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
    // What asks no remote goes on.
    assert.equal((await git(["rev-parse", "--git-dir"], clone.dir)).code, 0);
    clone.git(["remote", "set-url", "origin", origin.dir]);
    now = 1000;
    assert.equal(await fetchMain(git, clone.dir, "main", "origin"), tip);
  });

  test("a command that takes long goes on while the remote answers", async () => {
    let asked = 0;
    const reach = createReach({ checkMs: 5 });
    const done = await reach.guard("origin", async () => ++asked > 0, async (hold) => {
      hold.end = () => assert.fail("ended");
      while (asked < 3) await new Promise((next) => setTimeout(next, 5));
      return ok;
    });
    assert.equal(done, ok);
  });

  test("after the pause the remote is asked once for all that wait, and nothing is run when it still does not answer", async () => {
    let now = 0;
    let answers = false;
    let asked = 0;
    const reach = createReach({ now: () => now, checkMs: 5, pauseMs: 1000 });
    const probe = async (): Promise<boolean> => (asked++, answers);
    const hung = reach.guard("origin", probe, (hold) => new Promise<{ code: number }>((_, refuse) => (hold.end = (why) => refuse(new Error(why)))));
    await assert.rejects(hung, /was ended: origin did not answer/);
    // Another remote is another matter.
    assert.equal(await reach.guard("elsewhere", never, async () => ok), ok);
    now = 1000;
    asked = 0;
    let ran = 0;
    const run = async (): Promise<{ code: number }> => (ran++, ok);
    const both = await Promise.allSettled([reach.guard("origin", probe, run), reach.guard("origin", probe, run)]);
    assert.deepEqual([both.map((each) => each.status), asked, ran], [["rejected", "rejected"], 1, 0]);
    now = 2000;
    answers = true;
    assert.equal(await reach.guard("origin", probe, run), ok);
    assert.equal(ran, 1);
  });
});
