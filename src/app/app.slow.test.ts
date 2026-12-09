// The app for real (issue #382's verification): two synthetic projects on one machine, no port set for either; `scopesoup open`
// in project B starts the app and opens B's tab, while A runs too; each board answers under the app's one address; Quit
// (`scopesoup stop`) ends both projects and the app. The projects are stand-ins at level 0 (src/app/trialProjects.ts): nothing
// runs, no agent starts. No browser opens: the test's show only records the address.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openApp, realDeps } from "../open.ts";
import { stopApp } from "../stop.ts";
import { projectSlug } from "./projects.ts";
import { trialProjects } from "./trialProjects.ts";

/** A port free now: the app's, which a person never sets (4310); the test must not take the real one. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

function getJson(url: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    get(url, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) });
        } catch {
          resolve({ status: response.statusCode ?? 0, body: text });
        }
      });
    }).on("error", reject);
  });
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until<T>(what: string, check: () => Promise<T | null>, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const got = await check().catch(() => null);
    if (got !== null) return got;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

interface Status { app: string; pid: number; projects: { slug: string; state: string; pid: number | null }[] }

test("two projects run at once under one address; open in B opens B; Quit ends both and the app", { timeout: 180_000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "scopesoup-app-"));
  const home = join(folder, "home");
  mkdirSync(home);
  const configs = await trialProjects(folder, ["alpha", "beta"]);
  const [configA, configB] = configs as [string, string];
  writeFileSync(join(home, "configs.json"), JSON.stringify({ configs }));
  const port = await freePort();
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("SCOPESOUP_")) env[key] = value;
  Object.assign(env, { SCOPESOUP_HOME: home, SCOPESOUP_APP_PORT: String(port), SCOPESOUP_UPDATE_CHECK: "off", SCOPESOUP_TRAY: "off" });
  Object.assign(env, { SCOPESOUP_GITHUB_TOKEN: "synthetic-g", SCOPESOUP_JIRA_TOKEN: "synthetic-j", SCOPESOUP_UPDATE_TOKEN: "synthetic-u" });
  const base = `http://127.0.0.1:${port}`;
  const opened: string[] = [];
  let appPid: number | null = null;
  try {
    // `scopesoup open` in project B: the app is not running, so it is started.
    const result = await openApp({ cwd: join(folder, "beta"), env: { ...env, SCOPESOUP_CONFIG: configB }, home, platform: process.platform }, { ...realDeps, show: async (url) => void opened.push(url) });
    assert.ok(result.ok, result.ok ? "" : result.error);
    assert.equal(result.started, true);
    const slugA = projectSlug(configA);
    const slugB = projectSlug(configB);
    assert.deepEqual(opened, [`${base}/#/${slugB}`]);

    const status = await until("both projects running", async () => {
      const got = (await getJson(`${base}/app/api/status`)).body as Status;
      return got.projects.length === 2 && got.projects.every((each) => each.state === "running") ? got : null;
    });
    appPid = status.pid;
    assert.deepEqual(status.projects.map((each) => each.slug), [slugA, slugB]);

    // Each board answers under the app's one address, from its own server (its own data folder, so its own store).
    for (const slug of [slugA, slugB]) {
      const health = await getJson(`${base}/p/${slug}/api/health`);
      assert.equal(health.status, 200);
      assert.equal((health.body as { ok: boolean }).ok, true);
    }
    for (const config of configs) assert.match(readFileSync(join(config, "..", "data", "scopesoup.log"), "utf8"), /Scope Soup is listening on http:\/\/127\.0\.0\.1:\d+/);
    const ports = configs.map((config) => Number(/listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(readFileSync(join(config, "..", "data", "scopesoup.log"), "utf8"))![1]));
    assert.notEqual(ports[0], ports[1]);
    assert.ok(!ports.includes(port));

    // The app hands a project's server Scope Soup's tokens (it looks for the Jira project, on a port where nothing listens), and
    // the server does not hand them on: the project's own git hook has the rest of the environment and no token.
    const post = async (path: string, body: unknown): Promise<string> => (await fetch(`${base}/p/${slugA}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) })).text();
    const looked = await post("/api/connect", { kind: "jira", site: `https://127.0.0.1:${await freePort()}`, project: "DEMO", deployment: "datacenter" });
    assert.match(looked, /"problems":\["/);
    assert.doesNotMatch(looked, /is not set/);
    const hooks = join(folder, "alpha", "scopesoup-repo", ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    // Written whole before it has its name, so it is never read half written.
    writeFileSync(join(hooks, "pre-push"), ["#!/bin/sh", 'out="$(git rev-parse --git-dir)/hook-env"', `env | sed "s/=.*//" > "$out.tmp" && mv "$out.tmp" "$out"`, ""].join("\n"), { mode: 0o755 });
    await post("/api/items", { title: "A synthetic item", as: "Ada" });
    const names = await until("the hook of a push", async () => readFileSync(join(hooks, "..", "hook-env"), "utf8").split(/\r?\n/));
    assert.ok(names.includes("SCOPESOUP_CONFIG"));
    assert.deepEqual(names.filter((name) => /^SCOPESOUP_\w*TOKEN$/i.test(name)), []);

    // `scopesoup open` in A while both run: nothing new starts, A's tab opens.
    const again = await openApp({ cwd: join(folder, "alpha"), env: { ...env, SCOPESOUP_CONFIG: configA }, home, platform: process.platform }, { ...realDeps, show: async (url) => void opened.push(url) });
    assert.ok(again.ok && !again.started);
    assert.equal(opened[1], `${base}/#/${slugA}`);
    const pids = ((await getJson(`${base}/app/api/status`)).body as Status).projects.map((each) => each.pid!);
    assert.deepEqual(pids, status.projects.map((each) => each.pid));

    // Quit: `scopesoup stop` ends both projects, then the app.
    const stopped = await stopApp(env, 90_000);
    assert.ok(stopped.ok, stopped.message);
    await until("every process gone", async () => ([appPid!, ...pids].every((pid) => !alive(pid)) ? true : null), 30_000);
    for (const config of configs) assert.match(readFileSync(join(config, "..", "data", "scopesoup.log"), "utf8"), /quit: stopping\./);
    assert.equal((await stopApp(env)).message, "Scope Soup is not running.");
  } finally {
    // Whatever failed: quit the app this test started (it ends both projects), else end it by its own process id, which ends
    // its projects with it (their input closes).
    if ((await stopApp(env, 30_000).catch(() => ({ ok: false }))).ok !== true || (appPid !== null && alive(appPid))) {
      const pid = appPid ?? (await getJson(`${base}/app/api/status`).then((got) => (got.body as Status).pid, () => null));
      if (pid !== null && alive(pid)) process.kill(pid);
    }
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
