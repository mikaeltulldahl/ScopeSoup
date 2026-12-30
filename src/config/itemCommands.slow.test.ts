// The commands that read Items, run as an agent session runs them (in sh), in an install on a machine without pnpm. On Windows
// there is no Node on the PATH either: the launcher finds the one the .exe put in the home.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { createTestRepo, itemMd } from "../hosts/metaBranch/testRepo.ts";
import { buildRelease } from "../release.ts";
import { setupHome } from "../upgrade/home.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "scopesoup-agent-items-")));
const repo = createTestRepo();
after(() => {
  repo.cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A PATH with sh's tools and git, no pnpm, and a Node only where the install brings none; and the sh to run. */
function bareMachine(home: string): { path: string; sh: string } {
  if (process.platform === "win32") {
    mkdirSync(join(home, "node"));
    copyFileSync(process.execPath, join(home, "node", "node.exe"));
    // <Git>/mingw64/libexec/git-core -> <Git>
    const git = resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "..", "..", "..");
    const tools = join(git, "usr", "bin");
    return { path: [tools, join(git, "cmd")].join(delimiter), sh: join(tools, "sh.exe") };
  }
  const tools = join(root, "tools");
  mkdirSync(tools);
  symlinkSync(process.execPath, join(tools, "node"));
  for (const tool of ["dirname", "head", "tr", "git"]) symlinkSync(execFileSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(tools, tool));
  return { path: tools, sh: "/bin/sh" };
}

test("in an install, the item commands the roles may run work without pnpm", { timeout: 240_000 }, () => {
  // A home with a space, as in a Windows account's name.
  const home = join(root, "my home");
  const dist = join(root, "dist");
  mkdirSync(dist);
  writeFileSync(join(dist, "index.html"), "<html></html>");
  const release = buildRelease({ outDir: join(home, "scopesoup-0.1.0"), webDist: dist, version: "0.1.0", commit: null, checked: false });
  setupHome(release);

  const file = join(root, "scopesoup.config.json");
  const raw = { version: 4, machineName: "laptop-a", repoPath: repo.dir };
  const shared = { project: "synthetic", host: { kind: "metaBranch", write: false } };
  writeFileSync(file, JSON.stringify(raw));
  repo.commit("refs/scopesoup/meta", { format: "1\n", "settings/settings.json": JSON.stringify(shared), "items/A-1/item.md": itemMd("A-1", "Tide table", "todo") }, "2026-11-20T08:00:00Z");

  // What the installed release itself, not this checkout, gives the roles.
  const script = join(root, "tools.ts");
  writeFileSync(script, [
    `import { validateConfig } from ${JSON.stringify(pathToFileURL(join(release, "src", "config", "validate.ts")).href)};`,
    `const result = validateConfig(${JSON.stringify({ ...raw, ...shared })}, ${JSON.stringify(root)});`,
    "if (!result.ok) throw new Error(result.errors.join(\" \"));",
    "console.log(JSON.stringify(Object.values(result.config.roles).map((role) => role.allowedTools)));",
  ].join("\n"));
  const roles = JSON.parse(execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", script], { encoding: "utf8" })) as string[][];
  assert.equal(roles.length, 3);

  const { path, sh } = bareMachine(home);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!/^(path|init_cwd|scopesoup_.*)$/i.test(name)) env[name] = value;
  Object.assign(env, { PATH: path, SCOPESOUP_CONFIG: file, SCOPESOUP_DATA: join(root, "data") });
  const run = (command: string): string => execFileSync(sh, ["-c", command], { cwd: repo.dir, env, encoding: "utf8", windowsHide: true });
  assert.throws(() => run("pnpm --version"), "the machine has no pnpm");
  if (process.platform === "win32") assert.throws(() => run("node --version"), "nor a Node on its PATH");

  const itemTools = roles.map((tools) => tools.filter((tool) => /scopesoup|pnpm/.test(tool)));
  for (const tools of itemTools) assert.deepEqual(tools.map((tool) => / item \w+\*\)$/.exec(tool)?.[0]), [" item list*)", " item show*)"], tools.join(", "));
  const command = (tool: string | undefined): string => (tool ?? "").slice("Bash(".length, -"*)".length);
  assert.match(run(command(itemTools[0]![0])), /A-1 .*Tide table/);
  assert.match(run(`${command(itemTools[0]![1])} A-1`), /What tide table means/);
});
