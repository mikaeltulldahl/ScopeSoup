// The State menu's moves (#154, src/server/moves.ts): triage again, back to To do, review now, the merge queue now. The
// rules, what each does to the job, and `POST /api/item/move` with its event, its refusals and its check that the Item did not change.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { itemStamp } from "../core/item-page.ts";
import { T0, work } from "../core/testing.ts";
import type { ItemPage } from "../core/views.ts";
import type { Job, Recheck } from "../orchestrator/jobs.ts";
import { loadJobs, saveJobs, owesHandOver, parkedOf, pickedFor, sessionIdOf, stepAt, atStep, plainParked, waitingOf } from "../orchestrator/jobs.ts";
import { refKey } from "../model/types.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";
import type { MoveInput } from "./moves.ts";
import { applyMove, moveWhys, takeBackTriage } from "./moves.ts";
import { memoryRequests } from "../hosts/metaBranch/requests.ts";
import { readOwedPushes, writeOwedPushes } from "../orchestrator/owedPushes.ts";

/** Why the triage the job is at runs again. */
const recheckIn = (job: Job | undefined): Recheck | undefined => (job?.at.kind === "triage" ? job.at.recheck : undefined);

const item = work(7, { title: "Tidy the dock" });
const key = refKey(item.ref);
const triage = { ready: true, size: "small" as const, paths: ["src/a.ts"] };
const job = (fields: Partial<Job> = {}): Job => ({ item: item.ref, workspace: "w7", branch: "scopesoup/7", failures: 0, fixRounds: 0, startedAt: T0, triage, at: atStep("implement"), ...fields });
const input = (fields: Partial<MoveInput> = {}): MoveInput => ({ item, job: job(), lane: "todo", level: 4, mergeQueueOn: true, at: Date.parse(T0), ...fields });

describe("the rules", () => {
  test("triage again: a running implementor is interrupted; refused while the triage runs, an agent elsewhere or a person holds it, below level 1, and with no triage to drop", () => {
    assert.deepEqual(moveWhys(input()).triage, {});
    assert.deepEqual(moveWhys(input({ job: job({ at: atStep("implement", { is: "running", session: "s1" }) }) })).triage, {});
    assert.equal(moveWhys(input({ job: job({ at: atStep("triage", { is: "running", session: "s1" }) }) })).triage!.why, "the triage is on it now");
    const bot = { ...item, holder: { actor: { id: "scopesoup@laptop-b", name: "laptop-b", bot: true }, until: "2099-01-01T00:00:00Z" } };
    assert.equal(moveWhys(input({ item: bot, job: undefined })).triage!.why, "an agent on laptop-b is on it");
    const held = { ...item, holder: { actor: { id: "ana", name: "Ana" } } };
    assert.equal(moveWhys(input({ item: held })).triage!.why, "held by Ana");
    // Level 0: a person's Triage makes the job (#156); it needs the agent program.
    assert.deepEqual(moveWhys(input({ level: 0, job: undefined })).triage, {});
    assert.equal(moveWhys(input({ level: 0, job: undefined, needs: { triage: "needs Claude Code" } })).triage!.why, "needs Claude Code");
    assert.equal(moveWhys(input({ job: undefined })).triage!.why, "in line for triage already");
    assert.equal(moveWhys(input({ job: job({ at: atStep("triage") }) })).triage!.why, "next for triage already");
    assert.equal(moveWhys(input({ item: { ...item, state: "done" } })).triage!.why, "reopen it first");
  });

  test("back to To do: only with work under way; a person's hold is left to Release; a running session is interrupted", () => {
    assert.equal(moveWhys(input({ job: undefined })).todo, undefined);
    assert.deepEqual(moveWhys(input()).todo, {});
    assert.deepEqual(moveWhys(input({ item: { ...item, holder: { actor: { id: "ana", name: "Ana" } } } })).todo, {});
    assert.deepEqual(moveWhys(input({ job: job({ at: atStep("review", { is: "running", session: "s1" }) }) })).todo, {});
    assert.equal(moveWhys(input({ lane: "checking" })).todo!.why, "the merge queue is checking it");
    assert.deepEqual(moveWhys(input({ liveRole: "implement" })).todo, {});
  });

  test("an Item the merge queue holds (waiting, in a batch, merged) is not sent to triage or To do", () => {
    const signals: Partial<MoveInput>[] = [
      { job: job({ at: { kind: "parked", step: "implement", parked: { as: "queued", reason: "queued", at: T0 } } }) },
      { job: job({ queued: "abc" }) },
      { job: job({ at: { kind: "merged", step: "implement", sha: "def" } }) },
      { lane: "queued" },
    ];
    for (const signal of signals) {
      const whys = moveWhys(input(signal));
      assert.equal(whys.triage!.why, "it is in the merge queue", JSON.stringify(signal));
      assert.equal(whys.todo!.why, "it is in the merge queue", JSON.stringify(signal));
    }
  });

  test("review now: needs a revision and the program, at any level; merge queue now: a reviewed change, from level 4 only", () => {
    assert.equal(moveWhys(input())["in-review"]?.why, "nothing to review yet");
    assert.deepEqual(moveWhys(input({ job: job({ head: "abc" }), lane: "in-progress" }))["in-review"], {});
    for (const level of [0, 1, 2]) assert.deepEqual(moveWhys(input({ job: job({ head: "abc" }), level }))["in-review"], {}, `level ${level}`);
    assert.equal(moveWhys(input({ job: job({ head: "abc" }), needs: { review: "needs Claude Code" } }))["in-review"]!.why, "needs Claude Code");
    assert.equal(moveWhys(input({ job: job({ at: atStep("review"), head: "abc" }) }))["in-review"]!.why, "in review already");
    assert.equal(moveWhys(input({ job: job({ at: atStep("review", { is: "running", session: "s" }), head: "abc" }) }))["in-review"]!.why, "in review already");
    // A running implementor's fix round is interrupted by In review.
    assert.deepEqual(moveWhys(input({ job: job({ at: atStep("implement", { is: "running", session: "s" }), head: "abc" }) }))["in-review"], {});

    const reviewed = job({ at: { kind: "parked", step: "review", parked: { as: "handed-over", reason: "reviewed", at: T0 } }, head: "abc", reviewedHead: "abc", review: { verdict: "approve", findings: [] } });
    assert.deepEqual(moveWhys(input({ job: reviewed, lane: "in-review" }))["merge-queue"], {});
    // Below level 4 the merge queue is not offered at all: it is Scope Soup's own.
    for (const level of [0, 1, 2, 3]) assert.equal(moveWhys(input({ job: reviewed, level }))["merge-queue"], undefined, `level ${level}`);
    assert.deepEqual(applyMove({ [key]: reviewed }, key, "merge-queue", input({ job: reviewed, level: 3 }), "Ada", T0), { ok: false, why: "the merge queue runs from level 4" });
    assert.equal(moveWhys(input({ job: reviewed, mergeQueueOn: false }))["merge-queue"]!.why, "the merge queue is paused");
    assert.equal(moveWhys(input({ job: job({ head: "abc" }) }))["merge-queue"]!.why, "not reviewed yet");
    assert.equal(moveWhys(input({ job: { ...reviewed, sentBack: "abc" } }))["merge-queue"]!.why, "the merge queue sent it back; it needs a fix");
    assert.equal(moveWhys(input({ job: reviewed, lane: "queued" }))["merge-queue"]!.why, "in the merge queue already");
    // Approved on revision A, then a fix round made B: B is not reviewed (an approval with \`should\` findings, or a new In review).
    assert.equal(moveWhys(input({ job: { ...reviewed, head: "b2", at: atStep("review") } }))["merge-queue"]!.why, "not reviewed yet");
    assert.equal(moveWhys(input({ job: { ...reviewed, reviewedHead: undefined } }))["merge-queue"]!.why, "not reviewed yet");
  });

  test("a job parked on a question waits for its answer: no review or merge queue from the menu", () => {
    for (const as of ["needs-decision", "escalated", "not-ready"] as const) {
      const parked = job({ at: { kind: "parked", step: "review", parked: plainParked(as, "which?", T0) }, head: "abc", reviewedHead: "abc", review: { verdict: "approve", findings: [] } });
      assert.equal(moveWhys(input({ job: parked }))["in-review"]!.why, "it waits for an answer on this page", as);
      assert.equal(moveWhys(input({ job: parked }))["merge-queue"]!.why, "it waits for an answer on this page", as);
      // Once everything it asked is answered, nobody is asked for an answer (#542).
      assert.equal(moveWhys(input({ job: parked, answered: true }))["in-review"]!.why, "everything it asked is answered, and its work goes on by itself", as);
    }
    // A failed hand-over a person may retry is not a question.
    const retry = job({ at: { kind: "parked", step: "review", parked: { as: "escalated", reason: "push failed", at: T0, retry: "hand-over" } }, head: "abc", reviewedHead: "abc", review: { verdict: "approve", findings: [] } });
    assert.deepEqual(moveWhys(input({ job: retry }))["merge-queue"], {});
  });

  test("each move changes the job as the orchestrator's own step would", () => {
    const jobs = { [key]: job({ head: "abc", agentSession: "a1", triaged: { at: T0, textHash: "h", title: "t", body: "", verification: "", blockers: [] } }) };
    const triaged = applyMove(jobs, key, "triage", input({ job: jobs[key] }), "Ada", "2026-11-25T10:00:00Z");
    assert.equal(triaged.ok, true);
    assert.deepEqual([stepAt(jobs[key]!), jobs[key]!.head, jobs[key]!.agentSession, recheckIn(jobs[key])?.reasons, recheckIn(jobs[key])?.previous], ["triage", undefined, undefined, ["Ada asked for it on the board"], triage]);

    // Work only here that waits to be pushed stays owed across a Triage pick (#271).
    const pushOwed = { [key]: job({ head: "abc", unpushed: { since: T0, lastError: "refused" } }) };
    assert.equal(applyMove(pushOwed, key, "triage", input({ job: pushOwed[key] }), "Ada", T0).ok, true);
    assert.deepEqual(pushOwed[key]!.unpushed, { since: T0, lastError: "refused" });

    const review = { [key]: job({ at: { kind: "parked", step: "implement", parked: { as: "handed-over", reason: "x", at: T0 } }, head: "abc" }) };
    assert.equal(applyMove(review, key, "in-review", input({ job: review[key], level: 3 }), "Ada", T0).ok, true);
    assert.deepEqual([stepAt(review[key]!), parkedOf(review[key])], ["review", undefined]);

    const queue = { [key]: job({ at: { kind: "parked", step: "review", parked: { as: "handed-over", reason: "x", at: T0 } }, head: "abc", reviewedHead: "abc", review: { verdict: "approve", findings: [] } }) };
    assert.equal(applyMove(queue, key, "merge-queue", input({ job: queue[key] }), "Ada", T0).ok, true);
    assert.deepEqual([owesHandOver(queue[key]), pickedFor(queue[key], "merge-queue"), parkedOf(queue[key])], [true, "Ada", undefined]);

    // Back to the backlog only marks the job: the tick drops it and gives back the claim and workspace.
    const drop = { [key]: job() };
    assert.equal(applyMove(drop, key, "todo", input(), "Ada", T0).ok, true);
    assert.equal(pickedFor(drop[key], "todo"), "Ada");
    assert.equal(moveWhys(input({ job: drop[key] })).todo!.why, "back to To do already");
    // A hand-over it owed is not made: the job waits only for the drop (#268).
    const owed = { [key]: job({ at: { kind: "hand-over", step: "implement" }, head: "abc" }) };
    assert.equal(applyMove(owed, key, "todo", input({ job: owed[key] }), "Ada", T0).ok, true);
    assert.deepEqual([pickedFor(owed[key], "todo"), owesHandOver(owed[key])], ["Ada", false]);
  });

  test("a job a person's Triage move makes, or remakes, counts the other machines' lines in the log as it is now (#337)", () => {
    const by = (machine: string) => ({ who: "scopesoup", machine, agent: true });
    const log = [
      { at: T0, by: by("laptop-b"), kind: "session", fields: { role: "triage", outcome: "succeeded" } },
      { at: T0, by: by("laptop-b"), kind: "blocked", fields: { on: [], after: 0 } },
      { at: T0, by: by("laptop-a"), kind: "session", fields: { role: "implement", outcome: "succeeded" } },
    ];
    const logged = { ...item, log };
    // No job yet: the pick makes one.
    const made: Record<string, Job> = {};
    assert.ok(applyMove(made, key, "triage", input({ item: logged, job: undefined, level: 0, claimant: "scopesoup@laptop-a" }), "Ada", T0).ok);
    assert.equal(made[key]!.epoch, 2);
    // A job that took the Item on before another machine went on: the person looked at the board as it is now.
    const old = { [key]: job({ epoch: 0 }) };
    assert.ok(applyMove(old, key, "triage", input({ item: logged, job: old[key], claimant: "scopesoup@laptop-a" }), "Ada", T0).ok);
    assert.equal(old[key]!.epoch, 2);
  });

  test("a move that replaces the step that runs marks the job for the tick to end that session; In review and Merge queue are marked as a person's", () => {
    const drop = { [key]: job({ at: atStep("implement", { is: "running", session: "s" }) }) };
    const dropped = applyMove(drop, key, "todo", input({ job: drop[key] }), "Ada", T0);
    assert.ok(dropped.ok && /The implementor's session is ended now/.test(dropped.reason));
    assert.deepEqual([pickedFor(drop[key], "todo"), drop[key]!.pick, sessionIdOf(drop[key])], ["Ada", { by: "Ada", to: "todo", ending: T0 }, "s"]);

    const triaged = { [key]: job({ at: atStep("implement", { is: "running", session: "s" }), head: "abc" }) };
    assert.ok(applyMove(triaged, key, "triage", input({ job: triaged[key] }), "Ada", T0).ok);
    assert.deepEqual([stepAt(triaged[key]!), sessionIdOf(triaged[key]), triaged[key]!.pick], ["triage", "s", { by: "Ada", to: "triage", ending: T0 }]);
    // What the implementor that runs was told about merging stays, so an untold merge it made is still escalated (#485).
    const told = { [key]: job({ at: atStep("implement", { is: "running", session: "s" }), sessionStart: { level: 3, mayMerge: false } }) };
    assert.ok(applyMove(told, key, "triage", input({ job: told[key] }), "Ada", T0).ok);
    assert.deepEqual(told[key]!.sessionStart, { level: 3, mayMerge: false });

    const review = { [key]: job({ at: atStep("implement", { is: "running", session: "s" }), head: "abc", resumeWith: "fix it" }) };
    assert.ok(applyMove(review, key, "in-review", input({ job: review[key], level: 1 }), "Ada", T0).ok);
    assert.deepEqual([stepAt(review[key]!), pickedFor(review[key], "in-review"), review[key]!.pick?.ending, review[key]!.resumeWith], ["review", "Ada", T0, undefined]);

    // A session the store has as live (starting, before the tick saved its id) counts too.
    const starting = { [key]: job({ head: "abc" }) };
    assert.ok(applyMove(starting, key, "in-review", input({ job: starting[key], liveRole: "implement" }), "Ada", T0).ok);
    assert.deepEqual(starting[key]!.pick, { by: "Ada", to: "in-review", ending: T0 });

    const queue = { [key]: job({ at: atStep("review", { is: "running", session: "s" }), head: "abc", reviewedHead: "abc", review: { verdict: "approve", findings: [] }, pick: { by: "Bo", to: "in-review" as const } }) };
    const queued = applyMove(queue, key, "merge-queue", input({ job: queue[key] }), "Ada", T0);
    assert.ok(queued.ok && /The reviewer's session is ended now/.test(queued.reason));
    // One ask at a time: the review asked for before is not asked for any more.
    assert.deepEqual([pickedFor(queue[key], "merge-queue"), pickedFor(queue[key], "in-review"), queue[key]!.pick?.ending], ["Ada", undefined, T0]);
    // The hand-over is owed while the review the pick ends still runs: once the tick has ended it, the change is handed over.
    assert.deepEqual([owesHandOver(queue[key]), sessionIdOf(queue[key])], [true, "s"]);
    const back = { [key]: job({ head: "abc", pick: { by: "Bo", to: "merge-queue" as const } }) };
    assert.ok(applyMove(back, key, "in-review", input({ job: back[key] }), "Ada", T0).ok);
    assert.deepEqual([pickedFor(back[key], "in-review"), pickedFor(back[key], "merge-queue")], ["Ada", undefined]);

    // Level 0: Triage on an Item with no job makes one, asked for by the person.
    const none: Record<string, Job> = {};
    assert.ok(applyMove(none, key, "triage", input({ job: undefined, level: 0 }), "Ada", T0).ok);
    assert.deepEqual([stepAt(none[key]!), pickedFor(none[key], "triage")], ["triage", "Ada"]);
  });

  test("Implement anyway: only over triage's own not-ready verdict, at any level, as the person's ask for the implement step (#159)", () => {
    const verdict = (fields: Partial<Job> = {}) => job({ at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: "Triage: too large for one change", at: T0, verdict: true } }, ...fields });
    // Not offered without triage's verdict: a person's own stop, another parked state, or no parked state.
    assert.equal(moveWhys(input({ job: job({ at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: "A person answered: stop.", at: T0 } } }) })).implement, undefined);
    assert.equal(moveWhys(input({ job: job({ at: { kind: "parked", step: "implement", parked: { as: "needs-decision", reason: "which?", at: T0 } } }) })).implement, undefined);
    assert.equal(moveWhys(input()).implement, undefined);
    // Offered at any level, level 0 included; refused when the program is missing or a person holds it.
    for (const level of [0, 1, 2, 3, 4]) assert.deepEqual(moveWhys(input({ job: verdict(), level })).implement, {}, `level ${level}`);
    assert.equal(moveWhys(input({ job: verdict(), needs: { implement: "needs claude" } })).implement!.why, "needs claude");
    const held = { ...item, holder: { actor: { id: "bo", name: "Bo" } } };
    assert.equal(moveWhys(input({ item: held, job: verdict() })).implement!.why, "held by Bo");

    const jobs = { [key]: verdict({ pick: { by: "Cy", to: "in-review" as const }, reviewSendBacks: 3 }) };
    const done = applyMove(jobs, key, "implement", input({ job: jobs[key], level: 1 }), "Ada", T0);
    assert.ok(done.ok && /Ada overruled triage's verdict on 7 \(Implement anyway\)/.test(done.reason));
    assert.deepEqual([stepAt(jobs[key]!), parkedOf(jobs[key]), pickedFor(jobs[key], "implement"), pickedFor(jobs[key], "in-review"), waitingOf(jobs[key])?.notBefore, jobs[key]!.triage], ["implement", undefined, "Ada", undefined, undefined, triage]);
    assert.equal(jobs[key]!.reviewSendBacks, undefined, "a fresh start: no step-up carried over");
    // Once it is under way, there is nothing to overrule.
    assert.deepEqual(applyMove(jobs, key, "implement", input({ job: jobs[key] }), "Ada", T0), { ok: false, why: "only triage's not-ready verdict can be overruled" });
    // Another pick replaces the ask.
    Object.assign(jobs[key]!, { head: "abc" });
    assert.equal(applyMove(jobs, key, "in-review", input({ job: jobs[key] }), "Ada", T0).ok, true);
    assert.equal(pickedFor(jobs[key], "implement"), undefined);
  });

  test("an Item whose work runs on another machine: the moves are left to that machine, except what is known everywhere", () => {
    const bot = { ...item, holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: "2099-01-01T00:00:00Z" } };
    const whys = moveWhys(input({ item: bot, job: undefined, elsewhere: "laptop-b" }));
    assert.deepEqual(whys, { triage: {}, todo: {}, "in-review": {}, "merge-queue": {} });
    assert.equal(moveWhys(input({ item: bot, job: undefined, elsewhere: "laptop-b", level: 3 }))["merge-queue"], undefined);
    assert.equal(moveWhys(input({ item: { ...bot, state: "done" }, job: undefined, elsewhere: "laptop-b" })).triage!.why, "reopen it first");
    assert.deepEqual(applyMove({}, key, "todo", input({ item: bot, job: undefined, elsewhere: "laptop-b" }), "Ada", T0), { ok: false, why: "its work runs on laptop-b; pick it on the Item page, which asks that machine" });
  });

  test("a job here is stale while another machine's agent holds the Item: the moves are that machine's, and none acts on the job (#281)", () => {
    const bot = { ...item, holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: "2099-01-01T00:00:00Z" } };
    assert.deepEqual(moveWhys(input({ item: bot, elsewhere: "laptop-b" })), { triage: {}, todo: {}, "in-review": {}, "merge-queue": {} });
    const jobs = { [key]: job() };
    for (const move of ["todo", "triage", "in-review"] as const) {
      assert.deepEqual(applyMove(jobs, key, move, input({ item: bot, job: jobs[key], elsewhere: "laptop-b" }), "Ada", T0), { ok: false, why: "its work runs on laptop-b; pick it on the Item page, which asks that machine" });
    }
    assert.deepEqual(jobs[key], job(), "the job here is left as it was");
  });
});

describe("POST /api/item/move", () => {
  let store: Store;
  let server: ScopeSoupServer;
  let base: string;
  before(async () => {
    store = openStore(":memory:");
    store.put(item, "sync", T0);
    server = createServer({ store, now: () => new Date(T0), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 3 }) });
    base = (await server.start()).url;
  });
  after(async () => {
    await server.stop();
    store.close();
  });
  const post = (body: unknown, person = "Ada") => fetch(`${base}/api/item/move`, { method: "POST", headers: { "Content-Type": "application/json", ...(person ? { "X-ScopeSoup-Person": person } : {}) }, body: JSON.stringify(body) });

  test("names the person, refuses a bad body, an unknown Item, a changed Item and a move the rules refuse, and records who", async () => {
    assert.equal((await post({ ref: key, to: "triage" }, "")).status, 400);
    assert.equal((await post({ ref: key, to: "sideways" })).status, 400);
    assert.equal((await post({ ref: "fake:work:999", to: "triage" })).status, 404);
    // No job here: nothing to drop, and triage is next already.
    const none = await post({ ref: key, to: "todo" });
    assert.equal(none.status, 409);
    saveJobs(store, { [key]: job({ at: atStep("review", { is: "running", session: "s1" }), head: "abc" }) });
    const running = await post({ ref: key, to: "in-review" });
    assert.equal(running.status, 409);
    assert.match(((await running.json()) as { error: { message: string } }).error.message, /in review already/);

    saveJobs(store, { [key]: job({ head: "abc" }) });
    const page = (await (await fetch(`${base}/api/item?ref=${key}`)).json()) as ItemPage;
    assert.deepEqual(page.moves?.["in-review"], {});
    assert.equal(page.moves?.["merge-queue"], undefined);
    const stale = await post({ ref: key, to: "in-review", seen: "2020-01-01T00:00:00Z" });
    assert.equal(stale.status, 409);
    assert.match(((await stale.json()) as { error: { message: string } }).error.message, /changed meanwhile/);
    const done = await post({ ref: key, to: "in-review", seen: page.item.stamp });
    assert.equal(done.status, 200);
    assert.equal(stepAt(loadJobs(store)[key]!), "review");
    const event = store.eventsOfKinds(["person.moved"], 10)[0];
    assert.deepEqual([event?.actor, event?.subject, (event?.data as { to?: string }).to], ["Ada", key, "in-review"]);

    // Triage again by a person: the old triage goes, the job starts at triage.
    const again = await post({ ref: key, to: "triage" });
    assert.equal(again.status, 200);
    assert.deepEqual([stepAt(loadJobs(store)[key]!), recheckIn(loadJobs(store)[key])?.reasons], ["triage", ["Ada asked for it on the board"]]);
  });

  test("POST /api/item/pick runs a pick's steps in order in one request, checks what the page saw once, and says which went through", async () => {
    const pick = (body: unknown) => fetch(`${base}/api/item/pick`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
    const seen = ((await (await fetch(`${base}/api/item?ref=${key}`)).json()) as ItemPage).item.stamp;
    assert.equal((await pick({ ref: key, seen, steps: [] })).status, 400);
    assert.equal((await pick({ ref: key, seen, steps: [{ kind: "explode" }] })).status, 400);
    assert.equal((await pick({ ref: key, steps: [{ kind: "move", to: "in-review" }] })).status, 400);
    const stale = await pick({ ref: key, seen: "2020-01-01T00:00:00Z", steps: [{ kind: "move", to: "in-review" }] });
    assert.equal(stale.status, 409);

    saveJobs(store, { [key]: job({ head: "abc" }) });
    const one = await pick({ ref: key, seen, steps: [{ kind: "move", to: "in-review" }] });
    assert.deepEqual([one.status, await one.json()], [200, { ref: key, done: ["moved"] }]);
    assert.equal(stepAt(loadJobs(store)[key]!), "review");

    // The second step is refused (level 3 has no merge queue): the first stays done, and the answer names it.
    saveJobs(store, { [key]: job({ head: "abc" }) });
    const two = await pick({ ref: key, seen, steps: [{ kind: "move", to: "in-review" }, { kind: "move", to: "merge-queue" }] });
    assert.equal(two.status, 409);
    assert.equal(((await two.json()) as { error: { message: string } }).error.message, "Moved; then refused: 7: the merge queue runs from level 4.");
    assert.equal(stepAt(loadJobs(store)[key]!), "review");

    // Implement anyway goes through the same pick: the seen check, the person's event, and History's words.
    saveJobs(store, { [key]: job({ at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: "Triage: not ready.", at: T0, verdict: true } } }) });
    const page = (await (await fetch(`${base}/api/item?ref=${key}`)).json()) as ItemPage;
    assert.deepEqual(page.moves?.implement, {});
    assert.equal((await pick({ ref: key, seen: "2020-01-01T00:00:00Z", steps: [{ kind: "move", to: "implement" }] })).status, 409);
    const anyway = await pick({ ref: key, seen: page.item.stamp, steps: [{ kind: "move", to: "implement" }] });
    assert.equal(anyway.status, 200);
    assert.deepEqual([stepAt(loadJobs(store)[key]!), pickedFor(loadJobs(store)[key], "implement")], ["implement", "Ada"]);
    const event = store.eventsOfKinds(["person.moved"], 10)[0];
    assert.deepEqual([event?.actor, (event?.data as { to?: string }).to], ["Ada", "implement"]);
    const activity = (await (await fetch(`${base}/api/activity`)).json()) as { rows: { text: string; who?: string }[] };
    assert.ok(activity.rows.some((row) => row.text === "Overruled triage: Implement anyway, on the board" && row.who === "Ada"));
  });
});

describe("Implement anyway answers the not-ready question the log holds open", () => {
  test("an answer line naming the question is written to the Item's log, so the card stops asking", async () => {
    const asked = { at: "2026-11-20T10:00:00Z", by: { id: "scopesoup", name: "scopesoup", bot: true }, question: "Triage: not ready.", options: [] };
    const waiting = { ...item, needsDecision: true, openQuestions: [asked] };
    const store = openStore(":memory:");
    store.put(waiting, "sync", T0);
    saveJobs(store, { [key]: job({ at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: "Triage: not ready.", at: T0, verdict: true } } }) });
    const written: { kind: string; fields: Record<string, unknown> }[] = [];
    const write = { appendLog: async (_ref: unknown, line: { kind: string; fields: Record<string, unknown> }) => { written.push(line); return { shared: true }; } };
    const server = createServer({ store, now: () => new Date(T0), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 3 }), items: { host: item.ref.host, write: write as never } });
    try {
      const base = (await server.start()).url;
      const response = await fetch(`${base}/api/item/move`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key, to: "implement" }) });
      assert.equal(response.status, 200);
      assert.deepEqual(written.map((line) => [line.kind, line.fields.to]), [["answer", asked.at]]);
    } finally {
      await server.stop();
      store.close();
    }
  });

  test("when the store still reads only an earlier park's question (a lost read-back), the answer also names this park's set (#268)", async () => {
    const stale = { at: "2026-11-20T09:00:00Z", by: { id: "scopesoup", name: "scopesoup", bot: true }, question: "Triage, round 1: a rewrite.", options: [], set: "1@2026-11-20T09:00:00Z" };
    const store = openStore(":memory:");
    store.put({ ...item, needsDecision: true, openQuestions: [stale] }, "sync", T0);
    saveJobs(store, { [key]: job({ at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: "Triage: not ready.", at: T0, verdict: true } }, parks: 2 }) });
    const written: { kind: string; fields: Record<string, unknown> }[] = [];
    const write = { appendLog: async (_ref: unknown, line: { kind: string; fields: Record<string, unknown> }) => { written.push(line); return { shared: true }; } };
    const server = createServer({ store, now: () => new Date(T0), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 3 }), items: { host: item.ref.host, write: write as never } });
    try {
      const base = (await server.start()).url;
      const response = await fetch(`${base}/api/item/move`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key, to: "implement" }) });
      assert.equal(response.status, 200);
      assert.deepEqual(written.map((line) => [line.kind, line.fields.to ?? line.fields.toSet]), [["answer", stale.at], ["answer", `2@${T0}`]]);
    } finally {
      await server.stop();
      store.close();
    }
  });

  test("an answer to this park, while the store still reads only an earlier park's question, names this park's set (#268)", async () => {
    const stale = { at: "2026-11-20T09:00:00Z", by: { id: "scopesoup", name: "scopesoup", bot: true }, question: "Triage, round 1: a rewrite.", options: [], set: "1@2026-11-20T09:00:00Z" };
    const store = openStore(":memory:");
    store.put({ ...item, needsDecision: true, openQuestions: [stale] }, "sync", T0);
    saveJobs(store, { [key]: job({ at: { kind: "parked", step: "triage", parked: { as: "not-ready", reason: "Triage: not ready.", at: T0, verdict: true } }, parks: 2 }) });
    const written: { kind: string; fields: Record<string, unknown> }[] = [];
    const write = { appendLog: async (_ref: unknown, line: { kind: string; fields: Record<string, unknown> }) => { written.push(line); return { shared: true }; } };
    const server = createServer({ store, now: () => new Date(T0), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 3 }), items: { host: item.ref.host, write: write as never } });
    try {
      const base = (await server.start()).url;
      const response = await fetch(`${base}/api/answer`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key, answer: "Go on with it.", parkedAt: T0 }) });
      assert.equal(response.status, 200);
      assert.deepEqual(written.map((line) => [line.kind, line.fields.to, line.fields.toSet]), [["answer", undefined, `2@${T0}`]]);
    } finally {
      await server.stop();
      store.close();
    }
  });
});

describe("Start over, read from the log by a tick while it is still being written", () => {
  /** Presses Start over; `tick` changes the jobs once the restart is in the log, before the request goes on. */
  async function press(tick: (store: Store) => void, start: Partial<Job> = {}) {
    const asked = { at: T0, by: { id: "scopesoup", name: "scopesoup", bot: true }, question: "Metres or feet?", options: [], set: `1@${T0}` };
    const store = openStore(":memory:");
    store.put({ ...item, needsDecision: true, openQuestions: [asked], log: [{ at: T0, by: { who: "scopesoup", agent: true, machine: "laptop-a" }, kind: "session", fields: { role: "implement" } }] }, "sync", T0);
    saveJobs(store, { [key]: job({ at: { kind: "parked", step: "implement", parked: { as: "needs-decision", reason: "Metres or feet?", at: T0, byStep: true } }, parks: 1, ...start }) });
    const written: string[] = [];
    const write = { appendLog: async (_ref: unknown, line: { kind: string }) => { written.push(line.kind); if (line.kind === "edited") tick(store); return { shared: true }; } };
    const server = createServer({ store, now: () => new Date(T0), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 3 }), items: { host: item.ref.host, write: write as never } });
    try {
      const response = await fetch(`${(await server.start()).url}/api/start-over`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key }) });
      return { status: response.status, body: await response.text(), written, job: loadJobs(store)[key], moved: store.eventsOfKinds(["person.moved"], 10).length };
    } finally {
      await server.stop();
      store.close();
    }
  }

  test("the tick dropped the job for it, or has its triage running already: it is a success, and that triage is left alone", async () => {
    const dropped = await press((store) => saveJobs(store, {}));
    assert.deepEqual([dropped.status, dropped.written, dropped.job], [200, ["answer", "edited"], undefined]);
    const again = job({ startedAt: "2099-01-01T00:00:00.000Z", at: atStep("triage", { is: "running", session: "s2" }) });
    const begun = await press((store) => saveJobs(store, { [key]: again }));
    assert.deepEqual([begun.status, sessionIdOf(begun.job), begun.job?.pick], [200, "s2", undefined]);
  });

  test("the tick went on with the implementor as if the question was answered: its work is dropped, its session ended", async () => {
    const waiting = await press((store) => saveJobs(store, { [key]: job() }));
    assert.deepEqual([waiting.status, pickedFor(waiting.job, "todo"), waiting.job?.pick?.ending, waiting.moved], [200, "Ada", undefined, 1]);
    const running = await press((store) => saveJobs(store, { [key]: job({ at: atStep("implement", { is: "running", session: "s1" }) }) }));
    assert.deepEqual([running.status, pickedFor(running.job, "todo"), running.job?.pick?.ending], [200, "Ada", T0]);
  });

  test("work that must be pushed first keeps the job until it is, and the press is a success", async () => {
    const owed = await press(() => undefined, { unpushed: { since: T0, lastError: "the remote is away" } });
    assert.deepEqual([owed.status, pickedFor(owed.job, "todo"), owed.job?.unpushed], [200, "Ada", { since: T0, lastError: "the remote is away" }]);
  });

  test("one that cannot be made is still refused, with the reason", async () => {
    const queued = await press((store) => saveJobs(store, { [key]: job({ at: { kind: "parked", step: "implement", parked: { as: "queued", reason: "queued", at: T0 } } }) }));
    assert.equal(queued.status, 409);
    assert.match(queued.body, /is not started over: it is in the merge queue/);
  });
});

describe("a pick for an Item whose work runs on another machine (#156)", () => {
  const held = { ...item, holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: "2099-01-01T00:00:00Z" } };
  let lines: string[];
  let storeA: Store;
  let storeB: Store;
  let serverA: ScopeSoupServer;
  let serverB: ScopeSoupServer;
  let baseA: string;
  /** The clock of both machines, in milliseconds. */
  let clock = Date.parse(T0);
  before(async () => {
    // One requests' log, as if both machines fetched the meta ref at once.
    lines = [];
    storeA = openStore(":memory:");
    storeB = openStore(":memory:");
    storeA.put(held, "sync", T0);
    storeB.put(held, "sync", T0);
    const common = { now: () => new Date(clock), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 2 }) };
    serverA = createServer({ ...common, store: storeA, requests: memoryRequests(lines, "laptop-a", () => new Date(clock).toISOString()) });
    serverB = createServer({ ...common, store: storeB, requests: memoryRequests(lines, "laptop-b", () => new Date(clock).toISOString()) });
    baseA = (await serverA.start()).url;
    await serverB.start();
  });
  after(async () => {
    await Promise.all([serverA.stop(), serverB.stop()]);
    storeA.close();
    storeB.close();
  });
  const pageA = async () => (await (await fetch(`${baseA}/api/item?ref=${key}`)).json()) as ItemPage;
  const pickA = (body: unknown) => fetch(`${baseA}/api/item/pick`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "mira" }, body: JSON.stringify(body) });

  test("is written as a request, carried out by that machine through the same code, and its answer shows on the first board", async () => {
    // laptop-b runs the implementor on it.
    saveJobs(storeB, { [key]: job({ at: atStep("implement", { is: "running", session: "s1" }) }) });
    const before = await pageA();
    assert.equal(before.remote?.machine, "laptop-b");
    assert.deepEqual(before.moves?.todo, {});
    const asked = await pickA({ ref: key, seen: before.item.stamp, steps: [{ kind: "move", to: "todo" }] });
    assert.equal(asked.status, 202);
    assert.equal(((await asked.json()) as { requested: { for: string } }).requested.for, "laptop-b");
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.deepEqual([line.kind, line.for, line.item, line.seen, (line.by as { who: string; machine: string }).who, (line.by as { machine: string }).machine], ["pick", "laptop-b", key, before.item.stamp, "mira", "laptop-a"]);
    assert.equal(loadJobs(storeA)[key], undefined, "nothing changes on the board's own machine");
    assert.equal((await pageA()).remote?.request?.state, "pending");

    // laptop-b fetches: the pick is made there, as mira, and the running session is marked to be ended.
    assert.equal(await serverB.carryOutRequests(), 1);
    assert.equal(await serverB.carryOutRequests(), 0, "once");
    const jobB = loadJobs(storeB)[key]!;
    assert.deepEqual([pickedFor(jobB, "todo"), jobB.pick?.ending !== undefined], ["mira", true]);
    assert.equal(storeB.eventsOfKinds(["person.moved"], 10)[0]?.actor, "mira");
    const answer = JSON.parse(lines[1]!) as Record<string, unknown>;
    assert.deepEqual([answer.kind, (answer.by as { machine: string }).machine, answer.done], ["pick-done", "laptop-b", ["moved"]]);
    assert.equal((await pageA()).remote?.request?.state, "done");
  });

  test("with a stale job of the board's own machine: the pick still goes to the machine that holds the Item, and Start over is refused (#281)", async () => {
    saveJobs(storeB, { [key]: job({ at: atStep("implement", { is: "running", session: "s1" }) }) });
    const stale = job({ at: { kind: "parked", step: "implement", parked: { as: "escalated", reason: "git commit was refused", at: T0, byStep: true } } });
    saveJobs(storeA, { [key]: stale });
    const before = await pageA();
    assert.equal(before.remote?.machine, "laptop-b");
    assert.equal(before.parked?.as, "escalated");
    assert.equal(before.parked?.canStartOver, undefined, "Start over is not offered on the stale job");
    const count = lines.length;
    const asked = await pickA({ ref: key, seen: before.item.stamp, steps: [{ kind: "move", to: "todo" }] });
    assert.equal(asked.status, 202);
    assert.equal((JSON.parse(lines[count]!) as { for: string }).for, "laptop-b");
    assert.deepEqual(loadJobs(storeA)[key], stale, "the stale job here is left as it was");
    const moved = await fetch(`${baseA}/api/item/move`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "mira" }, body: JSON.stringify({ ref: key, to: "todo" }) });
    assert.equal(moved.status, 409);
    const over = await fetch(`${baseA}/api/start-over`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "mira" }, body: JSON.stringify({ ref: key }) });
    assert.equal(over.status, 409);
    assert.match(await over.text(), /"code":"ELSEWHERE".*runs on laptop-b now/);
    assert.deepEqual(loadJobs(storeA)[key], stale);
    assert.equal(await serverB.carryOutRequests(), 1);
    assert.equal(pickedFor(loadJobs(storeB)[key], "todo"), "mira");
    saveJobs(storeA, {});
  });

  test("Backlog is one request, the work dropped then the lane, and nothing changes here (#221)", async () => {
    saveJobs(storeB, { [key]: job({ at: atStep("implement", { is: "running", session: "s1" }) }) });
    const before = await pageA();
    const count = lines.length;
    const asked = await pickA({ ref: key, seen: before.item.stamp, steps: [{ kind: "move", to: "todo" }, { kind: "lane", lane: "backlog" }] });
    assert.equal(asked.status, 202);
    const line = JSON.parse(lines[count]!) as Record<string, unknown>;
    assert.deepEqual([line.seen, line.steps], [before.item.stamp, [{ kind: "move", to: "todo" }, { kind: "lane", lane: "backlog" }]]);
    assert.equal((await pageA()).item.stamp, before.item.stamp, "the lane is written there, after the drop");
    // That machine drops the work first; the lane edit then needs a writable host there (none in this test), so it is refused there.
    assert.equal(await serverB.carryOutRequests(), 1);
    assert.equal(pickedFor(loadJobs(storeB)[key], "todo"), "mira");
  });

  test("a pick made before a line that machine wrote in the same second is refused there (#291)", async () => {
    const line = (at: string, kind: string) => ({ at, by: { who: "scopesoup", agent: true, machine: "laptop-b" }, kind, fields: {} });
    const read = { ...held, log: [line(T0, "session")] };
    storeA.put(read, "sync", T0);
    storeB.put(read, "sync", T0);
    saveJobs(storeB, { [key]: job({ at: atStep("triage", { is: "running", session: "s1" }) }) });
    const page = await pageA();
    // laptop-b's triage parks in the same second: `updatedAt` is the same, the log has one more line.
    storeB.put({ ...read, log: [...read.log, line(T0, "question")] }, "sync", T0);
    saveJobs(storeB, { [key]: job({ at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage asked.", at: T0 } } }) });
    assert.equal((await pickA({ ref: key, seen: page.item.stamp, steps: [{ kind: "move", to: "triage" }] })).status, 202);
    assert.equal(await serverB.carryOutRequests(), 1);
    assert.deepEqual([(await pageA()).remote?.request?.state, (await pageA()).remote?.request?.why], ["refused", "7 changed meanwhile: look again and pick again."]);
    assert.equal(pickedFor(loadJobs(storeB)[key], "triage"), undefined, "the stale pick is not carried out");
    storeA.put(held, "sync", T0);
    storeB.put(held, "sync", T0);
  });

  test("a pick that machine refuses is written back with why; one nobody answered in time lapses and is never carried out", async () => {
    saveJobs(storeB, { [key]: job({ head: "abc" }) });
    const asked = await pickA({ ref: key, seen: itemStamp(held), steps: [{ kind: "move", to: "merge-queue" }] });
    assert.equal(asked.status, 202);
    assert.equal(await serverB.carryOutRequests(), 1);
    const refused = (await pageA()).remote?.request;
    assert.deepEqual([refused?.state, refused?.why], ["refused", "7: the merge queue runs from level 4."]);
    assert.equal(owesHandOver(loadJobs(storeB)[key]), false);

    // A request written 70 minutes ago by its own clock (laptop-b was off): it lapsed.
    const write = (id: string, at: number, by = { who: "mira", agent: false }) => memoryRequests(lines, "laptop-a", () => new Date(at).toISOString()).write({ kind: "pick", by, fields: { id, item: key, for: "laptop-b", seen: itemStamp(held), steps: [{ kind: "move", to: "todo" }] } });
    await write("old-1", clock - 70 * 60_000);
    assert.equal(await serverB.carryOutRequests(), 0);
    assert.equal((await pageA()).remote?.request?.state, "lapsed");
    assert.equal(pickedFor(loadJobs(storeB)[key], "todo"), undefined);
  });

  test("a request lapses 15 minutes after this machine first saw it, whatever the writer's clock; one dated ahead is refused; an agent's line is no request", async () => {
    saveJobs(storeB, { [key]: job() });
    // laptop-a's clock is 10 minutes behind: by its time the request is old already, by laptop-b's first sight it is new.
    await write2("skewed", clock - 10 * 60_000);
    // laptop-b was busy: it reads it, but carries it out only later, past 15 minutes from its first sight.
    assert.equal((await pageA()).remote?.request?.state, "pending");
    clock += 16 * 60_000;
    assert.equal((await pageA()).remote?.request?.state, "lapsed");
    clock -= 16 * 60_000;

    // Dated 5 minutes ahead of laptop-b's clock: refused, with why.
    await write2("ahead", clock + 5 * 60_000);
    assert.equal(await serverB.carryOutRequests(), 2);
    const refused = readAnswers().get("ahead");
    assert.match(String(refused?.why), /dated 5 minutes ahead of this machine's clock/);

    // A line an agent wrote is not a request: never carried out, and not shown.
    await write2("forged", clock, { who: "scopesoup", agent: true });
    assert.equal(await serverB.carryOutRequests(), 0);
    assert.equal(readAnswers().has("forged"), false);
  });

  test("a request taken is never carried out twice, even by a restarted server on the same store", async () => {
    saveJobs(storeB, { [key]: job() });
    await write2("once", clock);
    const again = createServer({ store: storeB, now: () => new Date(clock), port: 0, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 2 }), requests: memoryRequests(lines, "laptop-b", () => new Date(clock).toISOString()) });
    // The first server takes it (its answer is not written yet, as if it stopped there): the store remembers it.
    storeB.setValue("pickRequests.taken", JSON.stringify(["once"]));
    assert.equal(await again.carryOutRequests(), 0);
    assert.equal(pickedFor(loadJobs(storeB)[key], "todo"), undefined);
  });

  test("an answer that could not be pushed is kept and pushed at the next fetch, and the pick is not carried out again", async () => {
    saveJobs(storeB, { [key]: job() });
    await write2("flaky", clock);
    let failures = 2;
    const port = memoryRequests(lines, "laptop-b", () => new Date(clock).toISOString());
    const flaky = { ...port, write: async (line: Parameters<typeof port.write>[0]) => (failures-- > 0 ? ({ ok: false, error: "the remote kept moving" } as const) : port.write(line)) };
    const server = createServer({ store: storeB, now: () => new Date(clock), port: 0, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 2 }), requests: flaky });
    const answers = () => lines.filter((line) => line.includes('"pick-') && line.includes('"flaky"'));
    assert.equal(await server.carryOutRequests(), 1);
    assert.equal(answers().length, 0);
    assert.equal(await server.carryOutRequests(), 0, "pushed again: still failing");
    assert.equal(answers().length, 0);
    assert.equal(await server.carryOutRequests(), 1, "lands");
    assert.equal(answers().length, 1);
    assert.equal(await server.carryOutRequests(), 0);
    assert.equal(answers().length, 1, "one answer line");
    assert.equal(storeB.getValue("pickRequests.taken")?.split("flaky").length, 2, "carried out once");
  });

  const write2 = (id: string, at: number, by = { who: "mira", agent: false }) => memoryRequests(lines, "laptop-a", () => new Date(at).toISOString()).write({ kind: "pick", by, fields: { id, item: key, for: "laptop-b", seen: itemStamp(held), steps: [{ kind: "move", to: "todo" }] } });
  const readAnswers = () => new Map(lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.kind === "pick-refused" || line.kind === "pick-done").map((line) => [String(line.request), line]));
});

describe("a start over on the machine that keeps its claim only for a push it owes (#344)", () => {
  const mine = { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: "2099-01-01T00:00:00Z" };
  const worked = { ...item, holder: mine, log: [{ at: T0, by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind: "session", fields: { role: "implement", outcome: "failed" } }] };
  for (const host of ["meta branch", "issue host (no log)"] as const) {
    test(`To do lets go of the claim, and the push stays owed: ${host}`, async () => {
      const store = openStore(":memory:");
      store.put(worked, "sync", T0);
      writeOwedPushes(store, [{ item: key, branch: "scopesoup/7", error: "the remote did not answer", since: T0 }]);
      const written: string[] = [];
      const write = host === "meta branch" ? { appendLog: async (_ref: unknown, line: { kind: string; fields: Record<string, unknown> }) => { written.push(`${line.kind} ${String(line.fields.restart ?? "")}`); return { shared: true }; } } : {};
      const server = createServer({ store, now: () => new Date(T0), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", machine: "laptop-a", planning: () => ({ bugLabels: [], level: 2 }), items: { host: item.ref.host, write: write as never } });
      try {
        const base = (await server.start()).url;
        const response = await fetch(`${base}/api/item/move`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key, to: "todo" }) });
        assert.equal(response.status, 200, await response.clone().text());
        assert.match(((await response.json()) as { message: string }).message, /this machine then lets the Item go, and its unpushed work is pushed into the branch when it can be/);
        assert.deepEqual(readOwedPushes(store).map((each) => [each.branch, each.letGo]), [["scopesoup/7", true]], "still owed, its claim let go");
        assert.deepEqual(written, host === "meta branch" ? ["edited todo"] : []);
      } finally {
        await server.stop();
        store.close();
      }
    });
  }

  test("on another machine, with no request to reach the one that holds it, To do is refused with who holds it", () => {
    const theirs = { ...item, holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: "2099-01-01T00:00:00Z" } };
    assert.equal(moveWhys(input({ item: theirs, job: undefined })).todo?.why, "an agent on scopesoup on laptop-b is on it");
    assert.equal(moveWhys(input({ item, job: undefined })).todo, undefined, "with nothing held and nothing here, there is nothing to drop");
  });

  test("a push owed here does not let To do or Triage pass another machine's claim: both are refused, naming the holder", () => {
    const theirs = { ...item, holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: "2099-01-01T00:00:00Z" } };
    const whys = moveWhys(input({ item: theirs, job: undefined, owesPush: true, claimant: "scopesoup@laptop-a", level: 2 }));
    assert.equal(whys.todo?.why, "an agent on scopesoup on laptop-b is on it");
    assert.equal(whys.triage?.why, "an agent on scopesoup on laptop-b is on it");
    const own = moveWhys(input({ item: { ...item, holder: { actor: { id: "scopesoup@laptop-a", name: "scopesoup on laptop-a", bot: true }, until: "2099-01-01T00:00:00Z" } }, job: undefined, owesPush: true, claimant: "scopesoup@laptop-a", level: 2 }));
    assert.deepEqual([own.todo, own.triage], [{}, {}], "its own claim kept for the push");
  });
});

describe("a Triage ask taken back before it runs (the card's \"Triage asked\" pressed again)", () => {
  test("the rule: only a person's triage that has not started; the job is marked put back, for the tick to drop", () => {
    const backlogItem = { ...item, backlog: true as const };
    const asked = (): Job => job({ triage: undefined, at: atStep("triage"), pick: { by: "Ada", to: "triage" } });
    const jobs = { [key]: asked() };
    const done = takeBackTriage(jobs, key, input({ item: backlogItem, job: jobs[key], lane: "backlog" }), "Ada");
    assert.deepEqual(done, { ok: true, reason: "Ada took back the triage ask on 7: it does not run, and the Item stays in Backlog." });
    assert.deepEqual([pickedFor(jobs[key], "todo"), pickedFor(jobs[key], "triage")], ["Ada", undefined]);
    // Nothing asked, a triage Scope Soup chose, one that runs, and one on another machine are refused, and the job is left as it was.
    const refused = (start: Job | undefined, extra: Partial<MoveInput> = {}) => {
      const here = start ? { [key]: start } : {};
      const result = takeBackTriage(here, key, input({ item: backlogItem, job: here[key], lane: "backlog", ...extra }), "Ada");
      assert.equal(result.ok, false);
      assert.deepEqual(here[key], start);
      return result.ok ? "" : result.why;
    };
    assert.equal(refused(undefined), "no triage is asked on it");
    assert.equal(refused(job({ triage: undefined, at: atStep("triage") })), "no triage is asked on it");
    assert.equal(refused(job({ triage: undefined, at: atStep("triage", { is: "running", session: "s1" }), pick: { by: "Ada", to: "triage" } })), "its triage runs already");
    assert.equal(refused(asked(), { liveRole: "triage" }), "its triage runs already");
    assert.equal(refused(asked(), { elsewhere: "laptop-b" }), "its work runs on laptop-b");
  });

  test("POST /api/item/untriage takes it back, and Activity names the ask and its taking back; \"again\" only after an earlier triage", async () => {
    const store = openStore(":memory:");
    store.put({ ...item, backlog: true }, "sync", T0);
    const server = createServer({ store, now: () => new Date(T0), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 4 }) });
    const base = (await server.start()).url;
    try {
      const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
      assert.equal((await post("/api/item/untriage", { ref: key })).status, 409, "nothing asked yet");
      assert.equal((await post("/api/item/move", { ref: key, to: "triage" })).status, 200);
      assert.equal(pickedFor(loadJobs(store)[key], "triage"), "Ada");
      const board = (await (await fetch(`${base}/api/board`)).json()) as { lanes: { cards: { key: string; triageAsked?: true }[] }[] };
      assert.equal(board.lanes.flatMap((lane) => lane.cards).find((card) => card.key === key)?.triageAsked, true);
      const back = await post("/api/item/untriage", { ref: key });
      assert.equal(back.status, 200);
      assert.deepEqual([pickedFor(loadJobs(store)[key], "todo"), pickedFor(loadJobs(store)[key], "triage")], ["Ada", undefined]);
      const after = (await (await fetch(`${base}/api/board`)).json()) as { lanes: { cards: { key: string; triageAsked?: true }[] }[] };
      assert.equal(after.lanes.flatMap((lane) => lane.cards).find((card) => card.key === key)?.triageAsked, undefined);
      assert.equal((await post("/api/item/untriage", { ref: key })).status, 409, "taken back already");
      // An Item triaged before: asked again.
      saveJobs(store, {});
      store.put({ ...item, backlog: true, log: [{ at: T0, by: { who: "scopesoup", machine: "a", agent: true }, kind: "session", fields: { role: "triage", outcome: "succeeded" } }] }, "sync", T0);
      assert.equal((await post("/api/item/move", { ref: key, to: "triage" })).status, 200);
      const activity = (await (await fetch(`${base}/api/activity`)).json()) as { rows: { text: string; who?: string }[] };
      assert.deepEqual(activity.rows.filter((row) => row.who === "Ada").map((row) => row.text), ["Sent the Item to triage again on the board (stays in Backlog)", "Took back the triage ask", "Asked for one triage (stays in Backlog)"]);
    } finally {
      await server.stop();
      store.close();
    }
  });
});

test("taking back a parent's Triage ask takes back the asks the same press made for its open children, where those have not started", async () => {
  const parent = work(20, { title: "The parent", backlog: true });
  const kid = (n: number) => work(n, { title: `Child ${n}`, backlog: true, parent: parent.ref });
  const [a, b, c] = [kid(21), kid(22), kid(23)];
  const store = openStore(":memory:");
  for (const each of [parent, a, b]) store.put(each, "sync", T0);
  const server = createServer({ store, now: () => new Date(T0), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 4 }) });
  const base = (await server.start()).url;
  try {
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
    const seen = ((await (await fetch(`${base}/api/item?ref=${refKey(parent.ref)}`)).json()) as ItemPage).item.stamp;
    assert.equal((await post("/api/item/pick", { ref: refKey(parent.ref), seen, steps: [{ kind: "move", to: "triage" }] })).status, 200);
    assert.deepEqual([parent, a, b].map((each) => pickedFor(loadJobs(store)[refKey(each.ref)], "triage")), ["Ada", "Ada", "Ada"]);
    // A child that came later, with an ask of its own, is not the press's; one whose triage runs already is left to finish.
    store.put(c, "sync", T0);
    assert.equal((await post("/api/item/move", { ref: refKey(c.ref), to: "triage" })).status, 200);
    const jobs = loadJobs(store);
    jobs[refKey(b.ref)]!.at = atStep("triage", { is: "running", session: "s22" });
    saveJobs(store, jobs);
    const back = await post("/api/item/untriage", { ref: refKey(parent.ref) });
    assert.equal(back.status, 200);
    assert.deepEqual(((await back.json()) as { children?: unknown }).children, { taken: ["21"], stayed: [{ item: "22", why: "its triage runs already" }] });
    const after = loadJobs(store);
    assert.deepEqual([parent, a, b, c].map((each) => pickedFor(after[refKey(each.ref)], "todo") ?? (pickedFor(after[refKey(each.ref)], "triage") ? "asked" : "-")), ["Ada", "Ada", "asked", "asked"]);
  } finally {
    await server.stop();
    store.close();
  }
});
