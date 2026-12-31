// The start with a remote that takes the connection and never answers, with the real server (src/main.ts) and git: the board is there
// within seconds and says that what it shows may be old; a clone that has no shared settings yet starts nothing. All names are synthetic.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { metaSettings } from "./config/metaSettings.ts";
import type { BoardView } from "./core/views.ts";
import { silentRemote } from "./hosts/silentRemote.ts";
import { git, isolateGitConfig } from "./orchestrator/fixtures/git-env.ts";

const restore = isolateGitConfig();
const dir = mkdtempSync(join(tmpdir(), "scopesoup-silent-start-"));
const remote = await silentRemote();
const cleanups: (() => void | Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  remote.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  restore();
});

/** Starts Scope Soup for the clone `<dir>/<name>/repo`, whose remote never answers. */
function start(name: string): { said: (text: RegExp, ms: number) => Promise<RegExpExecArray | null>; out: () => string } {
  const at = join(dir, name);
  const file = join(at, "scopesoup.config.json");
  writeFileSync(file, JSON.stringify({ version: 4, machineName: "laptop-a", repoPath: "repo", meta: { authorName: "Ada", authorEmail: "ada@example.invalid", prefix: "A" } }));
  const env = { ...process.env, SCOPESOUP_CONFIG: file, SCOPESOUP_DATA: join(at, "data"), SCOPESOUP_HOME: join(at, "home"), SCOPESOUP_PORT: "" };
  const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("./main.ts", import.meta.url))], { env, cwd: dir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = "";
  server.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  server.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()));
  const over = new Promise<void>((done) => server.once("exit", () => done()));
  // SIGKILL: a stop waits for the git commands under way, which is not what is tested here.
  cleanups.push(async () => { server.kill("SIGKILL"); await over; });
  return {
    out: () => out,
    async said(text, ms) {
      const end = Date.now() + ms;
      for (;;) {
        const found = text.exec(out);
        if (found || Date.now() > end) return found;
        await new Promise<void>((next) => setTimeout(next, 100));
      }
    },
  };
}

test("with settings from before, the board listens and says that the remote does not answer; without, nothing starts", { timeout: 120_000 }, async () => {
  const known = join(dir, "known", "repo");
  const fresh = join(dir, "fresh", "repo");
  for (const repo of [known, fresh]) {
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
  }
  const settings = metaSettings();
  cleanups.push(() => settings.stop());
  assert.ok((await settings.save({ repoPath: known, remote: "origin", machine: "laptop-a", by: "Ada", update: () => ({ project: "tides", level: 0, host: { kind: "metaBranch" } }) })).ok);
  for (const repo of [known, fresh]) git(repo, "remote", "add", "origin", remote.url);

  const [old, first] = [start("known"), start("fresh")];
  const listening = await old.said(/listening on (http:\S+)/, 45_000);
  assert.ok(listening, old.out());
  const board = (await (await fetch(new URL("/api/board", listening[1]))).json()) as BoardView;
  assert.match(board.status.share?.failed?.reason ?? "", /origin has not answered for 10 seconds/);
  assert.match(old.out(), /starting with the shared settings as this clone has them/);

  assert.ok(await first.said(/has no shared settings yet, so Scope Soup waits for them/, 20_000), first.out());
  assert.doesNotMatch(first.out(), /listening on|Orchestrator/);
});
