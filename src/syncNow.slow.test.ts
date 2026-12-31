// The button Sync now, with the real server (src/main.ts) and git: an Item another machine wrote shows at once, and a remote that cannot
// be reached is said on the status line (#594). The polls' own fetch is a minute away meanwhile. All names are synthetic.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { metaSettings } from "./config/metaSettings.ts";
import type { BoardView } from "./core/views.ts";
import { createMetaBranchHost } from "./hosts/metaBranch/index.ts";
import { git, isolateGitConfig } from "./orchestrator/fixtures/git-env.ts";

const restore = isolateGitConfig();
const dir = mkdtempSync(join(tmpdir(), "scopesoup-sync-now-"));
const cleanups: (() => void | Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  restore();
});

/** Waits until `read` gives something, for at most `ms`. */
async function within<T>(ms: number, read: () => Promise<T | undefined>): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await read();
    if (got !== undefined || Date.now() > end) return got;
    await new Promise<void>((next) => setTimeout(next, 100));
  }
}

test("Sync now shows what another machine wrote without waiting for the next fetch by the clock, and says when the remote cannot be reached", async () => {
  const origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  const [a, b] = [join(dir, "a", "repo"), join(dir, "b", "repo")];
  git(dir, "clone", "-q", origin, a);
  git(dir, "clone", "-q", origin, b);
  const settings = metaSettings();
  cleanups.push(() => settings.stop());
  assert.ok((await settings.save({ repoPath: a, remote: "origin", machine: "laptop-a", by: "Ada", update: () => ({ project: "tides", level: 0, host: { kind: "metaBranch" } }) })).ok);
  const other = createMetaBranchHost({ repoDir: a, allowWrites: true, person: { name: "Ada", email: "ada@example.invalid" }, machine: "laptop-a", idPrefix: "A" });
  cleanups.push(() => other.stop());

  const file = join(dir, "b", "scopesoup.config.json");
  writeFileSync(file, JSON.stringify({ version: 4, machineName: "laptop-b", repoPath: "repo", meta: { authorName: "Bo", authorEmail: "bo@example.invalid", prefix: "B" } }));
  // Polls far apart, so what shows came with the press.
  const env = { ...process.env, SCOPESOUP_CONFIG: file, SCOPESOUP_DATA: join(dir, "b", "data"), SCOPESOUP_HOME: join(dir, "home"), SCOPESOUP_POLL_SECONDS: "3600", SCOPESOUP_PORT: "" };
  const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("./main.ts", import.meta.url))], { env, cwd: dir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = "";
  server.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  server.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
  const over = new Promise<void>((done) => server.once("exit", () => done()));
  cleanups.push(async () => { server.kill(); await over; });
  const url = await within(60_000, async () => /listening on (http:\S+)/.exec(out)?.[1]);
  assert.ok(url, out);
  const board = async () => (await (await fetch(new URL("/api/board", url))).json()) as BoardView;
  const press = async () => assert.equal((await fetch(new URL("/api/refresh", url), { method: "POST" })).status, 202);
  const shows = async (title: string) => (JSON.stringify((await board()).lanes).includes(title) ? true : undefined);
  // The first read is over: the next fetch by the clock is a minute away.
  assert.ok(await within(30_000, async () => (await board()).status.sync.lastAt), out);

  await other.write!.createWork!({ title: "Show the tide at noon" });
  await press();
  assert.ok(await within(20_000, () => shows("Show the tide at noon")), `the Item of the other machine is on the board\n${out}`);

  renameSync(origin, join(dir, "moved.git"));
  await press();
  const failed = await within(20_000, async () => (await board()).status.share?.failed);
  assert.match(failed?.reason ?? "", /ls-remote origin/, `the status line says that the remote was not reached\n${out}`);
});
