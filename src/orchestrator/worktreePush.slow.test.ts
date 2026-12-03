// A work branch pushed while its Item waits for a person, and taken up on another machine (#271, #5): the git helpers in
// worktree.ts against throwaway repositories (a bare remote and two clones of it).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { execFileSyncRetrying } from "../hosts/spawnRetry.ts";
import { isolateGitConfig } from "./fixtures/git-env.ts";
import { realGit } from "./process.ts";
import { COMMIT_FILE_MAX, catchUpBranch, catchUpDetached, commitAll, deleteRemoteBranch, fetchWork, hasUncommitted, localBranches, pushBranch, pushedBranches, RemoteUnread, remoteBranch, startOf } from "./worktree.ts";

const restoreGitConfig = isolateGitConfig();
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  restoreGitConfig();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSyncRetrying("git", ["-c", "core.autocrlf=false", ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

/** A bare remote with one commit on main, and two clones of it with an identity (the two machines). */
function machines(): { a: string; b: string; remote: string } {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-push-"));
  dirs.push(dir);
  const seed = join(dir, "seed");
  git(dir, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "The project.\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "start");
  const remote = join(dir, "remote.git");
  git(dir, "clone", "-q", "--bare", seed, remote);
  const clone = (name: string): string => {
    const path = join(dir, name);
    git(dir, "clone", "-q", remote, path);
    git(path, "config", "user.name", "t");
    git(path, "config", "user.email", "t@example.invalid");
    return path;
  };
  return { a: clone("a"), b: clone("b"), remote };
}

test("work committed and pushed on one machine is where another machine's branch starts, catches up and is deleted with it", async () => {
  const { a, b, remote } = machines();
  const branch = "scopesoup/7";
  // Machine a: the implementor committed part of it and left an edit; Scope Soup commits the rest and pushes.
  git(a, "checkout", "-q", "-b", branch);
  writeFileSync(join(a, "one.txt"), "one\n");
  git(a, "add", ".");
  git(a, "commit", "-q", "-m", "one");
  writeFileSync(join(a, "two.txt"), "two\n");
  const head = await commitAll(realGit, a, branch, "Work on 7 so far");
  assert.ok(head);
  assert.equal(await commitAll(realGit, a, branch, "nothing"), null, "nothing left to commit");
  await pushBranch(realGit, a, "origin", branch);
  assert.equal(git(remote, "rev-parse", `refs/heads/${branch}`), head);
  // Machine b, which never had the branch: it starts from the pushed one, not from main.
  const from = await startOf(realGit, b, "main", "origin", branch);
  assert.equal(from, `refs/remotes/origin/${branch}`);
  git(b, "checkout", "-q", "-b", branch, from);
  assert.equal(git(b, "rev-parse", "HEAD"), head);
  // An Item branch nobody pushed starts from main.
  assert.notEqual(await startOf(realGit, b, "main", "origin", "scopesoup/8"), "refs/remotes/origin/scopesoup/8");
  // Machine a goes on and pushes again; b's checked-out branch catches up (a fast-forward).
  writeFileSync(join(a, "three.txt"), "three\n");
  const newer = await commitAll(realGit, a, branch, "more");
  await pushBranch(realGit, a, "origin", branch);
  await catchUpBranch(realGit, b, "origin", branch);
  assert.equal(git(b, "rev-parse", "HEAD"), newer);
  // Never forced: b's own commit and a's newer push do not mix.
  writeFileSync(join(b, "four.txt"), "four\n");
  await commitAll(realGit, b, branch, "b's");
  writeFileSync(join(a, "five.txt"), "five\n");
  await commitAll(realGit, a, branch, "a's");
  await pushBranch(realGit, a, "origin", branch);
  await assert.rejects(pushBranch(realGit, b, "origin", branch), /git push origin scopesoup\/7 failed/);
  // Committing on another branch than the checkout's is refused.
  await assert.rejects(commitAll(realGit, b, "scopesoup/9", "x"), /is not on scopesoup\/9/);
  // The job closes: the remote's branch goes with the local one.
  await deleteRemoteBranch(realGit, a, "origin", branch);
  assert.equal(git(remote, "branch", "--list", branch), "");
  await deleteRemoteBranch(realGit, a, "origin", branch);
});

test("a diverged branch is merged with a merge commit, a conflicting one is left for the session with a note, and an unreadable remote is told apart from no branch", async () => {
  const { a, b, remote } = machines();
  const branch = "scopesoup/7";
  git(a, "checkout", "-q", "-b", branch);
  writeFileSync(join(a, "one.txt"), "one\n");
  await commitAll(realGit, a, branch, "one");
  await pushBranch(realGit, a, "origin", branch);
  git(b, "checkout", "-q", "-b", branch, await startOf(realGit, b, "main", "origin", branch));
  // Both go on: a pushes, b has its own commit on other paths. b merges a's push with a merge commit, and can push it.
  writeFileSync(join(a, "two.txt"), "two\n");
  const theirs = await commitAll(realGit, a, branch, "a's");
  await pushBranch(realGit, a, "origin", branch);
  writeFileSync(join(b, "three.txt"), "three\n");
  const mine = await commitAll(realGit, b, branch, "b's");
  assert.equal(await catchUpBranch(realGit, b, "origin", branch), null);
  assert.deepEqual(git(b, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").slice(1), [mine, theirs]);
  await pushBranch(realGit, b, "origin", branch);
  // Both change the same file: the merge conflicts, is aborted (the branch as it was, nothing half merged), and the session is told.
  git(a, "pull", "-q", "--ff-only", "origin", branch);
  writeFileSync(join(a, "one.txt"), "a's one\n");
  await commitAll(realGit, a, branch, "a's one");
  await pushBranch(realGit, a, "origin", branch);
  writeFileSync(join(b, "one.txt"), "b's one\n");
  const before = await commitAll(realGit, b, branch, "b's one");
  assert.match((await catchUpBranch(realGit, b, "origin", branch)) ?? "", /First merge origin\/scopesoup\/7 into it \(git merge origin\/scopesoup\/7\)/);
  assert.equal(git(b, "rev-parse", "HEAD"), before);
  assert.equal(git(b, "status", "--porcelain"), "");
  // No such branch is not an unreadable remote: the first is none, the second is waited on (strict) or taken for none (claims not shared).
  assert.equal(await remoteBranch(realGit, b, "origin", "scopesoup/8"), null);
  git(b, "remote", "set-url", "origin", join(remote, "..", "gone.git"));
  await assert.rejects(remoteBranch(realGit, b, "origin", branch), RemoteUnread);
  assert.equal(await remoteBranch(realGit, b, "origin", branch, false), null);
});

test("Scope Soup does not commit what looks like a secret or a large file on an agent's behalf", async () => {
  const { a } = machines();
  const branch = "scopesoup/7";
  git(a, "checkout", "-q", "-b", branch);
  writeFileSync(join(a, "work.txt"), "work\n");
  writeFileSync(join(a, ".env"), "TOKEN=x\n");
  writeFileSync(join(a, "server.pem"), "key\n");
  writeFileSync(join(a, "big.bin"), "");
  truncateSync(join(a, "big.bin"), COMMIT_FILE_MAX + 1);
  await commitAll(realGit, a, branch, "work");
  assert.equal(git(a, "show", "--name-only", "--format=", "HEAD"), "work.txt");
  assert.deepEqual(git(a, "status", "--porcelain").split("\n").sort(), ["?? .env", "?? big.bin", "?? server.pem"]);
});

test("a branch with no checkout catches up in a worktree of its own; Item branches are listed here and on the remote in one read each; uncommitted work is seen", async () => {
  const { a, b, remote } = machines();
  const branch = "scopesoup/7";
  git(a, "checkout", "-q", "-b", branch);
  writeFileSync(join(a, "one.txt"), "one\n");
  await commitAll(realGit, a, branch, "one");
  await pushBranch(realGit, a, "origin", branch);
  git(b, "checkout", "-q", "-b", branch, await startOf(realGit, b, "main", "origin", branch));
  assert.equal(await hasUncommitted(realGit, b), false);
  writeFileSync(join(b, "two.txt"), "two\n");
  assert.equal(await hasUncommitted(realGit, b), true);
  writeFileSync(join(b, ".env"), "TOKEN=x\n");
  const mine = await commitAll(realGit, b, branch, "b's");
  assert.equal(await hasUncommitted(realGit, b), false, "a file Scope Soup does not commit is not work it waits on");
  git(b, "checkout", "-q", "main");
  writeFileSync(join(a, "three.txt"), "three\n");
  const theirs = await commitAll(realGit, a, branch, "a's");
  await pushBranch(realGit, a, "origin", branch);
  // b's branch, checked out nowhere, has diverged from the pushed one: merged in a scratch worktree, then pushed without force.
  const scratch = join(remote, "..", "scratch");
  assert.equal(await catchUpDetached(realGit, b, "origin", branch, scratch), null);
  assert.deepEqual(git(b, "rev-list", "--parents", "-n", "1", branch).split(" ").slice(1), [mine, theirs]);
  assert.equal(git(b, "worktree", "list").split("\n").length, 1, "the scratch worktree is gone");
  await pushBranch(realGit, b, "origin", branch);
  assert.deepEqual([...(await localBranches(realGit, b, "scopesoup/")).keys()], [branch]);
  assert.deepEqual([...(await pushedBranches(realGit, b, "origin", "scopesoup/")).keys()], [branch]);
  git(b, "remote", "set-url", "origin", join(remote, "..", "gone.git"));
  await assert.rejects(pushedBranches(realGit, b, "origin", "scopesoup/"), RemoteUnread);
});

test("what a crash leaves does not stick: a scratch worktree is cleared first, a merge in progress is aborted before a commit; a delete holds a lease", async () => {
  const { a, b, remote } = machines();
  const branch = "scopesoup/7";
  git(a, "checkout", "-q", "-b", branch);
  writeFileSync(join(a, "one.txt"), "one\n");
  await commitAll(realGit, a, branch, "one");
  await pushBranch(realGit, a, "origin", branch);
  git(b, "checkout", "-q", "-b", branch, await startOf(realGit, b, "main", "origin", branch));
  writeFileSync(join(b, "one.txt"), "b's one\n");
  await commitAll(realGit, b, branch, "b's one");
  writeFileSync(join(a, "one.txt"), "a's one\n");
  await commitAll(realGit, a, branch, "a's one");
  await pushBranch(realGit, a, "origin", branch);
  // A crash after a conflicting merge: MERGE_HEAD and the markers stay. The next commit aborts the merge, so no marker is committed.
  git(b, "fetch", "-q", "origin");
  assert.throws(() => git(b, "merge", "-q", `origin/${branch}`));
  assert.match(git(b, "status", "--porcelain"), /^UU one\.txt/m);
  assert.equal(await commitAll(realGit, b, branch, "after the crash"), null);
  assert.equal(git(b, "show", `${branch}:one.txt`), "b's one");
  // A scratch worktree a crash left at the fixed path: the next detached catch-up clears it first instead of failing for good.
  git(b, "checkout", "-q", "main");
  const scratch = join(remote, "..", "scratch-left");
  git(b, "worktree", "add", "-q", "--detach", scratch, "main");
  assert.match((await catchUpDetached(realGit, b, "origin", branch, scratch)) ?? "", /merging them conflicts/);
  assert.equal(git(b, "worktree", "list").split("\n").length, 1);
  // A delete with a lease on a head that is not the remote's any more (another machine pushed since it was checked) is refused.
  const checked = git(remote, "rev-parse", `refs/heads/${branch}`);
  writeFileSync(join(a, "two.txt"), "two\n");
  await commitAll(realGit, a, branch, "two");
  await pushBranch(realGit, a, "origin", branch);
  await assert.rejects(deleteRemoteBranch(realGit, b, "origin", branch, true, checked), /--delete scopesoup\/7 failed/);
  assert.notEqual(git(remote, "branch", "--list", branch), "");
});

test("work found where it is: here, on the remote's branch or main, or missing; a branch made or moved only for a hand-over, never over a checkout (#344)", async () => {
  const { a, b } = machines();
  const branch = "scopesoup/9";
  const look = (clone: string, head: string, bring: boolean) => fetchWork(realGit, clone, "origin", "main", branch, head, bring);
  git(a, "checkout", "-q", "-b", branch);
  writeFileSync(join(a, "one.txt"), "one\n");
  const first = (await commitAll(realGit, a, branch, "one"))!;
  // Not pushed yet: b has it nowhere, a has it here.
  assert.equal(await look(b, first, true), "missing");
  assert.equal(await look(a, first, false), "here");
  await pushBranch(realGit, a, "origin", branch);
  // Pushed: a step only reads the remote, and makes no branch.
  assert.equal(await look(b, first, false), "remote");
  assert.throws(() => git(b, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`));
  // A hand-over makes b's branch at the revision.
  assert.equal(await look(b, first, true), "here");
  assert.equal(git(b, "rev-parse", `refs/heads/${branch}`), first);
  // a goes on and pushes; b's branch is behind and not checked out: moved up to the revision.
  writeFileSync(join(a, "two.txt"), "two\n");
  const second = (await commitAll(realGit, a, branch, "two"))!;
  await pushBranch(realGit, a, "origin", branch);
  assert.equal(await look(b, second, true), "here");
  assert.equal(git(b, "rev-parse", `refs/heads/${branch}`), second);
  // Checked out on b: found on the remote, but b's branch is not moved under its checkout.
  git(b, "checkout", "-q", branch);
  writeFileSync(join(a, "three.txt"), "three\n");
  const third = (await commitAll(realGit, a, branch, "three"))!;
  await pushBranch(realGit, a, "origin", branch);
  assert.equal(await look(b, third, true), "remote");
  assert.equal(git(b, "rev-parse", `refs/heads/${branch}`), second);
  // Merged to main by hand and the branch deleted on merge: found on main.
  git(a, "checkout", "-q", "main");
  git(a, "merge", "-q", "--ff-only", branch);
  git(a, "push", "-q", "origin", "main", `:${branch}`);
  git(b, "checkout", "-q", "main");
  git(b, "branch", "-q", "-D", branch);
  assert.equal(await look(b, third, false), "remote");
});

test("a hand-over moves a branch that holds nothing main lacks to the revision, though the work left main earlier (#354)", async () => {
  const { a, b } = machines();
  const branch = "scopesoup/11";
  const look = (clone: string, head: string, bring: boolean) => fetchWork(realGit, clone, "origin", "main", branch, head, bring);
  // a's work leaves main at its start and is pushed.
  git(a, "checkout", "-q", "-b", branch);
  writeFileSync(join(a, "work.txt"), "work\n");
  const work = (await commitAll(realGit, a, branch, "work"))!;
  await pushBranch(realGit, a, "origin", branch);
  // main goes on; b made the branch at that newer main for a step of its own, and committed nothing: it is on main, not behind the work.
  git(a, "checkout", "-q", "main");
  writeFileSync(join(a, "other.txt"), "other\n");
  git(a, "add", ".");
  git(a, "commit", "-q", "-m", "other");
  git(a, "push", "-q", "origin", "main");
  git(b, "pull", "-q", "origin", "main");
  git(b, "branch", "-q", branch, "main");
  // Read as it is, b's branch is on main and would count as merged: it is moved to the work, which loses nothing.
  assert.equal(await look(b, work, true), "here");
  assert.equal(git(b, "rev-parse", `refs/heads/${branch}`), work);
  // With a commit main lacks, it is not moved.
  git(b, "branch", "-q", "-f", branch, "main");
  git(b, "checkout", "-q", branch);
  writeFileSync(join(b, "mine.txt"), "mine\n");
  const mine = (await commitAll(realGit, b, branch, "mine"))!;
  git(b, "checkout", "-q", "main");
  assert.equal(await look(b, work, true), "remote");
  assert.equal(git(b, "rev-parse", `refs/heads/${branch}`), mine);
});
