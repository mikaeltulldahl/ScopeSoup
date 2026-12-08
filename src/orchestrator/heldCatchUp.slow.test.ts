// A worktree held on the Item's branch from before (a retry, the next step), against a synthetic remote (#282): a fresh session is
// brought up to the work another machine pushed meanwhile, and so is a resumed one, unless a merge or another operation is under way
// there (it goes on with it, told, #284); one with uncommitted changes is not merged into, and the session is told.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import type { ProjectConfig } from "../config/types.ts";
import { validateConfig } from "../config/validate.ts";
import type { Ref, Session } from "../model/types.ts";
import { openStore } from "../store/store.ts";
import type { Store } from "../store/store.ts";
import type { SessionRequest } from "./ports.ts";
import { RemoteUnread } from "./worktree.ts";
import { createRunner } from "./runner.ts";
import { slotPathFor } from "./slots.ts";
import type { Runner } from "./runner.ts";
import { isolateGitConfig } from "./fixtures/git-env.ts";
import { execFileSyncRetrying } from "../hosts/spawnRetry.ts";

const FAKE = join(import.meta.dirname, "providers", "claude", "fake-claude.ts");
const T0 = Date.parse("2026-11-21T10:00:00Z");
const ITEM: Ref = { host: "fake", kind: "work", id: "1" };
const BRANCH = "scopesoup/1";

const restoreGitConfig = isolateGitConfig();
const dirs: string[] = [];
const cleanups: (() => void)[] = [];
after(() => {
  for (const cleanup of cleanups) cleanup();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  restoreGitConfig();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSyncRetrying("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.autocrlf=false", ...args], { cwd, stdio: "pipe", encoding: "utf8" }).trim();
}

function gitCode(cwd: string, ...args: string[]): number {
  try {
    git(cwd, ...args);
    return 0;
  } catch {
    return 1;
  }
}

interface World {
  dir: string;
  remote: string;
  config: ProjectConfig;
  store: Store;
  /** `shared`: claims are shared, so a remote that cannot be read is not taken for none (strict). */
  runner(commit?: string, shared?: boolean): Runner;
  /** Another machine's clone that pushes its own commit of `file` on the Item's branch, from main. */
  pushTheirs(file: string, content: string): string;
}

function world(pool = false): World {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-held-"));
  dirs.push(dir);
  const seed = join(dir, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "synthetic project\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "first");
  const remote = join(dir, "remote.git");
  git(dir, "clone", "-q", "--bare", seed, remote);
  git(dir, "clone", "-q", remote, join(dir, "repo"));
  const clones = ["one", "two"].map((name) => join(dir, "pool", name));
  if (pool) for (const clone of clones) git(dir, "clone", "-q", remote, clone);
  const result = validateConfig({
    project: "synthetic", machineName: "laptop-a", repoPath: "repo", level: 2,
    ...(pool ? { workspaces: { kind: "pool", paths: clones } } : {}),
    claude: { path: process.execPath, prefixArgs: ["--disable-warning=ExperimentalWarning", FAKE] },
  }, dir);
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const config = result.config;
  const store = openStore(":memory:");
  return {
    dir, remote, config, store,
    runner(commit = "", shared = false) {
      const runner = createRunner({
        store, config: () => config, now: () => T0, ...(shared ? { sharedWork: () => true } : {}),
        env: { ...process.env, FAKE_CLAUDE_MODE: "ok", FAKE_CLAUDE_OUTPUT: JSON.stringify({ done: true, summary: "Did it." }), FAKE_CLAUDE_COMMIT: commit },
      });
      cleanups.push(() => runner.stopAll("test over"));
      return runner;
    },
    pushTheirs(file, content) {
      const other = join(dir, `other-${file}`);
      git(dir, "clone", "-q", remote, other);
      git(other, "checkout", "-q", "-b", BRANCH);
      writeFileSync(join(other, file), content);
      git(other, "add", ".");
      git(other, "commit", "-q", "-m", `theirs: ${file}`);
      git(other, "push", "-q", "origin", BRANCH);
      return git(other, "rev-parse", "HEAD");
    },
  };
}

const request = (over: Partial<SessionRequest> = {}): SessionRequest => ({
  role: "implement", subject: ITEM, attempt: 1, workspace: "fake_work_1", branch: BRANCH,
  vars: { project: "synthetic", mainBranch: "main", branch: BRANCH, attempt: "1", itemId: "1", itemTitle: "Item 1", itemBody: "A body.", verification: "none", effects: "- none", summary: "", findings: "", allowedCommands: "- `git ...`", finish: "Commit and stop." },
  ...over,
});

async function run(runner: Runner, req: SessionRequest): Promise<Session> {
  return runner.finished((await runner.start(req)).ref.id);
}

/** The prompt the fake agent was given. */
function promptOf(session: Session): string {
  const lines = readFileSync(session.streamPath ?? "", "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
  return String(lines.find((event) => event.subtype === "fake")?.prompt ?? "");
}

describe("a worktree held on the Item's branch (#282)", { concurrency: 3 }, () => {
  test("a fresh session is brought up to the work another machine pushed meanwhile", async () => {
    const w = world();
    const first = await run(w.runner("work.txt"), request());
    assert.equal(first.status, "succeeded");
    const theirs = w.pushTheirs("theirs.txt", "theirs\n");
    const again = await run(w.runner(), request({ attempt: 2 }));
    assert.equal(again.status, "succeeded");
    assert.equal(again.cwd, first.cwd, "the same worktree, held between the attempts");
    assert.equal(gitCode(again.cwd!, "merge-base", "--is-ancestor", theirs, BRANCH), 0);
  });

  test("a resumed session goes on with the merge it was resolving, which is not aborted", async () => {
    const w = world();
    const first = await run(w.runner("work.txt"), request());
    const cwd = first.cwd!;
    w.pushTheirs("work.txt", "theirs, in conflict\n");
    git(cwd, "fetch", "-q", "origin", `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`);
    assert.notEqual(gitCode(cwd, "merge", "-q", `origin/${BRANCH}`), 0, "the merge conflicts");
    const resumed = await run(w.runner(), request({ resume: first.agentSessionId ?? "agent-1", message: "The answer: go on." }));
    assert.equal(resumed.status, "succeeded");
    assert.equal(gitCode(cwd, "rev-parse", "--quiet", "--verify", "MERGE_HEAD"), 0, "the merge is still in progress");
    assert.match(promptOf(resumed), /has work another machine pushed that this branch lacks, and a merge is in progress.*First finish it/s);
  });

  // A session cut off (a limit, a stop) and resumed later, while another machine whose claim had run out pushed its work (#284,
  // multiplayer seed 84): with nothing under way in the checkout it is brought up, and told.
  test("a resumed session in a clean checkout is brought up to the work another machine pushed meanwhile, and told", async () => {
    const w = world();
    const first = await run(w.runner("work.txt"), request());
    const theirs = w.pushTheirs("theirs.txt", "theirs\n");
    const resumed = await run(w.runner(), request({ resume: first.agentSessionId ?? "agent-1", message: "Go on." }));
    assert.equal(resumed.status, "succeeded");
    assert.equal(gitCode(first.cwd!, "merge-base", "--is-ancestor", theirs, BRANCH), 0, "the pushed work is merged in");
    assert.match(promptOf(resumed), /Work another machine pushed on origin's scopesoup\/1 was merged into this branch since you last worked here/);
  });

  // Claims shared and the remote unreadable: a resumed session goes on, taking it for nothing to merge (a hold's wrap-up must not fail
  // for it); a fresh one waits, as before (#284).
  test("a resumed session starts with the remote unreadable; a fresh one does not", async () => {
    const w = world();
    const first = await run(w.runner("work.txt", true), request());
    assert.equal(first.status, "succeeded");
    renameSync(w.remote, `${w.remote}.away`);
    try {
      const resumed = await run(w.runner("", true), request({ resume: first.agentSessionId ?? "agent-1", message: "Go on." }));
      assert.equal(resumed.status, "succeeded");
      await assert.rejects(w.runner("", true).start(request({ attempt: 2 })), /could not be read|RemoteUnread/i);
    } finally {
      renameSync(`${w.remote}.away`, w.remote);
    }
  });

  test("a fresh session with uncommitted changes in the worktree starts, is not merged into, and is told", async () => {
    const w = world();
    const first = await run(w.runner("work.txt"), request());
    const cwd = first.cwd!;
    const theirs = w.pushTheirs("theirs.txt", "theirs\n");
    writeFileSync(join(cwd, "work.txt"), "edited, not committed\n");
    const again = await run(w.runner(), request({ attempt: 2 }));
    assert.equal(again.status, "succeeded");
    assert.notEqual(gitCode(cwd, "merge-base", "--is-ancestor", theirs, BRANCH), 0, "nothing merged under the edits");
    assert.match(promptOf(again), /uncommitted changes, so it was not merged in/);
    assert.equal(readFileSync(join(cwd, "work.txt"), "utf8"), "edited, not committed\n");
  });

  test("a fresh reviewer in a checkout that could not be brought up is told not to approve it, and an event says so", async () => {
    const w = world();
    const first = await run(w.runner("work.txt"), request());
    w.pushTheirs("theirs.txt", "theirs\n");
    writeFileSync(join(first.cwd!, "work.txt"), "edited, not committed\n");
    const review = await run(w.runner(), request({ role: "review" }));
    assert.equal(review.status, "succeeded");
    assert.match(promptOf(review), /uncommitted changes, so it was not merged in\. .*do not approve it; request changes/s);
    assert.equal(w.store.eventsAfter(0, 10_000).filter((event) => event.kind === "orchestrator.branch_behind").length, 1);
  });

  /** A merge left unfinished in the worktree by an ended session: of another branch pushed as `side`, which conflicts on work.txt. */
  function leaveMerge(w: World, cwd: string, name = "side"): void {
    const side = join(w.dir, name);
    git(w.dir, "clone", "-q", w.remote, side);
    git(side, "checkout", "-q", "-b", name);
    writeFileSync(join(side, "work.txt"), "side, in conflict\n");
    git(side, "add", ".");
    git(side, "commit", "-q", "-m", "side");
    git(side, "push", "-q", "origin", name);
    git(cwd, "fetch", "-q", "origin", `+refs/heads/${name}:refs/remotes/origin/${name}`);
    assert.notEqual(gitCode(cwd, "merge", "-q", `origin/${name}`), 0, "the merge conflicts");
  }

  test("a merge an ended session left is aborted before a fresh session, with a note, whether or not there is work to merge", async () => {
    const w = world();
    const first = await run(w.runner("work.txt"), request());
    const cwd = first.cwd!;
    leaveMerge(w, cwd);
    const quiet = await run(w.runner(), request({ attempt: 2 }));
    assert.equal(quiet.status, "succeeded", "nothing to merge: it starts");
    assert.notEqual(gitCode(cwd, "rev-parse", "--quiet", "--verify", "MERGE_HEAD"), 0, "the left merge was aborted");
    assert.match(promptOf(quiet), /A merge an earlier session left unfinished in this checkout was aborted/);
    leaveMerge(w, cwd, "side2");
    const theirs = w.pushTheirs("theirs.txt", "theirs\n");
    const caught = await run(w.runner(), request({ attempt: 3 }));
    assert.equal(caught.status, "succeeded");
    assert.notEqual(gitCode(cwd, "rev-parse", "--quiet", "--verify", "MERGE_HEAD"), 0, "the left merge was aborted");
    assert.equal(gitCode(cwd, "merge-base", "--is-ancestor", theirs, BRANCH), 0, "the pushed work is merged in");
    assert.match(promptOf(caught), /A merge an earlier session left unfinished in this checkout was aborted/);
  });

  test("a reviewer told only of a left merge aborted (the branch up to date) is not told to refuse it", async () => {
    const w = world();
    const first = await run(w.runner("work.txt"), request());
    leaveMerge(w, first.cwd!);
    const review = await run(w.runner(), request({ role: "review" }));
    assert.equal(review.status, "succeeded");
    assert.match(promptOf(review), /A merge an earlier session left unfinished in this checkout was aborted/);
    assert.doesNotMatch(promptOf(review), /do not approve/);
    const said = w.store.eventsAfter(0, 10_000).filter((event) => event.kind === "orchestrator.branch_behind").map((event) => event.data as { reason: string; behind: boolean });
    assert.deepEqual(said.map((each) => each.behind), [false]);
    assert.match(said[0]!.reason, /up to date/);
  });

  test("an untracked file the remote's commits also add: nothing merged, the session starts and is told", async () => {
    const w = world();
    const first = await run(w.runner("work.txt"), request());
    const cwd = first.cwd!;
    const theirs = w.pushTheirs("theirs.txt", "theirs\n");
    writeFileSync(join(cwd, "theirs.txt"), "mine, untracked\n");
    const again = await run(w.runner(), request({ attempt: 2 }));
    assert.equal(again.status, "succeeded");
    assert.notEqual(gitCode(cwd, "merge-base", "--is-ancestor", theirs, BRANCH), 0);
    assert.match(promptOf(again), /could not be merged in here .*Move or commit what is in the way/s);
    assert.equal(readFileSync(join(cwd, "theirs.txt"), "utf8"), "mine, untracked\n");
  });

  test("a rebase left in the checkout refuses a fresh start only when there is something to merge, and says what to do", async () => {
    const w = world();
    const first = await run(w.runner("work.txt"), request());
    const cwd = first.cwd!;
    mkdirSync(resolve(cwd, git(cwd, "rev-parse", "--git-path", "rebase-merge")), { recursive: true });
    assert.equal((await run(w.runner(), request({ attempt: 2 }))).status, "succeeded", "nothing to merge: it starts");
    w.pushTheirs("theirs.txt", "theirs\n");
    const refused = await run(w.runner(), request({ attempt: 3 }));
    assert.notEqual(refused.status, "succeeded");
    assert.match(refused.endReason ?? "", /Refused: .*a rebase is in progress.*Finish or abort a rebase in .*, then answer/);
  });
});

const OTHER = "scopesoup/2";
const itemTwo = (): SessionRequest => request({ workspace: "fake_work_2", branch: OTHER, subject: { host: "fake", kind: "work", id: "2" }, vars: { ...request().vars, branch: OTHER, itemId: "2" } });

/** Both kinds of workspace: a worktree of the repository and a clone of the pool. */
for (const pooled of [false, true]) {
  const kind = pooled ? "a pool clone" : "a worktree";
  const place = (w: World, workspace = "fake_work_1"): string => (pooled ? join(w.dir, "pool", "one") : slotPathFor(w.store, w.config, workspace)!);

  test(`whether the Item's workspace holds work (decision 175), in ${kind}: null only for an empty branch, checked out and clean; else what is there`, async () => {
    const w = world(pooled);
    const runner = w.runner();
    await run(runner, request());
    const path = place(w);
    const held = (): Promise<string | null> => runner.workHeld!(BRANCH, "fake_work_1");
    assert.equal(await held(), null, "a plain empty session: making the workspace is not work");
    // A new file and a changed one are both uncommitted work.
    writeFileSync(join(path, "new.txt"), "work\n");
    assert.match((await held()) ?? "", /uncommitted changes \(new\.txt\)/);
    rmSync(join(path, "new.txt"));
    writeFileSync(join(path, "README.md"), "changed\n");
    assert.match((await held()) ?? "", /uncommitted changes \(README\.md\)/);
    git(path, "checkout", "--", "README.md");
    // Commits on another branch, with the workspace left there or detached.
    git(path, "checkout", "-q", "-b", "other-work");
    git(path, "commit", "-q", "--allow-empty", "-m", "elsewhere");
    assert.match((await held()) ?? "", /The workspace is on other-work, not on/);
    git(path, "checkout", "-q", "--detach");
    assert.match((await held()) ?? "", /no branch \(a detached HEAD\)/);
    git(path, "checkout", "-q", BRANCH);
    git(path, "commit", "-q", "--allow-empty", "-m", "on it");
    assert.match((await held()) ?? "", /has 1 commit over main/);
    // A branch that is gone, and a workspace nobody holds, cannot be told to hold nothing.
    git(path, "checkout", "-q", "--detach");
    git(path, "branch", "-q", "-D", BRANCH);
    assert.notEqual(await held(), null);
    assert.match((await runner.workHeld!(BRANCH, "fake_work_3")) ?? "", /is gone/);
  });

  test(`work the session switched away from and back (decision 175, #412), in ${kind}: a commit on another branch, on a detached HEAD, and a stash are found; what reached main is not`, async () => {
    const w = world(pooled);
    const runner = w.runner();
    await run(runner, request());
    const path = place(w);
    const held = (): Promise<string | null> => runner.workHeld!(BRANCH, "fake_work_1");
    assert.equal(await held(), null);
    // Scope Soup's own steps: main moves on, the branch is rebased on it, HEAD goes off the branch and back.
    const other = join(w.dir, "someone");
    git(w.dir, "clone", "-q", w.remote, other);
    writeFileSync(join(other, "later.txt"), "later\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "later");
    git(other, "push", "-q", "origin", "main");
    git(path, "fetch", "-q", "origin");
    git(path, "rebase", "-q", "origin/main");
    git(path, "checkout", "-q", "--detach");
    git(path, "checkout", "-q", BRANCH);
    assert.equal(await held(), null, "fetching, rebasing on main and switching branch are not work");
    // A commit on another branch, then back on the Item's branch.
    git(path, "checkout", "-q", "-b", "side");
    writeFileSync(join(path, "side.txt"), "side\n");
    git(path, "add", ".");
    git(path, "commit", "-q", "-m", "side work");
    git(path, "checkout", "-q", BRANCH);
    const side = (await held()) ?? "";
    assert.match(side, /side work/);
    assert.match(side, / on side\b/);
    assert.equal(git(path, "rev-list", "--count", `origin/main..${BRANCH}`), "0", "the Item's branch is empty, as the old check saw it");
    // The commit reaches main: no longer work.
    git(path, "push", "-q", "origin", "side:main");
    git(path, "fetch", "-q", "origin");
    assert.equal(await held(), null, "work that has reached main does not count");
    // A commit on a detached HEAD that no branch has.
    git(path, "checkout", "-q", "--detach");
    writeFileSync(join(path, "loose.txt"), "loose\n");
    git(path, "add", ".");
    git(path, "commit", "-q", "-m", "loose work");
    git(path, "checkout", "-q", BRANCH);
    assert.match((await held()) ?? "", /loose work.*on no branch/);
    // A stash of the Item's changes.
    const w2 = world(pooled);
    const runner2 = w2.runner();
    await run(runner2, request());
    const path2 = place(w2);
    writeFileSync(join(path2, "README.md"), "stashed\n");
    git(path2, "stash", "push", "-q");
    assert.match((await runner2.workHeld!(BRANCH, "fake_work_1")) ?? "", /stash entry \(stash@\{0\}: WIP on scopesoup\/1: .*see it with git stash show/);
    git(path2, "stash", "drop", "-q");
    assert.equal(await runner2.workHeld!(BRANCH, "fake_work_1"), null, "no stash left");
  });

  test(`stashes and commits that are not this Item's (decision 175, #412), in ${kind}: another worktree's stash, another Item's earlier work`, async () => {
    const w = world(pooled);
    const runner = w.runner("first.txt");
    // Earlier work in the same workspace, by an Item that is done with it: a commit, and a stash on its branch.
    await run(runner, request({ attempt: 1 }));
    const path = place(w);
    writeFileSync(join(path, "README.md"), "theirs\n");
    git(path, "stash", "push", "-q");
    await runner.releaseWorkspace("fake_work_1");
    // A stash in another worktree of the repository, made while this Item has its workspace, at the same commit.
    const main = join(w.dir, pooled ? "pool/two" : "repo");
    writeFileSync(join(main, "README.md"), "person\n");
    git(main, "stash", "push", "-q");
    const detached = join(w.dir, "detached");
    git(main, "worktree", "add", "-q", "--detach", detached, "main");
    writeFileSync(join(detached, "README.md"), "detached person\n");
    git(detached, "stash", "push", "-q");
    const empty = w.runner();
    await run(empty, itemTwo());
    const path2 = pooled ? join(w.dir, "pool/one") : slotPathFor(w.store, w.config, "fake_work_2")!;
    assert.equal(git(path2, "symbolic-ref", "--short", "HEAD"), OTHER);
    if (pooled) assert.notEqual(git(path2, "stash", "list"), "", "the earlier Item's stash is in the clone");
    assert.equal(await empty.workHeld!(OTHER, "fake_work_2"), null, "earlier work in the workspace and other worktrees' stashes are not this Item's");
    // Its own stash is found among them, and so is a commit on a branch of its own making.
    writeFileSync(join(path2, "README.md"), "mine\n");
    git(path2, "stash", "push", "-q");
    assert.match((await empty.workHeld!(OTHER, "fake_work_2")) ?? "", /stash@\{0\}: WIP on scopesoup\/2:/);
    git(path2, "stash", "drop", "-q");
    git(path2, "checkout", "-q", "-b", "mine-elsewhere");
    git(path2, "commit", "-q", "--allow-empty", "-m", "mine");
    git(path2, "checkout", "-q", OTHER);
    assert.match((await empty.workHeld!(OTHER, "fake_work_2")) ?? "", /mine.* on mine-elsewhere/);
  });

  test(`an Item no session built on (decision 179), with ${kind}s: nothing is there, or a branch left in any repository of this machine, pushed, or not readable`, async () => {
    const w = world(pooled);
    const runner = w.runner();
    const held = (): Promise<string | null> => runner.workHeld!(OTHER, "fake_work_2", false);
    assert.equal(await held(), null);
    // Only here, in a clone or the repository no workspace of the Item names.
    const repo = pooled ? join(w.dir, "pool", "two") : w.config.repoPath;
    git(repo, "branch", "-q", OTHER);
    assert.equal(await held(), null, "an empty branch is nothing");
    git(repo, "checkout", "-q", OTHER);
    git(repo, "commit", "-q", "--allow-empty", "-m", "left over");
    git(repo, "checkout", "-q", "main");
    assert.match((await held()) ?? "", /The branch scopesoup\/2 in .*(two|repo) has 1 commit over main/);
    // Only on the remote, pushed by a person or another machine.
    git(repo, "push", "-q", "origin", `${OTHER}:${OTHER}`);
    git(repo, "branch", "-q", "-D", OTHER);
    assert.match((await held()) ?? "", /The branch scopesoup\/2 on origin has 1 commit over main/);
    git(repo, "push", "-q", "origin", "--delete", OTHER);
    assert.equal(await held(), null);
    // A remote that cannot be read may have it where work is shared, and has not where it is not; a repository without one has not.
    const reader = pooled ? join(w.dir, "pool", "one") : w.config.repoPath;
    git(reader, "remote", "set-url", "origin", join(w.dir, "nowhere.git"));
    const shared = w.runner("", true);
    await assert.rejects(shared.workHeld!(OTHER, "fake_work_2", false), RemoteUnread);
    assert.equal(await held(), null, "work not shared: nothing is pushed for it");
    // It answers again: the same question is answered, with no memory of the failure.
    git(reader, "remote", "set-url", "origin", w.remote);
    assert.equal(await shared.workHeld!(OTHER, "fake_work_2", false), null);
    git(reader, "remote", "set-url", "origin", join(w.dir, "nowhere.git"));
    git(reader, "remote", "remove", "origin");
    assert.equal(await held(), null);
    await assert.doesNotReject(shared.workHeld!(OTHER, "fake_work_2", false));
  });

  test(`a remote that cannot be read is asked about only once nothing here holds work (#424), in ${kind}`, async () => {
    const w = world(pooled);
    const shared = w.runner("", true);
    await run(shared, request());
    const path = place(w);
    git(path, "remote", "set-url", "origin", join(w.dir, "nowhere.git"));
    await assert.rejects(shared.workHeld!(BRANCH, "fake_work_1"), RemoteUnread);
    writeFileSync(join(path, "new.txt"), "work\n");
    assert.match((await shared.workHeld!(BRANCH, "fake_work_1")) ?? "", /uncommitted changes \(new\.txt\)/, "what a person must look at comes first");
  });

  test(`a pushed branch with no commit of its own is compared with the remote's main as it is now (#424), in ${kind}`, async () => {
    const w = world(pooled);
    const runner = w.runner();
    const reader = pooled ? join(w.dir, "pool", "one") : w.config.repoPath;
    // Main moves on and a branch is made from the new main, pushed with nothing on it; this machine has not fetched since.
    const other = join(w.dir, "someone");
    git(w.dir, "clone", "-q", w.remote, other);
    writeFileSync(join(other, "later.txt"), "later\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "later");
    git(other, "push", "-q", "origin", "main");
    git(other, "push", "-q", "origin", `main:refs/heads/${OTHER}`);
    assert.equal(git(reader, "rev-list", "--count", "origin/main..main"), "0");
    assert.equal(await runner.workHeld!(OTHER, "fake_work_2", false), null, "the branch is main itself");
    // With a commit of its own it is still work.
    writeFileSync(join(other, "own.txt"), "own\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "own");
    git(other, "push", "-q", "origin", `main:refs/heads/${OTHER}`, "--force");
    assert.match((await runner.workHeld!(OTHER, "fake_work_2", false)) ?? "", /on origin has 1 commit over main/);
  });

  test(`an old local branch of the Item in a clone names the folder and the branch (#424), in ${kind}`, async () => {
    const w = world(pooled);
    const runner = w.runner();
    const repo = pooled ? join(w.dir, "pool", "two") : w.config.repoPath;
    git(repo, "checkout", "-q", "-b", OTHER);
    git(repo, "commit", "-q", "--allow-empty", "-m", "old");
    git(repo, "checkout", "-q", "main");
    const why = (await runner.workHeld!(OTHER, "fake_work_2", false)) ?? "";
    assert.ok(why.includes(OTHER) && why.includes(repo), why);
  });

  test(`a workspace the Item has is looked at whole though no session built on it, in ${kind}`, async () => {
    const w = world(pooled);
    const runner = w.runner();
    await run(runner, request());
    const path = place(w);
    const held = (): Promise<string | null> => runner.workHeld!(BRANCH, "fake_work_1", false);
    assert.equal(await held(), null);
    writeFileSync(join(path, "README.md"), "changed\n");
    assert.match((await held()) ?? "", /uncommitted changes/);
    git(path, "stash", "-q");
    assert.match((await held()) ?? "", /stash@\{0\}/);
    git(path, "stash", "drop", "-q");
    git(path, "checkout", "-q", "-b", "elsewhere");
    git(path, "commit", "-q", "--allow-empty", "-m", "elsewhere");
    git(path, "checkout", "-q", BRANCH);
    assert.match((await held()) ?? "", / on elsewhere/);
  });
}
