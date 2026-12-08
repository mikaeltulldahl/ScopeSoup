// Work a session left in its workspace that is on neither the Item's branch nor main (decision 175): commits made on another branch
// or a detached HEAD, and stash entries. Read from what git keeps: the workspace's own HEAD reflog (each worktree and clone has
// its own) and the stash reflog (shared by all worktrees of a repository, so each entry is checked for being this workspace's).
import type { Git } from "./process.ts";

interface Move {
  /** Seconds since the epoch. */
  at: number;
  sha: string;
  message: string;
  /** The branch HEAD was on after this entry; null for a detached HEAD. */
  on: string | null;
}

async function readLog(git: Git, repo: string, ref: string): Promise<{ at: number; sha: string; message: string }[] | null> {
  const result = await git(["reflog", "show", "--date=unix", "--format=%H%x09%gd%x09%gs", ref, "--"], repo);
  if (result.code !== 0) return null;
  return result.stdout.split("\n").filter((line) => line.includes("\t")).map((line) => {
    const [sha = "", selector = "", ...rest] = line.split("\t");
    return { at: Number(/@\{(\d+)\}/.exec(selector)?.[1] ?? 0), sha, message: rest.join("\t") };
  });
}

async function isBranch(git: Git, repo: string, name: string): Promise<boolean> {
  return (await git(["show-ref", "--verify", "--quiet", `refs/heads/${name}`], repo)).code === 0;
}

/**
 * Null when the workspace shows no work outside the Item's branch since the Item got it, else what there is. The start is the oldest
 * time HEAD was moved onto `branch` in this workspace (what Scope Soup does when it hands the workspace out), or else the branch's
 * creation; what happened before it is an earlier Item's. Scope Soup's own steps (making the workspace, fetching, rebasing on
 * main, switching branch) only ever put HEAD on commits that are on `base`, so they find nothing. Throws when git cannot be read;
 * a reflog that is not there leaves it unknown, which is returned as a reason too.
 */
export async function workOutsideBranch(git: Git, repo: string, base: string, branch: string): Promise<string | null> {
  const head = await readLog(git, repo, "HEAD");
  if (!head) return `The log of HEAD in the workspace cannot be read, so commits and stashes made on another branch cannot be told apart from earlier ones`;
  // Oldest first.
  head.reverse();
  const toBranch = new RegExp(`^checkout: moving from .* to ${branch.replace(/[.*+?^${}()|[\]\/]/g, "\$&")}$`);
  let first = head.findIndex((entry) => toBranch.test(entry.message));
  let startAt = first >= 0 ? head[first]!.at : 0;
  if (first < 0) {
    const created = await readLog(git, repo, `refs/heads/${branch}`);
    const oldest = created?.[created.length - 1];
    if (!oldest) return `${branch} was not checked out in this workspace according to its log, so earlier work cannot be told from this Item's`;
    startAt = oldest.at;
    first = Math.max(0, head.findIndex((entry) => entry.at >= startAt));
  }
  // Where HEAD was, and on which branch, after each entry.
  const moves: Move[] = [];
  let on: string | null = branch;
  for (const entry of head.slice(first)) {
    const moved = /^checkout: moving from .* to (.+)$/.exec(entry.message);
    if (moved) on = (await isBranch(git, repo, moved[1]!)) ? moved[1]! : null;
    else if (entry.message.startsWith("rebase (start)")) on = null;
    else {
      const back = /^rebase \(finish\): returning to refs\/heads\/(.+)$/.exec(entry.message);
      if (back) on = back[1]!;
    }
    moves.push({ at: entry.at, sha: entry.sha, message: entry.message, on });
  }
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const move of moves) {
    // Moving HEAD to a commit that was there already is not making work; a commit made or taken in by a merge or a reset is checked.
    if (move.message.startsWith("checkout:") || seen.has(move.sha)) continue;
    seen.add(move.sha);
    if ((await git(["merge-base", "--is-ancestor", move.sha, base], repo)).code === 0) continue;
    const subject = (await git(["log", "-1", "--format=%s", move.sha], repo)).stdout.trim();
    const holders = (await git(["branch", "--contains", move.sha, "--format=%(refname:short)"], repo)).stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    const where = holders.length > 0 ? `on ${holders.slice(0, 3).join(", ")}${holders.length > 3 ? ` and ${holders.length - 3} more` : ""}` : `on no branch, only in the log of HEAD (git reflog)`;
    lines.push(`the commit ${move.sha.slice(0, 10)} (${subject.slice(0, 60)}), not on ${base.replace(/^refs\/remotes\//, "")}, ${where}`);
  }
  if (lines.length > 0) {
    return `The workspace made ${lines.length === 1 ? "work" : `${lines.length} commits`} that is not on ${branch} or main: ${lines.slice(0, 3).join("; ")}${lines.length > 3 ? `; and ${lines.length - 3} more` : ""}.`;
  }
  // The stash list is shared by every worktree of the repository: an entry is this workspace's when it was made after the start, on a
  // branch HEAD was on then (or, detached, on the commit HEAD was at then).
  const stash = await readLog(git, repo, "refs/stash");
  if (stash) {
    for (const [index, entry] of stash.entries()) {
      if (entry.at < startAt) continue;
      const label = /^(?:WIP on|On) ([^:]+): /.exec(entry.message)?.[1];
      if (!label) return `The stash has an entry (stash@{${index}}: ${entry.message}) made while the workspace was in use, and whose branch cannot be told, so the work may be there.`;
      let there: Move | undefined;
      for (const move of moves) if (move.at <= entry.at) there = move;
      const parent = (await git(["rev-parse", "--verify", "--quiet", `${entry.sha}^1`], repo)).stdout.trim();
      const ours = label === "(no branch)" ? !!there && there.on === null && there.sha === parent : moves.some((move) => move.on === label) || label === branch;
      if (ours) return `The workspace has a stash entry (stash@{${index}}: ${entry.message}) made on ${label === "(no branch)" ? "a detached HEAD" : label}; see it with git stash show -p stash@{${index}}.`;
    }
  }
  return null;
}
