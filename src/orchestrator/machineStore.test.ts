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
import { budgetProblem, DEFAULT_BUDGETS, folderMachineStore, historyPath, machineStoreDir, memoryMachine, openMachineStore, projectFile, projectKey, READING_STEP_MS, thinReadings } from "./machineStore.ts";
import { manifestPath, readManifest } from "../config/manifest.ts";
import type { ProjectShare } from "./machineStore.ts";
import { ownHistory, ownShare, pacer } from "./pacing.ts";
import { sessionResultKey } from "./runner.ts";
import { allowanceReserve, usageDecision } from "./tick.ts";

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

  test("no cap is a budget of null (decision 226): written and read back as null, and refused in no other shape", () => {
    const dir = folder();
    const a = folderMachineStore(dir, "a");
    assert.deepEqual(a.setBudgets({ seven_day: null }), { five_hour: 0.8, seven_day: null });
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "budgets.json"), "utf8")), { five_hour: 0.8, seven_day: null });
    assert.deepEqual(folderMachineStore(dir, "b").budgets(), { five_hour: 0.8, seven_day: null });
    assert.deepEqual(a.setBudgets({ seven_day: 1.2 }), { five_hour: 0.8, seven_day: 1.2 });
    assert.equal(budgetProblem({ five_hour: null, seven_day: 2 }), null);
    assert.equal(budgetProblem({ five_hour: 0 }), null);
    for (const wrong of [2.05, -0.1, "none", Number.POSITIVE_INFINITY, undefined, Number.NaN]) assert.match(budgetProblem({ five_hour: wrong }) ?? "", /5-hour budget must be a number from 0 to 2, or null for no cap/);
    assert.match(budgetProblem({ seven_day: "x" }) ?? "", /weekly budget/);
    // No cap on the week keeps none of a monthly allowance back.
    assert.equal(allowanceReserve({ five_hour: 0.8, seven_day: null }), 0);
    assert.ok(Math.abs(allowanceReserve({ five_hour: 0.8, seven_day: 0.8 }) - 0.2) < 1e-9);
  });

  test("each project writes its own file whole; it reads the others', and a gone server's running sessions do not count, its reading and requests do", () => {
    const dir = folder();
    const gone = 999_999;
    const alive = (pid: number) => pid !== gone;
    const a = folderMachineStore(dir, "a", { alive });
    const b = folderMachineStore(dir, "b", { alive });
    const c = folderMachineStore(dir, "c", { alive });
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
    assert.equal(usageDecision(store, c, "implement", NOW, 0, memoryMachine({ five_hour: null, seven_day: 0.8 }).project("a")).allow, true);
    store.close();
  });
});

describe("the machine's store, read by projects at once", { concurrency: 4 }, () => {
  /** Starts a session in `store` as the tick does after an allowed check. */
  const start = (store: ReturnType<typeof openStore>, n: number, at = NOW) => store.put(session(`s${n}`, ref("work", n), { status: "running", startedAt: at }), "test", at);

  test("two ticks that overlap read the machine at each check: together they start what one machine's pace allows, not each its own", () => {
    const machine = memoryMachine();
    const stores = [openStore(":memory:"), openStore(":memory:")];
    for (const store of stores) store.addUsageSample(reading("2026-11-25T11:59:00.000Z", 0.1));
    const c = config();
    const solo = openStore(":memory:");
    solo.addUsageSample(reading("2026-11-25T11:59:00.000Z", 0.1));
    const alone = pacer(solo, c, NOW, memoryMachine().project("x")).fits(64).count;
    solo.close();
    assert.ok(alone >= 4 && alone < 64, `the pace, not the ceiling, stops one project alone (${alone})`);
    // Both pacers are made before either starts anything: their ticks await git and the host between checks.
    const paces = stores.map((store, n) => pacer(store, c, NOW, machine.project(`p${n}`)));
    let started = 0;
    for (let round = 0; round < 64; round++) {
      paces.forEach((pace, n) => {
        if (!pace.check("implement").allow) return;
        start(stores[n]!, ++started);
        pace.started("implement");
      });
    }
    assert.ok(started <= alone, `${started} started on the machine; one project alone may start ${alone}`);
    for (const store of stores) store.close();
  });

  test("with no reading anywhere, overlapping ticks start one probe on the machine", () => {
    const machine = memoryMachine();
    const c = config();
    const stores = [openStore(":memory:"), openStore(":memory:"), openStore(":memory:")];
    const paces = stores.map((store, n) => pacer(store, c, NOW, machine.project(`p${n}`)));
    let probes = 0;
    // The usage stop and the pace each allow one probe on the machine, whichever asks.
    stores.forEach((store, n) => {
      if (!paces[n]!.check("implement").allow) return;
      start(store, ++probes);
      paces[n]!.started("implement");
    });
    assert.equal(probes, 1);
    assert.deepEqual(stores.map((store, n) => usageDecision(store, c, "implement", NOW, store.list("session").length, machine.project(`p${n}`)).allow), [false, false, false], "one session runs on the machine and no reading came yet");
    for (const store of stores) store.close();
  });

  test("a file not written for a few minutes keeps its reading but not its running sessions (a reused process id, a crash with a start on its way)", () => {
    const machine = memoryMachine();
    const store = openStore(":memory:");
    store.addUsageSample(reading("2026-11-25T11:00:00.000Z", 0.3));
    const c = config();
    const alone = pacer(store, c, NOW, machine.project("a")).fits(32).count;
    const many = Array.from({ length: alone }, () => ({ role: "implement" as const, startedAt: "2026-11-25T11:00:00.000Z" }));
    machine.project("b").write(share({ at: "2026-11-25T11:50:00.000Z", reading: reading("2026-11-25T11:50:00.000Z", 0.3), running: many }));
    assert.equal(pacer(store, c, NOW, machine.project("a")).check("implement").allow, true, "ten minutes old: its sessions do not count");
    assert.match(pacer(store, c, NOW, machine.project("a")).check("implement").reason, /at 30 %|30 %/);
    machine.project("b").write(share({ at: "2026-11-25T11:58:00.000Z", running: many }));
    assert.equal(pacer(store, c, NOW, machine.project("a")).check("implement").allow, false, "two minutes old: they count");
    store.close();
  });

  test("a reading dated in the future is left out", () => {
    const machine = memoryMachine();
    const store = openStore(":memory:");
    store.addUsageSample(reading("2026-11-25T11:59:00.000Z", 0.1));
    machine.project("b").write(share({ reading: reading("2026-11-25T13:00:00.000Z", 0.95) }));
    const c = config();
    assert.equal(pacer(store, c, NOW, machine.project("a")).check("implement").allow, true);
    assert.equal(usageDecision(store, c, "implement", NOW, 0, machine.project("a")).allow, true);
    store.close();
  });

  test("paid extra usage another project read stops this one only while the reading is fresh", () => {
    const store = openStore(":memory:");
    const c = config();
    const over = (at: string) => ({ ...reading(at, 0.3), usingOverage: true });
    const fresh = memoryMachine();
    fresh.project("b").write(share({ reading: over("2026-11-25T11:55:00.000Z") }));
    assert.equal(usageDecision(store, c, "implement", NOW, 0, fresh.project("a")).stopRunning, true);
    const old = memoryMachine();
    old.project("b").write(share({ reading: over("2026-11-25T11:30:00.000Z") }));
    const decision = usageDecision(store, c, "implement", NOW, 0, old.project("a"));
    assert.deepEqual([decision.allow, decision.stopRunning], [true, undefined]);
    store.close();
  });

  test("entries that are not well formed are left out of a share; a file with them is still read", () => {
    const dir = folder();
    writeFileSync(join(dir, "budgets.json"), "{}");
    const b = folderMachineStore(dir, "b");
    b.write(share({ pid: process.pid }));
    const file = join(dir, "projects", "b.json");
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...raw, running: [{}, { role: "review", startedAt: NOW }, null], allowance: [null, { provider: "copilot", role: "triage", startedAt: NOW, used: "x" }, { provider: "copilot", role: "triage", startedAt: NOW, used: 3 }], reading: { at: NOW, windows: [{ kind: "five_hour" }] } }));
    const seen = folderMachineStore(dir, "a").others();
    assert.deepEqual(seen.map((each) => [each.running, each.allowance, each.reading]), [[[{ role: "review", startedAt: NOW }], [{ provider: "copilot", role: "triage", startedAt: NOW, used: 3 }], undefined]]);
    const store = openStore(":memory:");
    store.addUsageSample(reading("2026-11-25T11:59:00.000Z", 0.1));
    const pace = pacer(store, config(), NOW, folderMachineStore(dir, "a"));
    assert.equal(pace.fits(32).count >= 1, true);
    store.close();
  });

  test("the same project under another file name is not counted twice, and a file not written since the month began does not count its requests", () => {
    const dir = folder();
    folderMachineStore(dir, "old-name", { config: "/srv/shop/scopesoup.config.json" }).write(share({ running: [{ role: "implement", startedAt: NOW }] }));
    assert.deepEqual(folderMachineStore(dir, "new-name", { config: "/srv/shop/scopesoup.config.json" }).others(), []);
    assert.equal(folderMachineStore(dir, "other", { config: "/srv/other/scopesoup.config.json" }).others().length, 1);
    const machine = memoryMachine();
    const store = openStore(":memory:");
    const c = config({ roles: { triage: { provider: "copilot" } }, copilot: { monthlyRequests: 100, resetDay: 1 } });
    machine.project("gone").write(share({ at: "2026-10-31T10:00:00.000Z", allowance: [{ provider: "copilot", role: "triage", startedAt: "2026-11-02T10:00:00.000Z", used: 90 }] }));
    assert.equal(usageDecision(store, c, "triage", NOW, 0, machine.project("a")).allow, true);
    store.close();
  });

  test("a project's file and its history are on its offboarding manifest", () => {
    const home = folder();
    const configDir = folder();
    const configFile = join(configDir, "scopesoup.config.json");
    writeFileSync(configFile, "{}");
    const dataDir = join(configDir, "data");
    openMachineStore(home, dataDir, configFile).write(share());
    const entries = readManifest(manifestPath(configFile));
    // The history (decision 215) is a file of the project's in the store too.
    const dir = machineStoreDir(home, dataDir);
    assert.deepEqual(entries.map((each) => each.kind === "folder" ? each.path : ""), [projectFile(dir, projectKey(dataDir)), historyPath(dir, projectKey(dataDir))]);
  });
});

describe("the projects' histories, for the Usage tab (decision 215)", { concurrency: 4 }, () => {
  test("a project writes its name, its sessions' times and agent session ids (decision 227) and its readings; the others read them, not their own nor the same config under another name", () => {
    const dir = folder();
    const a = folderMachineStore(dir, "a", { config: "/srv/a/scopesoup.config.json" });
    const b = folderMachineStore(dir, "b", { config: "/srv/b/scopesoup.config.json" });
    const history = { at: NOW, name: "shop", sessions: [{ startedAt: "2026-11-25T10:00:00.000Z", finishedAt: "2026-11-25T10:30:00.000Z", agent: "agent-1" }, { startedAt: "2026-11-25T11:50:00.000Z" }], readings: [reading("2026-11-25T10:40:00.000Z", 0.3, 0.2)] };
    a.writeHistory(history);
    assert.deepEqual(a.histories(), []);
    const read = b.histories();
    assert.equal(read.length, 1);
    assert.deepEqual({ ...read[0], readings: read[0]!.readings.map((each) => ({ at: each.at, windows: each.windows })) }, { ...history, key: "a", config: read[0]!.config, readings: history.readings.map((each) => ({ at: each.at, windows: each.windows })) });
    assert.deepEqual(folderMachineStore(dir, "a-moved", { config: "/srv/a/scopesoup.config.json" }).histories(), []);
    // The shares are apart: a history is not a share.
    assert.deepEqual(b.others(), []);
  });

  test("entries that are not well formed are left out of a history; a file that is no history is none", () => {
    const dir = folder();
    const path = historyPath(dir, "a");
    folderMachineStore(dir, "a").writeHistory({ at: NOW, name: "shop", sessions: [], readings: [] });
    writeFileSync(path, JSON.stringify({ at: NOW, name: "shop", sessions: [[1, null], ["x", 2], [3]], readings: [[1, [0.2, 9], null], [2, null, null], ["y", [0.1, 1], null]] }));
    const [history] = folderMachineStore(dir, "b").histories();
    assert.deepEqual(history?.sessions, [{ startedAt: new Date(1).toISOString() }]);
    assert.deepEqual(history?.readings, [{ at: new Date(1).toISOString(), windows: [{ kind: "five_hour", utilization: 0.2, resetsAt: new Date(9).toISOString() }] }]);
    writeFileSync(path, "{ not json");
    assert.deepEqual(folderMachineStore(dir, "b").histories(), []);
  });

  test("a project's history: every session of the last 38 days and its readings, at most one per ten minutes and the newest", () => {
    const store = openStore(":memory:");
    store.put(session("old", ref("work", 1), { role: "implement", status: "succeeded", startedAt: "2026-10-01T10:00:00.000Z", finishedAt: "2026-10-01T11:00:00.000Z" }), "test", NOW);
    store.put(session("done", ref("work", 1), { role: "review", status: "succeeded", startedAt: "2026-11-25T10:00:00.000Z", finishedAt: "2026-11-25T10:30:00.000Z" }), "test", NOW);
    store.put(session("live", ref("work", 2), { role: "implement", status: "running", startedAt: "2026-11-25T11:00:00.000Z" }), "test", NOW);
    for (let minute = 0; minute <= 25; minute += 5) store.addUsageSample(reading(new Date(Date.parse("2026-11-25T11:00:00.000Z") + minute * 60_000).toISOString(), 0.1 + minute / 100));
    const history = ownHistory(store, NOW, "shop");
    assert.equal(history.name, "shop");
    assert.deepEqual(history.sessions.sort((x, y) => x.startedAt.localeCompare(y.startedAt)), [{ startedAt: "2026-11-25T10:00:00.000Z", finishedAt: "2026-11-25T10:30:00.000Z" }, { startedAt: "2026-11-25T11:00:00.000Z" }]);
    assert.deepEqual(history.readings.map((each) => each.at.slice(11, 16)), ["11:00", "11:10", "11:20", "11:25"]);
    assert.equal(READING_STEP_MS, 10 * 60_000);
    assert.deepEqual(thinReadings([], 0), []);
    store.close();
  });

  test("sessions that draw on no window are not told to the other projects as window sessions; Copilot's requests still are (decision 220)", () => {
    const store = openStore(":memory:");
    const at = "2026-11-25T12:00:00.000Z";
    store.put(session("c1", ref("work", 1), { status: "running", provider: "copilot", startedAt: "2026-11-25T11:50:00.000Z" }), "test", at);
    store.put(session("k1", ref("work", 2), { status: "succeeded", costUsd: 2, startedAt: "2026-11-25T11:00:00.000Z", finishedAt: "2026-11-25T11:30:00.000Z" }), "test", at);
    assert.deepEqual(ownShare(store, at).running, []);
    assert.equal(ownHistory(store, at, "garden").sessions.length, 0);
    assert.deepEqual(ownShare(store, at).allowance.map((each) => each.provider), ["copilot"]);
    store.close();
  });

  test("this project's own running Copilot session does not count against the windows in its pace (decision 220)", () => {
    const store = openStore(":memory:");
    store.addUsageSample(reading("2026-11-25T11:59:00.000Z", 0.3));
    const alone = pacer(store, config(), NOW, memoryMachine().project("a")).fits(32).count;
    store.put(session("c1", ref("work", 1), { status: "running", provider: "copilot", startedAt: "2026-11-25T11:50:00.000Z" }), "test", NOW);
    assert.equal(pacer(store, config(), NOW, memoryMachine().project("a")).fits(32).count, alone);
    store.close();
  });

  test("the pace's estimate splits a rise with the other projects' sessions, as the Usage tab does (decision 220)", () => {
    const store = openStore(":memory:");
    // Three implementors of 40 minutes, each with a rise of 12 points over its run; another project ran over the same times.
    const slots = [9, 10, 11].map((hour) => ({ startedAt: `2026-11-25T${String(hour).padStart(2, "0")}:00:00.000Z`, finishedAt: `2026-11-25T${String(hour).padStart(2, "0")}:40:00.000Z` }));
    slots.forEach((slot, n) => {
      store.addUsageSample(reading(slot.startedAt, 0.12 * n));
      store.addUsageSample(reading(slot.finishedAt, 0.12 * (n + 1)));
      store.put(session(`s${n}`, ref("work", n + 1), { role: "implement", status: "succeeded", ...slot }), "test", slot.finishedAt);
    });
    const machine = memoryMachine({ five_hour: 1.5, seven_day: 1.5 });
    const alone = pacer(store, config(), NOW, machine.project("a")).fits(32).count;
    machine.project("b").writeHistory({ at: NOW, name: "shop", sessions: slots, readings: [] });
    const shared = pacer(store, config(), NOW, machine.project("a")).fits(32).count;
    assert.ok(shared > alone, `half of each rise is the other project's, so more fit (${shared} with it, ${alone} without)`);
    store.close();
  });
});
