// Runs of the GitHub world (src/sim/github.ts) that the simulator shrank, replayed with the rules for it (githubRules.ts). Each was a
// failure on the code of its day: since its fix the rule holds on it.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { GITHUB_RULES } from "./githubRules.ts";
import type { RunOptions } from "./play.ts";
import { play } from "./play.ts";
import type { Action } from "./world.ts";

type Shrunk = Omit<RunOptions, "items" | "level" | "slots"> & { items: number; level: number; slots: number };

/** A run the simulator shrank once, replayed: since its fix the rule holds on it. */
async function holdsOn(id: string, options: Shrunk, actions: Action[]): Promise<void> {
  const result = await play(1, options as RunOptions, actions, GITHUB_RULES.filter((each) => each.id === id));
  assert.deepEqual(result.failures.filter((f) => f.rule === id).map((f) => f.message), []);
}

describe("runs on GitHub that the simulator shrank", { concurrency: 1 }, () => {
  test("G4: seed 2, shrunk: a claim renewal while GitHub cannot be reached is a host error, not a thrown one", async () => {
    await holdsOn("G4", { items: 6, level: 4, slots: 2, steps: 80, profile: "normal", on: "github" }, [
      { kind: "tick" },
      { kind: "host-down", steps: 3 },
      { kind: "clock", ms: 10800000 },
      { kind: "tick" },
    ]);
  });

  test("A3: seed 1, shrunk: a move to Backlog on the board answers the question the dropped work asked on the issue", async () => {
    await holdsOn("A3", { items: 5, level: 4, slots: 2, steps: 80, profile: "rough", on: "github" }, [
      { kind: "on-github", item: "1001", act: "close", v: 795213 },
      { kind: "tick" },
      { kind: "end", item: "1003", v: 1034 },
      { kind: "tick" },
      { kind: "lane", item: "1003", to: "backlog" },
    ]);
  });

  test("P9: an `A1:` reply from a read-only member or from an app's account answers nothing (decision 221)", async () => {
    // v 76 replies as the read-only member, v 7 as the app.
    for (const v of [76, 7]) {
      await holdsOn("P9", { items: 6, level: 2, slots: 2, steps: 80, profile: "normal", on: "github" }, [
        { kind: "tick" },
        { kind: "end", item: "1001", v: 690708 },
        { kind: "clock", ms: 1860000 },
        { kind: "tick" },
        { kind: "on-github", item: "1001", act: "reply", v },
        { kind: "sync" },
        { kind: "tick" },
      ]);
    }
  });

  test("A7: seed 3, shrunk: a question answered by a reply on GitHub is no person's turn once it is read", async () => {
    await holdsOn("A7", { items: 6, level: 2, slots: 2, steps: 80, profile: "normal", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 690708 },
      { kind: "clock", ms: 1860000 },
      { kind: "tick" },
      { kind: "on-github", item: "1001", act: "reply", v: 88290 },
      { kind: "edit", item: "1002", v: 993367 },
    ]);
  });

  test("P7: seed 12, shrunk: an answer to a post that failed starts the Item again and answers the rewrite that reached GitHub", async () => {
    await holdsOn("P7", { items: 6, level: 3, slots: 2, steps: 80, profile: "calm", on: "github" }, [
      { kind: "tick" },
      { kind: "network", how: "lost", after: 10 },
      { kind: "end", item: "1001", v: 235308 },
      { kind: "tick" },
      { kind: "answer", item: "1001", v: 245389 },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("P7: seed 19, cut down: a rewrite that waits on an issue reopened on GitHub waits again on the board", async () => {
    await holdsOn("P7", { items: 4, level: 3, slots: 3, steps: 80, profile: "calm", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 535671 },
      { kind: "tick" },
      { kind: "on-github", item: "1001", act: "close", v: 267602 },
      { kind: "sync" },
      { kind: "tick" },
      { kind: "on-github", item: "1001", act: "reopen", v: 741545 },
      { kind: "sync" },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("P7: seed 19, shrunk: a rewrite comment deleted on GitHub starts the Item again at its triage", async () => {
    await holdsOn("P7", { items: 4, level: 3, slots: 3, steps: 80, profile: "calm", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1002", v: 756936 },
      { kind: "tick" },
      { kind: "on-github", item: "1002", act: "delete-comment", v: 474968 },
      // The poll that reads every open issue again (the twelfth) is the one that sees the comment gone: the job lets go of it then,
      // not at the tick that posted it, whose read of the issue was from before the post (review of #452).
      ...Array.from({ length: 12 }, (): Action => ({ kind: "sync" })),
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("P7: a rewrite comment deleted before any read showed it (the read-back after the post was refused) is read gone once GitHub answers (review of #452)", async () => {
    await holdsOn("P7", { items: 4, level: 3, slots: 3, steps: 80, profile: "calm", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1002", v: 756936 },
      { kind: "network", how: "limit", after: 6 },
      { kind: "tick" },
      { kind: "on-github", item: "1002", act: "delete-comment", v: 474968 },
      { kind: "clock", ms: 120000 },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("P7: a rewrite with no questions rebuilt from GitHub after a lost store is released once its deleted comment is read (review of #452)", async () => {
    await holdsOn("P7", { items: 4, level: 3, slots: 3, steps: 80, profile: "calm", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1002", v: 101 },
      { kind: "tick" },
      { kind: "lose-store" },
      { kind: "switch", to: "resume" },
      { kind: "tick" },
      { kind: "on-github", item: "1002", act: "delete-comment", v: 19947 },
      // The poll that reads every open issue again (the twelfth) is the one that sees the comment gone.
      ...Array.from({ length: 12 }, (): Action => ({ kind: "sync" })),
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("P1: seed 8, shrunk: a question deleted on GitHub is read at the next poll, also after a board's answer read the comments first", async () => {
    await holdsOn("P1", { items: 5, level: 3, slots: 1, steps: 80, profile: "normal", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 321017 },
      { kind: "on-github", item: "1003", act: "assign", v: 323995 },
      { kind: "slots", to: 2 },
      { kind: "tick" },
      { kind: "end", item: "1004", v: 59174 },
      { kind: "tick" },
      { kind: "on-github", item: "1004", act: "delete-comment", v: 30966 },
      { kind: "answer", item: "1004", v: 614874 },
      { kind: "end", item: "1002", v: 535157 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 28060 },
    ]);
  });

  test("A3: seed 16, shrunk: an Item moved to Backlog on GitHub while it waits has its questions answered there", async () => {
    await holdsOn("A3", { items: 5, level: 2, slots: 1, steps: 80, profile: "calm", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 19686 },
      { kind: "on-github", item: "1001", act: "label", v: 819982 },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("P7: seed 48, shrunk: a rewrite comment deleted on GitHub after its questions were answered starts the Item again", async () => {
    await holdsOn("P7", { items: 6, level: 3, slots: 3, steps: 80, profile: "normal", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1002", v: 828113 },
      { kind: "tick" },
      { kind: "on-github", item: "1002", act: "reply", v: 635564 },
      { kind: "on-github", item: "1002", act: "delete-comment", v: 583539 },
      { kind: "answer", item: "1002", v: 276564 },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("P1: seed 49, shrunk: a poll that failed after it read the issues list does not lose what the list had", async () => {
    await holdsOn("P1", { items: 6, level: 2, slots: 3, steps: 80, profile: "calm", on: "github" }, [
      { kind: "close", item: "1001", state: "abandoned" },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 927752 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 412537 },
      { kind: "clock", ms: 10800000 },
      { kind: "on-github", item: "1001", act: "reopen", v: 872793 },
      { kind: "tick" },
      { kind: "network", how: "unsent", after: 3 },
      { kind: "sync" },
      { kind: "sync" },
    ]);
  });

  test("B7: seed 60, shrunk: a rewrite whose question comment was deleted on GitHub is not rebuilt as waiting", async () => {
    await holdsOn("B7", { items: 4, level: 2, slots: 2, steps: 80, profile: "normal", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1002", v: 187182 },
      { kind: "tick" },
      { kind: "on-github", item: "1002", act: "delete-comment", v: 965589 },
      { kind: "answer", item: "1002", v: 147225 },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("A1 and A2: seed 6, shrunk: a question whose post failed for a reason that can pass is posting, nobody's turn (#452)", async () => {
    for (const rule of ["A1", "A2"]) {
      await holdsOn(rule, { items: 4, level: 3, slots: 3, steps: 80, profile: "rough", on: "github" }, [
        { kind: "network", how: "lost", after: 6 },
        { kind: "tick" },
        { kind: "end", item: "1001", v: 831324 },
        { kind: "tick" },
      ]);
    }
  });

  test("J2: seed 26 long, shrunk: the To do label a person puts on an issue on GitHub is their move into To do", async () => {
    await holdsOn("J2", { items: 5, level: 4, slots: 3, steps: 80, profile: "normal", on: "github" }, [
      { kind: "new-item", v: 594383 },
      { kind: "sync" },
      { kind: "tick" },
      { kind: "on-github", item: "1006", act: "label", v: 348116 },
      { kind: "lane", item: "1003", to: "todo" },
    ]);
  });

  test("P7 and A1: shrunk (#472): an answer comment deleted on GitHub after the work went on from it opens no rewrite again", async () => {
    for (const rule of ["P7", "A1"]) {
      await holdsOn(rule, { items: 5, level: 4, slots: 2, steps: 80, profile: "normal", on: "github" }, [
        { kind: "tick" },
        { kind: "end", item: "1002", v: 756936 },
        { kind: "tick" },
        { kind: "answer", item: "1002", v: 164505 },
        { kind: "on-github", item: "1002", act: "delete-comment", v: 474968 },
        { kind: "tick" },
        { kind: "tick" },
        { kind: "tick" },
        { kind: "tick" },
      ]);
    }
  });
});
