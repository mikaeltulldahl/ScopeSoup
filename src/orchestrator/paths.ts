// Where a session may run. The two invariants are checked before every launch: the working
// directory is inside the workspaces directory, and it is nowhere near a path marked as real.

import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { overlaps, within } from "../config/validate.ts";
import type { ProjectConfig } from "../config/types.ts";
import { isWindows } from "../hosts/platform.ts";
import { ITEM_BRANCH_PREFIX } from "../model/people.ts";
import type { Ref } from "../model/types.ts";
import { refKey } from "../model/types.ts";

/** A directory-safe name for an item: `[A-Za-z0-9._-]` kept, the rest `_`, with a hash when that changed anything. */
export function workspaceKey(ref: Ref): string {
  const key = refKey(ref);
  const safe = key.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 80);
  return `${safe}-${createHash("sha1").update(key).digest("hex").slice(0, 8)}`;
}

/** Every item branch starts with this. */
export const BRANCH_PREFIX = ITEM_BRANCH_PREFIX;

/** The branch a session works on for an item. */
export function workBranch(ref: Ref): string {
  const safe = ref.id.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[-.]+|[-.]+$/g, "").replace(/\.{2,}/g, ".").slice(0, 60);
  return `${BRANCH_PREFIX}${safe || createHash("sha1").update(ref.id).digest("hex").slice(0, 8)}`;
}

/** Resolves symlinks in the part of the path that exists, so a link cannot smuggle a path past the checks. */
export function realish(path: string): string {
  let existing = resolve(path);
  const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    tail.unshift(basename(existing));
    existing = parent;
  }
  let real = existing;
  try {
    // .native: also the long form of a Windows 8.3 short name (RUNNER~1), as git gives it, and macOS's /private/var.
    real = realpathSync.native(existing);
  } catch {
    // Keep the unresolved path; the textual checks still apply.
  }
  return join(real, ...tail);
}

/**
 * The folder a command is started in for `real`, a checked path (`workspacePath`, `poolRepoPath`): the same folder, as the configuration
 * spells it. On Windows the real form of a mapped drive is `\\server\share`, where cmd.exe does not start, and a program there sees the
 * path it was given (on POSIX it sees the real one anyway). Resolved again here: when it no longer names `real`, `real` it is.
 */
export function commandFolder(config: Pick<ProjectConfig, "workspaces" | "workspacesDir">, real: string, platform: NodeJS.Platform = process.platform): string {
  if (!isWindows(platform)) return real;
  for (const configured of config.workspaces.kind === "pool" ? [...config.workspaces.paths, config.workspacesDir] : [config.workspacesDir]) {
    const root = realish(configured);
    if (!within(root, real)) continue;
    const folder = join(resolve(configured), relative(root, real));
    if (samePath(folder, real)) return folder;
  }
  return real;
}

/** Whether two paths name one folder, links followed (macOS /var is /private/var; a Windows 8.3 short name is the long one). */
export function samePath(a: string, b: string): boolean {
  const [x, y] = [realish(a), realish(b)];
  return within(x, y) && within(y, x);
}

/** Whether either folder contains the other, as the paths are spelled or with links followed (`overlaps` compares the spelling only). */
export function overlapsReally(a: string, b: string): boolean {
  return overlaps(a, b) || overlaps(realish(a), realish(b));
}

export class PathRefused extends Error {}

/** The worktree directory for a workspace key. Throws PathRefused when an invariant fails. */
export function workspacePath(config: ProjectConfig, key: string): string {
  if (key === "" || key === "." || key === ".." || /[\\/]/.test(key)) throw new PathRefused(`"${key}" is not a workspace name.`);
  const root = realish(config.workspacesDir);
  const path = realish(join(config.workspacesDir, key));
  if (!within(root, path) || path === root) throw new PathRefused(`${path} is not inside the workspaces directory ${root}.`);
  for (const real of config.realPaths) {
    const marked = realish(real);
    if (overlaps(marked, path)) throw new PathRefused(`${path} overlaps ${marked}, which is marked as real. Sessions never run there.`);
    if (within(marked, realish(config.repoPath))) throw new PathRefused(`The repository ${config.repoPath} is inside ${marked}, which is marked as real.`);
  }
  return path;
}
