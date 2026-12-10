// The split of a window's rise by the machine's tokens (decision 228): `localTokens` and the token path of `splitRise`.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { UsageSample } from "../model/types.ts";
import { localTokens, withoutRuns } from "./localTokens.ts";
import type { LocalRequest } from "./localTokens.ts";
import { at, ref } from "./testing.ts";
import { attributeUsage, sessionUse, usagePlot } from "./usage.ts";
import type { UsageSession } from "./usage.ts";

const t = (minutes: number) => Date.parse(at(minutes));
const reading = (minutes: number, utilization: number): UsageSample => ({ at: at(minutes), windows: [{ kind: "five_hour", utilization, resetsAt: at(300) }] });
const run = (id: number, from: number, to: number | undefined, agentSession?: string, extra: Partial<UsageSession> = {}): UsageSession => ({
  ref: ref("session", id, "scopesoup"), role: "triage", startedAt: at(from),
  ...(to === undefined ? {} : { finishedAt: at(to) }), ...(agentSession ? { agentSession } : {}), ...extra,
});
/** A request every `every` minutes from `from` to `to`, each of `weight`. */
const requests = (session: string, from: number, to: number, every: number, weight: number): LocalRequest[] => {
  const list: LocalRequest[] = [];
  for (let minute = from; minute <= to; minute += every) list.push({ at: t(minute), session, weight });
  return list;
};
const cover = { from: t(-600), to: t(600) };
const near = (actual: number | undefined, expected: number) => assert.ok(Math.abs((actual ?? 0) - expected) < 1e-9, `${actual} is not ${expected}`);

test("the index sums each session's and every session's weight in (from, to]", () => {
  const local = localTokens([...requests("a", 0, 10, 1, 1), ...requests("b", 5, 6, 1, 10)], cover);
  near(local.total(t(0), t(10)), 10 + 20);
  near(local.of("a", t(0), t(10)), 10);
  near(local.of("b", t(4), t(5)), 10);
  near(local.of("b", t(5), t(5)), 0);
  near(local.of("nobody", t(0), t(10)), 0);
  assert.equal(local.knows("b"), true);
  assert.equal(local.knows("nobody"), false);
  // Without a session's runs: an API key's tokens are no one's share.
  const without = withoutRuns(local, [{ session: "b", from: t(0), to: t(5) }]);
  near(without.total(t(0), t(10)), 20);
});

test("a short session beside a long busy session outside Scope Soup gets only its tokens' share (the trial's haiku triage)", () => {
  // The readings come with the triage's stream: one at its start, one at its end, a point apart. Meanwhile a person's own sessions
  // on the same account ran on opus all along, at about 40 times the triage's weight.
  const samples = [reading(0, 0.3), reading(1, 0.31)];
  const triage = run(1, 0, 1, "triage-agent");
  const local = localTokens([...requests("triage-agent", 0.5, 1, 0.5, 0.001), ...requests("person-agent", -60, 60, 0.25, 0.01)], cover);
  // By run time the triage alone ran, so it got the whole point.
  near(sessionUse(samples, [triage], "five_hour", { from: t(-10), to: t(10) }).get("scopesoup:session:1"), 0.01);
  // By tokens: 0.002 of the stretch's 0.002 + 0.04.
  const used = sessionUse(samples, [triage], "five_hour", { from: t(-10), to: t(10), local }).get("scopesoup:session:1")!;
  near(used, (0.01 * 0.002) / 0.042);
  assert.ok(used < 0.001);
  const result = attributeUsage(samples, [triage], "five_hour", { from: t(-10), to: t(10), local });
  near(result.shares.triage, used);
  near(result.shares.outside, 0.01 - used);
  near(result.methods.tokens, used);
  near(result.methods.outside, 0.01 - used);
});

test("each session gets its own tokens, another project's under its project, and the rest is outside", () => {
  const samples = [reading(0, 0), reading(60, 0.6)];
  const sessions = [run(1, 0, 60, "mine"), run(2, 0, 60, "theirs", { who: "project:other", role: "implement" })];
  const local = localTokens([...requests("mine", 1, 60, 1, 1), ...requests("theirs", 1, 30, 1, 2), ...requests("person", 1, 60, 1, 1)], cover);
  const result = attributeUsage(samples, sessions, "five_hour", { from: t(0), to: t(60), local });
  // Weights 60, 60 and 60.
  near(result.shares.triage, 0.2);
  near(result.shares["project:other"], 0.2);
  near(result.shares.outside, 0.2);
  // The plot splits it the same.
  const plot = usagePlot(samples, sessions, "five_hour", { from: t(0), to: t(60), steps: 1, local });
  const last = plot.points.at(-1)!;
  near(last.parts.triage, 0.2);
  near(last.parts["project:other"], 0.2);
  near(last.parts.outside, 0.2);
});

test("a session's tokens count only while it ran: its agent session resumed by a person later is outside", () => {
  const samples = [reading(0, 0), reading(60, 0.4)];
  const local = localTokens([...requests("shared", 1, 20, 1, 1), ...requests("shared", 41, 60, 1, 1)], cover);
  const result = attributeUsage(samples, [run(1, 0, 20, "shared")], "five_hour", { from: t(0), to: t(60), local });
  near(result.shares.triage, 0.2);
  near(result.shares.outside, 0.2);
});

test("a stretch with no tokens on the machine is outside Scope Soup, even while a session ran", () => {
  const samples = [reading(0, 0.1), reading(30, 0.2), reading(60, 0.3)];
  // The session has tokens in the second stretch only.
  const local = localTokens(requests("agent", 40, 50, 1, 1), cover);
  const result = attributeUsage(samples, [run(1, 0, 60, "agent")], "five_hour", { from: t(0), to: t(60), local });
  near(result.shares.outside, 0.1);
  near(result.shares.triage, 0.1);
});

test("where the logs cannot split a stretch, it is split by run time as before", () => {
  const samples = [reading(0, 0), reading(60, 0.4)];
  const local = localTokens([...requests("agent", 1, 60, 1, 1), ...requests("person", 1, 60, 1, 99)], cover);
  const byTime = (sessions: UsageSession[], tokens = local) => attributeUsage(samples, sessions, "five_hour", { from: t(0), to: t(60), local: tokens }).shares;
  // Without the logs.
  near(attributeUsage(samples, [run(1, 0, 30, "agent")], "five_hour", { from: t(0), to: t(60) }).shares.triage, 0.2);
  // A session without an agent session id (another provider).
  near(byTime([run(1, 0, 30)]).triage, 0.2);
  // A finished session the logs do not know (its CLI wrote elsewhere).
  near(byTime([run(1, 0, 30, "elsewhere")]).triage, 0.2);
  // A stretch reaching past what the logs cover (read before the newest reading).
  near(byTime([run(1, 0, 30, "agent")], localTokens(requests("agent", 1, 60, 1, 1), { from: t(-600), to: t(59) })).triage, 0.2);
  // A running session they do not know yet counts no tokens, and the stretch is split by tokens.
  near(byTime([run(1, 0, undefined, "new-agent")]).outside, 0.4);
});

test("a request's line written a few seconds after the reading it came with counts in that reading's stretch", () => {
  // The stream gives the reading just before Claude Code writes the request's line (measured: up to about 2 seconds).
  const samples = [reading(0, 0.1), reading(10, 0.2), reading(20, 0.3)];
  const seconds = (s: number) => t(0) + s * 1000;
  const local = localTokens([{ at: seconds(10 * 60 + 2), session: "agent", weight: 1 }, { at: seconds(20 * 60 + 2), session: "person", weight: 1 }], cover);
  const result = attributeUsage(samples, [run(1, 0, 15, "agent")], "five_hour", { from: t(0), to: t(20), local });
  near(result.shares.triage, 0.1);
  near(result.shares.outside, 0.1);
});

test("a session's first request, a few seconds after its start, counts for it (the trial's implement and review)", () => {
  // The session starts at minute 10; its first request is 3 seconds later, the reading with it a second after that.
  const seconds = (s: number) => t(0) + s * 1000;
  const samples = [reading(0, 0.1), { ...reading(0, 0.2), at: new Date(seconds(10 * 60 + 4)).toISOString() }];
  const local = localTokens([{ at: seconds(10 * 60 + 3), session: "agent", weight: 1 }, { at: seconds(5 * 60), session: "person", weight: 1 }], cover);
  const session: UsageSession = { ...run(1, 10, 11, "agent"), role: "implement" };
  const result = attributeUsage(samples, [session], "five_hour", { from: t(0), to: t(20), local });
  near(result.shares.implement, 0.05);
  near(result.shares.outside, 0.05);
});

test("a session started just after a reading counts its requests in that reading's stretch, where the lag puts them", () => {
  const seconds = (s: number) => t(0) + s * 1000;
  const samples = [reading(0, 0.1), reading(10, 0.2)];
  // It starts 2 seconds after the reading at minute 10 and makes a request a second later: that line is in (0 + lag, 10 + lag].
  const local = localTokens([{ at: seconds(10 * 60 + 3), session: "agent", weight: 1 }, { at: seconds(5 * 60), session: "person", weight: 1 }], cover);
  const session: UsageSession = { ...run(1, 0, 20, "agent"), startedAt: new Date(seconds(10 * 60 + 2)).toISOString() };
  const result = attributeUsage(samples, [session], "five_hour", { from: t(0), to: t(20), local });
  near(result.shares.triage, 0.05);
  near(result.shares.outside, 0.05);
});
