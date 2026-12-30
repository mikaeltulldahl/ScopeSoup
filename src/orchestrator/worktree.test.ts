// What Scope Soup may delete when it frees a worktree or deletes an Item's branch (#568): its own worktrees, never the person's clone,
// however the paths are spelled. Real git in throwaway folders.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { substDrive } from "./fixtures/drive.ts";
import { git, isolateGitConfig } from "./fixtures/git-env.ts";
import type { Git } from "./process.ts";
import { realGit } from "./process.ts";
import { deleteBranch, removeWorktree } from "./worktree.ts";

const restoreGitConfig = isolateGitConfig();
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  restoreGitConfig();
});

const BRANCH = "scopesoup/1";

/** A clone with one commit, the Item's branch checked out in it and a file nobody committed; and an empty workspaces folder. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-worktree-"));
  dirs.push(dir);
  const clone = join(dir, "clone");
  mkdirSync(clone);
  git(clone, "init", "-q", "-b", "main");
  writeFileSync(join(clone, "a.txt"), "a\n");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "first");
  const workspaces = join(dir, "workspaces");
  mkdirSync(workspaces);
  return { dir, clone, workspaces };
}

function checkOutInClone(clone: string): void {
  git(clone, "checkout", "-q", "-b", BRANCH);
  writeFileSync(join(clone, "mine.txt"), "not committed\n");
}

function untouched(clone: string): void {
  assert.equal(readFileSync(join(clone, "mine.txt"), "utf8"), "not committed\n");
  assert.equal(readFileSync(join(clone, "a.txt"), "utf8"), "a\n");
  assert.equal(git(clone, "rev-parse", "--abbrev-ref", "HEAD").trim(), BRANCH, "the branch is there and checked out");
}

test("removeWorktree never deletes the main clone, whatever the workspaces folder is", async () => {
  const r = setup();
  checkOutInClone(r.clone);
  // A wrong workspaces folder must not make it Scope Soup's: the clone inside it, the clone itself.
  for (const workspaces of [r.workspaces, r.dir, r.clone]) {
    await assert.rejects(() => removeWorktree(realGit, r.clone, r.clone, workspaces), /main clone/);
    untouched(r.clone);
  }
  // Nor a folder that holds it.
  await assert.rejects(() => removeWorktree(realGit, r.clone, r.dir, r.workspaces), /main clone/);
  untouched(r.clone);
});

test("the main clone is told by git's list too: asked from a worktree of it", async () => {
  const r = setup();
  checkOutInClone(r.clone);
  const slot = join(r.workspaces, "slot-1");
  git(r.clone, "worktree", "add", "-q", "--detach", slot);
  await assert.rejects(() => removeWorktree(realGit, slot, r.clone, r.dir), /main clone/);
  await assert.rejects(() => deleteBranch(realGit, slot, BRANCH, r.dir), /is checked out in the main clone/);
  untouched(r.clone);
});

test("removeWorktree deletes by hand only what is Scope Soup's: a worktree inside its workspaces folder", async () => {
  const r = setup();
  const own = join(r.workspaces, "slot-1");
  git(r.clone, "worktree", "add", "-q", "-b", BRANCH, own);
  const person = join(r.dir, "person");
  git(r.clone, "worktree", "add", "-q", "--detach", person);
  const other = join(r.workspaces, "queue");
  git(r.dir, "clone", "-q", r.clone, other);

  await assert.rejects(() => removeWorktree(realGit, r.clone, person, r.workspaces), /not inside Scope Soup's workspaces folder/);
  await assert.rejects(() => removeWorktree(realGit, r.clone, r.workspaces, r.workspaces), /not inside Scope Soup's workspaces folder/);
  await assert.rejects(() => removeWorktree(realGit, r.clone, other, r.workspaces), /a clone of its own/);
  for (const kept of [person, own, other]) assert.ok(existsSync(join(kept, "a.txt")), kept);

  // git cannot say what the repository's worktrees are: nothing is deleted.
  const listFails: Git = async (args, ...rest) => (args[1] === "list" ? { code: 128, stdout: "", stderr: "fatal: not now" } : realGit(args, ...rest));
  await assert.rejects(() => removeWorktree(listFails, r.clone, own, r.workspaces), /not now/);
  assert.ok(existsSync(join(own, "a.txt")));

  // git refuses to remove it (a file held open on Windows): deleted by hand.
  const removeFails: Git = async (args, ...rest) => (args[1] === "remove" ? { code: 255, stdout: "", stderr: "failed to delete" } : realGit(args, ...rest));
  await removeWorktree(removeFails, r.clone, own, r.workspaces);
  assert.equal(existsSync(own), false);
});

test("a link in the workspaces folder does not make the person's folder Scope Soup's", async () => {
  const r = setup();
  checkOutInClone(r.clone);
  const link = join(r.workspaces, "link");
  symlinkSync(r.clone, link, "junction");
  await assert.rejects(() => removeWorktree(realGit, r.clone, link, r.workspaces), /main clone/);
  untouched(r.clone);
});

test("deleteBranch keeps a branch the person has checked out, in the clone or in a worktree of their own", async () => {
  const r = setup();
  checkOutInClone(r.clone);
  await assert.rejects(() => deleteBranch(realGit, r.clone, BRANCH, r.workspaces), /is checked out in the main clone/);
  untouched(r.clone);

  const s = setup();
  const person = join(s.dir, "person");
  git(s.clone, "worktree", "add", "-q", "-b", BRANCH, person);
  writeFileSync(join(person, "mine.txt"), "not committed\n");
  await assert.rejects(() => deleteBranch(realGit, s.clone, BRANCH, s.workspaces), /is checked out in .*person.*not inside Scope Soup's workspaces folder/);
  untouched(person);
});

test("deleteBranch on a drive that stands for a folder: the clone with the branch checked out is left as it is", { skip: process.platform !== "win32" && "Windows only" }, async () => {
  const r = setup();
  checkOutInClone(r.clone);
  const drive = substDrive(r.dir);
  try {
    const [clone, workspaces] = [join(drive.root, "clone"), join(drive.root, "workspaces")];
    await assert.rejects(() => deleteBranch(realGit, clone, BRANCH, workspaces), /is checked out in the main clone/);
    untouched(r.clone);
    // Its own worktree there still goes, with its branch.
    const own = join(workspaces, "slot-1");
    git(clone, "worktree", "add", "-q", "-b", "scopesoup/2", own);
    await deleteBranch(realGit, clone, "scopesoup/2", workspaces);
    assert.equal(existsSync(own), false);
    assert.equal(git(clone, "branch", "--list", "scopesoup/2").trim(), "");
  } finally {
    drive.remove();
  }
});
