// Runs of the GitHub world (src/sim/github.ts) that the simulator shrank, replayed with the rules for it (githubRules.ts). Each was a
// failure on the code of its day: since its fix the rule holds on it.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CardView } from "../core/views.ts";
import type { LogRecord, OpenQuestion, ScopeSoupEvent, WorkItem } from "../model/types.ts";
import type { Job, JobAt } from "../orchestrator/jobs.ts";
import { atStep } from "../orchestrator/jobs.ts";
import { WRAP_UP } from "../orchestrator/tick.ts";
import { GithubSite, SimGithub } from "./github.ts";
import { answerDeleted, GITHUB_RULES } from "./githubRules.ts";
import type { MultiAction, MultiOptions } from "./multi.ts";
import { playMulti } from "./multi.ts";
import type { GithubObs, ItemObs, Observation, StartObs } from "./observe.ts";
import type { RunOptions } from "./play.ts";
import { play } from "./play.ts";
import type { W } from "./waits.ts";
import type { Action, Ledger } from "./world.ts";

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

// Built by hand: what a corrected rule reads as right, and beside it the real violation it still fails on.

const AT = "2026-11-18T10:00:00.000Z";
const at = (seconds: number): string => new Date(Date.parse(AT) + seconds * 1000).toISOString();
const ref = (id: string) => ({ host: "github", kind: "work" as const, id });
const key = (id: string): string => `github:work:${id}`;
const tick: Action = { kind: "tick" };
const poll: Action = { kind: "sync" };
const work = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: ref(id), title: `Item ${id}`, state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT, ...over });
const jobAt = (id: string, where: JobAt = atStep("triage"), over: Partial<Job> = {}): Job => ({ item: ref(id), workspace: "w", branch: `scopesoup/${id}`, failures: 0, fixRounds: 0, startedAt: AT, at: where, ...over });
const cardOf = (id: string, over: Partial<CardView> = {}): CardView => ({ ref: ref(id), label: id, title: `Item ${id}`, key: key(id), lane: "todo", actor: "agent", reason: "", tone: "neutral", unblocks: 0, needsDecision: false, ...over }) as CardView;
/** An Item as the store has it (`mine`), and as GitHub has it (`there`; the same, when not given). */
const seen = (id: string, w: W, mine: Partial<WorkItem> = {}, over: Partial<ItemObs> = {}, there: Partial<WorkItem> = mine): ItemObs => ({ key: key(id), id, item: work(id, mine), host: work(id, there), w, paths: [], used: [], live: [], ...over });
const ledger = (over: Partial<Ledger> = {}): Ledger => ({ requests: [], closesAsked: new Map(), duplicatesClosed: new Map(), texts: new Map(), ended: [], answers: [], asksInFair: new Map(), skipped: 0, seen: new Map(), ...over });
const github = (over: Partial<GithubObs> = {}): GithubObs => ({
  posted: [], asked: new Map(), labels: new Map(), soupClosed: new Map(), bodies: new Map(), touched: [], login: "scopesoup", skews: new Map(), polled: false, full: false, rightsUnread: false, linksUnread: false, limited: false, recordsDown: false,
  recordsOffline: false, troubles: 0, closed: new Set(), mine: () => [], ...over,
});
const watch = (action: Action, items: ItemObs[], over: Partial<Observation> = {}, there: Partial<GithubObs> = {}): Observation => ({
  host: "github", machine: "laptop-a", seed: 1, step: 1, action, at: AT, level: 4, slots: 2, switches: { triage: "started", implement: "started", review: "started", mergeQueue: "started" }, usageReserve: false, overPace: false, kickBlocked: false,
  waiting: 0, caps: { triage: 2, work: 5 }, retriageShare: 0.05, fair: false, items, sessions: [], started: [], liveCount: 0, events: [], lastSeq: 0, answers: [], tick: null, tickError: null, git: {} as Observation["git"], ledger: ledger(), requests: [],
  remote: { refusedRewrites: 0, down: false, items: 0, retries: 0 }, queued: [], draining: false, fairTicks: 0, github: github(there), ...over,
});
/** Runs the rule over the observations in order with one memo, and returns the first thing it says is wrong. */
function fires(id: string, ...steps: Observation[]): string | null {
  const rule = GITHUB_RULES.find((each) => each.id === id)!;
  const memo = {};
  let prev: Observation | undefined;
  for (const o of steps) {
    const found = rule.check(o, prev, memo);
    if (found) return found;
    prev = o;
  }
  return null;
}
const event = (kind: string, id: string, data: Record<string, unknown> = {}): ScopeSoupEvent => ({ seq: 1, at: AT, kind, subject: key(id), actor: "orchestrator", data });
const question = (id: string, text = "Which one?"): OpenQuestion => ({ id, at: AT, question: text, by: { who: "scopesoup", agent: true, machine: "laptop-a" } }) as OpenQuestion;
const parkedAt = (over: Record<string, unknown> = {}): JobAt => ({ kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Which one?", at: AT }, ...over }) as JobAt;
const questionsAt = (...questions: string[]): JobAt => ({ kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Which one?", at: AT, questions } }) as JobAt;
const holds: W = { kind: "person", why: "holds" };
const notStarted: W = { kind: "not-started" };
const asksOne: W = { kind: "person", why: "answer", n: 1 };
const session: W = { kind: "session", role: "triage" };
/** Another machine's Scope Soup's claim. */
const theirs = (until: string): WorkItem["holder"] => ({ actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until });

describe("a corrected rule on GitHub still fails on the real violation beside it (#543)", { concurrency: 1 }, () => {
  test("K3 and K4: a link the records keep is on the machine that wrote it while their remote cannot be reached", () => {
    const line: LogRecord = { at: AT, by: { who: "scopesoup", agent: true, machine: "laptop-a" }, kind: "links", fields: { add: { related: ["1002"] }, remove: {} } };
    const mine = (item: { id: string }): LogRecord[] => (item.id === "1001" ? [line] : []);
    const edited = { step: 1, path: "/api/item/link", item: "1001", body: { ref: key("1001"), add: { type: "related", item: key("1002") } }, status: 200, response: {} };
    // GitHub cannot be read either: `host` is null.
    const added = (there: Partial<GithubObs>, host: null | WorkItem = null): Observation => watch({ kind: "sync" }, [seen("1001", notStarted, {}, { host }), seen("1002", notStarted, {}, { host })], { requests: [edited] }, there);
    assert.equal(fires("K3", added({ recordsOffline: true, mine })), null);
    assert.match(fires("K3", added({ recordsOffline: true })) ?? "", /was answered as added, but the host does not have it/, "written nowhere");
    assert.match(fires("K3", added({ mine }, work("1001"))) ?? "", /was answered as added, but the host does not have it/, "the remote can be reached, and does not have it");

    const rewrite = { original: "Old.", text: "New.", round: 1, questions: [{ question: "Triage proposes a link: 1001 is related to 1002.", options: [{ label: "Accept" }, { label: "Reject" }], link: { type: "related", item: ref("1002") } }] };
    const before = watch(poll, [seen("1001", asksOne, {}, { job: jobAt("1001", parkedAt({ ask: { is: "rewrite", rewrite } })) }), seen("1002", notStarted)]);
    const accepted = (there: Partial<GithubObs>): Observation => watch(poll, [seen("1001", notStarted, {}, { job: jobAt("1001") }), seen("1002", notStarted)], {
      requests: [{ step: 2, path: "/api/rewrite", item: "1001", body: { ref: key("1001"), action: "accept", answers: ["Accept"] }, status: 200, response: {} }],
    }, there);
    assert.equal(fires("K4", before, accepted({ recordsOffline: true, mine })), null);
    assert.match(fires("K4", before, accepted({ recordsOffline: true })) ?? "", /accepted link "1001 related 1002" is not on the host/, "written nowhere");
    assert.match(fires("K4", before, accepted({ mine })) ?? "", /accepted link "1001 related 1002" is not on the host/, "the remote can be reached, and does not have it");
  });

  test("P7: a rewrite decided on GitHub and not read here, one posted half before a person took the Item, and one deleted under a person's hold", () => {
    const waits = { needsDecision: true, hostRecord: { rewrite: { id: "50000" } } } as Partial<WorkItem>;
    const decided = { needsDecision: false, hostRecord: {} } as Partial<WorkItem>;
    const four = (item: ItemObs, there: Partial<GithubObs> = {}): Observation[] => [poll, tick, tick, tick].map((action) => watch(action, [item], {}, there));
    const orphan = /rewrite comment 50000 waits on GitHub, and no job here is parked on it, after 3 ticks/;
    assert.equal(fires("P7", ...four(seen("1001", notStarted, waits, {}, decided))), null, "P1 says when it must be read");
    assert.match(fires("P7", ...four(seen("1001", notStarted, waits))) ?? "", orphan);
    // With a job here parked on it or not.
    for (const job of [undefined, jobAt("1001", parkedAt({ ask: { is: "rewrite", rewrite: { original: "a", text: "b", questions: [], round: 1 }, posted: { id: "50000", at: AT } } }))]) {
      const keeps = (full: boolean): Observation => watch(poll, [seen("1001", notStarted, waits, job ? { job } : {}, decided)], {}, { polled: true, full });
      assert.equal(fires("P1", keeps(false)), null);
      assert.match(fires("P1", keeps(true)) ?? "", /1001's waiting rewrite is 50000 in the store after a poll that read everything, and nothing on GitHub/, "a poll read every issue, and the store keeps it");
    }

    const posting = (w: W, machine: string): Observation[] => four(
      seen("1001", w, waits, { job: jobAt("1001", { kind: "parked", step: "triage", parked: { as: "escalated", reason: "github could not be written", at: AT, retry: "post" } } as JobAt) }),
      { posted: [{ issue: 1001, step: 1, machine, comment: { id: 50000, body: "", user: { login: "scopesoup" } } as GithubObs["posted"][number]["comment"] }] },
    );
    assert.equal(fires("P7", ...posting(holds, "laptop-a")), null);
    assert.match(fires("P7", ...posting({ kind: "posting" }, "laptop-a")) ?? "", orphan, "nobody holds it: a tick posts the rest");
    assert.match(fires("P7", ...posting(holds, "laptop-b")) ?? "", orphan, "the job here posts another comment");
    assert.match(fires("P7", ...four(seen("1001", holds, waits))) ?? "", orphan, "held, with no job that posts it");

    // A tick each 15 seconds: a read can be behind for the first ten.
    const deleted = (...ws: W[]): Observation[] => ws.map((w, n) => ({ ...watch(n === 0 ? poll : tick, [seen("1001", w, {}, { job: jobAt("1001", parkedAt({ ask: { is: "rewrite", rewrite: { original: "a", text: "b", questions: [], round: 1 }, posted: { id: "50000", at: AT } } })) })]), at: new Date(Date.parse(AT) + n * 15_000).toISOString() }));
    assert.equal(fires("P7", ...deleted(holds, holds, holds, holds, holds)), null);
    assert.match(fires("P7", ...deleted(holds, holds, holds, asksOne, asksOne, asksOne)) ?? "", /parked on the rewrite comment 50000, which is gone from GitHub, after 3 ticks/, "let go since");
  });

  test("A3: a question open again on an issue with no job here, until the next tick", () => {
    const asked = { openQuestions: [question("50000")] };
    const open = (action: Action, over: Partial<ItemObs> = {}): Observation => watch(action, [seen("1001", notStarted, asked, over)]);
    const closed = watch(tick, [seen("1001", { kind: "nothing" }, { ...asked, state: "done" })]);
    const answered = watch(tick, [seen("1001", notStarted, { answers: [{ to: "50000", answer: "yes", at: AT, by: "ada-gh" }] as unknown as WorkItem["answers"] })]);
    const unasked = /1001 has 1 open question line\(s\) on the host, but W is not-started/;
    assert.equal(fires("A3", closed, open(poll), open(poll)), null, "reopened");
    assert.equal(fires("A3", answered, open(tick)), null, "its answer was deleted, read by the tick itself");
    assert.match(fires("A3", closed, open(poll), open(tick)) ?? "", unasked, "a tick started with it read, and rebuilt no job");
    assert.match(fires("A3", answered, open(tick), open(tick)) ?? "", unasked);
    const parked = watch(poll, [seen("1001", asksOne, asked, { job: jobAt("1001", questionsAt("50000")) })]);
    assert.match(fires("A3", parked, open(poll)) ?? "", unasked, "open all along: its job was dropped");
  });

  test("J5: a child GitHub did not move, and one whose lane was changed on GitHub and not read before the move", () => {
    const move = (children: object): Observation["requests"][number] => ({ step: 2, path: "/api/item/edit", item: "1001", body: { ref: key("1001"), lane: "todo" }, status: 200, response: { children } });
    const child = (backlog: boolean, there = backlog): ItemObs => seen("1002", notStarted, { parent: ref("1001"), ...(backlog ? { backlog: true } : {}) }, { card: cardOf("1002", { lane: backlog ? "backlog" : "todo" }) }, { parent: ref("1001"), ...(there ? { backlog: true } : {}) });
    const parent = seen("1001", notStarted, { openChildren: 1 }, { card: cardOf("1001") });
    const moved = (children: object): Observation => watch(poll, [parent, child(true)], { requests: [move(children)] });
    const before = watch(poll, [parent, child(true)]);
    const stayed = /1001 was moved to todo at step 2, and its open child 1002 stayed in Backlog/;
    assert.equal(fires("J5", before, moved({ moved: [], stayed: [{ item: "1002", why: "fetch failed" }] })), null);
    assert.equal(fires("J5", before, moved({ moved: [], stayed: [{ item: "1002", why: "GitHub 502 on /repos/harbour/tides/issues/1002: Server Error" }] })), null);
    assert.match(fires("J5", before, moved({ moved: [], stayed: [{ item: "1002", why: "under way in Backlog" }] })) ?? "", stayed, "nothing runs on it");
    assert.match(fires("J5", before, moved({ moved: [], stayed: [{ item: "1002", why: "GitHub 422 on /repos/harbour/tides/issues/1002: Validation Failed" }] })) ?? "", stayed, "Scope Soup's own request was wrong");
    assert.match(fires("J5", before, moved({ moved: [], stayed: [] })) ?? "", stayed, "the board did not say so");
    assert.equal(fires("J5", watch(poll, [parent, child(false, true)]), moved({ moved: [], stayed: [] })), null, "in To do here, put in Backlog on GitHub");
  });

  test("B1: a reply while GitHub does not say who may answer, and the same words again after their comment was deleted", () => {
    const comment = (id: number, body: string, over: object = {}): GithubObs["posted"][number] => ({ issue: 1001, step: 1, comment: { id, body, user: { login: "ada-gh" } } as GithubObs["posted"][number]["comment"], ...over });
    const given = ledger({ answers: [{ step: 2, item: key("1001"), text: "no 20" }] });
    const asked = new Map([["1001", [{ asked: { id: 50003, n: 1, question: "Which one?", options: [], withdrawn: false }, answer: { comment: 50006, text: "no 20", reply: true } }]]]);
    const known = [{ subject: ref("1001"), answer: "no 20" }] as unknown as Observation["answers"];
    const read = watch(poll, [seen("1001", notStarted)], { ledger: given, answers: known }, { asked });
    const reread = (rightsUnread: boolean, openQuestions: OpenQuestion[]): Observation => watch(poll, [seen("1001", asksOne, { openQuestions })], { ledger: given }, { asked, rightsUnread });
    const lost = /the answer "(no 20|Go on.)" on 1001 \(step 2\) is not in the store's answers/;
    assert.equal(fires("B1", read, reread(true, [question("50003")])), null);
    assert.match(fires("B1", read, reread(false, [question("50003")])) ?? "", lost, "GitHub says who may answer");
    assert.match(fires("B1", read, reread(true, [])) ?? "", lost, "its question is not open again");
    assert.match(fires("B1", read, reread(true, [question("50003")]), read, reread(false, [question("50003")])) ?? "", lost, "taken again since");

    const marked = 'Go on.\n<!-- scopesoup:answer {"v":1,"to":null,"answer":"Go on."} -->';
    const go = ledger({ answers: [{ step: 2, item: key("1001"), text: "Go on." }] });
    const step = (has: boolean, ...posted: GithubObs["posted"][number][]): Observation => watch(poll, [seen("1001", notStarted)], { ledger: go, answers: (has ? [{ subject: ref("1001"), answer: "Go on." }] : []) as unknown as Observation["answers"] }, { posted });
    const first = comment(50000, marked);
    const gone = comment(50000, marked, { deleted: 3 });
    const second = comment(50001, marked);
    assert.equal(fires("B1", step(true, first), step(true, gone), step(false, gone), step(false, gone, second)), null, "the second is not read here yet");
    assert.match(fires("B1", step(true, first), step(false, first)) ?? "", lost, "its comment stands");
    assert.match(fires("B1", step(true, first), step(false, gone), step(true, gone, second), step(false, gone, second)) ?? "", lost, "the second was read, and lost");
  });

  test("B4: a question about a closed Item waits for the tick that can claim it", () => {
    const link = question("50010", 'Triage proposes a link: 1003 conflicts with 1002 "Item 2".');
    const step = (action: Action, there: Partial<GithubObs> = {}, over: Partial<Observation> = {}): Observation => watch(action, [seen("1003", asksOne, { openQuestions: [link] }), seen("1002", { kind: "nothing" }, { state: "done" })], over, there);
    const stale = /1003 still asks "Triage proposes a link: 1003 conflicts/;
    assert.equal(fires("B4", step(poll), step(tick, { recordsDown: true }), step(tick, { limited: true }), step(tick, {}, { remote: { refusedRewrites: 0, down: true, items: 0, retries: 0 } })), null);
    assert.match(fires("B4", step(poll), step(tick, { recordsDown: true }), step(tick)) ?? "", stale, "this tick could have withdrawn it");
    assert.match(fires("B4", step(poll), step(tick)) ?? "", stale);
  });

  test("P4: ticks that cannot claim the Item do not count, and those that can do", () => {
    const step = (action: Action, there: Partial<GithubObs> = {}, holder?: WorkItem["holder"]): Observation =>
      watch(action, [seen("1002", { kind: "answered" }, {}, { job: jobAt("1002", questionsAt("50000")) }, holder ? { holder } : {})], {}, there);
    const late = /1002 still waits on questions that are all answered or deleted, after 3 ticks/;
    const run = (there: Partial<GithubObs>, holder?: WorkItem["holder"]): Observation[] => [poll, tick, tick, tick, tick].map((action) => step(action, there, holder));
    assert.equal(fires("P4", ...run({ limited: true })), null, "a rate limit");
    assert.equal(fires("P4", ...run({ recordsDown: true })), null, "the records' remote is down");
    assert.equal(fires("P4", ...run({}, theirs(at(7200)))), null, "another machine has the Item");
    assert.match(fires("P4", ...run({})) ?? "", late);
    assert.match(fires("P4", ...run({}, theirs(at(-1)))) ?? "", late, "that machine's claim ran out");
    assert.match(fires("P4", ...run({ limited: true }), step(tick), step(tick), step(tick)) ?? "", late, "the limit is over");
  });

  test("A7: a tick whose claim failed goes on at the next one", () => {
    const answered = (action: Action, troubles: number, events: ScopeSoupEvent[] = []): Observation => watch(action, [seen("1003", { kind: "answered" }, {}, { job: jobAt("1003", questionsAt("50002")) })], { events }, { troubles });
    const failed = event("orchestrator.claim_lost", "1003", { reason: "1003 waits: the claim could not be written: fetch failed." });
    const stuck = /everything 1003 asked was answered before the tick, and the tick did not go on from it/;
    assert.equal(fires("A7", answered(poll, 1), answered(tick, 2, [failed])), null);
    assert.match(fires("A7", answered(poll, 1), answered(tick, 2)) ?? "", stuck, "another request failed, not this claim");
    assert.match(fires("A7", answered(poll, 1), answered(tick, 1, [failed])) ?? "", stuck, "it says so, and no request failed");
    assert.match(fires("A7", answered(poll, 1), answered(tick, 2, [failed]), answered(tick, 2)) ?? "", stuck, "the next tick");
  });

  test("F3: an issue the tick before read closed is closed here now, and its slot is filled", () => {
    const live = [{ id: "s1", role: "triage" as const }];
    const running = watch(poll, [seen("1001", session, {}, { job: jobAt("1001"), live }), seen("1002", notStarted)]);
    const read = watch(tick, [seen("1001", { kind: "nothing" }, { state: "done" }, { job: jobAt("1001"), live }), seen("1002", notStarted)]);
    const stopped = [event("orchestrator.stopped", "1001"), event("orchestrator.job_closed", "1001"), event("orchestrator.claim_released", "1001")];
    const start = { session: "s2", item: key("1002"), role: "triage", request: {} } as unknown as StartObs;
    const created: ScopeSoupEvent = { seq: 2, at: AT, kind: "session.created", actor: "orchestrator", data: { subject: ref("1002") } };
    const next = (events: ScopeSoupEvent[], starts: StartObs[] = []): Observation => watch(tick, [seen("1001", { kind: "nothing" }, { state: "done" }), seen("1002", starts.length > 0 ? session : notStarted, {}, starts.length > 0 ? { job: jobAt("1002"), live: [{ id: "s2", role: "triage" as const }] } : {})], { events, started: starts });
    assert.equal(fires("F3", running, read, next(stopped)), null);
    assert.equal(fires("F3", running, read, next([...stopped, created, event("orchestrator.started", "1002")], [start])), null);
    assert.match(fires("F3", running, read, next([created, event("orchestrator.started", "1002")], [start])) ?? "", /wrote session.created/, "no session ended, so no slot was freed");
    assert.match(fires("F3", running, read, next([...stopped, { ...stopped[0]! }])) ?? "", /wrote orchestrator.stopped about 1001/, "it had one session");
    assert.match(fires("F3", running, read, next([...stopped, { ...stopped[1]! }])) ?? "", /wrote orchestrator.job_closed about 1001/, "it had one job");
    assert.match(fires("F3", running, read, next([...stopped, { ...stopped[2]! }])) ?? "", /wrote orchestrator.claim_released about 1001/, "it had one claim");
    assert.match(fires("F3", running, read, next([...stopped, event("orchestrator.step", "1002")])) ?? "", /wrote orchestrator.step about 1002/, "another Item");
    assert.match(fires("F3", running, read, next([...stopped, created, { ...created, seq: 3 }], [start])) ?? "", /wrote session.created/, "a second session on it");
    assert.match(fires("F3", running, read, next([...stopped, created, event("orchestrator.job_closed", "1002")], [start])) ?? "", /wrote orchestrator.job_closed about 1002/, "more than its start");
    assert.match(fires("F3", running, read, read, next(stopped)) ?? "", /wrote orchestrator.stopped about 1001/, "read two ticks before");
  });

  test("H2: a ring through a link a person made on GitHub is theirs, and one of Scope Soup's own is not", () => {
    // 1001 waits for its child 1003, and 1003 is blocked by 1001; the cards say what a person owes the two first.
    const ring = (made: boolean): Observation => watch(tick, [
      seen("1001", { kind: "blocker", on: [key("1003")] }, { openChildren: 1 }, { card: cardOf("1001", { lane: "blocked", actor: "anyone", reason: "Accept, edit or reject the rewrite" }) }),
      seen("1003", { kind: "blocker", on: [key("1001")] }, { parent: ref("1001"), blockedBy: [ref("1001")] }, { card: cardOf("1003", { lane: "blocked", actor: "anyone", reason: "Accept, edit or reject the rewrite" }) }),
    ], made ? { requests: [{ step: 1, path: "/api/item/link", item: "1003", body: { add: { type: "blockedBy", item: "1001" } }, status: 200, response: {}, onGithub: true }] } : {});
    assert.equal(fires("H2", ring(true)), null);
    assert.match(fires("H2", ring(false)) ?? "", /1001 waits for itself through its blockers/);
    // The person's link came first, and closed no ring: the parent 1001 was given to 1003 after it, by Scope Soup.
    const first = watch(poll, [seen("1001", notStarted), seen("1003", { kind: "blocker", on: [key("1001")] }, { blockedBy: [ref("1001")] })], ring(true).requests.length > 0 ? { requests: ring(true).requests } : {});
    assert.match(fires("H2", first, ring(false)) ?? "", /1001 waits for itself through its blockers/, "Scope Soup closed it");
    const mute = ring(true).items.map((i) => ({ ...i, card: cardOf(i.id, { lane: "blocked", reason: "Waits" }) }));
    assert.match(fires("H2", { ...ring(true), items: mute }) ?? "", /1001 waits for itself through its blockers/, "no card gives it to a person");
    // The person's link is removed on the board, or the ring is ended another way; later Scope Soup closes one again.
    const without = watch(tick, [seen("1001", { kind: "blocker", on: [key("1003")] }, { openChildren: 1 }), seen("1003", notStarted, { parent: ref("1001") })]);
    const unringed = watch(tick, [seen("1001", notStarted), seen("1003", { kind: "blocker", on: [key("1001")] }, { blockedBy: [ref("1001")] })]);
    for (const between of [without, unringed]) assert.match(fires("H2", ring(true), between, ring(false)) ?? "", /1001 waits for itself through its blockers/, "a new ring");
  });

  test("M1: an answer is deleted only when a comment that is that answer is, or the question it names", () => {
    const posted = (id: number, body: string, deleted?: number): GithubObs["posted"][number] => ({ issue: 1001, step: 1, comment: { id, body, user: { login: "scopesoup" } }, ...(deleted ? { deleted } : {}) }) as GithubObs["posted"][number];
    const answer = (id: number, to: number, text: string, deleted?: number): GithubObs["posted"][number] => posted(id, `<!-- scopesoup:answer ${JSON.stringify({ v: 1, to, n: 1, answer: text, by: "Ada" })} -->`, deleted);
    const asked = `Which? yes 20, no 20: leave it <!-- scopesoup:question ${JSON.stringify({ v: 1, n: 1, question: "Which?", options: ["yes 20", "no 20: leave it"] })} -->`;
    const gone = (text: string, ...comments: GithubObs["posted"]): boolean => answerDeleted(comments, { item: key("1001"), text });
    assert.equal(gone("no 20: leave it", answer(2, 1, "no 20: leave it", 5)), true);
    assert.equal(gone("no 20: leave it", posted(1, asked, 5), answer(2, 1, "no 20: leave it")), true, "its question is deleted");
    assert.equal(gone("no 20: leave it", posted(2, "no 20: leave it", 5)), true, "a reply on GitHub");
    assert.equal(gone("no", answer(2, 1, "no 20: leave it", 5)), false, "another answer is deleted");
    assert.equal(gone("no 20: leave it", posted(1, asked, 5)), false, "only the question that offers it, and it was never posted");
  });

  test("A4: a held implementor's wrap-up runs while its question waits to be posted, and no other implementor starts then", () => {
    const start = (over: object): Observation => watch(tick, [seen("1004", { kind: "session", role: "implement" })], { started: [{ session: "s", item: key("1004"), role: "implement", limitAtStart: 2, request: { role: "implement", subject: ref("1004"), attempt: 1, workspace: "w", branch: "b", vars: {}, ...over } } as unknown as StartObs] });
    const asks = (keeps: object): Observation => watch(poll, [seen("1004", { kind: "posting" }, {}, { job: jobAt("1004", { kind: "parked", step: "implement", parked: { as: "escalated", reason: "github could not be written", at: AT, retry: "post" }, ...keeps } as JobAt, { agentSession: "agent-1" }) })]);
    const posting = asks({ keeps: { is: "holding", until: AT } });
    assert.equal(fires("A4", posting, start({ resume: "agent-1", message: WRAP_UP })), null);
    assert.match(fires("A4", posting, start({})) ?? "", /implement started on 1004 while W was posting/);
    assert.match(fires("A4", posting, start({ resume: "agent-2", message: WRAP_UP })) ?? "", /implement started on 1004 while W was posting/, "another agent's session");
    const once = start({ resume: "agent-1", message: WRAP_UP });
    assert.match(fires("A4", posting, { ...once, started: [once.started[0]!, { ...once.started[0]!, session: "s3" }] }) ?? "", /implement started on 1004 while W was posting/, "twice");
    assert.match(fires("A4", asks({}), start({ resume: "agent-1", message: WRAP_UP })) ?? "", /implement started on 1004 while W was posting/, "its implementor did not hold it");
    assert.match(fires("A4", posting, start({ resume: "agent-1", message: "Answered: yes." })) ?? "", /implement started on 1004 while W was posting/);
  });

  test("H5: seed 61026, shrunk: a machine that restarted during a rate limit is told the time that is left, and starts once it is over", async () => {
    const act = (m: number, a: Action): MultiAction => ({ m, kind: "act", a });
    await holdsOnMachines("H5", 61026, { machines: 2, items: 3, level: 4, slots: 1, steps: 150, profile: "normal", on: "github" }, [
      act(1, { kind: "network", how: "limit", after: 2 }), act(1, { kind: "tick" }), act(0, { kind: "on-github", item: "1001", act: "label", v: 674204 }), act(0, { kind: "on-github", item: "1001", act: "label", v: 820965 }),
      act(1, { kind: "on-github", item: "1001", act: "close", v: 754984 }), act(0, { kind: "on-github", item: "1001", act: "describe", v: 699809 }), act(1, { kind: "restart" }), act(1, { kind: "tick" }),
      act(1, { kind: "fair" }), act(1, { kind: "tick" }), act(1, { kind: "tick" }),
    ]);
    const slot = { kind: "start", role: "triage", cause: "slot" } as W;
    const idle = { ...watch(tick, [seen("1001", slot)]), tick: { idle: "" } } as Observation;
    assert.match(fires("H5", watch(poll, [seen("1001", slot)]), idle) ?? "", /1001 waited only for a slot, a slot was free, and the tick did not start it/, "no limit holds");
  });

  test("P1: GitHub's clock never runs back between two machines' writes, and a label a poll missed is still found", async () => {
    // laptop-b's clock is behind laptop-a's by what laptop-a's own requests took.
    const site = new GithubSite(1, Date.parse(AT));
    const one = (machine: string, ms: number): SimGithub => new SimGithub({ ms: () => ms, skew: 0, pass: () => {}, step: () => 1, down: () => false, machine, count: () => {} }, site);
    const id = [...site.fake.issues.keys()][0]!;
    const written = async (by: SimGithub): Promise<string> => (await by.person("POST", `/${id}/labels`, { labels: ["bug"] }), site.fake.issues.get(id)!.updated_at);
    assert.equal(await written(one("laptop-a", Date.parse(AT) + 9000)), "2026-11-18T10:00:09Z");
    assert.equal(await written(one("laptop-b", Date.parse(AT) + 2000)), "2026-11-18T10:00:09Z");
    assert.equal(await written(one("laptop-b", Date.parse(AT) + 12_000)), "2026-11-18T10:00:12Z");
    const missed = watch(poll, [seen("1003", notStarted, {}, {}, { labels: ["priority:major"] })], {}, { polled: true });
    assert.match(fires("P1", missed) ?? "", /1003's labels is nothing in the store after a poll that read everything, and priority:major on GitHub/);
  });
});
