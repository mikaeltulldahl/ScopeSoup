// The projects the app shows: the configs on this machine's list (`configs.json` in Scope Soup's home, src/config/locate.ts),
// and any other config `scopesoup open` was run for while the app runs. Each has a slug, the part of its address under the
// app (`/p/<slug>/`): the config folder's name, made safe, and a short hash of the config's path, so two projects never share
// one and a project keeps its slug while its config stays where it is.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { readKnownConfigs } from "../config/locate.ts";

export interface ProjectEntry {
  slug: string;
  /** The config file, absolute. */
  configFile: string;
  /** The config folder's name: the tab's name until the project's server says its own. */
  folderName: string;
}

/** A path as the OS compares it: case-insensitive on Windows. */
export function pathKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const full = resolve(path);
  return platform === "win32" ? full.replace(/\//g, "\\").toLowerCase() : full;
}

export function projectSlug(configFile: string, platform: NodeJS.Platform = process.platform): string {
  const name = basename(dirname(resolve(configFile))).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "project";
  const hash = createHash("sha256").update(pathKey(configFile, platform)).digest("hex").slice(0, 6);
  return `${name}-${hash}`;
}

export function projectEntry(configFile: string, platform: NodeJS.Platform = process.platform): ProjectEntry {
  const file = resolve(configFile);
  return { slug: projectSlug(file, platform), configFile: file, folderName: basename(dirname(file)) };
}

/**
 * The list's configs, then the extra ones, each once, in that order; a config file that is not there (a stale entry, or one
 * being written again) is left out. Null when the list cannot be read: nothing is known then.
 */
export function listedProjects(home: string | null, extras: readonly string[], platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = existsSync): ProjectEntry[] | null {
  const list = home ? readKnownConfigs(home) : [];
  if (list === null) return null;
  const seen = new Set<string>();
  const entries: ProjectEntry[] = [];
  for (const file of [...list, ...extras]) {
    const key = pathKey(file, platform);
    if (seen.has(key) || !exists(file)) continue;
    seen.add(key);
    entries.push(projectEntry(file, platform));
  }
  return entries;
}

/** Slugs are safe in a URL path segment: lower-case letters, digits and dashes. */
export const isSlug = (value: string): boolean => /^[a-z0-9-]{1,64}$/.test(value);
