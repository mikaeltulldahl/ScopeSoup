import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { ProjectConfig } from "../config/types.ts";
import { commandFolder, PathRefused, workspacePath } from "./paths.ts";
import { poolRepoPath } from "./workspaces.ts";

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "scopesoup-paths-")));
after(() => rmSync(dir, { recursive: true, force: true }));
// A junction needs no privilege on Windows; it stands for any folder whose real path is another (a mapped or subst drive).
const link = (target: string, path: string): void => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");

function config(raw: Record<string, unknown>): ProjectConfig {
  const result = validateConfig({ project: "synthetic", machineName: "laptop-a", repoPath: "repo", ...raw }, dir);
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
}

test("a path is checked in its real form, and on Windows a command starts in the configured one", () => {
  mkdirSync(join(dir, "real", "slot-1"), { recursive: true });
  link(join(dir, "real"), join(dir, "spaces"));
  const c = config({ workspacesDir: join(dir, "spaces") });
  const path = workspacePath(c, "slot-1");
  assert.equal(path, join(dir, "real", "slot-1"));
  assert.equal(commandFolder(c, path, "win32"), join(dir, "spaces", "slot-1"));
  assert.equal(commandFolder(c, path, "linux"), path, "a POSIX process sees the real path whatever it is given");

  // Still refused for what it really is.
  assert.throws(() => workspacePath({ ...c, realPaths: [join(dir, "real")] }, "slot-1"), PathRefused);

  // The link leads elsewhere by the time the command starts: it starts in the folder that was checked.
  mkdirSync(join(dir, "elsewhere", "slot-1"), { recursive: true });
  unlinkSync(join(dir, "spaces"));
  link(join(dir, "elsewhere"), join(dir, "spaces"));
  assert.equal(commandFolder(c, path, "win32"), path);
});

test("the project's folder in a clone of the pool is spelled as the clone is configured", () => {
  mkdirSync(join(dir, "clones", "one", "libs", "project"), { recursive: true });
  link(join(dir, "clones"), join(dir, "pool"));
  const clone = join(dir, "pool", "one");
  const c = config({ workspaces: { kind: "pool", paths: [clone], projectSubdir: "libs/project" } });
  const path = poolRepoPath(c, clone);
  assert.equal(path, join(dir, "clones", "one", "libs", "project"));
  assert.equal(commandFolder(c, path, "win32"), join(clone, "libs", "project"));
});
