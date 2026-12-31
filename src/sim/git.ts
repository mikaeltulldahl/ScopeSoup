// The simulator's git: commits with the paths they touch, main on the remote, branches (local and remote), tags, the stash
// list and worktrees with their uncommitted and untracked files (rule group I). Who made each ref is kept, so the footprint
// rules can tell Scope Soup's own from a person's. `refGit` gives the leftover sweep (`src/orchestrator/strayRefs.ts`) the same view
// of it that real git gives.

import type { RefGit } from "../orchestrator/strayRefs.ts";
import { MergeConflict } from "../orchestrator/worktree.ts";

export interface Commit {
  sha: string;
  parents: string[];
  paths: string[];
  subject: string;
  /** "agent" (a session on an Item's branch), "person" (outside Scope Soup), "queue", "merge" (a session's merge to main). */
  by: string;
}

export interface Worktree {
  workspace: string;
  branch: string;
  /** Files changed and not committed. */
  dirty: string[];
  untracked: string[];
  detached: boolean;
  /** The Item the worktree was made for (refKey). */
  item: string;
}

/** A stash entry: a commit on the branch it was made on. `same`: a commit with the same changes, when the agent committed them too. */
export interface StashEntry {
  workspace: string;
  item: string;
  scopesoup: boolean;
  sha: string;
  branch: string;
  same?: string;
}

/** Who made a ref: Scope Soup (or its agents) for an Item, or someone else. */
export interface Owned {
  item?: string;
  scopesoup: boolean;
}

/** The pool of paths sessions and people touch, small so that overlaps happen. */
export const PATHS = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "docs/e.md", "test/f.ts"];

/**
 * What the clones of one project share: the commits (a sha names one commit everywhere), the remote's main and how it moved. One
 * clone makes its own; the multiplayer simulator (`multi.ts`) gives each machine's clone the same one.
 */
export class GitOrigin {
  commits = new Map<string, Commit>();
  /** The remote's branches other than main (a work branch pushed while it waits for a person, #271): name to head. */
  remoteBranches = new Map<string, string>();
  /** The remote's branches deleted, with their head and whether it was not on main then (rule I4, #342). */
  remoteDeleted: { branch: string; sha: string; unmerged: boolean; machine: string }[] = [];
  /** The newest commit an agent made on each Item branch, on any machine, and the machine: work that must not be lost (rule M10). */
  newest = new Map<string, string>();
  newestOn = new Map<string, string>();
  main = "";
  mainMoves: { sha: string; how: string; item?: string }[] = [];
  count = 0;
}

export class FakeGit {
  origin: GitOrigin;
  /** The machine this clone is on (multiplayer). */
  machine = "";
  commits: Map<string, Commit>;
  branches = new Map<string, string>();
  remoteBranches: Map<string, string>;
  tags = new Map<string, string>();
  stash: StashEntry[] = [];
  worktrees = new Map<string, Worktree>();
  owners = new Map<string, Owned>();
  /** Commits this clone has: made here, or fetched (every clone shares one commit map, `GitOrigin`, but not what it has fetched). */
  had = new Set<string>();
  /** Refs deleted, with who asked: the footprint rules read it. */
  deleted: { ref: string; madeBy?: Owned; unmerged: boolean }[] = [];
  /** How each commit got onto main: "session told", "session untold", "queue", "person". */
  mainMoves: { sha: string; how: string; item?: string }[];

  /** The remote's main. */
  get main(): string {
    return this.origin.main;
  }

  set main(sha: string) {
    this.origin.main = sha;
  }

  constructor(origin?: GitOrigin) {
    this.origin = origin ?? new GitOrigin();
    this.commits = this.origin.commits;
    this.remoteBranches = this.origin.remoteBranches;
    this.mainMoves = this.origin.mainMoves;
    if (this.origin.main === "") this.main = this.commit([], ["README.md"], "start", "person");
    // A clone has main as it was when it was made.
    this.fetchSha(this.main);
    // Things Scope Soup did not make, which it must never touch (I6).
    this.branches.set("feature/by-hand", this.main);
    this.owners.set("refs/heads/feature/by-hand", { scopesoup: false });
    this.tags.set("v1.0", this.main);
    this.owners.set("refs/tags/v1.0", { scopesoup: false });
    this.stash.push({ workspace: "/srv/clone", item: "", scopesoup: false, sha: this.commit([this.main], ["src/a.ts"], "WIP on main", "person"), branch: "main" });
  }

  sha(): string {
    this.origin.count++;
    return this.origin.count.toString(16).padStart(40, "0");
  }

  commit(parents: string[], paths: string[], subject: string, by: string): string {
    const sha = this.sha();
    this.commits.set(sha, { sha, parents, paths, subject, by });
    this.had.add(sha);
    return sha;
  }

  /** Whether `ancestor` is `descendant` or reachable from it. */
  contains(ancestor: string, descendant: string): boolean | null {
    if (!this.commits.has(ancestor) || !this.commits.has(descendant)) return null;
    const seen = new Set<string>();
    const todo = [descendant];
    while (todo.length > 0) {
      const sha = todo.pop()!;
      if (sha === ancestor) return true;
      if (seen.has(sha)) continue;
      seen.add(sha);
      todo.push(...(this.commits.get(sha)?.parents ?? []));
    }
    return false;
  }

  /** The best common ancestor of `a` and `b` (as `git merge-base`): a common one no other common one descends from; null when none. */
  mergeBase(a: string, b: string): string | null {
    const fromB = this.ancestors([b]);
    const common = [...this.ancestors([a])].filter((sha) => fromB.has(sha));
    // Every commit behind a common one is not the best.
    const behind = this.ancestors(common.flatMap((sha) => this.commits.get(sha)?.parents ?? []));
    return common.find((sha) => !behind.has(sha)) ?? null;
  }

  /** The commits `from` and every commit reachable from them. */
  ancestors(from: string[]): Set<string> {
    const seen = new Set<string>();
    const todo = [...from];
    while (todo.length > 0) {
      const at = todo.pop()!;
      if (seen.has(at) || !this.commits.has(at)) continue;
      seen.add(at);
      todo.push(...(this.commits.get(at)?.parents ?? []));
    }
    return seen;
  }

  /** The commits reachable from `tip` and not from `base`. */
  between(base: string, tip: string): Commit[] {
    const out: Commit[] = [];
    const seen = new Set<string>();
    const todo = [tip];
    while (todo.length > 0) {
      const sha = todo.pop()!;
      if (seen.has(sha) || this.contains(sha, base)) continue;
      seen.add(sha);
      const c = this.commits.get(sha);
      if (!c) continue;
      out.push(c);
      todo.push(...c.parents);
    }
    return out;
  }

  /** A person's (or another program's) commit on main, touching the paths. */
  outsideCommit(paths: string[]): string {
    this.main = this.commit([this.main], paths, `outside change to ${paths.join(", ")}`, "person");
    this.mainMoves.push({ sha: this.main, how: "person" });
    return this.main;
  }

  /** Merges a branch head into main (a merge commit), as a session or the queue does. */
  mergeToMain(head: string, how: string, item: string): string {
    this.main = this.commit([this.main, head], [], `merge ${item}`, how === "queue" ? "queue" : "merge");
    this.mainMoves.push({ sha: this.main, how, item });
    return this.main;
  }

  /**
   * Makes the worktree, and the branch when it is not there: from the remote's branch of that name when another machine pushed one
   * (#271), else from main. A local branch is brought up to the remote's when the worktree is made, and before a session (fresh or resumed,
   * not a chat turn) in one held from before whose tree is clean (#282, #284): a fast-forward when it is behind, a merge commit when the two have
   * diverged; nothing when that conflicts, which it does only where a test says so (`conflicting`).
   */
  ensureWorktree(workspace: string, branch: string, item: string, catchUp = true): Worktree {
    this.fetchBranch(branch);
    const pushed = this.remoteBranches.get(branch);
    const local = this.branches.get(branch);
    if (local === undefined) {
      this.branches.set(branch, pushed ?? this.main);
      this.owners.set(`refs/heads/${branch}`, { item, scopesoup: true });
    } else if (pushed !== undefined && this.contains(pushed, local) !== true && this.mayCatchUp(workspace, catchUp) && (!this.conflicting.has(branch) || this.contains(local, pushed) === true)) {
      this.branches.set(branch, this.contains(local, pushed) === true ? pushed : this.commit([local, pushed], [], `merge pushed ${branch}`, "scopesoup"));
    }
    let tree = this.worktrees.get(workspace);
    if (!tree) {
      tree = { workspace, branch, dirty: [], untracked: [], detached: false, item };
      this.worktrees.set(workspace, tree);
      this.owners.set(`worktree:${workspace}`, { item, scopesoup: true });
    }
    return tree;
  }

  /** Branches whose two sides conflict at a session's start too, for a test. */
  readonly conflicting = new Set<string>();

  /** A worktree made now, or one held from before for a session that is not a chat turn, with nothing uncommitted (`catchUpHeld`). */
  private mayCatchUp(workspace: string, catchUp: boolean): boolean {
    const held = this.worktrees.get(workspace);
    return !held || (catchUp && held.dirty.length === 0 && held.untracked.length === 0);
  }

  removeWorktree(workspace: string): void {
    this.worktrees.delete(workspace);
  }

  /** Whether every commit `sha` holds is on main or on `branch` as pushed. */
  safe(sha: string, branch: string): boolean {
    const pushed = this.remoteBranches.get(branch);
    return this.between(this.main, sha).every((c) => pushed !== undefined && this.contains(c.sha, pushed) === true);
  }

  /** Whether the stash entry's changes are on main or on `branch` as pushed. */
  stashSafe(entry: StashEntry, branch: string): boolean {
    if (!entry.same) return false;
    const pushed = this.remoteBranches.get(branch);
    return this.contains(entry.same, this.main) === true || (pushed !== undefined && this.contains(entry.same, pushed) === true);
  }

  /** The view of the clone the leftover sweep reads and changes, as real git gives it. */
  refGit(): RefGit {
    return {
      mainTip: async () => this.main,
      refs: async () => new Map([
        ...[...this.branches].map(([name, sha]) => [`refs/heads/${name}`, { sha, annotated: false }] as const),
        ...[...this.tags].map(([name, sha]) => [`refs/tags/${name}`, { sha, annotated: false }] as const),
      ]),
      checkedOut: async () => new Set([...this.worktrees.values()].filter((t) => !t.detached).map((t) => `refs/heads/${t.branch}`)),
      stash: async () => this.stash.map((entry) => ({ sha: entry.sha, branch: entry.branch })),
      refSafe: async (sha, branch) => this.safe(sha, branch),
      stashSafe: async (sha, branch) => {
        const entry = this.stash.find((each) => each.sha === sha);
        if (!entry) throw new Error(`no stash entry ${sha}`);
        return this.stashSafe(entry, branch);
      },
      deleteRef: async (ref, sha) => {
        const [map, name] = ref.startsWith("refs/tags/") ? [this.tags, ref.slice(10)] : [this.branches, ref.slice(11)];
        if (map.get(name) !== sha) throw new Error(`${ref} is not at ${sha}`);
        const madeBy = this.owners.get(ref);
        this.deleted.push({ ref, ...(madeBy ? { madeBy } : {}), unmerged: !this.safe(sha, `scopesoup/${madeBy?.item?.split(":").pop() ?? ""}`) });
        map.delete(name);
      },
      dropStash: async (sha) => {
        const index = this.stash.findIndex((each) => each.sha === sha);
        if (index < 0) return false;
        const entry = this.stash[index]!;
        this.deleted.push({ ref: "refs/stash", madeBy: { ...(entry.item ? { item: entry.item } : {}), scopesoup: entry.scopesoup }, unmerged: !this.stashSafe(entry, entry.branch) });
        this.stash.splice(index, 1);
        return true;
      },
    };
  }

  /** A person works in the clone: a tag, a branch and a stash entry of theirs, none named after an Item (I6). */
  personRefs(n: number): void {
    this.tags.set(`release-${n}`, this.main);
    this.owners.set(`refs/tags/release-${n}`, { scopesoup: false });
    this.branches.set(`person/try-${n}`, this.main);
    this.owners.set(`refs/heads/person/try-${n}`, { scopesoup: false });
    this.stash.push({ workspace: "/srv/clone", item: "", scopesoup: false, sha: this.commit([this.main], [], "WIP on main", "person"), branch: "main" });
  }

  /** Commits the worktree's uncommitted and untracked files on its branch, as an agent or Scope Soup does; null when there are none. */
  commitWorktree(workspace: string, subject: string, by: string): string | null {
    const tree = this.worktrees.get(workspace);
    if (!tree || tree.detached || (tree.dirty.length === 0 && tree.untracked.length === 0)) return null;
    const sha = this.commit([this.branches.get(tree.branch) ?? this.main], [...tree.dirty, ...tree.untracked], subject, by);
    this.branches.set(tree.branch, sha);
    this.origin.newest.set(tree.branch, sha);
    this.origin.newestOn.set(tree.branch, this.machine);
    tree.dirty = [];
    tree.untracked = [];
    return sha;
  }

  /** Whether the local branch has commits neither the remote's branch of that name nor main has. */
  unpushed(branch: string): boolean {
    const head = this.branches.get(branch);
    if (head === undefined) return false;
    const pushed = this.remoteBranches.get(branch);
    return this.between(this.main, head).some((c) => pushed === undefined || this.contains(c.sha, pushed) !== true);
  }

  /** Fetches the remote's `branch`: this clone has its commits from then on. */
  fetchBranch(branch: string): void {
    this.fetchSha(branch === "main" ? this.main : (this.remoteBranches.get(branch) ?? ""));
  }

  private fetchSha(head: string): void {
    const todo = [head];
    while (todo.length > 0) {
      const sha = todo.pop()!;
      if (!sha || this.had.has(sha) || !this.commits.has(sha)) continue;
      this.had.add(sha);
      todo.push(...this.commits.get(sha)!.parents);
    }
  }

  /** `contains` as this clone's git answers it: unknown (null) for a commit it never made or fetched, as `git merge-base` fails then. */
  containsHere(ancestor: string, descendant: string): boolean | null {
    return this.had.has(ancestor) && this.had.has(descendant) ? this.contains(ancestor, descendant) : null;
  }

  /** Brings the local branch up to the remote's: a fast-forward when it is behind, a merge commit as Scope Soup when they diverged. */
  catchUp(branch: string): void {
    this.fetchBranch(branch);
    const pushed = this.remoteBranches.get(branch);
    const local = this.branches.get(branch);
    if (pushed === undefined || local === undefined || this.contains(pushed, local) === true) return;
    // On every third Item the two sides of a diverged branch conflict: nothing is merged (#271).
    if (this.contains(local, pushed) !== true && (this.conflicting.has(branch) || Number(branch.split("-").pop()) % 3 === 0)) throw new MergeConflict(`merging the remote's ${branch} into this one conflicts`);
    this.branches.set(branch, this.contains(local, pushed) === true ? pushed : this.commit([local, pushed], [], `merge pushed ${branch}`, "scopesoup"));
  }

  /** Pushes the branch to the remote; refused when the remote's branch is not an ancestor of it (no force). */
  push(branch: string): void {
    const head = this.branches.get(branch);
    if (head === undefined) throw new Error(`no branch ${branch}`);
    const there = this.remoteBranches.get(branch);
    if (there !== undefined && this.contains(there, head) !== true) throw new Error(`the remote's ${branch} has commits this one lacks`);
    this.remoteBranches.set(branch, head);
  }

  /** Deletes the remote's branch, if it has one, and records it. */
  deleteRemoteBranch(branch: string): void {
    const sha = this.remoteBranches.get(branch);
    if (sha === undefined) return;
    this.origin.remoteDeleted.push({ branch, sha, unmerged: this.contains(sha, this.main) === false, machine: this.machine });
    this.remoteBranches.delete(branch);
  }

  deleteBranch(branch: string): void {
    const ref = `refs/heads/${branch}`;
    const sha = this.branches.get(branch);
    if (sha === undefined) return;
    const unmerged = this.contains(sha, this.main) === false;
    this.deleted.push({ ref, ...(this.owners.get(ref) ? { madeBy: this.owners.get(ref)! } : {}), unmerged });
    this.branches.delete(branch);
  }
}
