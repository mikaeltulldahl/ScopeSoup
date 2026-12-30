// Git worktrees for sessions. Scope Soup makes and removes them itself; the agent never does.

import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { within } from "../config/validate.ts";
import { PathRefused, realish, samePath } from "./paths.ts";
import type { Git } from "./process.ts";

export interface WorktreeSpec {
  repoPath: string;
  path: string;
  branch: string;
  /** The main branch and the remote it is fetched from before a new branch is made. */
  mainBranch: string;
  remote: string;
  /** Called with the reason when the fetch fails. The branch is then made from what is there. */
  onFetchFailed?: (reason: string) => void;
}

/** What new branches start from: the remote's main when it is there, else the local main. */
export async function baseRef(git: Git, repoPath: string, mainBranch: string, remote: string): Promise<string> {
  const tracking = `refs/remotes/${remote}/${mainBranch}`;
  const found = await git(["rev-parse", "--verify", "--quiet", tracking], repoPath);
  return found.code === 0 ? tracking : mainBranch;
}

/**
 * Moves the repository's local main branch to the remote's (as last fetched), so that nothing reading `git log main` in Scope
 * Soup's own clone sees a stale one. Only a ref is moved (or a clean checkout fast-forwarded), and so
 * is a main with commits that no other branch holds (a reset would lose them). Never throws. Returns why the branch was not moved,
 * or null when it is at the remote's main afterwards or there is nothing to move.
 */
export async function followRemoteMain(git: Git, repoPath: string, mainBranch: string, remote: string): Promise<string | null> {
  try {
    const local = `refs/heads/${mainBranch}`;
    const tracking = `refs/remotes/${remote}/${mainBranch}`;
    const was = await git(["rev-parse", "--verify", "--quiet", `${local}^{commit}`], repoPath);
    const target = await git(["rev-parse", "--verify", "--quiet", `${tracking}^{commit}`], repoPath);
    if (was.code !== 0 || target.code !== 0 || was.stdout.trim() === target.stdout.trim()) return null;
    const listed = await git(["worktree", "list", "--porcelain"], repoPath);
    let holder: string | null = null;
    let at = "";
    for (const line of listed.stdout.split("\n")) {
      if (line.startsWith("worktree ")) at = line.slice("worktree ".length).trim();
      else if (line.trim() === `branch ${local}`) holder = at;
    }
    if (holder !== null) {
      // Checked out (Scope Soup's own clone sits on main): fast-forwarded there, only when the tree has no tracked change and main is behind.
      const dirty = await git(["status", "--porcelain", "--untracked-files=no"], holder);
      const behind = await git(["merge-base", "--is-ancestor", local, tracking], holder);
      if (dirty.code === 0 && dirty.stdout.trim() === "" && behind.code === 0) {
        const merged = await git(["merge", "--ff-only", "--quiet", tracking], holder);
        if (merged.code === 0) return null;
      }
      return `the local ${mainBranch} is checked out in ${holder} with changes or commits of its own, so it is left at ${was.stdout.trim().slice(0, 7)} while ${remote}/${mainBranch} is at ${target.stdout.trim().slice(0, 7)}`;
    }
    // Commits only main holds: any other branch or remote branch (the remote's main included) that has them makes the move lossless.
    const only = await git(["rev-list", "-1", local, "--not", tracking, `--exclude=${mainBranch}`, "--branches", "--remotes"], repoPath);
    if (only.code !== 0 || only.stdout.trim() !== "") {
      return `the local ${mainBranch} has commits that ${remote}/${mainBranch} and no other branch has, so it is left at ${was.stdout.trim().slice(0, 7)}`;
    }
    const moved = await git(["update-ref", "-m", `follow ${remote}/${mainBranch}`, local, target.stdout.trim(), was.stdout.trim()], repoPath);
    return moved.code === 0 ? null : `the local ${mainBranch} could not be moved: ${moved.stderr.trim()}`;
  } catch (error) {
    return `the local ${mainBranch} could not be moved: ${(error as Error).message}`;
  }
}

/** The remote could not be read, so it is not known whether another machine pushed the Item's work: the session waits (#271). */
export class RemoteUnread extends Error {}

/** Another machine's push of the branch cannot be merged with this one's: the merge conflicts (#271). */
export class MergeConflict extends Error {}

/** The branch is checked out in a worktree Scope Soup does not hold for it, so it is not moved (#271). */
export class CheckedOutElsewhere extends Error {}

/** Scope Soup's own commit of what was left was refused (`git commit` failed: a hook, say), not anything before it. */
export class CommitRefused extends Error {}

/**
 * The remote's branch of that name (an Item's work pushed while it waited for a person, #271), fetched now into
 * `refs/remotes/<remote>/<branch>`. Null when the remote has no such branch. Throws `RemoteUnread` when the remote cannot be read, which
 * is not taken for "none": a session started from main then would leave another machine's work behind.
 */
export async function remoteBranch(git: Git, repoPath: string, remote: string, branch: string, strict = true): Promise<string | null> {
  const listed = await git(["ls-remote", "--exit-code", "--heads", remote, `refs/heads/${branch}`], repoPath);
  if (listed.code === 2) return null;
  // Where no other machine goes on with the work (claims not shared), a remote that cannot be read is one with nothing pushed for it.
  if (listed.code !== 0 && !strict) return null;
  if (listed.code !== 0) throw new RemoteUnread(`${remote} could not be read for ${branch}: ${(listed.stderr.trim() || `git ls-remote exited with code ${listed.code}`).slice(0, 300)}`);
  const fetch = await git(["fetch", "--quiet", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], repoPath);
  if (fetch.code !== 0) throw new RemoteUnread(`${remote}'s ${branch} could not be fetched: ${fetch.stderr.trim().slice(0, 300)}`);
  return `refs/remotes/${remote}/${branch}`;
}

/**
 * Where the revision `head` of an Item's work is (#344): `here` when the local branch holds it. Otherwise the remote's branch is fetched
 * into its tracking ref (`remoteBranch`), and the remote's main too when that branch lacks it (a person merged it by hand, and the branch
 * was deleted on merge): found there, it is `remote`. With `bring` (a hand-over, which reads the branch here) the local branch is then
 * made at `head`, or moved to it when it is behind or holds nothing main lacks (`git branch -f` refuses a branch checked out in a
 * worktree): `here`, or `remote` when it could not be. Without `bring` no local branch is made or moved. `missing` when neither has it.
 * Throws `RemoteUnread` when the remote cannot be read.
 */
export async function fetchWork(git: Git, repoPath: string, remote: string, mainBranch: string, branch: string, head: string, bring: boolean): Promise<"here" | "remote" | "missing"> {
  const holds = async (ref: string): Promise<boolean> => (await isAncestor(git, repoPath, head, ref)) === true;
  const localRef = `refs/heads/${branch}`;
  const local = (await git(["rev-parse", "--verify", "--quiet", `${localRef}^{commit}`], repoPath)).code === 0;
  if (local && (await holds(localRef))) return "here";
  const fetched = await remoteBranch(git, repoPath, remote, branch);
  let found = fetched !== null && (await holds(fetched));
  if (!found) {
    let main: string | null = null;
    try {
      main = await fetchMain(git, repoPath, mainBranch, remote);
    } catch {
      // Main not read: not found there.
    }
    found = main !== null && (await holds(main));
  }
  if (!found) return "missing";
  if (!bring) return "remote";
  if (!local) return (await git(["branch", branch, head], repoPath)).code === 0 ? "here" : "remote";
  // Behind the work, or holding nothing main lacks (made at a newer main for a step here, #354): moving it to the work loses nothing.
  if ((await isAncestor(git, repoPath, localRef, head)) !== true && !(await onMain(git, repoPath, remote, mainBranch, localRef))) return "remote";
  return (await git(["branch", "-f", branch, head], repoPath)).code === 0 ? "here" : "remote";
}

/** Whether the remote's main (as last fetched) contains `ref`; false when it cannot be told. */
async function onMain(git: Git, repoPath: string, remote: string, mainBranch: string, ref: string): Promise<boolean> {
  try {
    return (await isAncestor(git, repoPath, ref, await fetchMain(git, repoPath, mainBranch, remote))) === true;
  } catch {
    return false;
  }
}

/** Operations a person may have paused in the repository; the file or folder each leaves under the git directory. */
const OPERATIONS: [file: string, what: string][] = [
  ["rebase-merge", "a rebase"], ["rebase-apply", "a rebase or a mailbox apply"], ["MERGE_HEAD", "a merge"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"], ["REVERT_HEAD", "a revert"], ["BISECT_LOG", "a bisect"],
];

/** Null, or the operation a person has under way in the repository (its tree may well be clean: a paused rebase). */
export async function operationInProgress(git: Git, repo: string): Promise<string | null> {
  const found = await git(["rev-parse", ...OPERATIONS.flatMap(([file]) => ["--git-path", file])], repo);
  if (found.code !== 0) throw new Error(`git rev-parse --git-path failed in ${repo}: ${found.stderr.trim()}`);
  const paths = found.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  for (const [index, [file, what]] of OPERATIONS.entries()) {
    const path = paths[index];
    if (path !== undefined && existsSync(resolve(repo, path))) return `${what} is in progress (${file})`;
  }
  return null;
}

/**
 * A checkout already on the Item's branch, held from before (a retry, the next step), before a fresh session: brought up to the remote's
 * branch as `catchUpBranch` does (#282). A merge an ended session left unfinished on the Item's own branch is taken as Scope Soup's and
 * aborted first, whatever else (its partial resolution is dropped and made again, as `catchUpBranch` and a commit of all work do), and the
 * session is told. Only when the remote's branch has work this one lacks does the rest of the checkout matter: another operation (a
 * rebase, a cherry-pick) refuses the start, with what to do; with uncommitted changes, or anything else in the way of the merge (an
 * untracked file the remote's commits add, say), nothing is merged and the note says so. A checkout git cannot clean up or read refuses
 * the start too. Null when there is nothing to say; `behind` when the branch here lacks the remote's work.
 *
 * A `resumed` session (#284) goes on with what it left: a remote that cannot be read is taken for nothing to merge, and a merge or
 * another operation under way is its own, so nothing is aborted or refused, and with the remote's work to merge it is told to finish that first and then merge. Otherwise it is brought up as a fresh one
 * is, and told that the branch moved, since it saw the branch before.
 */
export async function catchUpHeld(git: Git, path: string, remote: string, branch: string, env?: Record<string, string>, strict = true, resumed = false): Promise<{ note: string; behind: boolean } | null> {
  let aborted = false;
  if (!resumed) {
    try {
      aborted = await abortMerge(git, path);
    } catch (error) {
      throw new PathRefused(`${path}: a merge an earlier session left unfinished there could not be aborted (${error instanceof Error ? error.message : String(error)}). Abort it there (git merge --abort), then answer.`);
    }
  }
  const notes: string[] = aborted ? ["A merge an earlier session left unfinished in this checkout was aborted: its partial resolution is dropped; make it again if it is still needed."] : [];
  const said = (behind: boolean): { note: string; behind: boolean } | null => (notes.length > 0 ? { note: notes.join(" "), behind } : null);
  // A resumed session goes on whatever: a remote that cannot be read is taken for nothing to merge.
  const theirs = await remoteBranch(git, path, remote, branch, strict && !resumed);
  if (!theirs || (await git(["merge-base", "--is-ancestor", theirs, `refs/heads/${branch}`], path)).code === 0) return said(false);
  const operation = await operationInProgress(git, path);
  if (operation && resumed) {
    notes.push(`${remote}'s ${branch} has work another machine pushed that this branch lacks, and ${operation}. First finish it, then merge ${remote}/${branch} (git merge ${remote}/${branch}), resolve any conflicts and commit, then go on.`);
    return said(true);
  }
  if (operation) throw new PathRefused(`${path}: ${operation}, and ${remote}'s ${branch} has work another machine pushed that is not merged here. Finish or abort ${operation.replace(/ is in progress.*$/, "")} in ${path}, then answer.`);
  const status = await git(["status", "--porcelain", "--untracked-files=no"], path);
  if (status.code !== 0) throw new PathRefused(`${path}: git status failed there (${status.stderr.trim().slice(0, 300)}), so the work another machine pushed on ${remote}'s ${branch} is not merged in. Check the checkout there, then answer.`);
  const lacks = `${remote}'s ${branch} has work another machine pushed that this branch lacks`;
  const yourself = `then merge ${remote}/${branch} (git merge ${remote}/${branch}), resolve any conflicts and commit, then go on.`;
  if (status.stdout.trim() !== "") {
    notes.push(`${lacks}, and this checkout has uncommitted changes, so it was not merged in. Commit your changes, ${yourself}`);
    return said(true);
  }
  let conflict: string | null;
  try {
    conflict = await catchUpBranch(git, path, remote, branch, env, strict && !resumed);
  } catch (error) {
    notes.push(`${lacks}, and it could not be merged in here (${(error instanceof Error ? error.message : String(error)).slice(0, 300)}): an untracked file in the way, say. Move or commit what is in the way, ${yourself}`);
    return said(true);
  }
  if (conflict) notes.push(conflict);
  else if (resumed) notes.push(`Work another machine pushed on ${remote}'s ${branch} was merged into this branch since you last worked here: look at what changed (git log) before you go on.`);
  return said(conflict !== null);
}

/**
 * Aborts a merge left in progress in the checkout at `path` (a crash between a conflicting merge and its abort leaves `MERGE_HEAD` and the
 * conflict markers): nothing commits or pushes those markers. A partial resolution goes with it; the merge can be made again, and the
 * next session is told of the conflict. True when there was one.
 */
export async function abortMerge(git: Git, path: string): Promise<boolean> {
  if ((await git(["rev-parse", "--quiet", "--verify", "MERGE_HEAD"], path)).code !== 0) return false;
  const aborted = await git(["merge", "--abort"], path);
  if (aborted.code !== 0) throw new Error(`git merge --abort failed in ${path}: ${aborted.stderr.trim()}`);
  return true;
}

/**
 * Brings the checked-out local branch up to the remote's branch of that name (another machine went on with the work and pushed it,
 * #271): a fast-forward when the local one is behind; when the two have diverged, a merge of the remote's into it (a merge commit as
 * `env` names, never forced, nothing discarded). A merge that conflicts is aborted and the session is told to merge it first: the note
 * it returns. Null otherwise.
 */
export async function catchUpBranch(git: Git, path: string, remote: string, branch: string, env?: Record<string, string>, strict = true): Promise<string | null> {
  await abortMerge(git, path);
  const theirs = await remoteBranch(git, path, remote, branch, strict);
  if (!theirs) return null;
  const local = `refs/heads/${branch}`;
  if ((await git(["merge-base", "--is-ancestor", theirs, local], path)).code === 0) return null;
  if ((await git(["merge-base", "--is-ancestor", local, theirs], path)).code === 0) {
    const merged = await git(["merge", "--ff-only", "--quiet", theirs], path);
    if (merged.code !== 0) throw new Error(`git merge --ff-only ${theirs} failed in ${path}: ${merged.stderr.trim()}`);
    return null;
  }
  return catchUpCheckout(git, path, remote, branch, theirs, env);
}

/** Merges `theirs` (the remote's `branch`) into the checkout at `path`: null when merged, the note when it conflicts (aborted). */
async function catchUpCheckout(git: Git, path: string, remote: string, branch: string, theirs: string, env?: Record<string, string>): Promise<string | null> {
  const merged = await git(["merge", "--no-edit", "--quiet", "-m", `Merge ${remote}'s ${branch}: work pushed on another machine`, theirs], path, undefined, env);
  if (merged.code === 0) return null;
  // A real conflict leaves unmerged paths; any other failure (edits not committed in the way, a hook) merged nothing and is an error.
  const unmerged = await git(["diff", "--name-only", "--diff-filter=U"], path);
  if (unmerged.code !== 0 || unmerged.stdout.trim() === "") {
    await git(["merge", "--abort"], path);
    throw new Error(`git merge ${theirs} failed in ${path}: ${(merged.stderr.trim() || merged.stdout.trim()).slice(0, 400)}`);
  }
  await git(["merge", "--abort"], path);
  return `This branch and ${remote}'s ${branch} (work another machine pushed) have diverged, and merging them conflicts. First merge ${remote}/${branch} into it (git merge ${remote}/${branch}), resolve the conflicts and commit, then go on.`;
}

/**
 * `catchUpBranch` for a branch no worktree has checked out: the merge is made in a worktree of its own at `scratch` (removed after),
 * and the branch moved to it only if it is still where it was. Returns the note `catchUpBranch` gives when the merge conflicts.
 */
export async function catchUpDetached(git: Git, repoPath: string, remote: string, branch: string, scratch: string, env?: Record<string, string>): Promise<string | null> {
  const theirs = await remoteBranch(git, repoPath, remote, branch, true);
  if (!theirs) return null;
  const local = `refs/heads/${branch}`;
  const was = (await git(["rev-parse", "--verify", "--quiet", local], repoPath)).stdout.trim();
  if (!was || (await git(["merge-base", "--is-ancestor", theirs, local], repoPath)).code === 0) return null;
  if ((await git(["merge-base", "--is-ancestor", local, theirs], repoPath)).code === 0) {
    const moved = await git(["update-ref", local, theirs, was], repoPath);
    if (moved.code !== 0) throw new Error(`git update-ref ${local} failed in ${repoPath}: ${moved.stderr.trim()}`);
    return null;
  }
  // Checked out in a worktree Scope Soup does not hold for it: moving the branch under that checkout would leave it behind. Refused.
  await git(["worktree", "prune"], repoPath);
  const trees = await git(["worktree", "list", "--porcelain"], repoPath);
  // Each block names a worktree, then its branch; the first is the repository's own checkout (the project's, a person's).
  const blocks = trees.stdout.split(/\n\s*\n/).map((block) => block.split("\n").map((line) => line.trim()));
  const holding = blocks.findIndex((lines) => lines.includes(`branch ${local}`));
  if (holding >= 0) {
    const path = blocks[holding]!.find((line) => line.startsWith("worktree "))?.slice("worktree ".length) ?? repoPath;
    throw new CheckedOutElsewhere(holding === 0
      ? `${branch} is checked out in your project checkout ${path}, so it is not moved to merge ${remote}'s ${branch}.`
      : `${branch} is checked out in another worktree, ${path}, so it is not moved to merge ${remote}'s ${branch}.`);
  }
  // What a crash left at the scratch path goes first: a worktree there, or git's record of one.
  await git(["worktree", "remove", "--force", scratch], repoPath);
  await git(["worktree", "prune"], repoPath);
  const added = await git(["worktree", "add", "--quiet", "--detach", scratch, was], repoPath);
  if (added.code !== 0) throw new Error(`git worktree add ${scratch} failed in ${repoPath}: ${added.stderr.trim()}`);
  try {
    const note = await catchUpCheckout(git, scratch, remote, branch, theirs, env);
    if (note) return note;
    const made = (await git(["rev-parse", "HEAD"], scratch)).stdout.trim();
    const moved = await git(["update-ref", local, made, was], repoPath);
    if (moved.code !== 0) throw new Error(`git update-ref ${local} failed in ${repoPath}: ${moved.stderr.trim()}`);
    return null;
  } finally {
    await git(["worktree", "remove", "--force", scratch], repoPath);
  }
}

/** Where a new Item branch starts: the remote's branch of that name when another machine pushed one (#271), else `baseRef`. */
export async function startOf(git: Git, repoPath: string, mainBranch: string, remote: string, branch: string, strict = true): Promise<string> {
  return (await remoteBranch(git, repoPath, remote, branch, strict)) ?? (await baseRef(git, repoPath, mainBranch, remote));
}

/** Files Scope Soup does not commit on an agent's behalf: secrets by their usual names, and anything larger than `COMMIT_FILE_MAX`. */
const NOT_COMMITTED = /(^|\/)(\.env(\..*)?|[^/]*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa)(\.pub)?)$/i;
export const COMMIT_FILE_MAX = 5 * 1024 * 1024;

/**
 * Commits what the checkout at `path` has not committed on `branch`, with the repository's hooks, as `env` names: tracked changes, and
 * untracked files git does not ignore unless they look like secrets or are larger than `COMMIT_FILE_MAX` (those stay in the worktree,
 * uncommitted). The new head, or null when there was nothing to commit. Throws when it is on another branch or the commit fails.
 */
export async function commitAll(git: Git, path: string, branch: string, message: string, env?: Record<string, string>): Promise<string | null> {
  const on = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], path);
  if (on.code !== 0 || on.stdout.trim() !== branch) throw new Error(`${path} is not on ${branch}, so its work is not committed there.`);
  await abortMerge(git, path);
  const tracked = await git(["add", "--update"], path);
  if (tracked.code !== 0) throw new Error(`git add --update failed in ${path}: ${tracked.stderr.trim()}`);
  const untracked = await committableUntracked(git, path);
  for (let start = 0; start < untracked.length; start += 100) {
    const added = await git(["add", "--", ...untracked.slice(start, start + 100)], path);
    if (added.code !== 0) throw new Error(`git add failed in ${path}: ${added.stderr.trim()}`);
  }
  if ((await git(["diff", "--cached", "--quiet"], path)).code === 0) return null;
  const made = await git(["commit", "--quiet", "-m", message], path, undefined, env);
  if (made.code !== 0) throw new CommitRefused(`git commit failed in ${path}: ${(made.stderr.trim() || made.stdout.trim()).slice(0, 400)}`);
  return (await git(["rev-parse", "HEAD"], path)).stdout.trim();
}

/** The untracked files git does not ignore that `commitAll` commits: not those that look like secrets, nor those over `COMMIT_FILE_MAX`. */
async function committableUntracked(git: Git, path: string): Promise<string[]> {
  const listed = await git(["ls-files", "-z", "--others", "--exclude-standard"], path);
  if (listed.code !== 0) throw new Error(`git ls-files failed in ${path}: ${listed.stderr.trim()}`);
  return listed.stdout.split("\0").filter((file) => file !== "" && !NOT_COMMITTED.test(file) && (() => {
    try {
      return statSync(join(path, file)).size <= COMMIT_FILE_MAX;
    } catch {
      return false;
    }
  })());
}

/** Whether the checkout at `path` has what `commitAll` would commit: tracked changes, or untracked files it takes. */
export async function hasUncommitted(git: Git, path: string): Promise<boolean> {
  const tracked = await git(["status", "--porcelain", "--untracked-files=no"], path);
  if (tracked.code !== 0) throw new Error(`git status failed in ${path}: ${tracked.stderr.trim()}`);
  return tracked.stdout.trim() !== "" || (await committableUntracked(git, path)).length > 0;
}

/** The repository's local branches under `prefix` (Item branches), with their heads. */
export async function localBranches(git: Git, repoPath: string, prefix: string): Promise<Map<string, string>> {
  const listed = await git(["for-each-ref", "--format=%(refname:short) %(objectname)", `refs/heads/${prefix}`], repoPath);
  if (listed.code !== 0) throw new Error(`git for-each-ref failed in ${repoPath}: ${listed.stderr.trim()}`);
  return new Map(listed.stdout.split("\n").filter((line) => line.trim() !== "").map((line) => line.trim().split(" ") as [string, string]));
}

/** The remote's branches under `prefix`, with their heads, in one read (`ls-remote`). Throws `RemoteUnread` when it cannot be read. */
export async function pushedBranches(git: Git, repoPath: string, remote: string, prefix: string): Promise<Map<string, string>> {
  const listed = await git(["ls-remote", "--heads", remote, `refs/heads/${prefix}*`], repoPath);
  if (listed.code !== 0) throw new RemoteUnread(`${remote} could not be read: ${listed.stderr.trim().slice(0, 300)}`);
  const found = new Map<string, string>();
  for (const line of listed.stdout.split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha && ref?.startsWith("refs/heads/")) found.set(ref.slice("refs/heads/".length), sha);
  }
  return found;
}

/** A push the remote refused because its branch has commits this one lacks, not for any other reason. */
export class PushBehind extends Error {}

/**
 * Pushes `branch` to the remote under the same name, never forced and with the repository's hooks. Throws when the push fails: a
 * `PushBehind` when the remote's branch has commits this one lacks.
 */
export async function pushBranch(git: Git, repoPath: string, remote: string, branch: string): Promise<void> {
  const pushed = await git(["push", "--porcelain", remote, `refs/heads/${branch}:refs/heads/${branch}`], repoPath);
  if (pushed.code === 0) return;
  const said = `git push ${remote} ${branch} failed: ${(pushed.stderr.trim() || pushed.stdout.trim()).slice(0, 400)}`;
  // `--porcelain` names the reason per ref: "[rejected] ... (non-fast-forward)" or "(fetch first)" when the remote has commits this lacks.
  if (/\[rejected\].*\((non-fast-forward|fetch first)\)/.test(pushed.stdout)) throw new PushBehind(said);
  throw new Error(said);
}

/**
 * Whether the local `branch` has commits that neither the remote's branch of that name nor its main has (work only here, #271). False
 * when there is no such local branch. Throws when the remote cannot be read.
 */
export async function unpushedCommits(git: Git, repoPath: string, mainBranch: string, remote: string, branch: string, strict = true): Promise<boolean> {
  if ((await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoPath)).code !== 0) return false;
  const theirs = await remoteBranch(git, repoPath, remote, branch, strict);
  const not = [await baseRef(git, repoPath, mainBranch, remote), ...(theirs ? [theirs] : [])];
  const ahead = await git(["rev-list", "-n", "1", `refs/heads/${branch}`, "--not", ...not], repoPath);
  if (ahead.code !== 0) throw new Error(`git rev-list failed in ${repoPath}: ${ahead.stderr.trim()}`);
  return ahead.stdout.trim() !== "";
}

/**
 * Deletes the remote's branch of that name, when it has one. Throws when the delete fails, and, where another machine may have pushed it
 * (`strict`), when the remote cannot be read.
 */
export async function deleteRemoteBranch(git: Git, repoPath: string, remote: string, branch: string, strict = true, checked?: string): Promise<void> {
  let sha = checked;
  if (sha === undefined) {
    const listed = await git(["ls-remote", "--exit-code", "--heads", remote, `refs/heads/${branch}`], repoPath);
    if (listed.code === 2 || (listed.code !== 0 && !strict)) return;
    if (listed.code !== 0) throw new Error(`${remote} could not be read, so its ${branch} (if any) is not deleted: ${listed.stderr.trim().slice(0, 300)}`);
    sha = listed.stdout.trim().split(/\s+/)[0] ?? "";
  }
  // A lease on the head that was checked: a branch another machine pushed meanwhile (a reopened Item's new work) is not deleted.
  const deleted = await git(["push", "--quiet", `--force-with-lease=refs/heads/${branch}:${sha}`, remote, "--delete", `refs/heads/${branch}`], repoPath);
  if (deleted.code !== 0) throw new Error(`git push ${remote} --delete ${branch} failed: ${deleted.stderr.trim().slice(0, 400)}`);
}

/**
 * Makes the worktree if it is not there. A branch that does not exist yet is created from the
 * remote's newest main (fetched first), or from the local main when there is no such ref.
 */
export async function ensureWorktree(git: Git, spec: WorktreeSpec): Promise<void> {
  if (existsSync(join(spec.path, ".git"))) return;
  mkdirSync(dirname(spec.path), { recursive: true });
  await git(["worktree", "prune"], spec.repoPath);
  const exists = (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${spec.branch}`], spec.repoPath)).code === 0;
  let args: string[];
  if (exists) args = ["worktree", "add", spec.path, spec.branch];
  else {
    const fetch = await git(["fetch", "--quiet", spec.remote, `+refs/heads/${spec.mainBranch}:refs/remotes/${spec.remote}/${spec.mainBranch}`], spec.repoPath);
    if (fetch.code !== 0) spec.onFetchFailed?.(fetch.stderr.trim() || `git fetch exited with code ${fetch.code}`);
    else await followRemoteMain(git, spec.repoPath, spec.mainBranch, spec.remote);
    const base = await startOf(git, spec.repoPath, spec.mainBranch, spec.remote, spec.branch, false);
    args = ["worktree", "add", "-b", spec.branch, spec.path, base];
  }
  const result = await git(args, spec.repoPath);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  if (exists) await catchUpBranch(git, spec.path, spec.remote, spec.branch, undefined, false);
}

/** The repository's worktrees as git lists them, the main clone first, each with the ref it has checked out. */
async function listWorktrees(git: Git, repoPath: string): Promise<{ path: string; ref: string | null }[]> {
  const listed = await git(["worktree", "list", "--porcelain"], repoPath);
  if (listed.code !== 0) throw new Error(`git worktree list failed in ${repoPath}: ${listed.stderr.trim()}`);
  const trees: { path: string; ref: string | null }[] = [];
  for (const line of listed.stdout.split("\n")) {
    if (line.startsWith("worktree ")) trees.push({ path: line.slice("worktree ".length).trim(), ref: null });
    else if (line.startsWith("branch ") && trees.length > 0) trees[trees.length - 1]!.ref = line.slice("branch ".length).trim();
  }
  return trees;
}

/**
 * Why the folder may not be deleted, or null when it is known to be a worktree of Scope Soup's (#568): it neither is nor holds the main
 * clone (git's first entry, and `repoPath`: for a submodule git names another folder), it lies inside the workspaces folder, and it is
 * no clone of its own. Compared by the folders' real paths: a mapped drive, a link or a short name spells one folder in several ways.
 */
function notOwnWorktree(path: string, main: string | undefined, repoPath: string, workspacesDir: string): string | null {
  const real = realish(path);
  for (const clone of main === undefined ? [repoPath] : [main, repoPath]) if (within(real, realish(clone))) return `it is, or holds, the main clone ${clone}`;
  if (samePath(path, workspacesDir) || !within(realish(workspacesDir), real)) return `it is not inside Scope Soup's workspaces folder ${workspacesDir}`;
  if (statSync(join(path, ".git"), { throwIfNoEntry: false })?.isDirectory()) return "it is a clone of its own";
  return null;
}

/**
 * Removes a worktree of Scope Soup's and keeps the branch. Uncommitted work in it is lost. Anything else is refused, before git is asked
 * to remove it: git refuses the main clone, and what git does not remove (a file held open on Windows) is deleted by hand.
 */
export async function removeWorktree(git: Git, repoPath: string, path: string, workspacesDir: string): Promise<void> {
  if (existsSync(path)) {
    const refused = notOwnWorktree(path, (await listWorktrees(git, repoPath))[0]?.path, repoPath, workspacesDir);
    if (refused) throw new PathRefused(`${path} is not deleted: ${refused}.`);
    const result = await git(["worktree", "remove", "--force", path], repoPath);
    if (result.code !== 0) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  }
  await git(["worktree", "prune"], repoPath);
}

/**
 * Deletes the branch, after removing any worktree of Scope Soup's that has it checked out. Checked out anywhere else (the main clone, a
 * worktree a person made) it is refused, and nothing is removed. A missing branch is fine.
 */
export async function deleteBranch(git: Git, repoPath: string, branch: string, workspacesDir: string): Promise<void> {
  await git(["worktree", "prune"], repoPath);
  const trees = await listWorktrees(git, repoPath);
  const main = trees[0]?.path;
  const holders = trees.filter((tree) => tree.ref === `refs/heads/${branch}`).map((tree) => tree.path);
  for (const holder of holders) {
    if (holder === main || samePath(holder, repoPath)) throw new Error(`${branch} is checked out in the main clone ${holder}.`);
    const refused = notOwnWorktree(holder, main, repoPath, workspacesDir);
    if (refused) throw new Error(`${branch} is checked out in ${holder}, which is not deleted: ${refused}.`);
  }
  for (const holder of holders) await removeWorktree(git, repoPath, holder, workspacesDir);
  if ((await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoPath)).code !== 0) return;
  const result = await git(["branch", "-D", branch], repoPath);
  if (result.code !== 0) throw new Error(`git branch -D ${branch} failed: ${result.stderr.trim()}`);
}

/**
 * Paths that differ between the branch and where it left the base (see `baseRef`). A moved file counts at both its paths, and a name is
 * read as it is, not quoted: a person's review matches path patterns on them (#462).
 */
export async function changedPaths(git: Git, repoPath: string, mainBranch: string, remote: string, branch: string): Promise<string[]> {
  const base = await baseRef(git, repoPath, mainBranch, remote);
  const result = await git(["diff", "--name-only", "--no-renames", "-z", `${base}...${branch}`], repoPath);
  if (result.code !== 0) throw new Error(`git diff ${base}...${branch} failed: ${result.stderr.trim()}`);
  return result.stdout.split("\0").filter((path) => path !== "");
}

/** How many commits the branch has that the base (see `baseRef`; the same base the prompts name) does not. Throws when the branch is not there. */
export async function commitsAhead(git: Git, repoPath: string, mainBranch: string, remote: string, branch: string): Promise<number> {
  const base = await baseRef(git, repoPath, mainBranch, remote);
  const result = await git(["rev-list", "--count", `${base}..refs/heads/${branch}`], repoPath);
  if (result.code !== 0) throw new Error(`git rev-list ${base}..${branch} failed: ${result.stderr.trim()}`);
  return Number(result.stdout.trim());
}

/**
 * Fetches the remote's main branch into its tracking ref (forced, so a rewritten main is seen as it is) and returns the
 * commit it points at. Throws when the fetch fails or the remote has no such branch.
 */
export async function fetchMain(git: Git, repoPath: string, mainBranch: string, remote: string): Promise<string> {
  const tracking = `refs/remotes/${remote}/${mainBranch}`;
  const fetched = await git(["fetch", "--quiet", remote, `+refs/heads/${mainBranch}:${tracking}`], repoPath);
  if (fetched.code !== 0) throw new Error(`git fetch ${remote} ${mainBranch} failed: ${fetched.stderr.trim() || `code ${fetched.code}`}`);
  await followRemoteMain(git, repoPath, mainBranch, remote);
  const found = await git(["rev-parse", "--verify", "--quiet", `${tracking}^{commit}`], repoPath);
  if (found.code !== 0) throw new Error(`${remote} has no branch ${mainBranch}.`);
  return found.stdout.trim();
}

/**
 * Whether `ancestor` is `descendant` or one of its ancestors. Null when `ancestor` is not a commit in the repository
 * (a commit that history no longer reaches may have been pruned). Throws when git cannot tell otherwise.
 */
export async function isAncestor(git: Git, repoPath: string, ancestor: string, descendant: string): Promise<boolean | null> {
  if ((await git(["cat-file", "-e", `${ancestor}^{commit}`], repoPath)).code !== 0) return null;
  const result = await git(["merge-base", "--is-ancestor", ancestor, descendant], repoPath);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new Error(`git merge-base --is-ancestor ${ancestor} ${descendant} failed: ${result.stderr.trim() || `code ${result.code}`}`);
}

/** The best common ancestor of `a` and `b` (`git merge-base`), or null when they share none. */
export async function mergeBaseOf(git: Git, repoPath: string, a: string, b: string): Promise<string | null> {
  const result = await git(["merge-base", a, b], repoPath);
  if (result.code === 0) return result.stdout.trim() || null;
  if (result.code === 1) return null;
  throw new Error(`git merge-base ${a} ${b} failed: ${result.stderr.trim() || `code ${result.code}`}`);
}

/**
 * The commits in `since..until` that touch any of `paths`: the newest `max` (id and subject) and how many in all. Null
 * when `since` is not a commit in the repository. The paths come from an agent's answer and are passed after `--` only.
 */
export async function commitsTouching(git: Git, repoPath: string, since: string, until: string, paths: readonly string[], max: number): Promise<{ commits: { sha: string; subject: string }[]; count: number } | null> {
  if (!/^[0-9a-f]{7,64}$/i.test(since) || !/^[0-9a-f]{7,64}$/i.test(until)) return null;
  if ((await git(["cat-file", "-e", `${since}^{commit}`], repoPath)).code !== 0) return null;
  const range = `${since}..${until}`;
  const counted = await git(["rev-list", "--count", range, "--", ...paths], repoPath);
  if (counted.code !== 0) throw new Error(`git rev-list ${range} failed: ${counted.stderr.trim() || `code ${counted.code}`}`);
  const count = Number(counted.stdout.trim()) || 0;
  if (count === 0) return { commits: [], count: 0 };
  const listed = await git(["log", `--max-count=${max}`, "--format=%H%x09%s", range, "--", ...paths], repoPath);
  if (listed.code !== 0) throw new Error(`git log ${range} failed: ${listed.stderr.trim() || `code ${listed.code}`}`);
  const commits = listed.stdout.split("\n").filter((line) => line.trim() !== "").map((line) => {
    const tab = line.indexOf("\t");
    return tab < 0 ? { sha: line.trim(), subject: "" } : { sha: line.slice(0, tab), subject: line.slice(tab + 1).trim() };
  });
  return { commits, count };
}

/**
 * A squash merge: `commit` (as the session named it) is on the remote's main (`tip`), was not in main when the work
 * started (it descends from `base` and is not it), and has every file the branch changed over `base` exactly as the branch head
 * has it. Returns its full id, or null when any of that does not hold.
 */
export async function squashedOnMain(git: Git, repoPath: string, commit: string, base: string, head: string, tip: string): Promise<string | null> {
  if (!/^[0-9a-f]{7,40}$/i.test(commit)) return null;
  const found = await git(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], repoPath);
  if (found.code !== 0) return null;
  const full = found.stdout.trim();
  if (full === base) return null;
  if ((await isAncestor(git, repoPath, full, tip)) !== true || (await isAncestor(git, repoPath, base, full)) !== true) return null;
  const changed = await git(["diff", "--name-only", "--no-renames", base, head], repoPath);
  if (changed.code !== 0) throw new Error(`git diff ${base} ${head} failed: ${changed.stderr.trim()}`);
  const paths = changed.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (paths.length === 0) return null;
  const same = await git(["diff", "--quiet", "--no-renames", head, full, "--", ...paths], repoPath);
  if (same.code === 0) return full;
  if (same.code === 1) return null;
  throw new Error(`git diff ${head} ${full} failed: ${same.stderr.trim() || `code ${same.code}`}`);
}
