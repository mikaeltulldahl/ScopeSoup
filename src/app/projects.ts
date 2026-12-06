// The projects the app shows: the configs on this machine's list (`configs.json` in Scope Soup's home, src/config/locate.ts),
// and any other config `scopesoup open` was run for while the app runs. Each has a slug, the part of its address under the
// app (`/p/<slug>/`): the config folder's name, made safe, and a short hash of the config's path, so two projects never share
// one and a project keeps its slug while its config stays where it is.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { knownConfigsPath, readKnownConfigs } from "../config/locate.ts";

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
 * being written again) is left out. A list that cannot be read gives only the extra ones, and `problem` says so.
 */
export function listedProjects(home: string | null, extras: readonly string[], platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = existsSync): { entries: ProjectEntry[]; problem: string | null } {
  const read = home ? readKnownConfigs(home) : [];
  const list = read ?? [];
  const problem = read === null && home ? `${knownConfigsPath(home)} cannot be read; the projects already running keep running` : null;
  const seen = new Set<string>();
  const entries: ProjectEntry[] = [];
  for (const file of [...list, ...extras]) {
    const key = pathKey(file, platform);
    if (seen.has(key) || !exists(file)) continue;
    seen.add(key);
    entries.push(projectEntry(file, platform));
  }
  return { entries, problem };
}

/**
 * What the supervisor is given this round: the projects listed, and while the list cannot be read also every project it
 * already knows (`known`, their config files), so a broken list quits nothing and a project `scopesoup open` added still runs.
 */
export function roundEntries(listed: { entries: readonly ProjectEntry[]; problem: string | null }, known: readonly string[], platform: NodeJS.Platform = process.platform): ProjectEntry[] {
  const out = [...listed.entries];
  if (listed.problem) for (const file of known) if (!out.some((entry) => entry.slug === projectSlug(file, platform))) out.push(projectEntry(file, platform));
  return out;
}

/** Slugs are safe in a URL path segment: lower-case letters, digits and dashes. */
export const isSlug = (value: string): boolean => /^[a-z0-9-]{1,64}$/.test(value);
