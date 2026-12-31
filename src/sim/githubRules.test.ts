// Runs of the GitHub world (src/sim/github.ts) that the simulator shrank, replayed with the rules for it (githubRules.ts). Each was a
// failure on the code of its day: since its fix the rule holds on it.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { GITHUB_RULES } from "./githubRules.ts";
import type { MultiAction, MultiOptions } from "./multi.ts";
import { playMulti } from "./multi.ts";
import type { RunOptions } from "./play.ts";
import { play } from "./play.ts";
import type { Action } from "./world.ts";

type Shrunk = Omit<RunOptions, "items" | "level" | "slots"> & { items: number; level: number; slots: number };

/** A run the simulator shrank once, replayed: since its fix the rule holds on it. */
async function holdsOn(id: string, options: Shrunk, actions: Action[]): Promise<void> {
  const result = await play(1, options as RunOptions, actions, GITHUB_RULES.filter((each) => each.id === id));
  assert.deepEqual(result.failures.filter((f) => f.rule === id).map((f) => f.message), []);
}

/** As `holdsOn`, for a run of several machines on one GitHub (`multi.ts`): a rule of either list holds on it. The seed says the machines' clocks. */
async function holdsOnMachines(id: string, seed: number, options: MultiOptions, actions: MultiAction[]): Promise<void> {
  const result = await playMulti(seed, options, undefined, actions, id);
  assert.deepEqual(result.failures.map((f) => f.message), []);
}

describe("runs on GitHub that the simulator shrank", { concurrency: 1 }, () => {
  // The hold for a quick answer ended, and the session that asked was resumed to wrap up beside the person.
  for (const rule of ["A4", "B6"]) {
    test(`${rule}: seed 6115, shrunk: a question nobody answered in time does not resume its implementor on an Item a person took`, async () => {
      await holdsOn(rule, { items: 5, level: 3, slots: 2, steps: 150, profile: "normal", on: "github" }, [
        { kind: "tick" },
        { kind: "end", item: "1001", v: 980827 },
        { kind: "tick" },
        { kind: "clock", ms: 60000 },
        { kind: "tick" },
        { kind: "claim", item: "1001" },
        { kind: "end", item: "1001", v: 590011 },
        { kind: "tick" },
        { kind: "clock", ms: 10800000 },
        { kind: "tick" },
      ]);
    });
  }

  test("G2: seed 2, shrunk: a claim renewal while GitHub cannot be reached is a host error, not a thrown one", async () => {
    await holdsOn("G2", { items: 6, level: 4, slots: 2, steps: 80, profile: "normal", on: "github" }, [
      { kind: "tick" },
      { kind: "host-down", steps: 3 },
      { kind: "clock", ms: 10800000 },
      { kind: "tick" },
    ]);
  });

  // The board answered 400 as the label still showed, and the store did not have the answer when the hold for it ended.
  test("B1: seed 6014, shrunk: an answer that reached GitHub is known here though the label's removal does not show yet (#588)", async () => {
    await holdsOn("B1", { items: 6, level: 2, slots: 1, steps: 150, profile: "calm", on: "github", personReviews: true }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 441069 },
      { kind: "on-github", item: "1002", act: "assign", v: 72072 },
      { kind: "tick" },
      { kind: "answer", item: "1001", v: 750101 },
      { kind: "end", item: "1003", v: 439521 },
      { kind: "tick" },
      { kind: "answer", item: "1003", v: 128767 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 318153 },
      { kind: "tick" },
      { kind: "answer", item: "1001", v: 457173 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 52932 },
      { kind: "tick" },
      { kind: "end", item: "1003", v: 778311 },
      { kind: "tick" },
      { kind: "network", how: "behind", after: 5 },
      { kind: "answer", item: "1003", v: 784039 },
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

  test("P9: an `A1:` reply from a read-only member or from an app's account answers nothing (#482)", async () => {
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
      { kind: "clock", ms: 10_000 },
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
      { kind: "clock", ms: 10_000 },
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
      { kind: "clock", ms: 10_000 },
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
      { kind: "clock", ms: 10_000 },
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

  test("H5: seed 33 at level 4, shrunk (#486): no Item starts while the records' remote cannot be reached, as its claim goes there", async () => {
    await holdsOn("H5", { items: 6, level: 4, slots: 2, steps: 120, profile: "calm", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 877208 },
      { kind: "end", item: "1002", v: 517964 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 684635 },
      { kind: "records-down", steps: 1 },
      { kind: "inside-tick", inner: { kind: "answer", item: "1005", v: 10180 } },
    ]);
  });

  test("B9: seed 43 at level 4, shrunk (#486): a triage is given the text its claim read, so an edit on GitHub before it starts does not take it again", async () => {
    await holdsOn("B9", { items: 6, level: 4, slots: 3, steps: 120, profile: "rough", on: "github" }, [
      { kind: "on-github", item: "1006", act: "label", v: 676066 },
      { kind: "close", item: "1001", state: "abandoned" },
      { kind: "on-github", item: "1005", act: "assign", v: 512641 },
      { kind: "new-item", v: 191896 },
      { kind: "edit", item: "1003", v: 187558 },
      { kind: "on-github", item: "1007", act: "describe", v: 169609 },
      { kind: "on-github", item: "1003", act: "assign", v: 242473 },
      { kind: "tick" },
      { kind: "end", item: "1007", v: 1007 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
    ]);
  });

  test("B9: seed 9 at level 4, shrunk (#486): a blocker linked on GitHub while the triage ran, and done since, does not take the triage again", async () => {
    await holdsOn("B9", { items: 6, level: 4, slots: 3, steps: 120, profile: "calm", on: "github", reviewers: "parallel" }, [
      { kind: "lane", item: "1003", to: "backlog" },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 658729 },
      { kind: "end", item: "1001", v: 957069 },
      { kind: "tick" },
      { kind: "on-github", item: "1006", act: "link", v: 876561 },
      { kind: "sync" },
      { kind: "end", item: "1006", v: 163410 },
      { kind: "end", item: "1004", v: 521911 },
      { kind: "on-github", item: "1003", act: "close", v: 461632 },
      { kind: "tick" },
      { kind: "sync" },
      { kind: "tick" },
    ]);
  });

  test("P4: seed 11 at level 4, shrunk (#486): an Item a person holds is left alone, also with its questions answered", async () => {
    await holdsOn("P4", { items: 4, level: 4, slots: 2, steps: 120, profile: "calm", on: "github", personReviews: true }, [
      { kind: "tick" },
      { kind: "end", item: "1002", v: 8593 },
      { kind: "tick" },
      { kind: "move", item: "1003", v: 103362 },
      { kind: "answer", item: "1002", v: 884408 },
      { kind: "tick" },
      { kind: "clock", ms: 1860000 },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 417254 },
      { kind: "claim", item: "1002" },
      { kind: "tick" },
      { kind: "on-github", item: "1002", act: "reply", v: 296861 },
      { kind: "sync" },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("P1: seed 42 at level 4, shrunk (#486): a full poll also reads what changed on closed issues since the last poll", async () => {
    await holdsOn("P1", { items: 6, level: 4, slots: 1, steps: 120, profile: "rough", on: "github", reviewers: "serial" }, [
      { kind: "sync" },
      { kind: "close", item: "1006", state: "abandoned" },
      { kind: "tick" },
      { kind: "move", item: "1001", v: 645694 },
      { kind: "close", item: "1002", state: "done" },
      { kind: "sync" },
      { kind: "close", item: "1001", state: "abandoned" },
      { kind: "sync" },
      { kind: "close", item: "1005", state: "done" },
      { kind: "sync" },
      { kind: "lane", item: "1005", to: "backlog" },
      { kind: "sync" },
      { kind: "on-github", item: "1001", act: "label", v: 852963 },
      { kind: "sync" },
    ]);
  });

  test("H1: seed 2 at level 4, shrunk (#486): an Item blocked by one in a ring people made on GitHub waits with the ring, which is a person's to break", async () => {
    await holdsOn("H1", { items: 6, level: 4, slots: 2, steps: 120, profile: "normal", on: "github", personReviews: true, reviewers: "serial" }, [
      { kind: "restart" },
      { kind: "on-github", item: "1006", act: "link", v: 71148 },
      { kind: "on-github", item: "1004", act: "close", v: 445336 },
      { kind: "on-github", item: "1005", act: "link", v: 57147 },
      { kind: "on-github", item: "1002", act: "link", v: 588411 },
      { kind: "fair" },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 1032 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 1063 },
      { kind: "tick" },
      { kind: "answer", item: "1001", v: 3 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 1125 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 1156 },
      { kind: "tick" },
      { kind: "clock", ms: 1860000 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 1187 },
      { kind: "tick" },
      { kind: "answer", item: "1001", v: 7 },
      { kind: "tick" },
      { kind: "queue", item: "1001", merge: true },
      { kind: "end", item: "1003", v: 1282 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1003", v: 1313 },
      { kind: "tick" },
      { kind: "answer", item: "1003", v: 11 },
      { kind: "tick" },
      { kind: "end", item: "1003", v: 1406 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1003", v: 1437 },
      { kind: "tick" },
      { kind: "clock", ms: 1860000 },
      { kind: "tick" },
      { kind: "end", item: "1003", v: 1468 },
      { kind: "tick" },
    ]);
  });

  test("A3: seed 25 at level 4, shrunk (#486): a question posted whose read-back failed is in this machine's copy from the next poll", async () => {
    await holdsOn("A3", { items: 5, level: 4, slots: 2, steps: 120, profile: "rough", on: "github", personReviews: true }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 248173 },
      { kind: "end", item: "1002", v: 456864 },
      { kind: "tick" },
      { kind: "answer", item: "1001", v: 766815 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "end", item: "1003", v: 289022 },
      { kind: "inside-tick", inner: { kind: "close", item: "1002", state: "done" } },
      { kind: "tick" },
      { kind: "end", item: "1004", v: 747370 },
      { kind: "answer", item: "1003", v: 291300 },
      { kind: "tick" },
      { kind: "answer", item: "1004", v: 426069 },
      { kind: "tick" },
      { kind: "end", item: "1003", v: 107868 },
      { kind: "host-down", steps: 1 },
      { kind: "network", how: "busy", after: 4 },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("B7: seed 20 at level 4, shrunk (#486): a decision refused because a reply on GitHub answered first is the same ask, decided again", async () => {
    await holdsOn("B7", { items: 6, level: 4, slots: 3, steps: 120, profile: "normal", on: "github", personReviews: true }, [
      { kind: "on-github", item: "1002", act: "assign", v: 748004 },
      { kind: "on-github", item: "1002", act: "assign", v: 347639 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 839044 },
      { kind: "end", item: "1002", v: 101405 },
      { kind: "tick" },
      { kind: "fair" },
      { kind: "on-github", item: "1002", act: "reply", v: 0 },
      { kind: "answer", item: "1002", v: 1 },
      { kind: "answer", item: "1002", v: 23 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 1777 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 27 },
    ]);
  });

  test("B7: seed 20 at level 4, shrunk again (#486): a person's review of the change (#462) is a step of its own, on top of three asks", async () => {
    await holdsOn("B7", { items: 6, level: 4, slots: 3, steps: 120, profile: "normal", on: "github", personReviews: true }, [
      { kind: "on-github", item: "1002", act: "assign", v: 748004 },
      { kind: "on-github", item: "1002", act: "assign", v: 347639 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 839044 },
      { kind: "end", item: "1002", v: 101405 },
      { kind: "tick" },
      { kind: "fair" },
      { kind: "on-github", item: "1002", act: "reply", v: 0 },
      { kind: "lane", item: "1003", to: "todo" },
      { kind: "answer", item: "1002", v: 1 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 1622 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 23 },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 1746 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 1777 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 27 },
    ]);
  });

  test("P1: seed 44 at level 4 with a person's review, shrunk (#486): the same answers read in another order, from the records after a deleted comment, are the same", async () => {
    await holdsOn("P1", { items: 4, level: 4, slots: 3, steps: 120, profile: "calm", on: "github", personReviews: true, reviewers: "serial" }, [
      { kind: "tick" },
      { kind: "sync" },
      { kind: "end", item: "1002", v: 758826 },
      { kind: "tick" },
      { kind: "on-github", item: "1002", act: "describe", v: 836345 },
      { kind: "answer", item: "1002", v: 515061 },
      { kind: "sync" },
      { kind: "end", item: "1003", v: 255594 },
      { kind: "sync" },
      { kind: "end", item: "1001", v: 850011 },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 646020 },
      { kind: "edit", item: "1003", v: 798782 },
      { kind: "end", item: "1004", v: 338570 },
      { kind: "sync" },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 530990 },
      { kind: "tick" },
      { kind: "sync" },
      { kind: "end", item: "1002", v: 732324 },
      { kind: "tick" },
      { kind: "edit", item: "1002", v: 122952 },
      { kind: "on-github", item: "1002", act: "delete-comment", v: 298694 },
      { kind: "answer", item: "1002", v: 291852 },
      { kind: "sync" },
      { kind: "sync" },
      { kind: "sync" },
      { kind: "on-github", item: "1002", act: "delete-comment", v: 724133 },
      { kind: "on-github", item: "1002", act: "close", v: 578709 },
      { kind: "sync" },
      { kind: "answer", item: "1004", v: 519712 },
      { kind: "sync" },
      { kind: "fair" },
      { kind: "lane", item: "1001", to: "todo" },
      { kind: "answer", item: "1003", v: 0 },
      { kind: "answer", item: "1004", v: 0 },
      { kind: "sync" },
    ]);
  });

  test("A7: seed 25 at level 4, shrunk (#486): an answered Item goes on with a claim, which waits while the records' remote cannot be reached", async () => {
    await holdsOn("A7", { items: 5, level: 4, slots: 2, steps: 120, profile: "rough", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1002", v: 456864 },
      { kind: "tick" },
      { kind: "edit", item: "1002", v: 663365 },
      { kind: "answer", item: "1002", v: 171257 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 138446 },
      { kind: "end", item: "1003", v: 289022 },
      { kind: "inside-tick", inner: { kind: "close", item: "1002", state: "done" } },
      { kind: "tick" },
      { kind: "end", item: "1004", v: 747370 },
      { kind: "answer", item: "1003", v: 291300 },
      { kind: "tick" },
      { kind: "answer", item: "1004", v: 426069 },
      { kind: "tick" },
      { kind: "end", item: "1003", v: 107868 },
      { kind: "network", how: "lost-502", after: 8 },
      { kind: "tick" },
      { kind: "answer", item: "1003", v: 687188 },
      { kind: "records-down", steps: 3 },
      { kind: "close", item: "1005", state: "abandoned" },
      { kind: "inside-tick", inner: { kind: "close", item: "1004", state: "abandoned" } },
    ]);
  });

  test("A4: seed 25 at level 4, shrunk (#486): a change that left the merge queue for a hold goes back to review in the tick that applies the queue's decisions, and may start there", async () => {
    await holdsOn("A4", { items: 5, level: 4, slots: 2, steps: 120, profile: "rough", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 248173 },
      { kind: "end", item: "1002", v: 456864 },
      { kind: "network", how: "behind", after: 9 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 171257 },
      { kind: "answer", item: "1001", v: 766815 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 639462 },
      { kind: "tick" },
      { kind: "answer", item: "1001", v: 227346 },
      { kind: "end", item: "1003", v: 289022 },
      { kind: "inside-tick", inner: { kind: "close", item: "1002", state: "done" } },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 732679 },
      { kind: "end", item: "1004", v: 747370 },
      { kind: "answer", item: "1003", v: 291300 },
      { kind: "tick" },
      { kind: "answer", item: "1004", v: 426069 },
      { kind: "tick" },
      { kind: "on-github", item: "1001", act: "assign", v: 112778 },
      { kind: "end", item: "1001", v: 118233 },
      { kind: "tick" },
      { kind: "sync" },
      { kind: "end", item: "1004", v: 519316 },
      { kind: "tick" },
      { kind: "close", item: "1003", state: "done" },
      { kind: "fair" },
      { kind: "release", item: "1001" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1004", v: 1035 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1004", v: 1128 },
      { kind: "sync" },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1004", v: 1159 },
      { kind: "tick" },
      { kind: "answer", item: "1004", v: 6 },
      { kind: "queue", item: "1004", merge: true },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
    ]);
  });

  test("H1: seed 25 at level 4, shrunk (#486): the fair person reads a size a person set from the issue's record, and sets a smaller one", async () => {
    await holdsOn("H1", { items: 5, level: 4, slots: 2, steps: 120, profile: "rough", on: "github" }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 248173 },
      { kind: "end", item: "1002", v: 456864 },
      { kind: "network", how: "behind", after: 9 },
      { kind: "tick" },
      { kind: "edit", item: "1002", v: 663365 },
      { kind: "answer", item: "1002", v: 171257 },
      { kind: "answer", item: "1001", v: 766815 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 639462 },
      { kind: "tick" },
      { kind: "answer", item: "1001", v: 227346 },
      { kind: "answer", item: "1002", v: 138446 },
      { kind: "end", item: "1003", v: 289022 },
      { kind: "inside-tick", inner: { kind: "close", item: "1002", state: "done" } },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 732679 },
      { kind: "end", item: "1004", v: 747370 },
      { kind: "answer", item: "1003", v: 291300 },
      { kind: "tick" },
      { kind: "answer", item: "1004", v: 426069 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 118233 },
      { kind: "on-github", item: "1004", act: "describe", v: 98582 },
      { kind: "on-github", item: "1002", act: "reopen", v: 720082 },
      { kind: "tick" },
      { kind: "end", item: "1004", v: 519316 },
      { kind: "close", item: "1005", state: "abandoned" },
      { kind: "close", item: "1003", state: "done" },
      { kind: "fair" },
      { kind: "lane", item: "1002", to: "todo" },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1004", v: 1035 },
      { kind: "tick" },
      { kind: "answer", item: "1004", v: 3 },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 1126 },
      { kind: "end", item: "1004", v: 1128 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 5 },
      { kind: "end", item: "1004", v: 1159 },
      { kind: "tick" },
      { kind: "queue", item: "1004", merge: true },
      { kind: "queue", item: "1001", merge: true },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 1498 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 18 },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 1591 },
      { kind: "tick" },
      { kind: "clock", ms: 1000 },
      { kind: "tick" },
      { kind: "end", item: "1002", v: 1622 },
      { kind: "tick" },
      { kind: "queue", item: "1002", merge: true },
      { kind: "tick" },
    ]);
  });
  test("C2: seed 25 at level 4, shrunk (#486): a person merged a reviewed change escalated at its person's review; GitHub closes the issue, read at the next poll", async () => {
    // The label of the person's review was refused (push access), so the review step escalated; a person merged its branch by hand.
    await holdsOn("C2", { items: 5, level: 4, slots: 2, steps: 120, profile: "rough", on: "github", personReviews: true }, [
      { kind: "tick" },
      { kind: "end", item: "1001", v: 248173 },
      { kind: "end", item: "1002", v: 456864 },
      { kind: "network", how: "behind", after: 9 },
      { kind: "tick" },
      { kind: "answer", item: "1002", v: 171257 },
      { kind: "answer", item: "1001", v: 766815 },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 639462 },
      { kind: "tick" },
      { kind: "answer", item: "1001", v: 227346 },
      { kind: "end", item: "1003", v: 289022 },
      { kind: "inside-tick", inner: { kind: "close", item: "1002", state: "done" } },
      { kind: "tick" },
      { kind: "end", item: "1001", v: 732679 },
      { kind: "end", item: "1004", v: 747370 },
      { kind: "tick" },
      { kind: "answer", item: "1004", v: 426069 },
      { kind: "tick" },
      { kind: "network", how: "behind", after: 2 },
      { kind: "end", item: "1001", v: 118233 },
      { kind: "tick" },
      { kind: "person-merge", item: "1001" },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "sync" },
      { kind: "tick" },
      { kind: "tick" },
      { kind: "tick" },
    ]);
  });

  test("A1: two machines: a blocked Item another machine has claimed is In progress on this board (#543)", async () => {
    await holdsOnMachines("A1", 1, { machines: 2, items: 2, level: 4, slots: 1, steps: 80, profile: "calm", on: "github" }, [
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "end", item: "1001", v: 3 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "clock", ms: 1000 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1001", act: "link", v: 1 } },
      { m: 1, kind: "fetch" },
    ]);
  });

  test("P1: seed 1, two machines, shrunk: a fetch ends when the poll that carrying out a pick asked for has ended", async () => {
    await holdsOnMachines("P1", 1, { machines: 2, items: 5, level: 4, slots: 2, steps: 150, profile: "calm", on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "pick", item: "1001", v: 886587 },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "end", item: "1004", v: 919817 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "pick", item: "1005", v: 214029 },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "pick", item: "1005", v: 964951 },
      { m: 0, kind: "act", a: { kind: "answer", item: "1004", v: 15681 } },
      { m: 1, kind: "act", a: { kind: "network", how: "busy", after: 0 } },
    ]);
  });

  test("P3: seed 52018, two machines, shrunk (#543): a rewrite posted again after its description was edited is the same comment", async () => {
    await holdsOnMachines("P3", 52018, { machines: 2, items: 5, level: 4, slots: 2, steps: 150, profile: "calm", on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "end", item: "1004", v: 99962 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "edit", item: "1004", v: 151292 } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1002", act: "close", v: 502596 } },
      { m: 0, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("B7: a rewrite that a person's change made the description already is not posted: seed 61072, two machines, shrunk", async () => {
    await holdsOnMachines("B7", 61072, { machines: 2, items: 4, level: 4, slots: 2, steps: 150, profile: "calm", personReviews: true, on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "edit", item: "1002", v: 109465 } },
      { m: 1, kind: "act", a: { kind: "end", item: "1002", v: 302155 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "sync" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("M13: seed 53, two machines, shrunk (#543): Accept does not write a rewrite over a description a person changed before the rewrite was posted", async () => {
    await holdsOnMachines("M13", 53, { machines: 2, items: 4, level: 4, slots: 2, steps: 80, profile: "normal", on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "end", item: "1001", v: 787357 } },
      { m: 1, kind: "offline", steps: 11 },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1001", act: "describe", v: 375217 } },
      { m: 0, kind: "act", a: { kind: "end", item: "1003", v: 621287 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "inside-tick", inner: { kind: "answer", item: "1003", v: 874390 } } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "answer", item: "1001", v: 0 } },
    ]);
  });

  test("J2: seed 39, two machines, shrunk (#543): a machine's claim for a triage a person picked leaves the Item in Backlog", async () => {
    await holdsOnMachines("J2", 39, { machines: 2, items: 4, level: 4, slots: 2, steps: 120, profile: "rough", personReviews: true, on: "github" }, [
      { m: 0, kind: "offline", steps: 12 },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "end", item: "1003", v: 226760 } },
      { m: 1, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1003", act: "label", v: 179254 } },
      { m: 1, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "restart" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "move", item: "1003", v: 253127 } },
      { m: 1, kind: "act", a: { kind: "on-github", item: "1002", act: "reopen", v: 914865 } },
      { m: 1, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("P1: seed 61035, two machines, shrunk (#543): an Item in Backlog is read there while a claim of this machine stands", async () => {
    await holdsOnMachines("P1", 61035, { machines: 2, items: 5, level: 4, slots: 1, steps: 150, profile: "normal", personReviews: true, on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "pick", item: "1001", v: 885504 },
      { m: 0, kind: "act", a: { kind: "claim", item: "1001" } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1001", act: "reopen", v: 79462 } },
      { m: 0, kind: "act", a: { kind: "close", item: "1002", state: "abandoned" } },
      { m: 0, kind: "act", a: { kind: "clock", ms: 10800000 } },
    ]);
  });

  test("G1: seed 39, two machines, shrunk (#543): an Item taken out of To do on GitHub while its session ran is dropped after a restart, as without one", async () => {
    await holdsOnMachines("G1", 39, { machines: 2, items: 4, level: 4, slots: 2, steps: 120, profile: "rough", personReviews: true, on: "github" }, [
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "on-github", item: "1002", act: "assign", v: 851781 } },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1003", act: "label", v: 179254 } },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "restart" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("M9: seed 15, two machines, shrunk (#543): a machine's claim goes back behind the person who was assigned while its triage ran", async () => {
    await holdsOnMachines("M9", 15, { machines: 2, items: 5, level: 4, slots: 1, steps: 120, profile: "calm", personReviews: true, on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "on-github", item: "1001", act: "assign", v: 70921 } },
      { m: 1, kind: "act", a: { kind: "end", item: "1001", v: 550160 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("A1: seed 61037, two machines, shrunk (#543): once a person took the Item the claim of the machine behind them goes back, and the blocked Item is Blocked", async () => {
    await holdsOnMachines("A1", 61037, { machines: 2, items: 4, level: 4, slots: 1, steps: 150, profile: "normal", on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "pick", item: "1001", v: 462934 },
      { m: 1, kind: "act", a: { kind: "edit", item: "1002", v: 225191 } },
      { m: 1, kind: "act", a: { kind: "claim", item: "1001" } },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "on-github", item: "1001", act: "assign", v: 447354 } },
    ]);
  });

  test("A1: seed 61070, two machines, shrunk (#543): a rewrite whose answer started a new triage does not wait again when a person deletes its question comment", async () => {
    await holdsOnMachines("A1", 61070, { machines: 2, items: 3, level: 4, slots: 2, steps: 150, profile: "normal", on: "github" }, [
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "end", item: "1002", v: 13438 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "answer", item: "1002", v: 24006 } },
      { m: 1, kind: "act", a: { kind: "on-github", item: "1002", act: "delete-comment", v: 517681 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "end", item: "1002", v: 1033 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("A7: seed 2, two machines, shrunk (#543): a machine goes on from a question comment a person deleted when the other one ended the rewrite and went no further", async () => {
    await holdsOnMachines("A7", 2, { machines: 2, items: 4, level: 4, slots: 1, steps: 80, profile: "normal", personReviews: true, reviewers: "parallel", on: "github" }, [
      { m: 1, kind: "act", a: { kind: "on-github", item: "1002", act: "link", v: 341848 } },
      { m: 0, kind: "act", a: { kind: "close", item: "1001", state: "done" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "end", item: "1002", v: 244461 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1004", act: "delete-comment", v: 377491 } },
      { m: 1, kind: "act", a: { kind: "sync" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "sync" } },
      { m: 0, kind: "act", a: { kind: "clock", ms: 1860000 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("A7: seed 61060, two machines, shrunk (#543): the same machine, whose end of the rewrite reached GitHub though the request failed", async () => {
    await holdsOnMachines("A7", 61060, { machines: 2, items: 5, level: 4, slots: 1, steps: 150, profile: "rough", on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "end", item: "1001", v: 658165 } },
      { m: 0, kind: "act", a: { kind: "close", item: "1004", state: "abandoned" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "move", item: "1002", v: 557727 } },
      { m: 1, kind: "act", a: { kind: "clock", ms: 10800000 } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1001", act: "delete-comment", v: 714839 } },
      { m: 0, kind: "act", a: { kind: "network", how: "lost-502", after: 4 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "clock", ms: 10800000 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("P1: a poll that fails after it read a new issue reads the issue again at the next poll: seed 52034, two machines, shrunk", async () => {
    await holdsOnMachines("P1", 52034, { machines: 2, items: 5, level: 4, slots: 2, steps: 150, profile: "rough", reviewers: "parallel", on: "github" }, [
      { m: 0, kind: "act", a: { kind: "new-item", v: 966213 } },
      { m: 0, kind: "act", a: { kind: "network", how: "busy", after: 1 } },
    ]);
  });

  test("P7: one read that is some seconds old and lacks the rewrite comment is no deletion: seed 61045, two machines, shrunk", async () => {
    await holdsOnMachines("P7", 61045, { machines: 2, items: 5, level: 4, slots: 1, steps: 150, profile: "normal", reviewers: "parallel", on: "github" }, [
      { m: 1, kind: "act", a: { kind: "on-github", item: "1004", act: "link", v: 295040 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "network", how: "lost", after: 6 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "end", item: "1002", v: 692447 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "slots", to: 2 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "end", item: "1005", v: 741774 } },
      { m: 0, kind: "offline", steps: 3 },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "clock", ms: 10800000 } },
      { m: 0, kind: "act", a: { kind: "move", item: "1002", v: 844171 } },
      { m: 0, kind: "act", a: { kind: "network", how: "unsent", after: 8 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "network", how: "behind", after: 8 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("A1: a release that was written and could not be read back shows in the store at once: seed 61017, two machines, shrunk", async () => {
    await holdsOnMachines("A1", 61017, { machines: 2, items: 4, level: 4, slots: 2, steps: 150, profile: "rough", on: "github" }, [
      { m: 0, kind: "act", a: { kind: "on-github", item: "1001", act: "link", v: 133519 } },
      { m: 1, kind: "act", a: { kind: "network", how: "busy", after: 5 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("P3: a rewrite Scope Soup ended on GitHub, whose reply was lost, is not posted again when an Item one of its questions names closes: seed 61086, two machines, shrunk", async () => {
    await holdsOnMachines("P3", 61086, { machines: 2, items: 4, level: 4, slots: 1, steps: 150, profile: "normal", on: "github" }, [
      { m: 1, kind: "act", a: { kind: "on-github", item: "1001", act: "label", v: 167481 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "end", item: "1003", v: 999603 } },
      { m: 0, kind: "act", a: { kind: "inside-tick", inner: { kind: "answer", item: "1004", v: 636648 } } },
      { m: 1, kind: "act", a: { kind: "on-github", item: "1003", act: "delete-comment", v: 731388 } },
      { m: 0, kind: "act", a: { kind: "network", how: "lost", after: 10 } },
      { m: 0, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "on-github", item: "1001", act: "close", v: 884442 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "sync" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("B7: a rewrite with no question whose comment was deleted on GitHub is asked no more once a poll has read the issue: seed 47, two machines, shrunk, with 20 seconds before the next tick", async () => {
    await holdsOnMachines("B7", 47, { machines: 2, items: 4, level: 3, slots: 1, steps: 80, profile: "calm", personReviews: true, on: "github" }, [
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "pick", item: "1001", v: 790641 },
      { m: 0, kind: "pick", item: "1002", v: 84978 },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "close", item: "1003", state: "done" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "end", item: "1004", v: 641699 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "on-github", item: "1004", act: "delete-comment", v: 697677 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "move", item: "1004", v: 230182 } },
      { m: 1, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "answer", item: "1004", v: 644995 } },
      { m: 0, kind: "act", a: { kind: "fair" } },
      { m: 0, kind: "act", a: { kind: "answer", item: "1004", v: 0 } },
      { m: 0, kind: "act", a: { kind: "clock", ms: 20000 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "answer", item: "1004", v: 0 } },
      { m: 1, kind: "act", a: { kind: "sync" } },
      { m: 0, kind: "act", a: { kind: "answer", item: "1004", v: 1 } },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "sync" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "answer", item: "1004", v: 2 } },
      { m: 1, kind: "act", a: { kind: "end", item: "1004", v: 1066 } },
      { m: 1, kind: "act", a: { kind: "clock", ms: 1860000 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1004", act: "reply", v: 3 } },
    ]);
  });

  test("B7: a rewrite that proposes nothing waits for nobody while the questions it came with are not posted", async () => {
    await holdsOnMachines("B7", 61060, { machines: 2, items: 5, level: 4, slots: 1, steps: 150, profile: "rough", on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "end", item: "1001", v: 658165 } },
      { m: 0, kind: "act", a: { kind: "close", item: "1004", state: "abandoned" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "network", how: "lost-502", after: 6 } },
      { m: 1, kind: "act", a: { kind: "end", item: "1003", v: 241276 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "clock", ms: 10800000 } },
      { m: 0, kind: "act", a: { kind: "move", item: "1002", v: 211364 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("M11: seed 7005, shrunk: a person's move to To do is read on the other machine, whose first look at the Item is after it", async () => {
    await holdsOnMachines("M11", 7005, { machines: 2, items: 3, level: 4, slots: 1, steps: 150, profile: "rough", personReviews: true, on: "github" }, [
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "end", item: "1001", v: 370132 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "move", item: "1001", v: 210483 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "network", how: "limit", after: 9 } },
      { m: 0, kind: "act", a: { kind: "end", item: "1002", v: 3776 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "close", item: "1003", state: "abandoned" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "fetch" },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("M11: seed 7130, shrunk: the same for an Item the other machine had read before", async () => {
    await holdsOnMachines("M11", 7130, { machines: 2, items: 5, level: 4, slots: 1, steps: 150, profile: "normal", on: "github" }, [
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "pick", item: "1001", v: 90571 },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "pick", item: "1003", v: 839468 },
      { m: 0, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "reopen", item: "1003" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "end", item: "1004", v: 979016 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "move", item: "1004", v: 342492 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1002", act: "close", v: 959610 } },
      { m: 0, kind: "act", a: { kind: "lane", item: "1001", to: "todo" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });

  test("H6: seed 4020 at level 4, shrunk (#629): a question deleted while its implementor holds for a quick answer: the work only here is pushed before the job goes", async () => {
    await holdsOnMachines("H6", 4020, { machines: 2, items: 3, level: 4, slots: 2, steps: 150, profile: "normal", on: "github" }, [
      { m: 0, kind: "act", a: { kind: "on-github", item: "1001", act: "reopen", v: 910595 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "end", item: "1001", v: 843474 } },
      { m: 1, kind: "act", a: { kind: "end", item: "1002", v: 750989 } },
      { m: 1, kind: "act", a: { kind: "on-github", item: "1001", act: "comment", v: 450353 } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "fetch" },
      { m: 1, kind: "act", a: { kind: "answer", item: "1002", v: 589721 } },
      { m: 0, kind: "act", a: { kind: "person-refs", v: 496861 } },
      { m: 0, kind: "act", a: { kind: "end", item: "1003", v: 278007 } },
      { m: 0, kind: "act", a: { kind: "sync" } },
      { m: 0, kind: "act", a: { kind: "answer", item: "1001", v: 388719 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "clock", ms: 1000 } },
      { m: 0, kind: "act", a: { kind: "end", item: "1001", v: 55905 } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
      { m: 1, kind: "pick", item: "1003", v: 514727 },
      { m: 1, kind: "act", a: { kind: "clock", ms: 1000 } },
      { m: 0, kind: "act", a: { kind: "on-github", item: "1001", act: "delete-comment", v: 511989 } },
      { m: 0, kind: "act", a: { kind: "sync" } },
      { m: 0, kind: "act", a: { kind: "tick" } },
    ]);
  });
});
