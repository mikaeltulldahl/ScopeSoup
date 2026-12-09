import assert from "node:assert/strict";
import { test } from "node:test";
import { batchProgress, estimateFor, isLikelyStuck, progressFraction, runProgress } from "./estimates.ts";
import { at, batch, member, passed, run, T0 } from "./testing.ts";
import { refKey } from "../model/types.ts";
import type { Batch, Run } from "../model/types.ts";

const now = new Date(T0);
const byKey = (runs: Run[]) => new Map(runs.map((each) => [refKey(each.ref), each]));

test("estimate is the mean of the last ten passed runs of the same pipeline", () => {
  const runs: Run[] = [];
  // Twelve passed runs: the two oldest (60 min) must be ignored.
  for (let i = 0; i < 12; i++) runs.push(passed(i, i < 2 ? 60 : 6, at(-100 + i)));
  runs.push(passed("other", 30, at(-1), "light check"));
  runs.push(run("failed", { status: "failed", startedAt: at(-50), finishedAt: at(-1) }));
  runs.push(run("running", { status: "running", startedAt: at(-500) }));
  assert.equal(estimateFor("full suite", runs), 6 * 60_000);
  assert.equal(estimateFor("light check", runs), 30 * 60_000);
});

test("no history gives no estimate; zero durations are dropped", () => {
  assert.equal(estimateFor("full suite", []), null);
  assert.equal(estimateFor("full suite", [run(1, { status: "passed", startedAt: T0, finishedAt: T0 }), run(2, { status: "passed" })]), null);
});

test("progress is elapsed over estimate, capped at 0.99", () => {
  assert.equal(progressFraction(3, 6), 0.5);
  assert.equal(progressFraction(60, 6), 0.99);
  const history = [passed("h", 6, at(-60))];
  const half = runProgress(run(1, { status: "running", startedAt: at(-3) }), history, now);
  assert.equal(half.state, "running");
  assert.equal(half.fraction, 0.5);
  assert.equal(half.remainingMs, 3 * 60_000);
  assert.equal(half.etaAt, at(3));
  assert.equal(half.words, "3 min of ~6 min");
  const over = runProgress(run(2, { status: "running", startedAt: at(-8) }), history, now);
  assert.equal(over.fraction, 0.99);
  assert.equal(over.remainingMs, undefined);
  assert.equal(over.overByMs, 2 * 60_000);
  assert.equal(over.likelyStuck, false);
});

test("a run with no history is indeterminate, unless the host has its own estimate", () => {
  const bare = runProgress(run(1, { status: "running", startedAt: at(-3) }), [], now);
  assert.equal(bare.state, "indeterminate");
  assert.equal(bare.fraction, undefined);
  const hosted = runProgress(run(2, { status: "running", startedAt: at(-3), estimateMs: 12 * 60_000 }), [], now);
  assert.equal(hosted.fraction, 0.25);
});

test("a queued run waits for a runner; it is not a slow run", () => {
  const progress = runProgress(run(1, { status: "queued", createdAt: at(-2) }), [passed("h", 6)], now);
  assert.equal(progress.state, "waiting-for-runner");
  assert.equal(progress.fraction, undefined);
  assert.equal(progress.words, "waiting for a runner (2 min)");
});

test("likely stuck needs an absolute minimum besides the factor: a check of seconds is not stuck in its first two minutes", () => {
  assert.equal(isLikelyStuck(3_498, 246), false);
  assert.equal(isLikelyStuck(25_000, 2_000), false);
  assert.equal(isLikelyStuck(119_000, 2_000), false);
  assert.equal(isLikelyStuck(121_000, 2_000), true);
  // The factor still rules a long check: ten times half an hour.
  assert.equal(isLikelyStuck(4 * 3_600_000, 30 * 60_000), false);
  assert.equal(isLikelyStuck(5.1 * 3_600_000, 30 * 60_000), true);
});

test("an estimate under a second is never shown as ~0 s", () => {
  const progress = runProgress(run(1, { status: "running", startedAt: new Date(now.getTime() - 3_500).toISOString() }), [run("h", { status: "passed", startedAt: T0, finishedAt: new Date(now.getTime() + 246).toISOString() })], now);
  assert.equal(progress.estimateMs, 246);
  assert.equal(progress.likelyStuck, false);
  assert.equal(progress.words, "4 s of ~1 s, over by 3 s");
});

test("likely stuck beyond ten times the estimate, or a day without one", () => {
  const minute = 60_000;
  assert.equal(isLikelyStuck(60 * minute, 6 * minute), false);
  assert.equal(isLikelyStuck(61 * minute, 6 * minute), true);
  assert.equal(isLikelyStuck(23 * 3_600_000, null), false);
  assert.equal(isLikelyStuck(25 * 3_600_000, null), true);
  const stuck = runProgress(run(1, { status: "running", startedAt: at(-61) }), [passed("h", 6, at(-100))], now);
  assert.equal(stuck.likelyStuck, true);
  assert.match(stuck.words, /likely stuck/);
});

test("a finished run reports how long it took", () => {
  assert.equal(runProgress(passed(1, 5), [], now).words, "passed in 5 min");
});

test("batch ETA is the largest remaining time, only once every run has started", () => {
  const history = [passed("h1", 6, at(-60)), passed("h2", 10, at(-60), "browser suite")];
  const a = run("a", { status: "running", startedAt: at(-4) });
  const b = run("b", { status: "running", startedAt: at(-1), pipeline: "browser suite" });
  const both = batch(1, [member(1)], { runs: [a.ref, b.ref] });
  const progress = batchProgress(both, byKey([a, b]), history, [], now);
  assert.equal(progress.remainingMs, 9 * 60_000);
  assert.equal(progress.etaAt, at(9));
  assert.equal(progress.estimateMs, 10 * 60_000);

  const queued = run("b", { status: "queued", createdAt: at(-1), pipeline: "browser suite" });
  const partly = batchProgress(both, byKey([a, queued]), history, [], now);
  assert.equal(partly.state, "running");
  assert.equal(partly.etaAt, undefined);

  const waiting = batchProgress(batch(2, [member(1)], { runs: [queued.ref] }), byKey([queued]), history, [], now);
  assert.equal(waiting.state, "waiting-for-runner");
});

test("a batch with no history is indeterminate and has no ETA; a bisecting batch follows its probe", () => {
  const a = run("a", { status: "running", startedAt: at(-4) });
  const bare = batchProgress(batch(1, [member(1)], { runs: [a.ref] }), byKey([a]), [], [], now);
  assert.equal(bare.state, "indeterminate");
  assert.equal(bare.etaAt, undefined);

  const old = run("old", { status: "failed", startedAt: at(-20), finishedAt: at(-12) });
  const probe = run("p", { status: "running", startedAt: at(-2) });
  const bisecting = batch(2, [member(1), member(2)], { status: "bisecting", runs: [old.ref], probes: [{ prefix: 1, status: "running", run: probe.ref }] });
  const progress = batchProgress(bisecting, byKey([old, probe]), [passed("h", 8, at(-60))], [], now);
  assert.equal(progress.fraction, 0.25);
  assert.equal(batchProgress(batch(3, [], { status: "merged" }), new Map(), [], [], now).state, "finished");
});

test("a batch checked on this machine is measured and estimated as a whole: from its start to its merge", () => {
  // Merged batches of 6 s each (the check itself 0.25 s), checked locally: no runs, probes with their times.
  const done = (id: number, over: Partial<Batch> = {}) =>
    batch(id, [member(id, "merged")], { status: "merged", startedAt: at(-30 + id), finishedAt: new Date(Date.parse(at(-30 + id)) + 6_000).toISOString(), probes: [{ prefix: 1, status: "passed", startedAt: at(-30 + id), ms: 250 }], ...over });
  const merged = [done(1), done(2), done(3)];
  // A batch that bisected or reran, a reused result and one with host runs do not count.
  merged.push(done(4, { finishedAt: at(-1), probes: [{ prefix: 1, status: "failed", startedAt: at(-20) }, { prefix: 1, status: "passed", startedAt: at(-19) }] }));
  merged.push(done(5, { probes: [{ prefix: 1, status: "passed", reused: true }] }));
  merged.push(done(6, { probes: [{ prefix: 1, status: "passed", rerun: true }] }));
  const testing = batch(7, [member(7)], { startedAt: new Date(now.getTime() - 3_500).toISOString(), probes: [{ prefix: 1, status: "running", startedAt: new Date(now.getTime() - 3_000).toISOString() }] });
  const progress = batchProgress(testing, new Map(), [], [...merged, testing], now);
  assert.equal(progress.state, "running");
  assert.equal(progress.estimateMs, 6_000);
  // The clock is the batch's start, also once the check is over and the merge goes on: it does not jump.
  assert.equal(progress.elapsedMs, 3_500);
  assert.equal(progress.startedAt, testing.startedAt);
  assert.equal(progress.likelyStuck, false);
  assert.equal(progress.words, "4 s of ~6 s");
  const checked = { ...testing, probes: [{ prefix: 1, status: "passed" as const, startedAt: testing.startedAt, finishedAt: now.toISOString(), ms: 250 }] };
  assert.equal(batchProgress(checked, new Map(), [], [...merged, checked], now).startedAt, testing.startedAt);

  const alone = batchProgress(testing, new Map(), [], [testing], now);
  assert.equal(alone.state, "indeterminate");
});

test("a batch that spanned a sleep does not move the estimate, and a batch that bisects is measured per check", () => {
  const done = (id: number, seconds: number) =>
    batch(id, [member(id, "merged")], { status: "merged", startedAt: at(-300 + id), finishedAt: new Date(Date.parse(at(-300 + id)) + seconds * 1000).toISOString(), probes: [{ prefix: 1, status: "passed", startedAt: at(-300 + id), finishedAt: new Date(Date.parse(at(-300 + id)) + 2_000).toISOString() }] });
  const history = [...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) => done(id, 6)), done(10, 8 * 3600)];
  const testing = batch(11, [member(11)], { startedAt: new Date(now.getTime() - 3_000).toISOString() });
  assert.equal(batchProgress(testing, new Map(), [], [...history, testing], now).estimateMs, 6_000);
  // Bisecting: the clock is the check that runs now (2 min ago), against the median of the earlier checks (2 s), not the batch's start.
  const bisecting = batch(12, [member(12), member(13)], { status: "bisecting", startedAt: at(-30), probes: [{ prefix: 2, status: "failed", startedAt: at(-30), finishedAt: at(-20) }, { prefix: 1, status: "running", startedAt: new Date(now.getTime() - 5_000).toISOString() }] });
  const progress = batchProgress(bisecting, new Map(), [], [...history, bisecting], now);
  assert.equal(progress.elapsedMs, 5_000);
  assert.equal(progress.estimateMs, 2_000);
  assert.equal(progress.likelyStuck, false);
});

test("what the bar says of batches of 6 s (a check of 0.3 s), 26 s (20 s) and 10 min on this machine", () => {
  const words = (seconds: number, elapsedMs: number) => {
    const history = [1, 2, 3].map((id) => batch(id, [member(id, "merged")], { status: "merged", startedAt: at(-30 + id), finishedAt: new Date(Date.parse(at(-30 + id)) + seconds * 1000).toISOString(), probes: [{ prefix: 1, status: "passed", ms: 100 }] }));
    const testing = batch(9, [member(9)], { startedAt: new Date(now.getTime() - elapsedMs).toISOString() });
    return batchProgress(testing, new Map(), [], [...history, testing], now);
  };
  assert.equal(words(6, 3_000).words, "3 s of ~6 s");
  assert.equal(words(6, 3_000).likelyStuck, false);
  assert.equal(words(26, 40_000).words, "40 s of ~26 s, over by 14 s");
  assert.equal(words(26, 40_000).likelyStuck, false);
  assert.equal(words(630, 15 * 60_000).words, "15 min of ~11 min, over by 5 min");
  assert.equal(words(630, 15 * 60_000).likelyStuck, false);
  assert.equal(words(630, 120 * 60_000).likelyStuck, true);
});
