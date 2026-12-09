// The machine's store (decision 213): one pace for the projects on a machine. The file store itself, and the pace, the usage stop and
// Copilot's month read through it.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { ProjectConfig } from "../config/types.ts";
import { ref, session } from "../core/testing.ts";
import type { UsageSample } from "../model/types.ts";
import { openStore } from "../store/store.ts";
import { DEFAULT_BUDGETS, folderMachineStore, machineStoreDir, memoryMachine, projectKey } from "./machineStore.ts";
import type { ProjectShare } from "./machineStore.ts";
import { ownShare, pacer } from "./pacing.ts";
import { sessionResultKey } from "./runner.ts";
import { usageDecision } from "./tick.ts";

const NOW = "2026-11-25T12:00:00.000Z";
const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 3 })));

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-machine-"));
  dirs.push(dir);
  return dir;
}

function config(raw: Record<string, unknown> = {}): ProjectConfig {
  const result = validateConfig({ project: "synthetic", machineName: "laptop-a", repoPath: "/srv/clone", level: 2, settings: { maxParallelSessions: { value: 8 } }, ...raw }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
}

function reading(at: string, five: number, week = 0.1): UsageSample {
  return { at, status: "allowed", windows: [{ kind: "five_hour", utilization: five, resetsAt: "2026-11-25T14:00:00.000Z" }, { kind: "seven_day", utilization: week, resetsAt: "2026-11-28T12:00:00.000Z" }] };
}

function share(over: Partial<ProjectShare> = {}): ProjectShare {
  return { pid: 1, at: NOW, running: [], allowance: [], ...over };
}

describe("the machine's store", { concurrency: 4 }, () => {
  test("in Scope Soup's home when there is one, else in the project's data folder; a project's key is stable and differs by folder", () => {
    assert.equal(machineStoreDir("/home/sam/.scopesoup", "/srv/a/data"), join("/home/sam/.scopesoup", "pace"));
    assert.equal(machineStoreDir(null, "/srv/a/data"), join("/srv/a/data", "pace"));
    assert.equal(projectKey("C:\\Work\\Shop\\data", "win32"), projectKey("c:/work/shop/data", "win32"));
    assert.notEqual(projectKey("/srv/a/data", "linux"), projectKey("/srv/b/data", "linux"));
    assert.match(projectKey("/srv/My Shop/data", "linux"), /^my-shop-[0-9a-f]{8}$/);
  });

  test("the budgets are set once for every project: 80 % each until set, a bad file is the defaults", () => {
    const dir = folder();
    const a = folderMachineStore(dir, "a");
    const b = folderMachineStore(dir, "b");
    assert.deepEqual(a.budgets(), DEFAULT_BUDGETS);
    assert.deepEqual(a.setBudgets({ five_hour: 1.5 }), { five_hour: 1.5, seven_day: 0.8 });
    assert.deepEqual(b.budgets(), { five_hour: 1.5, seven_day: 0.8 });
    writeFileSync(join(dir, "budgets.json"), JSON.stringify({ five_hour: 3, seven_day: "x" }));
    assert.deepEqual(b.budgets(), DEFAULT_BUDGETS);
    writeFileSync(join(dir, "budgets.json"), "{ not json");
    assert.deepEqual(b.budgets(), DEFAULT_BUDGETS);
  });

  test("each project writes its own file whole; it reads the others', and a gone server's running sessions do not count, its reading and requests do", () => {
    const dir = folder();
    const gone = 999_999;
    const alive = (pid: number) => pid !== gone;
    const a = folderMachineStore(dir, "a", alive);
    const b = folderMachineStore(dir, "b", alive);
    const c = folderMachineStore(dir, "c", alive);
    assert.deepEqual(a.others(), []);
    a.write(share({ pid: 10, running: [{ role: "implement", startedAt: NOW }] }));
    b.write(share({ pid: gone, reading: reading(NOW, 0.4), running: [{ role: "review", startedAt: NOW }], allowance: [{ provider: "copilot", role: "triage", startedAt: NOW, used: 7 }] }));
    // Writing again replaces the file; nothing is left half written.
    a.write(share({ pid: 10, running: [{ role: "implement", startedAt: NOW }, { role: "triage", startedAt: NOW }] }));
    assert.equal(JSON.parse(readFileSync(join(dir, "projects", "a.json"), "utf8")).running.length, 2);
    const seen = c.others().sort((x, y) => x.pid - y.pid);
    assert.deepEqual(seen.map((each) => [each.pid, each.running.length]), [[10, 2], [gone, 0]]);
    assert.equal(seen[1]?.reading?.windows[0]?.utilization, 0.4);
    assert.equal(seen[1]?.allowance[0]?.used, 7);
    // A project does not see itself, and a broken file is skipped.
    assert.deepEqual(a.others().map((each) => each.pid), [gone]);
    writeFileSync(join(dir, "projects", "d.json"), "{");
    assert.equal(c.others().length, 2);
  });
});

describe("one pace for the machine", { concurrency: 4 }, () => {
  test("an idle project paces on the newest reading of any project: its own stale one does not let a session start", () => {
    const machine = memoryMachine();
    const store = openStore(":memory:");
    store.addUsageSample(reading("2026-11-25T09:00:00.000Z", 0.1));
    const c = config();
    assert.equal(pacer(store, c, NOW, machine.project("a")).check("implement").allow, true, "alone, its own reading is low");
    assert.equal(usageDecision(store, c, "implement", NOW, 0, machine.project("a")).allow, true);
    // Another project read the 5-hour window at 85 % a minute ago.
    machine.project("b").write(share({ reading: reading("2026-11-25T11:59:00.000Z", 0.85) }));
    const pace = pacer(store, c, NOW, machine.project("a")).check("implement");
    assert.equal(pace.allow, false);
    assert.match(pace.reason, /5-hour window is at 85 %/);
    assert.match(usageDecision(store, c, "implement", NOW, 0, machine.project("a")).reason, /5-hour window is at 85 %; its budget stops new sessions at 80 %/);
    store.close();
  });

  test("the other projects' running sessions count: what one project may start shrinks by what the others run", () => {
    const machine = memoryMachine();
    const store = openStore(":memory:");
    store.addUsageSample(reading("2026-11-25T11:59:00.000Z", 0.3));
    const c = config();
    const alone = pacer(store, c, NOW, machine.project("a")).fits(32).count;
    assert.ok(alone >= 2, `room for a few sessions alone (${alone})`);
    machine.project("b").write(share({ running: Array.from({ length: alone }, () => ({ role: "implement" as const, startedAt: NOW })) }));
    const pace = pacer(store, c, NOW, machine.project("a"));
    assert.equal(pace.check("implement").allow, false, "the others already run what the pace allows");
    assert.equal(pace.fits(32).count, alone, "the machine's running sessions are what fits");
    // With no reading anywhere one probe starts on the machine, not one per project.
    const fresh = openStore(":memory:");
    assert.equal(usageDecision(fresh, c, "implement", NOW, 0, machine.project("c")).allow, false);
    assert.equal(usageDecision(fresh, c, "implement", NOW, 0, memoryMachine().project("c")).allow, true);
    store.close();
    fresh.close();
  });

  test("a start the pace allows is told to the machine at once, so another project's check counts it before it runs", () => {
    const machine = memoryMachine();
    const store = openStore(":memory:");
    store.addUsageSample(reading("2026-11-25T11:59:00.000Z", 0.3));
    const pace = pacer(store, config(), NOW, machine.project("a"));
    assert.equal(pace.check("implement").allow, true);
    assert.deepEqual(machine.shares.get("a")?.running, [{ role: "implement", startedAt: NOW }]);
    pace.started("implement");
    // The session is not in the store in this test: what `started` tells is the store's running sessions.
    assert.deepEqual(machine.shares.get("a")?.running, []);
    store.close();
  });

  test("Copilot's month is the machine's: the other projects' premium requests count toward the allowance", () => {
    const machine = memoryMachine();
    const store = openStore(":memory:");
    const c = config({ roles: { triage: { provider: "copilot" } }, copilot: { monthlyRequests: 100, resetDay: 1 } });
    store.put(session(1, ref("work", 1), { role: "triage", provider: "copilot", status: "succeeded", startedAt: "2026-11-10T10:00:00.000Z", finishedAt: "2026-11-10T10:00:00.000Z" }), "test", NOW);
    store.setValue(sessionResultKey("1"), JSON.stringify({ premiumRequests: 40 }));
    assert.equal(usageDecision(store, c, "triage", NOW, 0, machine.project("a")).allow, true, "40 of the 80 this project may use");
    assert.deepEqual(ownShare(store, NOW).allowance, [{ provider: "copilot", role: "triage", startedAt: "2026-11-10T10:00:00.000Z", used: 40 }]);
    // Another project used 45 this month (and 500 last month, which does not count).
    machine.project("b").write(share({ allowance: [{ provider: "copilot", role: "implement", startedAt: "2026-11-20T10:00:00.000Z", used: 45 }, { provider: "copilot", role: "implement", startedAt: "2026-10-20T10:00:00.000Z", used: 500 }] }));
    const stop = usageDecision(store, c, "triage", NOW, 0, machine.project("a"));
    assert.equal(stop.allow, false);
    assert.equal(stop.resumeAt, "2026-12-01T00:00:00.000Z");
    store.close();
  });

  test("the budgets come from the machine's store, for the pace and the stop", () => {
    const store = openStore(":memory:");
    store.addUsageSample(reading("2026-11-25T11:59:00.000Z", 0.85));
    const c = config();
    assert.equal(usageDecision(store, c, "implement", NOW, 0, memoryMachine().project("a")).allow, false);
    assert.equal(usageDecision(store, c, "implement", NOW, 0, memoryMachine({ five_hour: 0.9, seven_day: 0.8 }).project("a")).allow, true);
    store.close();
  });
});
