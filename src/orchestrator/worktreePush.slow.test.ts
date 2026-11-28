// A work branch pushed while its Item waits for a person, and taken up on another machine (#271, #5): the git helpers in
// worktree.ts against throwaway repositories (a bare remote and two clones of it).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { execFileSyncRetrying } from "../hosts/spawnRetry.ts";
import { isolateGitConfig } from "./fixtures/git-env.ts";
import { realGit } from "./process.ts";
import { catchUpBranch, commitAll, deleteRemoteBranch, pushBranch, startOf } from "./worktree.ts";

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
