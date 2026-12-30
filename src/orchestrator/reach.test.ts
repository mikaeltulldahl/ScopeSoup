// A remote that does not answer (#589): a server that takes the connection and says nothing, as a hung network does. No real host.

import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import { reachingGit } from "./process.ts";
import { fetchMain } from "./worktree.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { TestClone } from "../hosts/metaBranch/testRepo.ts";
import { createReach, longestMs, noAnswer, patience, remoteAsked } from "../hosts/reach.ts";
import { silentRemote } from "../hosts/silentRemote.ts";

const cleanups: (() => void)[] = [];
after(() => cleanups.reverse().forEach((cleanup) => cleanup()));

const never = (): Promise<never> => new Promise(() => undefined);
const wait = (ms: number): Promise<void> => new Promise((next) => setTimeout(next, ms));
const ok = { code: 0, stderr: "" };
const ORIGIN = { key: "the address", name: "origin" };

function project(): { dir: string; tip: string; clone: () => TestClone } {
  const origin = createTestRepo();
  cleanups.push(() => origin.cleanup());
  const tip = origin.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  return { dir: origin.dir, tip, clone: () => {
    const clone = cloneTestRepo(origin);
    cleanups.push(() => clone.cleanup());
    clone.git(["config", "http.proxy", ""]);
    return clone;
  } };
}

describe("a remote that does not answer", { concurrency: 4 }, () => {
  test("the remote a git command asks is named; a command that asks none names none", () => {
    assert.equal(remoteAsked(["-c", "push.gpgSign=false", "push", "--quiet", "origin", "a:b"]), "origin");
    assert.equal(remoteAsked(["ls-remote", "--heads", "other", "refs/heads/x"]), "other");
    assert.equal(remoteAsked(["clone", "--quiet", "--origin", "origin", "the-address", "folder"]), "the-address");
    assert.equal(remoteAsked(["rev-parse", "origin/main"]), null);
  });

  test("git is told to end a silent connection, except where a person set that or their ssh command themselves", () => {
    const http = { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "60" };
    const ssh = { GIT_SSH_COMMAND: "ssh -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4" };
    assert.deepEqual(patience({}, ""), { ...http, ...ssh });
    assert.deepEqual(patience({ GIT_SSH_COMMAND: "ssh -i key" }, ""), http);
    assert.deepEqual(patience({ GIT_SSH: "plink" }, ""), http);
    assert.deepEqual(patience({}, "core.sshcommand ssh -i key\n"), http);
    assert.deepEqual(patience({ GIT_HTTP_LOW_SPEED_TIME: "5" }, ""), ssh);
    assert.deepEqual(patience({}, "http.https://example.invalid/.lowspeedtime 5\n"), ssh);
  });

  test("what git, curl and ssh say of a dead connection is told from a refusal", () => {
    for (const said of ["Operation too slow. Less than 1 bytes/sec transferred the last 60 seconds", "Timeout, server example.invalid not responding.", "Connection timed out during banner exchange", "Failed to connect to example.invalid port 443 after 130211 ms: Couldn't connect to server"]) assert.equal(noAnswer(said), true, said);
    for (const said of ["Permission denied (publickey).", "Could not resolve host: example.invalid", "! [rejected] main -> main (fetch first)"]) assert.equal(noAnswer(said), false, said);
  });

  test("git ends a silent HTTP connection itself, and leaves a slow one that lives alone", async () => {
    const silent = await silentRemote();
    cleanups.push(silent.close);
    const slow = createServer((socket) => {
      socket.on("error", () => undefined);
      let beat: NodeJS.Timeout | undefined;
      socket.on("close", () => clearInterval(beat));
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: application/x-git-upload-pack-advertisement\r\nTransfer-Encoding: chunked\r\n\r\n");
        let beats = 0;
        // Eight seconds of little, then an answer that is no repository's.
        beat = setInterval(() => (++beats < 16 ? socket.write("5\r\n#0005\r\n") : socket.end("0\r\n\r\n")), 500);
      });
    });
    await new Promise<void>((done) => slow.listen(0, "127.0.0.1", done));
    cleanups.push(() => void slow.close());
    const git = reachingGit(createReach({ silentS: 3 }));
    const { dir } = project().clone();
    const started = Date.now();
    const [dead, alive] = await Promise.all([
      git(["ls-remote", silent.http], dir),
      git(["ls-remote", `http://127.0.0.1:${(slow.address() as AddressInfo).port}/x`], dir).then((got) => ({ ...got, ms: Date.now() - started })),
    ]);
    assert.match(dead.stderr, /too slow/);
    assert.doesNotMatch(alive.stderr, /too slow/);
    assert.ok(alive.ms > 6000, `ended after ${alive.ms} ms`);
    await git.stop();
  });

  test("where git measures nothing a fetch ends at its limit; nothing is asked during the pause, and it works again after it", async () => {
    const { dir, tip, clone: cloned } = project();
    const [clone, other] = [cloned(), cloned()];
    const silent = await silentRemote();
    cleanups.push(silent.close);
    let now = 0;
    const git = reachingGit(createReach({ now: () => now, answerMs: 1000, pauseMs: 1000 }), () => 1500);
    clone.git(["remote", "set-url", "origin", silent.url]);
    await assert.rejects(fetchMain(git, clone.dir, "main", "origin"), /did not finish within/);
    // A fetch and a push of the same tick fail at once.
    await assert.rejects(fetchMain(git, clone.dir, "main", "origin"), /origin did not answer/);
    assert.equal((await git(["push", "origin", "HEAD:refs/heads/x"], clone.dir)).code, 1);
    await wait(1500);
    assert.equal(silent.asked(), 2, "the fetch and one question beside the others");
    // What asks no remote goes on, and so does another repository, whose `origin` is another one.
    assert.equal((await git(["rev-parse", "--git-dir"], clone.dir)).code, 0);
    assert.equal(await fetchMain(git, other.dir, "main", "origin"), tip);
    clone.git(["remote", "set-url", "origin", dir]);
    assert.equal(await fetchMain(git, clone.dir, "main", "origin"), tip);
    clone.git(["remote", "set-url", "origin", silent.url]);
    now = 1000;
    await git.stop();
    assert.match((await git(["fetch", "origin"], other.dir)).stderr, /stopping/);
    assert.equal(silent.asked(), 2);
  });

  test("a push may take long: its hooks run", () => {
    assert.ok(longestMs("push") > longestMs("fetch"));
  });

  test("a command whose connection died pauses the remote only until it answers the question", async () => {
    const reach = createReach();
    const dead = async (): Promise<never> => Promise.reject(new Error("Timeout, server not responding."));
    await assert.rejects(reach.guard(ORIGIN, async () => true, dead), /not responding/);
    await wait(1);
    assert.equal(await reach.guard(ORIGIN, never, async () => ok), ok);
  });

  test("a refusal pauses nothing", async () => {
    const reach = createReach();
    const refused = { code: 128, stderr: "Permission denied (publickey)." };
    assert.equal(await reach.guard(ORIGIN, () => assert.fail("asked"), async () => refused), refused);
    assert.equal(await reach.guard(ORIGIN, never, async () => ok), ok);
  });

  test("while the remote does not answer it is asked once per pause, beside the commands, which run again when it has answered", async () => {
    let now = 0;
    let answers = false;
    let asked = 0;
    const reach = createReach({ now: () => now, pauseMs: 1000 });
    const probe = async (): Promise<boolean> => (asked++, answers);
    await reach.guard(ORIGIN, probe, async () => ({ code: 128, stderr: "Operation too slow" }));
    await wait(1);
    assert.equal(asked, 1);
    // Another remote is another matter.
    assert.equal(await reach.guard({ ...ORIGIN, key: "elsewhere" }, never, async () => ok), ok);
    let ran = 0;
    const run = async (): Promise<typeof ok> => (ran++, ok);
    const both = async (): Promise<string[]> => {
      const got = await Promise.allSettled([reach.guard(ORIGIN, probe, run), reach.guard(ORIGIN, probe, run)]);
      await wait(1);
      return got.map((each) => each.status);
    };
    for (const [at, questions] of [[999, 1], [1000, 2], [1999, 2], [2000, 3]] as const) {
      now = at;
      answers = at === 2000;
      assert.deepEqual([await both(), asked, ran], [["rejected", "rejected"], questions, 0], `at ${at}`);
    }
    assert.deepEqual([await both(), asked, ran], [["fulfilled", "fulfilled"], 3, 2]);
  });
});
