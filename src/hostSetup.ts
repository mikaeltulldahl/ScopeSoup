// Which hosts Scope Soup syncs, from the project's configuration file or, when the file has no
// `host`, from the environment as before. Tokens always come from the environment.
//
// The rule: a `host` in the file wins, and the SCOPESOUP_GITHUB_REPO, SCOPESOUP_WRITE,
// SCOPESOUP_META_* variables are then not read. The machine's name is only the file's `machineName`.

import { metaPartOf } from "./config/edit.ts";
import { writesOffShared } from "./config/validate.ts";
import type { HostConfig, ProjectConfig } from "./config/types.ts";
import { createGitHubHost } from "./hosts/github/index.ts";
import { createJiraHost } from "./hosts/jira/index.ts";
import { logInRecords, logLinesOnly } from "./hosts/localLog.ts";
import type { MetaBranchHost } from "./hosts/metaBranch/index.ts";
import { createMetaBranchHost, DEFAULT_META_REF } from "./hosts/metaBranch/index.ts";
import type { Records } from "./hosts/records.ts";
import type { Host } from "./ports/host.ts";

type Env = Record<string, string | undefined>;
type GitHubHostConfig = Extract<HostConfig, { kind: "github" }>;
type MetaBranchHostConfig = Extract<HostConfig, { kind: "metaBranch" }>;
type JiraHostConfig = Extract<HostConfig, { kind: "jira" }>;

/** The hosts to sync, as plain settings. The environment can name both; the file names one. */
export interface HostSettings {
  /** "file" when the configuration file's `host` decided, "environment" otherwise. */
  from: "file" | "environment";
  meta?: MetaBranchHostConfig;
  github?: GitHubHostConfig;
  /** A Jira project; only from the configuration file. */
  jira?: JiraHostConfig;
  /** The Jira host as the shared settings have it now: its filter and components are read from it at each use (Settings changes them). */
  jiraLive?: () => JiraHostConfig | undefined;
  /** Whether the meta ref is fetched and pushed: the file's `multiplayer`, asked before each round (singleplayer keeps it here). */
  shares?: () => boolean;
  /**
   * This machine's name in claims and log lines on either host: the file's `machineName`, never the computer's host
   * name. Absent only without a configuration file, and then nothing may be written.
   */
  machine?: string;
  /** Scope Soup's records of the GitHub or Jira issues (#399); absent, the ones on `meta` when that is there too. */
  records?: Records;
  /**
   * The Items' logs are written on this machine where writes to the host are off (#551): Scope Soup itself, with a project configuration.
   * Writes off go with singleplayer only. Absent for the item commands, which then only read.
   */
  localLog?: true;
  /** For a command that only reads: the meta branch is fetched and never pushed. */
  fetchOnly?: boolean;
}

const ENV_HOST_VARIABLES = ["SCOPESOUP_GITHUB_REPO", "SCOPESOUP_WRITE", "SCOPESOUP_META_REPO", "SCOPESOUP_META_WRITE", "SCOPESOUP_META_AUTHOR_NAME", "SCOPESOUP_META_AUTHOR_EMAIL", "SCOPESOUP_META_PREFIX", "SCOPESOUP_META_REMOTE", "SCOPESOUP_META_FETCH_SECONDS"];

/** The environment variables that are set but not read because the file has a `host`. */
export function ignoredVariables(settings: HostSettings, env: Env): string[] {
  return settings.from === "file" ? ENV_HOST_VARIABLES.filter((name) => env[name] !== undefined) : [];
}

export function hostSettings(config: ProjectConfig | null, env: Env, resolvePath: (path: string) => string): HostSettings {
  const host = config?.host;
  if (host) {
    if (host.kind === "github") return { from: "file", github: host, machine: config.machineName };
    if (host.kind === "jira") return { from: "file", jira: host, machine: config.machineName };
    const multiplayer = config.multiplayer;
    return { from: "file", meta: host, machine: config.machineName, shares: () => multiplayer };
  }
  const settings: HostSettings = { from: "environment", ...(config ? { machine: config.machineName, shares: ((multiplayer) => () => multiplayer)(config.multiplayer) } : {}) };
  if (env.SCOPESOUP_META_REPO) {
    const write = env.SCOPESOUP_META_WRITE === "1";
    const remote = env.SCOPESOUP_META_REMOTE ?? "origin";
    settings.meta = {
      kind: "metaBranch",
      repoPath: resolvePath(env.SCOPESOUP_META_REPO),
      write,
      remote: remote === "none" ? null : remote,
      fetchSeconds: Number(env.SCOPESOUP_META_FETCH_SECONDS ?? 60),
      ...(env.SCOPESOUP_META_AUTHOR_NAME ? { authorName: env.SCOPESOUP_META_AUTHOR_NAME } : {}),
      ...(env.SCOPESOUP_META_AUTHOR_EMAIL ? { authorEmail: env.SCOPESOUP_META_AUTHOR_EMAIL } : {}),
      ...(env.SCOPESOUP_META_PREFIX ? { prefix: env.SCOPESOUP_META_PREFIX } : {}),
    };
    if (write && (!settings.meta.authorName || !settings.meta.authorEmail)) {
      throw new Error("SCOPESOUP_META_WRITE=1 with SCOPESOUP_META_REPO needs SCOPESOUP_META_AUTHOR_NAME and SCOPESOUP_META_AUTHOR_EMAIL: meta commits are made as that person.");
    }
  }
  if (env.SCOPESOUP_GITHUB_REPO) {
    settings.github = {
      kind: "github",
      repo: env.SCOPESOUP_GITHUB_REPO,
      write: env.SCOPESOUP_WRITE === "1",
    };
  }
  if (!settings.machine && (settings.meta?.write || settings.github?.write)) {
    throw new Error(`${settings.meta?.write ? "SCOPESOUP_META_WRITE=1" : "SCOPESOUP_WRITE=1"} needs a configuration file with machineName (for example "machineName": "desk"): claims and log lines name this machine. SCOPESOUP_MACHINE is no longer read.`);
  }
  return settings;
}

/**
 * Why Scope Soup must not run like this, in words for the person, or null: several machines work on the project, and Scope Soup may not write to one of
 * its hosts (#551). Each machine would keep its log to itself, and none would see what the others do. This looks at hosts that environment
 * variables name; validate.ts refuses the same in a configuration file. The item commands do not ask this, as they may read such a host.
 */
export function writesOffRefusal(config: ProjectConfig, settings: HostSettings): string | null {
  const kind = [settings.github, settings.meta].find((host) => host?.write === false)?.kind;
  if (settings.from !== "environment" || !config.multiplayer || !kind) return null;
  return `${writesOffShared(kind)} The host is from the environment here: ${kind === "github" ? "SCOPESOUP_WRITE=1" : "SCOPESOUP_META_WRITE=1"} turns writes on.`;
}

/**
 * The meta branch beside a GitHub or Jira project's host, in the project's clone, with writes on: its drafts (#339) and Scope
 * Soup's records of its issues (#399). Its commits are by the author `meta` in this machine's file names, else by Scope Soup, and
 * a draft's id has its prefix, else one made from the machine's name. Singleplayer (`shares`): this machine's meta ref only.
 */
export function metaBeside(config: ProjectConfig, configFile: string, shares: () => boolean, fetchOnly = false): MetaBranchHost {
  const part = metaPartOf(configFile);
  const prefix = part.prefix || `D${config.machineName.replace(/[^A-Za-z0-9]/g, "")}`.slice(0, 16);
  return createMetaBranchHost({ repoDir: config.repoPath, allowWrites: true, machine: config.machineName, remote: config.remote, shares, fetchOnly, idPrefix: prefix, person: authorOf(part) });
}

/** The author of this machine's meta commits: the one its file names, else Scope Soup. */
const authorOf = (part: { authorName?: string; authorEmail?: string }): { name: string; email: string } =>
  part.authorName && part.authorEmail ? { name: part.authorName, email: part.authorEmail } : { name: "Scope Soup", email: "scopesoup@localhost.invalid" };

/**
 * Creates the hosts. A GitHub or Jira host that may be written never runs without Scope Soup's records: without them it would make no claim,
 * and two machines could start the same Item. The GitHub host reads its token from SCOPESOUP_GITHUB_TOKEN, the Jira host from
 * SCOPESOUP_JIRA_TOKEN.
 */
export function createHosts(settings: HostSettings, env: Env, log: (line: string) => void = console.log, onLabelCreated?: (repo: string, name: string) => void, onOutsideFilter?: (key: string, reason: string) => void, onRightsRefused?: (repo: string, reason: string) => void): Host[] {
  const configured: Host[] = [];
  let records = settings.records;
  const meta = settings.meta;
  if (meta) {
    if (meta.write && !meta.prefix) log("Warning: no id prefix is set (meta.prefix in this machine's scopesoup.config.json, or SCOPESOUP_META_PREFIX), so no item can be created on this machine. Give each machine its own prefix (A, B, ...).");
    const logOnly = !meta.write && settings.localLog === true && settings.machine !== undefined;
    const made = createMetaBranchHost({
      repoDir: meta.repoPath,
      ...((meta.write && meta.authorName && meta.authorEmail) || logOnly
        ? {
          allowWrites: true,
          person: authorOf(meta),
          ...(settings.machine ? { machine: settings.machine } : {}),
          remote: meta.remote,
          ...(settings.shares ? { shares: settings.shares } : {}),
          ...(settings.fetchOnly ? { fetchOnly: true } : {}),
          fetchIntervalMs: meta.fetchSeconds * 1000,
          ...(meta.prefix ? { idPrefix: meta.prefix } : {}),
        }
        : {}),
    });
    const host = logOnly ? logLinesOnly(made) : made;
    configured.push(host);
    records ??= host.records ?? undefined;
  }
  if (!records && (settings.github?.write || settings.jira?.write)) {
    throw new Error(`Scope Soup may write to ${settings.github ? "GitHub" : "Jira"}, but has nowhere to keep its own records of the issues (claims, log, votes)${meta ? `: the meta branch in ${meta.repoPath} is read-only. Set SCOPESOUP_META_WRITE=1 with SCOPESOUP_META_AUTHOR_NAME and SCOPESOUP_META_AUTHOR_EMAIL, or unset SCOPESOUP_META_REPO to keep them in the project's own clone` : ""}.`);
  }
  /** A host with writes off keeps its Items' logs in the records here. */
  const withLog = (host: Host, write: boolean): Host => (!write && settings.localLog && records ? logInRecords(host, records) : host);
  const gh = settings.github;
  if (gh) {
    const token = env.SCOPESOUP_GITHUB_TOKEN;
    if (!token) throw new Error(`The GitHub host ${gh.repo} is configured but SCOPESOUP_GITHUB_TOKEN is not set. The token is only read from the environment.`);
    configured.push(withLog(createGitHubHost({ token, repo: gh.repo, allowWrites: gh.write, conventions: true, onRightsRefused: onRightsRefused ? (line: string) => onRightsRefused(gh.repo, line) : log, ...(records ? { records } : {}), ...(onLabelCreated ? { onLabelCreated: (name: string) => onLabelCreated(gh.repo, name) } : {}) }), gh.write));
  }
  const jira = settings.jira;
  if (jira) {
    const token = env.SCOPESOUP_JIRA_TOKEN;
    if (!token) throw new Error(`The Jira host ${jira.site} (project ${jira.project}) is configured but SCOPESOUP_JIRA_TOKEN is not set. The token is only read from the environment: ${jira.deployment === "cloud" ? "a Jira Cloud API token" : "a personal access token"}.`);
    // The filter and components as they are now; another site or project (a Connect) waits for the restart, as the rest does.
    const live = (): JiraHostConfig => {
      const now = settings.jiraLive?.();
      return now && now.site === jira.site && now.project === jira.project ? now : jira;
    };
    // The project's changes stay on its git remote: Jira has no pull requests.
    configured.push(withLog(createJiraHost({
      site: jira.site, project: jira.project, deployment: jira.deployment, token, conventions: true, allowWrites: jira.write,
      ...(records ? { records } : {}),
      // Live: asked at each read and write, so a change in Settings holds from the next one.
      filter: () => live().filter,
      components: () => live().components,
      ...(onOutsideFilter ? { onOutsideFilter } : { log }),
      ...(jira.issueType ? { issueType: jira.issueType } : {}),
      ...(jira.childIssueType ? { childIssueType: jira.childIssueType } : {}),
      ...(jira.transitions ? { transitions: jira.transitions } : {}),
      ...(jira.resolutions ? { resolutions: jira.resolutions } : {}),
      ...(jira.relatesLink ? { relatesLink: jira.relatesLink } : {}),
      ...(jira.duplicateLink ? { duplicateLink: jira.duplicateLink } : {}),
      ...(jira.commentLimit ? { commentLimit: jira.commentLimit } : {}),
      ...(jira.answerers ? { answerers: jira.answerers } : {}),
      ...(jira.email ? { email: jira.email } : {}),
      ...(jira.priorities ? { priorities: jira.priorities } : {}),
      ...(jira.abandonedResolutions ? { abandonedResolutions: jira.abandonedResolutions } : {}),
      ...(jira.blocksLink ? { blocksLink: jira.blocksLink } : {}),
    }), jira.write));
  }
  return configured;
}

export function describeHosts(settings: HostSettings): string {
  const names = [
    ...(settings.meta ? [`${DEFAULT_META_REF} in ${settings.meta.repoPath}`] : []),
    ...(settings.github ? [settings.github.repo] : []),
    ...(settings.jira ? [`Jira project ${settings.jira.project} on ${settings.jira.site}${settings.jira.write ? "" : " (read-only)"}`] : []),
  ];
  if (names.length === 0) return "No host is configured: nothing is synced.";
  return `Syncing ${names.join(" and ")} (host from the ${settings.from === "file" ? "configuration file" : "environment"}).`;
}

/** What this machine still needs for the project's host, before it starts agents (#127). */
export interface MachineSetup {
  kind: "github" | "jira" | "metaBranch";
  /** In words, each with where it goes: `jira.email` (this machine's file), `SCOPESOUP_JIRA_TOKEN` (the environment). */
  missing: string[];
}

/**
 * What the active host needs from this machine and it lacks: a GitHub or Jira token in the environment, a Jira Cloud account's
 * email in this machine's file, or for a meta branch host with writes on this machine's `meta` part (the author of its meta
 * commits and the prefix of its ids). Null when nothing is missing.
 */
export function machineSetup(config: ProjectConfig | null, env: Env): MachineSetup | null {
  const host = config?.host;
  if (host?.kind === "metaBranch") {
    if (!host.write) return null;
    const missing = [...(host.authorName ? [] : ["meta.authorName"]), ...(host.authorEmail ? [] : ["meta.authorEmail"]), ...(host.prefix ? [] : ["meta.prefix"])];
    return missing.length > 0 ? { kind: "metaBranch", missing } : null;
  }
  if (host?.kind === "github") return env.SCOPESOUP_GITHUB_TOKEN ? null : { kind: "github", missing: ["SCOPESOUP_GITHUB_TOKEN"] };
  if (host?.kind !== "jira") return null;
  const missing = [...(host.deployment === "cloud" && !host.email ? ["jira.email"] : []), ...(env.SCOPESOUP_JIRA_TOKEN ? [] : ["SCOPESOUP_JIRA_TOKEN"])];
  return missing.length > 0 ? { kind: "jira", missing } : null;
}
