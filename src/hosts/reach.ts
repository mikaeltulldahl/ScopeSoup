// Whether a git remote answers, for every git command that asks it (#589). A connection that hangs fails no command: a fetch, a push
// or an ls-remote just does not end, and the tick waits for it. So a command that takes long has the remote asked beside it, on a
// connection of its own, with a time limit. No answer ends the command, and for a while every command to this remote fails at once, so
// one that hangs costs a tick one wait and not one per command. After that the remote is asked again, beside the commands, which go on
// failing at once until it answers. An answer (also a refusal) lets a command go on, up to a limit well above what it needs: its own
// connection may be dead while new ones work, as after a laptop slept.

import { gitCommand } from "./gitRetry.ts";

/** A command under way, and how it is ended before its time. */
export interface Hold {
  end?: (why: string) => unknown;
}

/** What a command asks: `key` tells remotes apart, `name` is what a message says (an address may hold a password). */
export interface Asked {
  key: string;
  name: string;
  /** The git command (`fetch`), for its limit. */
  command: string;
}

export interface Reach {
  /** How long the remote has for the answer to `probe`. */
  readonly answerMs: number;
  /**
   * Runs a command that asks a remote. `probe` asks the remote something small: false when it did not answer within `answerMs`. Throws
   * without running anything while the remote is taken not to answer.
   */
  guard<T extends { code: number }>(asked: Asked, probe: () => Promise<boolean>, run: (hold: Hold) => Promise<T>): Promise<T>;
}

export interface ReachOptions {
  now?: () => number;
  /** How long a command runs before the remote is asked beside it, and between two such questions. Default 30 s. */
  checkMs?: number;
  /** Default 60 s: a loaded server, or a line that a large fetch fills, takes long too. */
  answerMs?: number;
  /** How long nothing is asked of a remote that did not answer. Default 2 minutes: short beside the hour a claim's renewal has left. */
  pauseMs?: number;
  /** The longest a command may run, whatever the remote answers. Default an hour for a push (its hooks) and a clone, else 10 minutes. */
  limitMs?: (command: string) => number;
}

/** A command that failed after longer than this may have failed on the connection (a connect that timed out), so the remote is asked. */
const SLOW_MS = 5000;

/** The remote a git command asks, or null. */
export function remoteAsked(args: readonly string[]): string | null {
  const command = gitCommand(args);
  // `clone <options> <address> <folder>`.
  if (command === "clone") return args.at(-2) ?? null;
  if (command !== "fetch" && command !== "push" && command !== "ls-remote") return null;
  return args.slice(args.indexOf(command) + 1).find((arg) => !arg.startsWith("-")) ?? null;
}

const seconds = (ms: number): string => (ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

export function createReach(options: ReachOptions = {}): Reach {
  const now = options.now ?? Date.now;
  const checkMs = options.checkMs ?? 30_000;
  const answerMs = options.answerMs ?? 60_000;
  const pauseMs = options.pauseMs ?? 120_000;
  const limitOf = options.limitMs ?? ((command: string) => (command === "push" || command === "clone" ? 60 : 10) * 60_000);
  /** Until when nothing is asked of a remote; once it is past, the remote is asked before anything is run. */
  const pausedUntil = new Map<string, number>();
  const asking = new Map<string, Promise<boolean>>();
  /** How many commands succeeded, by remote: one that did while a question was out answers it. */
  const succeeded = new Map<string, number>();

  /** One question at a time per remote, whoever waits for it. */
  const answers = (key: string, probe: () => Promise<boolean>): Promise<boolean> => {
    const under = asking.get(key);
    if (under) return under;
    const before = succeeded.get(key);
    const asked = probe().then((said) => {
      const answered = said || succeeded.get(key) !== before;
      if (answered) pausedUntil.delete(key);
      else pausedUntil.set(key, now() + pauseMs);
      return answered;
    }).finally(() => asking.delete(key));
    asking.set(key, asked);
    return asked;
  };

  return {
    answerMs,
    async guard({ key, name, command }, probe, run) {
      const why = `${name} did not answer within ${seconds(answerMs)}; it is asked again after ${seconds(pauseMs)}`;
      const until = pausedUntil.get(key);
      if (until !== undefined) {
        // Nothing waits for this answer: a command after it runs.
        if (now() >= until) void answers(key, probe);
        throw new Error(why);
      }
      const started = Date.now();
      const limitMs = limitOf(command);
      const hold: Hold = {};
      let over = false;
      let timer: NodeJS.Timeout;
      const watch = (): void => {
        timer = setTimeout(() => {
          if (Date.now() - started >= limitMs) return void hold.end?.(`was ended: it took longer than ${seconds(limitMs)}`);
          void answers(key, probe).then((answered) => {
            if (over) return;
            if (!answered) hold.end?.(`was ended: ${why}`);
            else watch();
          });
        }, checkMs);
      };
      watch();
      let code: number | undefined;
      try {
        const result = await run(hold);
        code = result.code;
        return result;
      } finally {
        over = true;
        clearTimeout(timer!);
        if (code === 0) {
          succeeded.set(key, (succeeded.get(key) ?? 0) + 1);
          pausedUntil.delete(key);
        } else if (Date.now() - started > SLOW_MS && !pausedUntil.has(key)) void answers(key, probe);
      }
    },
  };
}
