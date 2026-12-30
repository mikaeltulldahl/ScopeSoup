// Git commands that ask a remote which does not answer (#589). A connection that hangs fails no command: a fetch, a push or an
// ls-remote just does not end, and the tick waits for it. So git is told to end a connection over which nothing came for a minute
// (`patience`): git measures its own connection, so one that died while the laptop slept ends and a slow one goes on. Where git cannot be
// told (an ssh that is not OpenSSH, `git://`), each command has a limit. Then `createReach` keeps the other commands of a tick from
// waiting for the same remote: they fail at once until it answers a question asked beside them.

import { gitCommand } from "./gitRetry.ts";

/** How long a connection may say nothing before git ends it. */
const SILENT_S = 60;

/** For a push over HTTP, times this: the server's hooks run before it answers, and not every server says meanwhile that it lives. */
const PUSH_TIMES = 10;

/** The limit of a command, whatever git measures: a push runs hooks, and a clone or a fetch may bring a large repository over a slow line. */
export const longestMs = (command: string): number => (command === "ls-remote" ? 10 : 60) * 60_000;

/** The program of an ssh command, without its folder: `ssh`, `plink`. */
export const sshProgram = (command: string): string =>
  (/^"([^"]+)"|^(\S+)/.exec(command.trim())?.slice(1).find(Boolean) ?? "").replace(/^.*[\\/]/, "").replace(/\.exe$/i, "").toLowerCase();

/**
 * What to add to the environment `env` of a git command so that it ends a silent connection. A person's own low speed limit stays, and
 * so does their ssh command: OpenSSH's gets options after its own, of which ssh takes the first; another program is left alone. Options
 * win over `~/.ssh/config`.
 * `configured`: the output of `git config --get-regexp` for `OWN_SETTINGS`.
 */
export function patience(command: string, env: Readonly<Record<string, string | undefined>>, configured: string, silentS: number = SILENT_S): Record<string, string> {
  const ownHttp = env.GIT_HTTP_LOW_SPEED_LIMIT || env.GIT_HTTP_LOW_SPEED_TIME || /^http\..*lowspeed/im.test(configured);
  // As git: the environment's command, the configured one (the last), the environment's program.
  const own = env.GIT_SSH_COMMAND || [...configured.matchAll(/^core\.sshcommand (.+)$/gim)].at(-1)?.[1] || env.GIT_SSH;
  const openSsh = !/^ssh\.variant/im.test(configured) && (own === undefined || (own !== env.GIT_SSH && sshProgram(own) === "ssh"));
  return {
    ...(ownHttp ? {} : { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: String(command === "push" ? silentS * PUSH_TIMES : silentS) }),
    // No answer to four questions in a row, or none while it connects.
    ...(openSsh ? { GIT_SSH_COMMAND: `${own ?? "ssh"} -o ConnectTimeout=${Math.ceil(silentS / 2)} -o ServerAliveInterval=${Math.ceil(silentS / 4)} -o ServerAliveCountMax=4` } : {}),
  };
}

export const OWN_SETTINGS = String.raw`^(core\.sshcommand|ssh\.variant|http\..*lowspeed.*)$`;

/** What a command asks: `key` tells remotes apart, `name` is what a message says (an address may hold a password). */
export interface Asked {
  key: string;
  name: string;
}

export interface Reach {
  /** How long the remote has for the answer to `probe`. */
  readonly answerMs: number;
  readonly silentS: number;
  /**
   * Runs a command that asks a remote. `probe` asks the remote something small: whether it answered. Throws without running anything
   * while the remote is taken not to answer.
   */
  guard<T extends { code: number; stderr: string }>(asked: Asked, probe: () => Promise<boolean>, run: () => Promise<T>): Promise<T>;
}

export interface ReachOptions {
  now?: () => number;
  /** Default 60 s: a loaded server takes long too. */
  answerMs?: number;
  /** How long nothing is asked of a remote that did not answer. Default 2 minutes: short beside the hour a claim's renewal has left. */
  pauseMs?: number;
  silentS?: number;
}

/** What git, curl and ssh say of a connection that got no answer. Their sentences: a repository may be named `timeout`. */
const NO_ANSWER = / timed out|Timeout, server |Timeout was reached|Operation too slow|after \d{5,} ms: /;

/** `gitIn` ended the command at its limit. */
const AT_LIMIT = /did not finish within \d/;

/** Whether git says that the connection itself got no answer; any other failure is one. */
export const noAnswer = (said: string): boolean => NO_ANSWER.test(said);

/** A command that failed after longer than this may have failed on the connection, whatever it says (ssh told to be quiet). */
const SLOW_MS = 10_000;

/** The remote a git command asks, or null. */
export function remoteAsked(args: readonly string[]): string | null {
  const command = gitCommand(args);
  // `clone <options> <address> <folder>`.
  if (command === "clone") return args.at(-2) ?? null;
  if (command !== "fetch" && command !== "push" && command !== "ls-remote") return null;
  return args.slice(args.indexOf(command) + 1).find((arg) => !arg.startsWith("-")) ?? null;
}

export function createReach(options: ReachOptions = {}): Reach {
  const now = options.now ?? Date.now;
  const answerMs = options.answerMs ?? 60_000;
  const pauseMs = options.pauseMs ?? 120_000;
  /** Until when nothing is asked of a remote; once it is past, the remote is asked before anything is run. */
  const pausedUntil = new Map<string, number>();
  const asking = new Set<string>();

  /** Asks the remote, beside the commands: nothing waits for it. One question at a time per remote. */
  const ask = async (key: string, probe: () => Promise<boolean>): Promise<void> => {
    if (asking.has(key)) return;
    asking.add(key);
    try {
      if (await probe()) pausedUntil.delete(key);
      else pausedUntil.set(key, now() + pauseMs);
    } finally {
      asking.delete(key);
    }
  };

  return {
    answerMs,
    silentS: options.silentS ?? SILENT_S,
    async guard({ key, name }, probe, run) {
      const until = pausedUntil.get(key);
      if (until !== undefined) {
        if (now() >= until) void ask(key, probe);
        throw new Error(`${name} did not answer; it is asked again every ${Math.round(pauseMs / 60_000)} min`);
      }
      const started = Date.now();
      const failed = (said: string): void => {
        // One dead connection does not say that the remote is gone: it is asked at once, and the pause ends with its answer.
        // Nor does the short limit of a read that a person waits for: that one only asks.
        const took = Date.now() - started;
        if (noAnswer(said) || (AT_LIMIT.test(said) && took >= answerMs)) pausedUntil.set(key, now() + pauseMs);
        else if (!AT_LIMIT.test(said) && took < SLOW_MS) return;
        void ask(key, probe);
      };
      try {
        const result = await run();
        if (result.code !== 0) failed(result.stderr);
        else pausedUntil.delete(key);
        return result;
      } catch (error) {
        failed((error as Error).message);
        throw error;
      }
    },
  };
}
