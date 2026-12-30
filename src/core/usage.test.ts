import assert from "node:assert/strict";
import { test } from "node:test";
import type { UsageSample } from "../model/types.ts";
import { at, ref, T0 } from "./testing.ts";
import { forecastWindow } from "./forecast.ts";
import { attributeUsage, budgetAtPointer, budgetStepped, expectedAtReset, forecastLine, snapBudget, paceAt, sessionUse, shareShort, paceInView, paceLines, resetMarks, stackPlot, timeTicks, totalUse, usageBar, useShort, useWords, usageParts, usagePlot, WINDOW_MS } from "./usage.ts";
import type { UsageSession } from "./usage.ts";

const t = (minutes: number) => Date.parse(at(minutes));
const reading = (minutes: number, utilization: number, resetsInMin = 300): UsageSample => ({ at: at(minutes), windows: [{ kind: "five_hour", utilization, resetsAt: at(resetsInMin) }] });
const run = (id: number, role: UsageSession["role"], from: number, to: number | undefined, tokens?: number): UsageSession => ({
  ref: ref("session", id, "scopesoup"),
  role,
  startedAt: at(from),
  ...(to === undefined ? {} : { finishedAt: at(to) }),
  ...(tokens === undefined ? {} : { tokens }),
});
const options = { from: t(0), to: t(60) };
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test("one session that ran the whole step gets all of it", () => {
  const result = attributeUsage([reading(0, 0.1), reading(60, 0.3)], [run(1, "implement", -10, 70)], "five_hour", options);
  near(result.shares.implement, 0.2);
  near(result.shares.outside, 0);
  near(result.methods.session, 0.2);
  assert.equal(result.sessions.implement, 1);
  near(result.total, 0.2);
});

test("overlapping sessions split by run time; a session that ran half the step gets half of its share", () => {
  // 0.4 over 60 min: 0-30 only A (0.2), 30-60 A and B together (0.2, half each).
  const result = attributeUsage([reading(0, 0), reading(60, 0.4)], [run(1, "implement", 0, 60), run(2, "review", 30, 60)], "five_hour", options);
  near(result.shares.implement, 0.3);
  near(result.shares.review, 0.1);
  near(result.methods.session, 0.2);
  near(result.methods.runtime, 0.2);
  near(result.methods.tokens, 0);
});

test("overlapping sessions with token counts split by tokens per run time", () => {
  // Same run time, 3 to 1 in tokens.
  const result = attributeUsage([reading(0, 0), reading(60, 0.4)], [run(1, "implement", 0, 60, 3000), run(2, "review", 0, 60, 1000)], "five_hour", options);
  near(result.shares.implement, 0.3);
  near(result.shares.review, 0.1);
  near(result.methods.tokens, 0.4);
  // One without a count: back to run time.
  const mixed = attributeUsage([reading(0, 0), reading(60, 0.4)], [run(1, "implement", 0, 60, 3000), run(2, "review", 0, 60)], "five_hour", options);
  near(mixed.shares.review, 0.2);
  near(mixed.methods.runtime, 0.4);
});

test("idle gaps and steps with no session count as outside Scope Soup", () => {
  const result = attributeUsage([reading(0, 0.5), reading(30, 0.6), reading(60, 0.7)], [run(1, "triage", 40, 50)], "five_hour", options);
  // Step 0-30 (0.1): nobody. Step 30-60 (0.1): the session ran 10 of 30 minutes.
  near(result.shares.triage, 0.1 / 3);
  near(result.shares.outside, 0.1 + (0.1 * 2) / 3);
  near(result.total, 0.2);
});

test("a reset in the middle: what is read after it counts from the reset, and a falling number is not negative use", () => {
  // Window resets at minute 30. Before: 0.8 to 0.9 in 0-20. After: reads 0.2 at minute 50.
  const samples = [reading(0, 0.8, 30), reading(20, 0.9, 30), reading(50, 0.2, 330)];
  const result = attributeUsage(samples, [run(1, "implement", 35, 50)], "five_hour", options);
  assert.equal(result.resets, 1);
  // A reset before the span is not one of the span's.
  assert.equal(attributeUsage(samples, [], "five_hour", { from: t(35), to: t(60) }).resets, 0);
  near(result.shares.implement, 0.2 * (15 / 20));
  near(result.shares.outside, 0.1 + 0.2 * (5 / 20));
  near(result.total, 0.3);
});

test("only the part of a step inside the span counts, and an unfinished session runs to the end", () => {
  const result = attributeUsage([reading(-60, 0), reading(60, 0.4)], [run(1, "review", 20, undefined)], "five_hour", options);
  // 0.4 over 120 min; the span has the last 60 min of it (0.2), the session ran 20-60 of 0-60.
  near(result.total, 0.2);
  near(result.shares.review, 0.2 * (40 / 60));
  near(result.shares.outside, 0.2 * (20 / 60));
});

test("no readings, or readings without the window, give nothing", () => {
  const none = attributeUsage([], [run(1, "implement", 0, 60)], "seven_day", options);
  assert.equal(none.total, 0);
  assert.equal(attributeUsage([reading(0, 0.1), reading(60, 0.2)], [], "seven_day", options).readings, 0);
  assert.equal(T0.length > 0, true);
});

test("a stored session of the removed check-review role counts as review, not as an unknown role", () => {
  const old = run(1, "check-review" as UsageSession["role"], -10, 70);
  const result = attributeUsage([reading(0, 0.1), reading(60, 0.3)], [old], "five_hour", options);
  near(result.shares.review, 0.2);
  assert.equal(result.sessions.review, 1);
  assert.equal("check-review" in result.shares, false);
  near(result.total, 0.2);
});

const plot = (samples: UsageSample[], sessions: UsageSession[], steps = 6, from = t(0), to = t(60)) => usagePlot(samples, sessions, "five_hour", { from, to, steps });
const sum = (parts: Record<string, number | undefined>) => Object.values(parts).reduce<number>((x, y) => x + (y ?? 0), 0);

test("the plot rises with the readings, split the same way as the shares, and holds after the last reading", () => {
  // 0.1 at the start was used before anything was read; then 0.3 more in 0-30, a triage session ran 10-20.
  const result = plot([reading(0, 0.1), reading(30, 0.4)], [run(1, "triage", 10, 20)]);
  assert.equal(result.firstAt, at(0));
  assert.deepEqual(result.points.map((point) => point.at), [0, 10, 20, 30, 40, 50, 60].map((minutes) => at(minutes)));
  assert.deepEqual(result.points[0]!.parts, { earlier: 0.1 });
  assert.deepEqual(result.points[2]!.parts, { earlier: 0.1, outside: 0.1, triage: 0.1 });
  assert.deepEqual(result.points[3]!.parts, { earlier: 0.1, outside: 0.2, triage: 0.1 });
  assert.deepEqual(result.points[6]!.parts, result.points[3]!.parts);
  const shares = attributeUsage([reading(0, 0.1), reading(30, 0.4)], [run(1, "triage", 10, 20)], "five_hour", options).shares;
  near(result.points[6]!.parts.triage!, shares.triage);
});

test("another project's session counts under its `who`, in the shares, the sessions and the plot, not as outside (#384)", () => {
  // 0.4 over 0-60: here an implementor 0-60, another project's session 30-60 (split by run time), nobody before 0.
  const sessions = [run(1, "implement", 0, 60), { ...run(2, "implement", 30, 60), who: "project:other" }];
  const result = attributeUsage([reading(0, 0), reading(60, 0.4)], sessions, "five_hour", options);
  near(result.shares.implement, 0.3);
  near(result.shares["project:other"]!, 0.1);
  near(result.shares.outside, 0);
  assert.equal(result.sessions.implement, 1);
  assert.equal(result.sessions["project:other"], 1);
  const last = plot([reading(0, 0), reading(60, 0.4)], sessions).points.at(-1)!;
  near(last.parts["project:other"]!, 0.1);
  near(last.parts.implement!, 0.3);
});

test("the plot drops to empty at a reset, with the full level and the empty one at the reset's time", () => {
  const result = plot([reading(0, 0.5, 30), reading(20, 0.7, 30), reading(40, 0.2, 330)], []);
  assert.deepEqual(result.resets, [at(30)]);
  const atReset = result.points.filter((point) => point.at === at(30));
  // The step at minute 30 falls on the reset: full, empty, then the step's own (empty) point.
  assert.ok(atReset.length >= 2);
  near(sum(atReset[0]!.parts), 0.7);
  assert.deepEqual(atReset[1]!.parts, {});
  // After the reset only what was used since counts: 0.2 by minute 40, nothing of before.
  const forty = result.points.find((point) => point.at === at(40))!;
  assert.deepEqual(forty.parts, { outside: 0.2 });
});

test("the plot starts at the first reading inside the span, and empties at the last reading's reset when it passed", () => {
  const late = plot([reading(30, 0.2, 45), reading(40, 0.3, 45)], [], 3);
  assert.equal(late.points[0]!.at, at(30));
  assert.deepEqual(late.resets, [at(45)]);
  assert.deepEqual(late.points.at(-1)!.parts, {});
  assert.deepEqual(plot([], []), { points: [], resets: [] });
});

test("the forecast line runs from now to full and on to the reset, or to the level expected at the reset", () => {
  const now = t(0);
  assert.deepEqual(forecastLine(now, 0.6, t(120), { outcome: "used_up", at: at(60) }), [
    { at: at(0), value: 0.6 },
    { at: at(60), value: 1 },
    { at: at(120), value: 1 },
  ]);
  assert.deepEqual(forecastLine(now, 0.3, t(120), { outcome: "lasts", atReset: 0.5 }), [
    { at: at(0), value: 0.3 },
    { at: at(120), value: 0.5 },
  ]);
  assert.deepEqual(forecastLine(now, 0.3, t(120), undefined), []);
  assert.deepEqual(forecastLine(now, 0.3, t(-5), { outcome: "lasts", atReset: 0.5 }), []);
});

test("time ticks fall on whole local hours or midnights, at a step that keeps the labels apart", () => {
  const utc = () => 0;
  const day = Date.parse("2026-11-20T00:00:00.000Z");
  const hours = timeTicks(day + 30 * 60_000, day + 5.5 * 3600_000, 10, utc);
  assert.deepEqual(hours.map((tick) => tick.label), ["01:00", "02:00", "03:00", "04:00", "05:00"]);
  // A day with room for 8 labels: every 3 hours; the midnight says its day.
  assert.deepEqual(timeTicks(day, day + 24 * 3600_000 - 1, 8, utc).map((tick) => tick.label), ["Fri 20", "03:00", "06:00", "09:00", "12:00", "15:00", "18:00", "21:00"]);
  // Local time two hours ahead of UTC: the ticks are on its hours.
  const ahead = timeTicks(day, day + 3 * 3600_000, 10, () => 2 * 3600_000);
  assert.deepEqual(ahead.map((tick) => [tick.at - day, tick.label]), [[0, "02:00"], [3600_000, "03:00"], [7200_000, "04:00"], [10_800_000, "05:00"]]);
  // A week by days with weekday names (2026-11-20 is a Friday), 30 days by dates at a wider step.
  assert.deepEqual(timeTicks(day, day + 3 * 24 * 3600_000 - 1, 4, utc).map((tick) => tick.label), ["Fri 20", "Sat 21", "Sun 22"]);
  const month = timeTicks(day - 30 * 24 * 3600_000, day, 8, utc);
  assert.ok(month.length <= 8 && month.length >= 4, `${month.length} labels`);
  assert.match(month[0]!.label, /^\d{1,2} (Oct|Nov)$/);
});

test("the plot's parts stack bottom to top in the order given, and a part never used gets no band", () => {
  const points = [
    { at: at(0), parts: { implement: 0.2 } },
    { at: at(10), parts: { implement: 0.3, outside: 0.1 } },
  ];
  assert.deepEqual(stackPlot(points, ["implement", "review", "outside"]), [
    { key: "implement", lo: [0, 0], hi: [0.2, 0.3] },
    { key: "outside", lo: [0.2, 0.3], hi: [0.2, 0.4] },
  ]);
});

test("usageParts: over several windows the shares are of all use and sum to 100, with the windows' worth", () => {
  const shares = { implement: 4.66, review: 2.0, triage: 1.01, outside: 0.5 };
  const parts = usageParts({ total: 8.17, resets: 7, shares }, ["implement", "review", "triage", "outside"]);
  assert.equal(parts.several, true);
  assert.equal(parts.windows, 8);
  assert.deepEqual(parts.percents, { implement: 57, review: 25, triage: 12, outside: 6 });
  assert.equal(Object.values(parts.percents).reduce((sum, each) => sum + each, 0), 100);
  // Thirds do not round to 100 by themselves: the largest remainders take the spare points.
  const thirds = usageParts({ total: 3, resets: 2, shares: { implement: 1, review: 1, triage: 1, outside: 0 } }, ["implement", "review", "triage"]);
  assert.deepEqual(thirds.percents, { implement: 34, review: 33, triage: 33 });
});

test("usageParts: one window keeps its own shares; a small total is still one window's worth", () => {
  const one = usageParts({ total: 0.4, resets: 0, shares: { implement: 0.4, review: 0, triage: 0, outside: 0 } }, ["implement"]);
  assert.equal(one.several, false);
  assert.deepEqual(one.percents, {});
  assert.equal(one.windows, 1);
  assert.equal(usageParts({ total: 0, resets: 1, shares: { implement: 0, review: 0, triage: 0, outside: 0 } }, ["implement"]).several, false);
});

test("resetMarks keeps resets inside the span and the coming one, in order, without doubles", () => {
  const from = Date.parse("2026-01-01T00:00:00Z");
  const to = Date.parse("2026-01-08T00:00:00Z");
  const marks = resetMarks(["2026-01-05T10:00:00Z", "2025-12-31T00:00:00Z", "2026-01-03T00:00:00Z", "2026-01-05T10:00:20Z", "2026-01-09T00:00:00Z", "nonsense"], from, to);
  assert.deepEqual(marks.map((ms) => new Date(ms).toISOString()), ["2026-01-03T00:00:00.000Z", "2026-01-05T10:00:00.000Z"]);
  assert.deepEqual(resetMarks([], from, to), []);
});

test("paceLines run from 0 at the window's start to the level at its reset", () => {
  const reset = Date.parse("2026-01-08T00:00:00Z");
  const [segment] = paceLines([reset], WINDOW_MS.seven_day, 0.8);
  assert.equal(segment!.from, Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(segment!.to, reset);
  assert.equal(segment!.level, 0.8);
  assert.equal(paceAt(segment!, segment!.from), 0);
  assert.ok(Math.abs(paceAt(segment!, Date.parse("2026-01-04T12:00:00Z"))! - 0.4) < 1e-9);
  assert.equal(paceAt(segment!, reset), 0.8);
  assert.equal(paceAt(segment!, reset + 1), undefined);
  assert.equal(paceAt(segment!, segment!.from - 1), undefined);
});

test("paceLines for the 5-hour window and a budget outside 0 to 1: above 1 the line ends where it reaches a full window", () => {
  const reset = Date.parse("2026-01-01T15:00:00Z");
  const [a, b] = paceLines([reset - 5 * 3600_000, reset], WINDOW_MS.five_hour, 1.4);
  assert.equal(a!.from, reset - 10 * 3600_000);
  assert.equal(b!.level, 1);
  assert.equal(b!.to, b!.from + (5 * 3600_000) / 1.4);
  // The slope is the budget's: half the window gone is 70 % at 140 %.
  assert.ok(Math.abs(paceAt(b!, reset - 2.5 * 3600_000)! - 0.7) < 1e-9);
  assert.equal(paceLines([reset], WINDOW_MS.five_hour, -1)[0]!.level, 0);
  assert.deepEqual(paceLines([], WINDOW_MS.five_hour, 0.5), []);
});

test("paceInView: the weekly window's pace line shows when its reset is past the plot's edge", () => {
  const from = Date.parse("2026-01-01T00:00:00Z");
  const edge = Date.parse("2026-01-08T00:00:00Z") + 3.5 * 24 * 3600_000;
  // A reset passed in the span, and the coming one 5 days after the plot's edge's "now".
  const passed = "2026-01-03T00:00:00Z";
  const coming = Date.parse("2026-01-13T00:00:00Z");
  assert.equal(resetMarks([passed, coming], from, edge).length, 1);
  const pace = paceInView([passed, coming], from, edge, WINDOW_MS.seven_day, 0.7);
  assert.deepEqual(pace.map((segment) => segment.to), [Date.parse(passed), coming]);
  // A window that starts after the edge is not in view; one that ended before the span is not either.
  assert.deepEqual(paceInView([coming + WINDOW_MS.seven_day], from, edge, WINDOW_MS.seven_day, 0.7), []);
  assert.deepEqual(paceInView(["2025-12-20T00:00:00Z"], from, edge, WINDOW_MS.seven_day, 0.7), []);
});

test("a week of readings: the weekly forecast line continues the slope the plot shows over the last day", () => {
  // Hourly readings since the weekly reset, rising faster in the last day; a session ran in each of those hours' first half.
  const hour = 60;
  const week = (minutes: number, utilization: number): UsageSample => ({ at: at(minutes), windows: [{ kind: "seven_day", utilization, resetsAt: at(36 * hour) }] });
  const samples: UsageSample[] = [];
  for (let minutes = -132 * hour; minutes <= 0; minutes += hour) {
    const level = minutes <= -24 * hour ? 0.02 * ((minutes + 132 * hour) / (108 * hour)) : 0.02 + 0.24 * ((minutes + 24 * hour) / (24 * hour));
    samples.push(week(minutes, Math.round(level * 10_000) / 10_000));
  }
  const sessions = Array.from({ length: 24 }, (_, index) => run(index + 1, "implement", -24 * hour + index * hour, -24 * hour + index * hour + 30));
  const now = new Date(t(0));
  const forecast = forecastWindow(samples, "seven_day", now, { paused: false, workReady: true }) ?? undefined;
  const line = forecastLine(t(0), 0.26, t(36 * hour), forecast);
  const plotted = usagePlot(samples, sessions, "seven_day", { from: t(-7 * 24 * hour), to: t(0), steps: 132 });
  const level = (point: (typeof plotted.points)[number]) => Object.values(point.parts).reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const dayAgo = plotted.points.find((point) => point.at === at(-24 * hour))!;
  const plotSlope = (level(plotted.points.at(-1)!) - level(dayAgo)) / (24 * 3600_000);
  const lineSlope = (line[1]!.value - line[0]!.value) / (Date.parse(line[1]!.at) - Date.parse(line[0]!.at));
  assert.ok(Math.abs(lineSlope - plotSlope) / plotSlope < 0.01, `forecast ${lineSlope} against plot ${plotSlope}`);
});

test("usageBar: the used part is split by role, the forecast follows it and turns to warning past the limit", () => {
  const keys = ["earlier", "implement", "review"] as const;
  const bar = usageBar({ earlier: 0.1, implement: 0.2, review: 0.1 }, 0.4, keys, 0.8, 0.9);
  assert.deepEqual(bar.used.map((each) => [each.key, round(each.from), round(each.to)]), [["earlier", 0, 0.1], ["implement", 0.1, 0.3], ["review", 0.3, 0.4]]);
  assert.deepEqual(bar.forecast.map((each) => [round(each.from), round(each.to), each.warn]), [[0.4, 0.8, false], [0.8, 0.9, true]]);
  assert.deepEqual(bar.reserve, { from: 0.8, to: 1 });
});

test("usageBar: parts are scaled to the reading, and what they leave out is earlier", () => {
  const over = usageBar({ implement: 0.6, review: 0.6 }, 0.6, ["implement", "review"], undefined, undefined);
  assert.deepEqual(over.used.map((each) => [each.key, round(each.from), round(each.to)]), [["implement", 0, 0.3], ["review", 0.3, 0.6]]);
  const under = usageBar({ implement: 0.2 }, 0.5, ["implement"], undefined, undefined);
  assert.deepEqual(under.used.map((each) => [each.key, round(each.from), round(each.to)]), [["implement", 0, 0.2], ["earlier", 0.2, 0.5]]);
  assert.deepEqual(under.forecast, []);
  assert.equal(under.reserve, undefined);
});

test("useWords and totalUse: dollars, an allowance's unit, the windows as an estimate; totals by kind", () => {
  assert.equal(useWords({ kind: "usd", usd: 1.418 }), "$1.42");
  assert.equal(useWords({ kind: "allowance", used: 1, unit: "premium requests" }), "1 premium request");
  assert.equal(useWords({ kind: "allowance", used: 2.25, unit: "premium requests" }), "2.3 premium requests");
  assert.equal(useWords({ kind: "windows", five_hour: 0.12, seven_day: 0.004 }), "≈ 12 % of 5 h · 0.4 % of week");
  assert.equal(useWords({ kind: "windows", seven_day: 0.0001 }), "≈ under 0.1 % of week");
  // The readings showed no rise while it ran: it still did work (#518).
  assert.equal(useWords({ kind: "windows", five_hour: 0, seven_day: 0 }), "≈ under 0.1 % of 5 h · under 0.1 % of week");
  assert.equal(useShort({ kind: "windows", five_hour: 0 }), "5 h: <0.1 %");
  assert.equal(useWords({ kind: "windows" }), "");
  assert.equal(useShort({ kind: "windows", five_hour: 0.01, seven_day: 0.0001 }), "5 h: 1.0 % · week: <0.1 %");
  assert.equal(useShort({ kind: "usd", usd: 1.418 }), "$1.42");
  assert.equal(useShort({ kind: "windows" }), "");
  assert.deepEqual(totalUse([{ kind: "windows", five_hour: 0.1 }, undefined, { kind: "usd", usd: 1 }, { kind: "windows", five_hour: 0.05, seven_day: 0.01 }, { kind: "usd", usd: 0.5 }]), [
    { kind: "windows", five_hour: 0.15000000000000002, seven_day: 0.01 },
    { kind: "usd", usd: 1.5 },
  ]);
});

test("usageBar: with earlier among the keys, what the parts leave out joins it where it stands: the bar starts with it", () => {
  const keys = ["earlier", "outside", "implement"] as const;
  const bar = usageBar({ earlier: 0.1, outside: 0.1, implement: 0.2 }, 0.6, keys, undefined, undefined);
  assert.deepEqual(bar.used.map((each) => [each.key, round(each.from), round(each.to)]), [["earlier", 0, 0.3], ["outside", 0.3, 0.4], ["implement", 0.4, 0.6]]);
  const none = usageBar({ implement: 0.2 }, 0.5, keys, undefined, undefined);
  assert.deepEqual(none.used.map((each) => [each.key, round(each.from), round(each.to)]), [["earlier", 0, 0.3], ["implement", 0.3, 0.5]]);
});

test("usageBar: past the limit already, the whole forecast warns; a forecast below the used level adds nothing; no reserve gives no hatch", () => {
  const bar = usageBar({ outside: 0.9 }, 0.9, ["outside"], 0.8, 1);
  assert.deepEqual(bar.forecast.map((each) => [round(each.from), round(each.to), each.warn]), [[0.9, 1, true]]);
  assert.deepEqual(usageBar({}, 0.5, [], 0.8, 0.3).forecast, []);
  assert.equal(usageBar({}, 0.5, [], 1, 0.7).reserve, undefined);
  assert.deepEqual(usageBar({}, 0.5, [], 1, 0.7).forecast.map((each) => each.warn), [false]);
});

test("expectedAtReset: used up is full, lasts is the expected level", () => {
  assert.equal(expectedAtReset(0.4, undefined), undefined);
  assert.equal(expectedAtReset(0.4, { outcome: "used_up" }), 1);
  assert.equal(expectedAtReset(0.4, { outcome: "lasts", atReset: 0.7 }), 0.7);
  assert.equal(expectedAtReset(0.4, { outcome: "lasts" }), 0.4);
});

test("snapBudget: from 0 to 2 in steps of 0.05", () => {
  assert.equal(snapBudget(-0.2), 0);
  assert.equal(snapBudget(0.14), 0.15);
  assert.equal(snapBudget(0.12), 0.1);
  assert.equal(snapBudget(1.5), 1.5);
  assert.equal(snapBudget(2.4), 2);
});

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

test("a small drop under one reset time is no reset: no mark, no extra pace line, the level holds", () => {
  const samples = [reading(0, 0.03), reading(10, 0.02), reading(20, 0.04)];
  const attribution = attributeUsage(samples, [], "five_hour", options);
  assert.equal(attribution.resets, 0);
  near(attribution.total, 0.01);
  const result = plot(samples, []);
  near(sum(result.points[result.points.length - 1]!.parts), 0.04);
  assert.deepEqual(result.resets, []);
  assert.equal(paceLines(resetMarks(result.resets, t(0), t(60)), WINDOW_MS.five_hour, 1).length, 0);
});

test("a reading after the reset time with a new one gives exactly one reset, at the old reset time", () => {
  const samples = [reading(0, 0.6, 30), reading(20, 0.7, 30), reading(40, 0.1, 330), reading(50, 0.09, 330)];
  assert.equal(attributeUsage(samples, [], "five_hour", options).resets, 1);
  assert.deepEqual(plot(samples, []).resets, [at(30)]);
});

test("a later reset time is a reset even when the reading did not fall", () => {
  const samples = [reading(0, 0.1, 300), reading(20, 0.3, 600)];
  assert.equal(attributeUsage(samples, [], "five_hour", options).resets, 1);
});

test("sessionUse: what each session used of the window, for the sessions the readings cover", () => {
  // 0.4 over 60 min: A alone 0-30 (0.2), A and B 30-60 (0.1 each); C began before the first reading, D runs on.
  const sessions = [run(1, "implement", 0, 60), run(2, "review", 30, 60), run(3, "triage", -10, 20), run(4, "triage", 50, undefined)];
  const used = sessionUse([reading(0, 0), reading(60, 0.4)], sessions, "five_hour", options);
  assert.deepEqual([...used.keys()].sort(), ["scopesoup:session:1", "scopesoup:session:2"]);
  // C ran 0-20 beside A, D 50-60 beside A and B: they take parts too, but are not covered, so they are not listed.
  const a = used.get("scopesoup:session:1")!;
  const b = used.get("scopesoup:session:2")!;
  assert.ok(a > b && b > 0, `${a} ${b}`);
  assert.equal(sessionUse([], [run(1, "implement", 0, 60)], "five_hour", options).size, 0);
});

test("budgetAtPointer: the far end of the bar or past it is no cap (null), as the end of Settings' slider is", () => {
  assert.equal(budgetAtPointer(0.5), 0.5);
  assert.equal(budgetAtPointer(0.99), 1);
  assert.equal(budgetAtPointer(1), null);
  assert.equal(budgetAtPointer(1.6), null);
  assert.equal(budgetAtPointer(-0.3), 0);
});

test("budgetStepped: past 200 % is no cap, and a step down from no cap lands on 200 %", () => {
  assert.equal(budgetStepped(1.95, 0.05), 2);
  assert.equal(budgetStepped(2, 0.05), null);
  assert.equal(budgetStepped(0.5, 3), null);
  assert.equal(budgetStepped(null, 0.05), null);
  assert.equal(budgetStepped(null, -0.05), 1.95);
  assert.equal(budgetStepped(null, -2), 0);
  assert.equal(budgetStepped(0.1, -2), 0);
});

test("a share for the Usage tab's tables says some use too small to show as a number, not 0 %", () => {
  assert.equal(shareShort(0.00011), "<0.1 %");
  assert.equal(shareShort(0), "0 %");
  assert.equal(shareShort(0.004), "0.4 %");
  assert.equal(shareShort(0.27), "27 %");
});
