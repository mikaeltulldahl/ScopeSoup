import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ref, session, snapshot } from "../core/testing.ts";
import { useWords } from "../core/usage.ts";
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

test("the Usage page reads the machine's newest reading and counts the other projects' premium requests in the month (decision 213)", () => {
  const store = openStore(":memory:");
  try {
    const now = new Date("2026-11-25T12:00:00.000Z");
    const window = (at: string, five: number) => ({ at, status: "allowed", windows: [{ kind: "five_hour" as const, utilization: five, resetsAt: "2026-11-25T14:00:00.000Z" }] });
    store.addUsageSample(window("2026-11-25T09:00:00.000Z", 0.1));
    const plan = { provider: "copilot", label: "Copilot", unit: "premium requests", setting: "copilot.monthlyRequests", allowance: 100, resetDay: 1, reserve: 0.2 };
    const other = { pid: 1, at: now.toISOString(), reading: window("2026-11-25T11:50:00.000Z", 0.6), running: [], allowance: [{ provider: "copilot", role: "triage", startedAt: "2026-11-20T10:00:00.000Z", used: 30 }] };
    const alone = buildUsageView(store, snapshot(), { span: "5h", ms: 5 * 3600_000 }, now, undefined, [plan]);
    assert.deepEqual([alone.windows[0]?.current?.utilization, alone.allowances?.[0]?.used, alone.allowances?.[0]?.elsewhere], [0.1, 0, undefined]);
    const shared = buildUsageView(store, snapshot(), { span: "5h", ms: 5 * 3600_000 }, now, undefined, [plan], [other]);
    assert.deepEqual([shared.windows[0]?.current?.utilization, shared.windows[0]?.current?.at], [0.6, "2026-11-25T11:50:00.000Z"]);
    assert.deepEqual([shared.allowances?.[0]?.used, shared.allowances?.[0]?.elsewhere, shared.allowances?.[0]?.sessions], [30, 30, 0]);
  } finally {
    store.close();
  }
});
