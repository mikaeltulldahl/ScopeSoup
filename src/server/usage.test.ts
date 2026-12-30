import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ref, session, snapshot } from "../core/testing.ts";
import { useWords } from "../core/usage.ts";
import { refreshLocalLogs, useLocalLogs } from "../orchestrator/localUse.ts";
import { sessionResultKey } from "../orchestrator/runner.ts";
import { openStore } from "../store/store.ts";
import { buildUsageView, sessionUses, streamTokens } from "./usage.ts";

test("what each session used, in what its plan counts: dollars on an API key, a provider's allowance, else the windows' estimate", () => {
  const store = openStore(":memory:");
  try {
    const at = (minutes: number) => new Date(Date.parse("2026-12-01T10:00:00.000Z") + minutes * 60_000).toISOString();
    const reading = (minutes: number, five: number, week: number) => ({
      at: at(minutes), windows: [{ kind: "five_hour" as const, utilization: five, resetsAt: at(240) }, { kind: "seven_day" as const, utilization: week, resetsAt: at(5000) }],
    });
    store.addUsageSample(reading(-10, 0.1, 0.3));
    store.addUsageSample(reading(40, 0.2, 0.32));
    const item = ref("work", 1);
    const plan = session("plan", item, { status: "succeeded", startedAt: at(0), finishedAt: at(30) });
    const key = session("key", item, { status: "succeeded", startedAt: at(0), finishedAt: at(30), costUsd: 1.5 });
    const copilot = session("copilot", item, { status: "succeeded", provider: "copilot", startedAt: at(0), finishedAt: at(30) });
    const running = session("running", item, { startedAt: at(35) });
    for (const each of [plan, key, copilot, running]) store.put(each, "test", each.startedAt);
    store.setValue(sessionResultKey("copilot"), JSON.stringify({ premiumRequests: 2 }));
    const uses = sessionUses(store, [plan, key, copilot, running], new Date(at(60)));
    assert.deepEqual(uses.get("key"), { kind: "usd", usd: 1.5 });
    assert.deepEqual(uses.get("copilot"), { kind: "allowance", used: 2, unit: "premium requests" });
    // The rise of 10 points over 50 minutes, 30 of them with only the plan's session running (the key's and Copilot's draw on no window).
    const windows = uses.get("plan");
    assert.equal(windows?.kind, "windows");
    if (windows?.kind !== "windows") return;
    assert.ok(Math.abs(windows.five_hour! - 0.06) < 1e-9, String(windows.five_hour));
    assert.ok(Math.abs(windows.seven_day! - 0.012) < 1e-9, String(windows.seven_day));
    assert.equal(useWords(windows), "≈ 6.0 % of 5 h · 1.2 % of week");
    assert.equal(uses.has("running"), false);
  } finally {
    store.close();
  }
});

const result = (input: number) => `{"type":"system"}\n{"type":"result","usage":{"input_tokens":${input},"output_tokens":5}}\n`;

test("a stream's tokens are read again once the stream changes, and a missing stream has none", () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-usage-"));
  try {
    const path = join(dir, "stream.jsonl");
    writeFileSync(path, result(10));
    assert.equal(streamTokens(path, "claude"), 15);
    assert.equal(streamTokens(path, "claude"), 15);
    writeFileSync(path, result(1000));
    assert.equal(streamTokens(path, "claude"), 1005);
    assert.equal(streamTokens(join(dir, "absent.jsonl"), "claude"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Usage page reads the machine's newest reading and counts the other projects' premium requests in the month (#384)", () => {
  const store = openStore(":memory:");
  try {
    const now = new Date("2026-11-25T12:00:00.000Z");
    const window = (at: string, five: number) => ({ at, status: "allowed", windows: [{ kind: "five_hour" as const, utilization: five, resetsAt: "2026-11-25T14:00:00.000Z" }] });
    store.addUsageSample(window("2026-11-25T09:00:00.000Z", 0.1));
    const plan = { provider: "copilot", label: "Copilot", unit: "premium requests", setting: "copilot.monthlyRequests", allowance: 100, resetDay: 1, reserve: 0.2 };
    const other = { pid: 1, at: now.toISOString(), reading: window("2026-11-25T11:50:00.000Z", 0.6), running: [], allowance: [{ provider: "copilot", role: "triage", startedAt: "2026-11-20T10:00:00.000Z", used: 30 }] };
    const alone = buildUsageView(store, snapshot(), { span: "5h", ms: 5 * 3600_000 }, now, undefined, [plan]);
    assert.deepEqual([alone.windows[0]?.current?.utilization, alone.allowances?.[0]?.used, alone.allowances?.[0]?.elsewhere], [0.1, 0, undefined]);
    const shared = buildUsageView(store, snapshot(), { span: "5h", ms: 5 * 3600_000 }, now, undefined, [plan], { others: [other] });
    assert.deepEqual([shared.windows[0]?.current?.utilization, shared.windows[0]?.current?.at], [0.6, "2026-11-25T11:50:00.000Z"]);
    assert.deepEqual([shared.allowances?.[0]?.used, shared.allowances?.[0]?.elsewhere, shared.allowances?.[0]?.sessions], [30, 30, 0]);
  } finally {
    store.close();
  }
});

test("the Usage page is the account's: another project's sessions and readings count under it, not outside; a person's use is outside (#384)", () => {
  const store = openStore(":memory:");
  try {
    const now = new Date("2026-11-25T12:00:00.000Z");
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();
    const window = (minutes: number, five: number) => ({ at: at(minutes), windows: [{ kind: "five_hour" as const, utilization: five, resetsAt: at(120) }] });
    // This project: readings at -180 and -60 only; an implementor -180 to -120 took the rise to -60 with nobody else.
    store.addUsageSample(window(-180, 0));
    store.addUsageSample(window(-60, 0.2));
    store.put(session("own", ref("work", 1), { role: "implement", status: "succeeded", startedAt: at(-180), finishedAt: at(-120) }), "test", at(-120));
    // The other project read the windows after: 0.4 at -30, a session of its own -60 to -30; then a person -30 to 0 (0.1 more).
    const history = { key: "shop-1", at: at(-1), name: "shop", sessions: [{ startedAt: at(-60), finishedAt: at(-30) }], readings: [window(-30, 0.4), window(0, 0.5)] };
    const view = buildUsageView(store, snapshot({ sessions: store.list("session") }), { span: "5h", ms: 5 * 3600_000 }, now, undefined, [], { histories: [history], name: "garden" });
    const five = view.windows[0]!;
    const near = (actual: number | undefined, expected: number) => assert.ok(Math.abs((actual ?? 0) - expected) < 1e-9, `${actual} is not ${expected}`);
    near(five.shares.implement, 0.1);
    near(five.shares["project:shop-1"], 0.2);
    near(five.shares.outside, 0.1 + 0.1);
    assert.equal(five.sessions["project:shop-1"], 1);
    assert.deepEqual([view.project, view.projects], ["garden", [{ who: "project:shop-1", name: "shop" }]]);
    // A session still running in a history no longer written ended when it was written.
    const stopped = buildUsageView(store, snapshot({ sessions: store.list("session") }), { span: "5h", ms: 5 * 3600_000 }, now, undefined, [], { histories: [{ ...history, at: at(-60), sessions: [{ startedAt: at(-60) }], readings: history.readings }] });
    near(stopped.windows[0]!.shares["project:shop-1"], 0);
  } finally {
    store.close();
  }
});

test("a session's share of the windows is split with the other projects' sessions, as the Usage tab splits it", () => {
  const store = openStore(":memory:");
  try {
    const now = new Date("2026-11-25T12:00:00.000Z");
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();
    const window = (minutes: number, five: number) => ({ at: at(minutes), windows: [{ kind: "five_hour" as const, utilization: five, resetsAt: at(120) }] });
    store.addUsageSample(window(-60, 0));
    store.addUsageSample(window(0, 0.2));
    const own = session("own", ref("work", 1), { role: "implement", status: "succeeded", startedAt: at(-60), finishedAt: at(0) });
    store.put(own, "test", at(0));
    const history = { key: "shop-1", at: at(0), name: "shop", sessions: [{ startedAt: at(-60), finishedAt: at(0) }], readings: [window(-60, 0), window(0, 0.2)] };
    const view = buildUsageView(store, snapshot({ sessions: store.list("session") }), { span: "5h", ms: 5 * 3600_000 }, now, undefined, [], { histories: [history], name: "garden" });
    const near = (actual: number | undefined, expected: number) => assert.ok(Math.abs((actual ?? 0) - expected) < 1e-9, `${actual} is not ${expected}`);
    near(view.windows[0]!.shares.implement, 0.1);
    const use = sessionUses(store, [own], now, [history]).get("own");
    assert.equal(use?.kind, "windows");
    if (use?.kind === "windows") near(use.five_hour, 0.1);
    // Without the other projects' histories (no machine store), the whole rise is this session's, as before.
    const alone = sessionUses(store, [own], now).get("own");
    if (alone?.kind === "windows") near(alone.five_hour, 0.2);
    else assert.fail("a windows share");
    // This project's own session on Copilot draws on no window: the Usage tab gives it none of a rise either.
    store.put(session("copilot", ref("work", 2), { role: "review", provider: "copilot", status: "succeeded", startedAt: at(-60), finishedAt: at(0) }), "test", at(0));
    const withCopilot = buildUsageView(store, snapshot({ sessions: store.list("session") }), { span: "5h", ms: 5 * 3600_000 }, now, undefined, [], { histories: [history], name: "garden" });
    near(withCopilot.windows[0]!.shares.review, 0);
    near(withCopilot.windows[0]!.shares.implement, 0.1);
  } finally {
    store.close();
  }
});

test("with the machine's transcripts, the Usage tab and each session's share split a rise by tokens", async () => {
  const store = openStore(":memory:");
  try {
    const now = new Date("2026-11-25T12:00:00.000Z");
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();
    const window = (minutes: number, five: number) => ({ at: at(minutes), windows: [{ kind: "five_hour" as const, utilization: five, resetsAt: at(120) }] });
    store.addUsageSample(window(-60, 0));
    store.addUsageSample(window(0, 0.4));
    const own = session("own", ref("work", 1), { role: "implement", status: "succeeded", startedAt: at(-60), finishedAt: at(0), agentSessionId: "agent-own" });
    const keyed = session("keyed", ref("work", 2), { role: "review", status: "succeeded", startedAt: at(-60), finishedAt: at(0), agentSessionId: "agent-keyed", costUsd: 2 });
    for (const each of [own, keyed]) store.put(each, "test", at(0));
    const history = { key: "shop-1", at: at(0), name: "shop", sessions: [{ startedAt: at(-60), finishedAt: at(0), agent: "agent-shop" }], readings: [window(-60, 0), window(0, 0.4)] };
    // Weights over the hour: this project's session 1, the other project's 2, a person's own session 1, and the API key's 10 (no one's).
    const requests = [["agent-own", 1], ["agent-shop", 2], ["agent-person", 1], ["agent-keyed", 10]].map(([agent, weight]) => ({ at: Date.parse(at(-30)), session: agent as string, weight: weight as number }));
    useLocalLogs([{ refresh: async () => true, requests: () => requests }]);
    await refreshLocalLogs(now.getTime() + 60_000);
    const near = (actual: number | undefined, expected: number) => assert.ok(Math.abs((actual ?? 0) - expected) < 1e-9, `${actual} is not ${expected}`);
    const view = buildUsageView(store, snapshot({ sessions: store.list("session") }), { span: "5h", ms: 5 * 3600_000 }, now, undefined, [], { histories: [history], name: "garden" });
    near(view.windows[0]!.shares.implement, 0.1);
    near(view.windows[0]!.shares["project:shop-1"], 0.2);
    near(view.windows[0]!.shares.outside, 0.1);
    near(view.windows[0]!.shares.review, 0);
    const use = sessionUses(store, [own], now, [history]).get("own");
    if (use?.kind === "windows") near(use.five_hour, 0.1);
    else assert.fail("a windows share");
    // Without the transcripts, by run time as before: half each with the other project.
    useLocalLogs([{ refresh: async () => false, requests: () => [] }]);
    await refreshLocalLogs(now.getTime() + 60_000);
    const without = sessionUses(store, [own], now, [history]).get("own");
    if (without?.kind === "windows") near(without.five_hour, 0.2);
    else assert.fail("a windows share");
  } finally {
    useLocalLogs([]);
    store.close();
  }
});

test("every window and the page's total count the same sessions of this project: all that ran in the span, whether or not a window rose then (#518)", () => {
  const store = openStore(":memory:");
  try {
    const now = new Date("2026-11-25T12:00:00.000Z");
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();
    const reading = (minutes: number, five: number, week: number) => ({
      at: at(minutes), windows: [{ kind: "five_hour" as const, utilization: five, resetsAt: at(120) }, { kind: "seven_day" as const, utilization: week, resetsAt: at(5000) }],
    });
    // The 5-hour window rises while the first two sessions run, the week only while the first does; the third sees no rise.
    for (const [minutes, five, week] of [[-180, 0, 0], [-120, 0.1, 0.01], [-60, 0.2, 0.01], [0, 0.2, 0.01]] as const) store.addUsageSample(reading(minutes, five, week));
    const ran = (id: string, role: "triage" | "implement", from: number, more = {}) => store.put(session(id, ref("work", 1), { role, status: "succeeded", startedAt: at(from), finishedAt: at(from + 30), ...more }), "test", at(from + 30));
    ran("s-1", "triage", -170);
    ran("s-2", "triage", -110);
    ran("s-3", "implement", -40);
    // Not in the span, and one that draws on no window.
    ran("s-4", "triage", -400);
    ran("s-5", "implement", -100, { costUsd: 1 });
    const view = buildUsageView(store, snapshot({ sessions: store.list("session") }), { span: "5h", ms: 5 * 3600_000 }, now);
    assert.deepEqual(view.windows.map((window) => window.sessions), [{ triage: 2, implement: 1, review: 0 }, { triage: 2, implement: 1, review: 0 }]);
    assert.equal(view.sessions, 3);
  } finally {
    store.close();
  }
});
