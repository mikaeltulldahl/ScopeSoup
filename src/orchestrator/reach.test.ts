// A remote that does not answer (#589): a server that takes the connection and says nothing, as a hung network does. No real host.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { reachingGit } from "./process.ts";
import { fetchMain } from "./worktree.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/adapter.ts";
import { gitIn } from "../hosts/metaBranch/git.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { TestClone } from "../hosts/metaBranch/testRepo.ts";
import { createReach, noAnswer, patience, remoteAsked } from "../hosts/reach.ts";
import { counted, silentRemote } from "../hosts/silentRemote.ts";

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

  test("git is told to end a silent connection, and what a person set themselves stays", () => {
    const http = { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "60" };
    const options = "-o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4";
    const ssh = { GIT_SSH_COMMAND: `ssh ${options}` };
    assert.deepEqual(patience("fetch", {}, ""), { ...http, ...ssh });
    // A push waits for the server's hooks, which may say nothing for minutes.
    assert.deepEqual(patience("push", {}, ""), { ...http, GIT_HTTP_LOW_SPEED_TIME: "600", ...ssh });
    assert.deepEqual(patience("fetch", { GIT_SSH_COMMAND: "ssh -i key" }, "core.sshcommand ssh -i other\n"), { ...http, GIT_SSH_COMMAND: `ssh -i key ${options}` });
    assert.deepEqual(patience("fetch", {}, 'core.sshcommand "C:/Program Files/Git/usr/bin/ssh.exe" -i key\n'), { ...http, GIT_SSH_COMMAND: `"C:/Program Files/Git/usr/bin/ssh.exe" -i key ${options}` });
    assert.deepEqual(patience("fetch", { GIT_SSH_COMMAND: "plink -batch" }, ""), http);
    assert.deepEqual(patience("fetch", {}, "ssh.variant plink\n"), http);
    assert.deepEqual(patience("fetch", { GIT_SSH: "plink" }, ""), http);
    assert.deepEqual(patience("fetch", { GIT_HTTP_LOW_SPEED_TIME: "5" }, ""), ssh);
    assert.deepEqual(patience("fetch", {}, "http.https://example.invalid/.lowspeedtime 5\n"), ssh);
  });

  test("what git, curl and ssh say of a dead connection is told from a refusal", () => {
    for (const said of ["Operation too slow. Less than 1 bytes/sec transferred the last 60 seconds", "Timeout, server example.invalid not responding.", "Connection timed out during banner exchange", "Failed to connect to example.invalid port 443 after 130211 ms: Couldn't connect to server"]) assert.equal(noAnswer(said), true, said);
    for (const said of ["Permission denied (publickey).", "Could not resolve host: example.invalid", "Repository acme/timeout-lib not found.", "! [rejected] main -> main (fetch first)"]) assert.equal(noAnswer(said), false, said);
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
  });

  test("where git measures nothing a fetch ends at its limit, and the others to that address fail at once", async () => {
    const { dir, tip, clone: cloned } = project();
    const [clone, other] = [cloned(), cloned()];
    const silent = await silentRemote();
    cleanups.push(silent.close);
    const { reach, commands, questions } = counted(createReach({ now: () => 0, answerMs: 1000, pauseMs: 1000 }));
    // Short only while the remote hangs: a git that must succeed has the time a loaded machine takes.
    let limit = 1500;
    const git = reachingGit(reach, () => limit);
    clone.git(["remote", "set-url", "origin", silent.url]);
    await assert.rejects(fetchMain(git, clone.dir, "main", "origin"), /git fetch did not finish within/);
    // A fetch and a push of the same tick fail at once.
    await assert.rejects(fetchMain(git, clone.dir, "main", "origin"), /origin did not answer/);
    assert.equal((await git(["push", "origin", "HEAD:refs/heads/x"], clone.dir)).code, 1);
    assert.deepEqual([commands(), await Promise.all(questions)], [1, [false]], "the fetch and one question beside the others");
    limit = 60_000;
    // What asks no remote goes on, and so does another repository, whose `origin` is another one.
    assert.equal((await git(["rev-parse", "--git-dir"], clone.dir)).code, 0);
    assert.equal(await fetchMain(git, other.dir, "main", "origin"), tip);
    clone.git(["remote", "set-url", "origin", dir]);
    assert.equal(await fetchMain(git, clone.dir, "main", "origin"), tip);
  });

  // The remote does not answer, and this machine is overloaded: the script that stands in for git makes `git config --get-regexp` take
  // longer than the fetch's limit, or kills the `git ls-remote` that asks whether the remote answers. Either way the remote is paused.
  for (const [what, line] of [
    ["reading the settings takes longer than the limit", 'case "$*" in *--get-regexp*) sleep 2;; esac'],
    ["the question to the remote is ended without a word", 'case "$*" in "ls-remote origin HEAD") kill -9 $$;; esac'],
  ] as const) test(`${what}: the next command still fails at once`, { skip: process.platform === "win32" }, async () => {
    const clone = project().clone();
    const silent = await silentRemote();
    cleanups.push(silent.close);
    clone.git(["remote", "set-url", "origin", silent.url]);
    const executable = join(clone.dir, "loaded-git");
    writeFileSync(executable, `#!/bin/sh\n${line}\nexec git "$@"\n`, { mode: 0o755 });
    const { reach, questions } = counted(createReach({ now: () => 0, answerMs: 900 }));
    const git = gitIn(clone.dir, { executable, timeoutMs: 1000, reach });
    await assert.rejects(git(["fetch", "origin", "main"]), /git fetch did not finish within/);
    assert.deepEqual(await Promise.all(questions), [false]);
    await assert.rejects(git(["fetch", "origin", "main"]), /origin did not answer/);
  });

  test("a command whose connection died pauses the remote only until it answers the question", async () => {
    const reach = createReach();
    const dead = async (): Promise<never> => Promise.reject(new Error("Timeout, server not responding."));
    await assert.rejects(reach.guard(ORIGIN, async () => true, dead), /not responding/);
    await wait(1);
    assert.equal(await reach.guard(ORIGIN, never, async () => ok), ok);
  });

  test("a read that hits its own short limit asks, and pauses nothing until that gets no answer", async () => {
    const reach = createReach();
    let said: (answered: boolean) => void = () => undefined;
    const short = async (): Promise<never> => Promise.reject(new Error("git fetch did not finish within 10000 ms; it was ended"));
    await assert.rejects(reach.guard(ORIGIN, () => new Promise((answer) => (said = answer)), short), /did not finish/);
    assert.equal(await reach.guard(ORIGIN, never, async () => ({ code: 1, stderr: "refused" })).then((got) => got.code), 1, "it runs");
    said(false);
    await wait(1);
    await assert.rejects(reach.guard(ORIGIN, never, async () => ok), /origin did not answer/);
  });

  // Of what a stop ends, only the host asks the same remote; the loop waits for its tick.
  test("a push of the project's under way when Scope Soup stops finishes", { skip: process.platform === "win32" }, async () => {
    const { dir, clone: cloned } = project();
    const clone = cloned();
    const hooks = join(clone.dir, "slow-hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\ntouch \"$0.ran\"\nsleep 1\n", { mode: 0o755 });
    clone.git(["config", "core.hooksPath", hooks]);
    const reach = createReach();
    const host = createMetaBranchHost({ repoDir: clone.dir, allowWrites: true, person: { name: "a", email: "a@example.invalid" }, machine: "laptop-a", idPrefix: "A", reach });
    const pushed = reachingGit(reach)(["push", "origin", "origin/main:refs/heads/work"], clone.dir);
    while (!existsSync(join(hooks, "pre-push.ran"))) await wait(20);
    await host.stop?.();
    assert.equal((await pushed).code, 0);
    assert.match(clone.git(["ls-remote", dir, "refs/heads/work"]), /refs\/heads\/work/);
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
