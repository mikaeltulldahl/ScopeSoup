// The simulator's git: one commit map for every clone, but each clone has only what it made or fetched (#271), so a head another
// machine pushed is unknown here until fetched, as real git's `merge-base` fails on it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeGit, GitOrigin } from "./git.ts";

test("a commit another clone pushed is unknown here until this clone fetches the branch", () => {
  const origin = new GitOrigin();
  const a = new FakeGit(origin);
  const b = new FakeGit(origin);
  a.ensureWorktree("w", "scopesoup/7", "metaBranch:work:7");
  const head = a.commit([a.main], ["src/a.ts"], "work", "agent");
  a.branches.set("scopesoup/7", head);
  a.push("scopesoup/7");
  assert.equal(a.containsHere(a.main, head), true);
  assert.equal(b.containsHere(b.main, head), null, "never fetched on b");
  b.fetchBranch("scopesoup/7");
  assert.equal(b.containsHere(b.main, head), true);
});

test("the merge-base is the newest commit both reach: where a branch left main, or the branch's head once main holds it (#334)", () => {
  const git = new FakeGit();
  const start = git.main;
  const work = git.commit([start], ["src/a.ts"], "work", "agent");
  const other = git.commit([start], ["src/b.ts"], "other", "person");
  assert.equal(git.mergeBase(work, other), start);
  const merged = git.commit([other, work], [], "merge", "person");
  assert.equal(git.mergeBase(work, merged), work);
  assert.equal(git.mergeBase(git.commit([], ["x"], "root", "person"), work), null);
});
