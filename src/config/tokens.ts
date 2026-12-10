// Scope Soup's own tokens (SCOPESOUP_GITHUB_TOKEN, SCOPESOUP_JIRA_TOKEN, SCOPESOUP_UPDATE_TOKEN) come from the environment, and
// a program Scope Soup starts would inherit them. The server and the app take them out of their own environment at start
// (`takeTokens`), so git and its hooks, the diff tool, the tray and the rest start without them; what is started with an
// environment made here (sessions, the check, the setup) gets it without them too, but for the one a session's item commands need.

import type { ProjectConfig } from "./types.ts";
import { isWindows } from "../hosts/platform.ts";

type Env = Record<string, string | undefined>;

// Windows' environment names are not case-sensitive.
const isToken = (name: string): boolean => /^SCOPESOUP_\w*TOKEN$/i.test(name);

/** `env` without Scope Soup's tokens, but for the one named `keep`. */
export function withoutTokens(env: Env, keep?: string): Env {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isToken(name) || name.toUpperCase() === keep));
}

/**
 * Takes the tokens out of `env` (this process's), and gives a copy that still has them, for the code that reads them. On Windows
 * the copy finds a name in any case (`PATH` finds `Path`), as `process.env` does there.
 */
export function takeTokens(env: Env = process.env, platform: NodeJS.Platform = process.platform): Env {
  const all: Env = { ...env };
  for (const name of Object.keys(env)) if (isToken(name)) delete env[name];
  if (!isWindows(platform)) return all;
  const key = (name: string | symbol): string | symbol => (typeof name === "string" ? (Object.keys(all).find((each) => each.toUpperCase() === name.toUpperCase()) ?? name) : name);
  return new Proxy(all, {
    get: (target, name) => Reflect.get(target, key(name)),
    has: (target, name) => Reflect.has(target, key(name)),
    getOwnPropertyDescriptor: (target, name) => Reflect.getOwnPropertyDescriptor(target, key(name)),
  });
}

/**
 * The token a session's item commands (`item list`, `item show`) read the project's Items with: on GitHub and Jira they ask the
 * host itself (src/items/cli.ts), on the meta branch the running server or the ref, with no token.
 */
export function itemToken(config: Pick<ProjectConfig, "host">, env: Env): string | undefined {
  // Without a `host` in the configuration the environment names it (src/hostSetup.ts); the item commands take its meta branch first.
  const kind = config.host?.kind ?? (env.SCOPESOUP_META_REPO ? "metaBranch" : env.SCOPESOUP_GITHUB_REPO ? "github" : undefined);
  return kind === "github" ? "SCOPESOUP_GITHUB_TOKEN" : kind === "jira" ? "SCOPESOUP_JIRA_TOKEN" : undefined;
}
