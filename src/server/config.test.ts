// The Settings page's API. A real repository holds the project's shared settings on its meta ref (refs/scopesoup/meta),
// shared with a bare remote; a project setting saved here is one commit there, in effect at once, and this machine's own settings
// go into its private file.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { T0 } from "../core/testing.ts";
import { createConfigLoader } from "../config/loader.ts";
import { type MetaSettings, metaSettings } from "../config/metaSettings.ts";
import { memorySettings } from "../config/shared.ts";
import { git, isolateGitConfig } from "../orchestrator/fixtures/git-env.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer, sharedSavedText } from "./server.ts";
import { memoryMachine } from "../orchestrator/machineStore.ts";

const restore = isolateGitConfig();
let store: Store;
let server: ScopeSoupServer;
let bare: ScopeSoupServer;
let base: string;
let bareBase: string;
let dir: string;
let file: string;
let origin: string;
let repo: string;
let settings: MetaSettings;
let changes = 0;
/** The sharing reports the Settings page handed on, as main.ts records them (#347). */
const recorded: { state: string; machine: string }[] = [];
/** The machine's store (#384): the budgets every project here shares, and what another project on the machine sees. */
const machine = memoryMachine();
const machineStore = machine.project("demo");

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "scopesoup-config-api-"));
  origin = join(dir, "origin.git");
  repo = join(dir, "repo");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "clone", "-q", origin, repo);
  file = join(dir, "scopesoup.config.json");
  writeFileSync(file, JSON.stringify({ version: 4, machineName: "laptop-a", repoPath: "repo" }, null, 2) + "\n");
  settings = metaSettings({ now: () => new Date(T0).toISOString() });
  // The first person's onboarding wrote the shared settings.
  const first = await settings.save({ repoPath: repo, remote: "origin", machine: "laptop-a", by: "Ada", update: () => ({ project: "demo", checkCommand: ["node", "--test"] }) });
  assert.ok(first.ok);
  store = openStore(":memory:");
  server = createServer({ store, machineStore, now: () => new Date(T0), port: 0, configFile: file, onConfigChanged: () => changes++, programFound: () => true, sharedSettings: settings, settingsLog: () => settings.log(repo), recordShare: (report, machine) => void recorded.push({ state: report.state, machine }) });
  bare = createServer({ store, now: () => new Date(T0), port: 0 });
  base = (await server.start()).url;
  bareBase = (await bare.start()).url;
});

after(async () => {
  await server.stop();
  await bare.stop();
  await settings.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  restore();
});

const post = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/config`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada", ...headers }, body: JSON.stringify(body) });
/** This machine's file and every ref of the remote: what a refused change must leave as it was. */
const state = (): string => `${readFileSync(file, "utf8")}\n${git(origin, "for-each-ref")}`;

test("GET /api/config returns both files as one and the configuration; board-only mode says there is none", async () => {
  const view = (await (await fetch(`${base}/api/config`)).json()) as { present: boolean; raw: Record<string, unknown>; config: { project: string; level: number }; safeFields: string[]; sharedFields: string[]; defaultModels: Record<string, string>; levels: { level: number; blocked: string | null }[] };
  // The shared file names a check command but this machine's file no remoteUrl, so level 4 is shown but cannot be picked.
  assert.deepEqual(view.levels.map((choice) => choice.blocked), [null, null, null, null, "Level 4 needs the remote's URL (remoteUrl)."]);
  assert.deepEqual(view.defaultModels, { triage: "opus", implement: "sonnet", review: "opus" });
  assert.deepEqual([view.present, view.config.project, view.config.level], [true, "demo", 0]);
  assert.deepEqual(view.raw, { version: 4, machineName: "laptop-a", repoPath: "repo", project: "demo", checkCommand: ["node", "--test"] });
  assert.ok(view.safeFields.includes("level"));
  assert.deepEqual(view.sharedFields, ["level", "project", "roles", "checkCommand", "setupCommand", "setupWatch", "sharedResources", "media", "review", "labels", "promptCacheTtl", "host", "settings.waitingCapTriage", "settings.waitingCapWork", "settings.retriageShare"]);
  assert.deepEqual(await (await fetch(`${bareBase}/api/config`)).json(), { present: false });
  assert.equal((await fetch(`${bareBase}/api/config`, { method: "POST", body: "{}" })).status, 404);
});

test("POST /api/config saves a project setting as one commit on the meta ref, named after the person, in effect at once and pushed", async () => {
  const loader = createConfigLoader(file, undefined, { shared: settings, sharedTtlMs: 0 });
  assert.equal(loader.load().config?.level, 0);
  const own = readFileSync(file, "utf8");
  const tip = git(repo, "rev-parse", "refs/scopesoup/meta");
  const response = await post({ level: 2 });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { changed: boolean; shared: string; config: { level: number } };
  assert.deepEqual([body.changed, body.config.level], [true, 2]);
  assert.match(body.shared, /^Saved for every machine as [0-9a-f]{7} by Ada, and in effect now; the other machines take it at their next fetch\.$/);
  assert.equal(readFileSync(file, "utf8"), own, "this machine's file is not touched");
  assert.equal(loader.load().config?.level, 2);
  // One commit on top of the meta ref, by Ada, changing only the settings and their log, and on the remote.
  const commit = git(repo, "rev-parse", "refs/scopesoup/meta");
  assert.equal(git(repo, "rev-parse", "refs/scopesoup/meta^"), tip);
  assert.equal(git(repo, "log", "-1", "--format=%an", commit), "Ada");
  assert.deepEqual(git(repo, "diff", "--name-only", tip, commit).split("\n"), ["settings/log.jsonl", "settings/settings.json"]);
  assert.equal(git(origin, "rev-parse", "refs/scopesoup/meta"), commit);
  assert.deepEqual(JSON.parse(git(repo, "show", `${commit}:settings/settings.json`)), { project: "demo", checkCommand: ["node", "--test"], level: 2 });
  // The log line says who changed what; History shows it.
  const log = (await (await fetch(`${base}/api/settings/log`)).json()) as { entries: { who: string; machine: string; changes: unknown[] }[] };
  assert.deepEqual(log.entries.map((each) => [each.who, each.machine, each.changes]), [["Ada", "laptop-a", [{ key: "level", to: 2 }]], ["Ada", "laptop-a", [{ key: "project", to: "demo" }, { key: "checkCommand", to: ["node", "--test"] }]]]);
  const event = store.eventsAfter(0, 100).find((each) => each.kind === "config.changed");
  assert.equal((event?.data as { shared: { commit: string } }).shared.commit, commit);
  assert.equal(changes, 1);
});

test("POST /api/config refuses a project setting when nobody is picked at the board, and changes nothing", async () => {
  const before = state();
  const response = await fetch(`${base}/api/config`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ level: 1 }) });
  assert.equal(response.status, 400);
  assert.match(((await response.json()) as { errors: string[] }).errors[0] ?? "", /pick who you are at the top of the board first/);
  assert.equal(state(), before);
});

test("POST /api/config saves this machine's own setting into its file, with no commit", async () => {
  const refs = git(origin, "for-each-ref");
  const response = await post({ settings: { maxParallelSessions: { value: 3 } } });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { changed: boolean; shared?: string; config: { settings: { maxParallelSessions: { value: number } } } };
  assert.deepEqual([body.changed, body.shared, body.config.settings.maxParallelSessions.value], [true, undefined, 3]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).settings, { maxParallelSessions: { value: 3 } });
  assert.equal(git(origin, "for-each-ref"), refs);
});

test("POST /api/config saves a budget in the machine's store for every project, not in this project's file; GET shows the machine's budgets", async () => {
  const before = state();
  assert.deepEqual(((await (await fetch(`${base}/api/config`)).json()) as { budgets: unknown }).budgets, { five_hour: 0.8, seven_day: 0.8 });
  const response = await post({ settings: { budgetFiveHour: { value: 0.65 } } });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { changed: boolean; budgets: unknown; config: { settings: Record<string, unknown> } };
  assert.deepEqual([body.changed, body.budgets, "budgetFiveHour" in body.config.settings], [true, { five_hour: 0.65, seven_day: 0.8 }, false]);
  assert.equal(state(), before, "neither the file nor the shared settings changed");
  assert.deepEqual(machine.project("other").budgets(), { five_hour: 0.65, seven_day: 0.8 }, "another project on the machine paces to it");
  // With another setting in the same save, each goes to its place; a budget out of range is refused and nothing is saved.
  const both = await post({ settings: { budgetSevenDay: { value: 1.2 }, maxParallelSessions: { value: 2 } } });
  assert.equal(both.status, 200);
  assert.deepEqual([machineStore.budgets().seven_day, JSON.parse(readFileSync(file, "utf8")).settings.maxParallelSessions.value], [1.2, 2]);
  const wrong = await post({ settings: { budgetFiveHour: { value: 2.5 }, maxParallelSessions: { value: 4 } } });
  assert.equal(wrong.status, 400);
  assert.match(((await wrong.json()) as { errors: string[] }).errors[0] ?? "", /5-hour budget must be a number from 0 to 2/);
  assert.deepEqual([machineStore.budgets().five_hour, JSON.parse(readFileSync(file, "utf8")).settings.maxParallelSessions.value], [0.65, 2]);
  // The slider's far end is no cap: null.
  const none = await post({ settings: { budgetSevenDay: { value: null } } });
  assert.equal(none.status, 200);
  assert.deepEqual(((await none.json()) as { budgets: unknown }).budgets, { five_hour: 0.65, seven_day: null });
  assert.equal(machineStore.budgets().seven_day, null);
});

test("POST /api/config refuses level 4 while a need is missing, and leaves both files", async () => {
  const before = state();
  const response = await post({ level: 4 });
  assert.equal(response.status, 400);
  // Validation names the missing remoteUrl first; the level's own need (a check command) is tested in src/config/edit.test.ts.
  assert.match(((await response.json()) as { errors: string[] }).errors[0] ?? "", /needs remoteUrl/);
  assert.equal(state(), before);
});

test("POST /api/config refuses an invalid change with the errors and leaves both files", async () => {
  const before = state();
  const response = await post({ settings: { retriageShare: { value: 0.9 } } });
  assert.equal(response.status, 400);
  const body = (await response.json()) as { errors: string[] };
  assert.ok(body.errors.some((error) => error.includes("settings.retriageShare")));
  assert.equal(state(), before);
});

test("POST /api/config refuses an unsafe field, and level 4's fields below level 4, and leaves both files", async () => {
  const before = state();
  const response = await post({ repoPath: "elsewhere" });
  assert.equal(response.status, 400);
  assert.match(((await response.json()) as { errors: string[] }).errors[0] ?? "", /repoPath cannot be changed/);
  const below = await post({ checkCommand: ["node", "evil.js"] });
  assert.equal(below.status, 400);
  assert.match(((await below.json()) as { errors: string[] }).errors[0] ?? "", /only with level 4/);
  assert.equal(state(), before);
});

test("level 4 with no check command: the view proposes one and the remote URL; saving them saves level 4 and checkCommand for every machine and writes remoteUrl into this machine's file; a command that cannot be run is refused", async () => {
  const mergeQueueDir = mkdtempSync(join(tmpdir(), "scopesoup-config-merge-queue-"));
  const repo = join(mergeQueueDir, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", scripts: { check: "node --test", test: "node --test" } }));
  writeFileSync(join(repo, "pnpm-lock.yaml"), "");
  const mergeQueueFile = join(mergeQueueDir, "scopesoup.config.json");
  writeFileSync(mergeQueueFile, JSON.stringify({ machineName: "laptop-a", repoPath: "repo" }, null, 2) + "\n");
  // The shared settings in memory: a save is in effect at once, as on the meta ref.
  const shared = memorySettings({ project: "demo", level: 3 });
  const asked: string[] = [];
  const mergeQueueServer = createServer({
    store, now: () => new Date(T0), port: 0, configFile: mergeQueueFile, programFound: () => true,
    // No real git or PATH: the remote's URL and whether a program can be started are fakes.
    mergeQueue: { platform: "linux", remoteUrlOf: (_repo, remote) => (asked.push(remote), "git@example.invalid:demo.git") },
    checkCommandProblem: (command) => (command[0] === "absent-tool" ? "Could not find absent-tool on PATH." : null),
    sharedSettings: shared,
  });
  const url = (await mergeQueueServer.start()).url;
  try {
    const view = (await (await fetch(`${url}/api/config`)).json()) as { levels: { asks: string[]; pickable: boolean }[]; mergeQueue: { checkCommand: string[]; checkCommandFrom: string; remoteUrl: string } };
    assert.deepEqual([view.levels[4]?.asks, view.levels[4]?.pickable], [["checkCommand", "remoteUrl"], true]);
    assert.deepEqual(view.mergeQueue.checkCommand, ["pnpm", "run", "check"]);
    assert.match(view.mergeQueue.checkCommandFrom, /check script/);
    assert.equal(view.mergeQueue.remoteUrl, "git@example.invalid:demo.git");
    assert.deepEqual(asked, ["origin"]);
    const save = (body: unknown) => fetch(`${url}/api/config`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });

    const before = readFileSync(mergeQueueFile, "utf8") + JSON.stringify(shared.current());
    const refused = await save({ level: 4, checkCommand: ["absent-tool", "check"], remoteUrl: "git@example.invalid:demo.git" });
    assert.equal(refused.status, 400);
    assert.deepEqual(((await refused.json()) as { errors: string[] }).errors, ["checkCommand cannot be run: Could not find absent-tool on PATH."]);
    assert.equal(readFileSync(mergeQueueFile, "utf8") + JSON.stringify(shared.current()), before);

    const saved = await save({ level: 4, checkCommand: view.mergeQueue.checkCommand, remoteUrl: view.mergeQueue.remoteUrl });
    assert.equal(saved.status, 200);
    const body = (await saved.json()) as { config: { level: number }; mergeQueue: { checkCommand: string[]; checkCommandFrom: string; checkCandidates: { command: string[] }[] } | null };
    // The check question stays on the page with the file's command and the candidates found; git is not asked again.
    assert.deepEqual([body.config.level, body.mergeQueue?.checkCommandFrom, body.mergeQueue?.checkCandidates.map((each) => each.command.join(" "))], [4, "the project's shared settings", ["pnpm run check", "pnpm run test"]]);
    assert.deepEqual(asked, ["origin"]);
    const own = JSON.parse(readFileSync(mergeQueueFile, "utf8")) as Record<string, unknown>;
    const now = shared.current() as Record<string, unknown>;
    assert.deepEqual([now.level, now.checkCommand, own.remoteUrl], [4, ["pnpm", "run", "check"], "git@example.invalid:demo.git"]);
    assert.equal("level" in own || "remoteUrl" in now, false);
  } finally {
    await mergeQueueServer.stop();
    rmSync(mergeQueueDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("POST /api/config from another origin is refused", async () => {
  const before = state();
  const response = await post({ level: 3 }, { Origin: "https://elsewhere.example" });
  assert.equal(response.status, 403);
  assert.equal(state(), before);
});

test("a switch of Players answers with a line of what it did (#157)", async () => {
  const toSingle = (await (await post({ multiplayer: false })).json()) as { playersNote?: string };
  assert.match(toSingle.playersNote ?? "", /^Singleplayer: Items and settings stay on this machine from now on\. What is already on the remote stays there\./);
  // The settings' log names another machine's save: it is warned about.
  const other = await settings.save({ repoPath: repo, remote: "origin", machine: "laptop-b", by: "Bo", multiplayer: false, update: (current) => ({ ...current, bugLabels: ["bug"] }) });
  assert.ok(other.ok);
  const again = (await (await post({ multiplayer: true })).json()) as { playersNote?: string };
  assert.match(again.playersNote ?? "", /^Shared: your Items and settings are pushed to the remote\.$/);
  const none = (await (await post({ multiplayer: false })).json()) as { playersNote?: string };
  assert.match(none.playersNote ?? "", /Other machines have used this project \(laptop-b\); if they still use this remote, they keep its copy\./);
  const second = (await (await post({ multiplayer: true })).json()) as { playersNote?: string };
  assert.equal(second.playersNote, "Nothing new to share: the remote is up to date.");
  // Each share started here is recorded as a round is, so a good one clears the notice at once.
  assert.deepEqual(recorded.slice(-2), [{ state: "shared", machine: "laptop-a" }, { state: "shared", machine: "laptop-a" }]);
});

test("a shared setting saved in singleplayer stays in this clone, and the answer says so though there is a remote (#514)", async () => {
  await post({ multiplayer: false });
  try {
    const body = (await (await post({ roles: { implement: { model: "haiku" } } })).json()) as { shared?: string };
    assert.match(body.shared ?? "", /^Saved as [0-9a-f]{7} by Ada, and in effect now\. Singleplayer: it stays in this clone\.$/);
  } finally {
    await post({ multiplayer: true });
  }
  const local = { commit: "8976f46aaaa", changes: [], sharing: { state: "local" as const } };
  assert.equal(sharedSavedText({ ...local, multiplayer: true }, "Ada"), "Saved as 8976f46 by Ada, and in effect now. The repository has no remote, so it stays on this machine.");
});
