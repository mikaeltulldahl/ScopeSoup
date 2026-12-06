// The "New repository" choice of onboarding (#383), and that an existing repository is still read as before.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { execFileSyncRetrying } from "../hosts/spawnRetry.ts";
import { addGithubRemote, createRepository, githubUrlProblem, main, newRepoProblem, pushToRemote } from "./newRepo.ts";
import { proposeSetup } from "./setupScript.ts";

const dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
before(() => {
  for (const [key, value] of Object.entries(IDENTITY)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});
after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-newrepo-"));
  dirs.push(dir);
  return dir;
}
const git = (cwd: string, ...args: string[]) => String(execFileSyncRetrying("git", args, { cwd, stdio: "pipe", encoding: "utf8" })).trim();

describe("a new repository", () => {
  test("in an empty folder: on main, one commit, no remote, ready to onboard", () => {
    const folder = join(temp(), "shop");
    mkdirSync(folder);
    createRepository(folder);
    assert.equal(git(folder, "symbolic-ref", "--short", "HEAD"), "main");
    assert.equal(git(folder, "rev-list", "--count", "HEAD"), "1");
    assert.equal(git(folder, "remote"), "");
    assert.equal(git(folder, "ls-files"), "README.md");
    assert.equal(readFileSync(join(folder, "README.md"), "utf8"), "# shop\n");
    assert.equal(git(folder, "status", "--porcelain"), "");
    // What onboarding reads of a clone works on it.
    assert.deepEqual(proposeSetup(folder, "shop").steps, []);
  });

  test("in a folder that does not exist yet (and its missing parents)", () => {
    const folder = join(temp(), "a", "b", "ledger");
    createRepository(folder);
    assert.equal(git(folder, "rev-list", "--count", "main"), "1");
  });

  test("refuses a non-empty folder and leaves it alone", () => {
    const folder = temp();
    writeFileSync(join(folder, "notes.txt"), "mine\n");
    assert.match(newRepoProblem(folder) ?? "", /not empty/);
    assert.throws(() => createRepository(folder), /not empty/);
    assert.equal(existsSync(join(folder, ".git")), false);
    assert.equal(readFileSync(join(folder, "notes.txt"), "utf8"), "mine\n");
  });

  test("refuses a folder inside a git repository, and a file", () => {
    const outer = temp();
    git(outer, "init", "-q", "-b", "main");
    assert.match(newRepoProblem(join(outer, "inner")) ?? "", /inside the git repository/);
    writeFileSync(join(outer, "f"), "x");
    assert.match(newRepoProblem(join(outer, "f")) ?? "", /is a file/);
  });

  test("the command: 0 on success, 1 on a non-empty folder, 2 without a folder", () => {
    const quiet = (fn: () => number) => {
      const { log, error } = console;
      console.log = console.error = () => {};
      try {
        return fn();
      } finally {
        console.log = log;
        console.error = error;
      }
    };
    assert.equal(quiet(() => main([join(temp(), "fresh")])), 0);
    const full = temp();
    writeFileSync(join(full, "x"), "x");
    assert.equal(quiet(() => main([full])), 1);
    assert.equal(quiet(() => main([])), 2);
  });
});

describe("an existing repository", () => {
  test("is read as before: nothing of it is changed by the new-repository code", () => {
    const folder = join(temp(), "old");
    mkdirSync(folder);
    git(folder, "init", "-q", "-b", "main");
    writeFileSync(join(folder, "package-lock.json"), "{}\n");
    git(folder, "add", ".");
    git(folder, "commit", "-q", "-m", "first");
    const before = git(folder, "rev-parse", "HEAD");
    assert.ok(newRepoProblem(folder), "a folder that already holds files is no new repository");
    assert.ok(proposeSetup(folder, "old").steps.length > 0);
    assert.equal(git(folder, "rev-parse", "HEAD"), before);
  });
});

describe("the optional GitHub remote", () => {
  test("accepts GitHub https and SSH URLs, refuses others", () => {
    for (const url of ["https://github.com/some-owner/some-repo", "https://github.com/some-owner/some-repo.git", "git@github.com:some-owner/some-repo.git", "ssh://git@github.com/some-owner/some-repo"]) assert.equal(githubUrlProblem(url), null, url);
    for (const url of ["", "https://example.com/o/r", "http://github.com/o/r", "https://github.com/o", "https://github.com/o/r/extra", "/some/local/path", "git@gitlab.com:o/r.git"]) assert.ok(githubUrlProblem(url), url);
    const folder = join(temp(), "x");
    createRepository(folder);
    assert.throws(() => addGithubRemote(folder, "https://example.com/o/r"), /GitHub repository URL/);
    assert.equal(git(folder, "remote"), "");
  });

  test("pushes main with its upstream to an empty bare repository", () => {
    const bare = join(temp(), "remote.git");
    mkdirSync(bare);
    git(bare, "init", "-q", "--bare", "-b", "main");
    const folder = join(temp(), "shop");
    createRepository(folder);
    pushToRemote(folder, bare);
    assert.equal(git(folder, "remote", "get-url", "origin"), bare);
    assert.equal(git(folder, "rev-parse", "--abbrev-ref", "main@{upstream}"), "origin/main");
    assert.equal(git(bare, "rev-parse", "main"), git(folder, "rev-parse", "main"));
  });

  test("a failed push keeps the local repository and shows git's error", () => {
    const other = join(temp(), "other");
    createRepository(other);
    const bare = join(temp(), "full.git");
    mkdirSync(bare);
    git(bare, "init", "-q", "--bare", "-b", "main");
    pushToRemote(other, bare);
    const folder = join(temp(), "shop");
    createRepository(folder);
    const head = git(folder, "rev-parse", "HEAD");
    assert.throws(() => pushToRemote(folder, bare), /stays local only[\s\S]*(rejected|failed)/);
    assert.equal(git(folder, "rev-parse", "HEAD"), head);
    assert.equal(git(folder, "remote"), "");
    assert.equal(git(bare, "rev-parse", "main"), git(other, "rev-parse", "main"));
    assert.throws(() => pushToRemote(folder, join(temp(), "missing.git")), /stays local only/);
  });

  test("the command refuses a bad URL before making anything", () => {
    const folder = join(temp(), "never");
    const { error } = console;
    console.error = () => {};
    try {
      assert.equal(main([folder, "--remote", "https://example.com/o/r"]), 1);
      assert.equal(main([folder, "--remote"]), 2);
    } finally {
      console.error = error;
    }
    assert.equal(existsSync(folder), false);
  });
});
