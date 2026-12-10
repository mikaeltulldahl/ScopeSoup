// `scopesoup open` with fakes: no app, no browser, no clock. src/app/app.slow.test.ts runs it against a real app.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appSpec, appUrl, openApp, serverSpec } from "./open.ts";
import type { AppAnswer, OpenDeps, ServerSpec } from "./open.ts";

function fixture(run: (config: string, folder: string) => Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "scopesoup-open-"));
  const config = join(folder, "scopesoup.config.json");
  writeFileSync(config, "{}");
  return run(config, folder).finally(() => rmSync(folder, { recursive: true, force: true }));
}

/** Fakes: the app answers from `upAfter` asks on (Infinity: never); time moves only when `sleep` is called. */
function fakes(upAfter: number, answer: AppAnswer = "app") {
  const calls = { asks: 0, spawned: [] as ServerSpec[], opened: [] as string[], added: [] as string[] };
  let time = 0;
  const deps: OpenDeps = {
    ask: async () => (++calls.asks > upAfter ? answer : "none"),
    addProject: async (_url, config) => {
      calls.added.push(config);
      return { slug: "proj-abc123" };
    },
    spawnServer: (spec) => void calls.spawned.push(spec),
    show: async (url) => void calls.opened.push(url),
    sleep: async (ms) => void (time += ms),
    now: () => time,
  };
  return { calls, deps };
}

test("when the app answers, open has it run this project and opens that project's tab", () => fixture(async (config, folder) => {
  const { calls, deps } = fakes(0);
  const result = await openApp({ cwd: folder, env: { SCOPESOUP_CONFIG: config }, home: null, platform: "win32" }, deps);
  assert.deepEqual(result.ok && [result.started, result.url], [false, "http://127.0.0.1:4310/#/proj-abc123"]);
  assert.equal(calls.spawned.length, 0);
  assert.deepEqual(calls.added, [config]);
  assert.deepEqual(calls.opened, ["http://127.0.0.1:4310/#/proj-abc123"]);
}));

test("when the app is down, open starts it, waits for it, then opens it; --background opens no window", () => fixture(async (config, folder) => {
  const { calls, deps } = fakes(3);
  const result = await openApp({ cwd: folder, env: { SCOPESOUP_CONFIG: config, SCOPESOUP_APP_PORT: "4999" }, home: null, platform: "win32", background: true }, deps);
  assert.ok(result.ok && result.started);
  assert.equal(calls.spawned.length, 1);
  assert.match(calls.spawned[0]!.args.join(" "), /src[\\/]app[\\/]main\.ts$/);
  assert.equal(calls.opened.length, 0);
  assert.equal(result.ok && result.url, "http://127.0.0.1:4999/#/proj-abc123");
}));

test("outside a project open opens the app as it is", () => fixture(async (_config, folder) => {
  const outside = join(folder, "elsewhere");
  mkdirSync(outside);
  const { calls, deps } = fakes(0);
  const result = await openApp({ cwd: outside, env: {}, home: null, platform: "win32" }, deps);
  assert.ok(result.ok);
  assert.deepEqual(calls.opened, ["http://127.0.0.1:4310/"]);
  assert.equal(calls.added.length, 0);
}));

test("something else on the app's address is refused, and nothing is started or opened", () => fixture(async (config, folder) => {
  const { calls, deps } = fakes(0, "other");
  const result = await openApp({ cwd: folder, env: { SCOPESOUP_CONFIG: config }, home: null, platform: "win32" }, deps);
  assert.match(result.ok ? "" : result.error, /Something other than Scope Soup's app answers/);
  assert.deepEqual([calls.spawned.length, calls.opened.length], [0, 0]);
}));

test("an app that never answers is an error naming its log", () => fixture(async (config, folder) => {
  const { calls, deps } = fakes(Infinity);
  const result = await openApp({ cwd: folder, env: { SCOPESOUP_CONFIG: config }, home: null, platform: "win32", timeoutMs: 5000 }, deps);
  assert.match(result.ok ? "" : result.error, /did not answer on http:\/\/127\.0\.0\.1:4310 within 5 seconds\. See .*scopesoup-app\.log/);
  assert.equal(calls.opened.length, 0);
}));

test("with the launcher in Scope Soup's home, the app and each project are started through it", () => fixture(async (config, folder) => {
  const home = join(folder, "home");
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(join(home, "bin", "scopesoup.cmd"), "@echo off");
  const launcher = join(home, "bin", "scopesoup.cmd");
  const app = appSpec({ cwd: folder, env: {}, home, platform: "win32" });
  assert.deepEqual([app.command, app.args, app.logFile], ["cmd.exe", ["/d", "/c", launcher, "app"], join(home, "app.log")]);
  const project = serverSpec(home, "win32", config, "log", join(folder, "data"), {});
  assert.deepEqual([project.command, project.args], ["cmd.exe", ["/d", "/c", launcher, "start"]]);
  assert.deepEqual([project.env.SCOPESOUP_CONFIG, project.env.SCOPESOUP_DATA], [config, join(folder, "data")]);
}));

test("on Linux and macOS the sh launcher is run with /bin/sh", () => fixture(async (config, folder) => {
  const home = join(folder, "home");
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(join(home, "bin", "scopesoup"), "#!/bin/sh\n");
  const launcher = join(home, "bin", "scopesoup");
  const app = appSpec({ cwd: folder, env: {}, home, platform: "linux" });
  assert.deepEqual([app.command, app.args], ["/bin/sh", [launcher, "app"]]);
  const project = serverSpec(home, "darwin", config, "log", join(folder, "data"), {});
  assert.deepEqual([project.command, project.args], ["/bin/sh", [launcher, "start"]]);
}));

test("the app's address is 127.0.0.1:4310 unless SCOPESOUP_APP_PORT says another", () => {
  assert.equal(appUrl({}), "http://127.0.0.1:4310");
  assert.equal(appUrl({ SCOPESOUP_APP_PORT: "8080", SCOPESOUP_PORT: "9" }), "http://127.0.0.1:8080");
});
