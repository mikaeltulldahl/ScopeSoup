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

function world(): World {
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
  const result = validateConfig({
    project: "synthetic", machineName: "laptop-a", repoPath: "repo", level: 2,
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

test("whether the Item's workspace holds work (decision 175): null only for an empty branch, checked out and clean; else what is there", async () => {
  const w = world();
  const runner = w.runner();
  await run(runner, request());
  const path = slotPathFor(w.store, w.config, "fake_work_1")!;
  const held = (): Promise<string | null> => runner.workHeld!(BRANCH, "fake_work_1");
  assert.equal(await held(), null);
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
  assert.equal(await held(), null);
  git(path, "commit", "-q", "--allow-empty", "-m", "on it");
  assert.match((await held()) ?? "", /has 1 commit over main/);
  // A branch that is gone, and a workspace nobody holds, cannot be told to hold nothing.
  git(path, "checkout", "-q", "--detach");
  git(path, "branch", "-q", "-D", BRANCH);
  assert.notEqual(await held(), null);
  assert.match((await runner.workHeld!(BRANCH, "fake_work_2")) ?? "", /is gone/);
  // Asked of an Item no session built on (decision 179): nothing there is nothing held, and a branch left from before still counts.
  assert.equal(await runner.workHeld!("scopesoup/2", "fake_work_2", false), null);
  git(path, "checkout", "-q", "-b", "scopesoup/2");
  git(path, "commit", "-q", "--allow-empty", "-m", "left over");
  assert.match((await runner.workHeld!("scopesoup/2", "fake_work_2", false)) ?? "", /The branch scopesoup\/2 has \d+ commits? over main/);
  writeFileSync(join(path, "new.txt"), "work\n");
  assert.match((await runner.workHeld!("scopesoup/3", "fake_work_1", false)) ?? "", /uncommitted changes \(new\.txt\)/);
});
