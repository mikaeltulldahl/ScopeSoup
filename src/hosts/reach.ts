// Whether a git remote answers, for every git command that asks it (#589). A connection that hangs fails no command: a fetch, a push
// or an ls-remote just does not end, and the tick waits for it. So a command that takes long has the remote asked beside it, with a
// time limit: an answer (also a refusal) lets the command go on, however long it takes (a slow hook, a large fetch); none ends it. For
// a while after that every command to this remote fails at once, so one that hangs costs a tick one wait and not one per command. Then
// the remote is asked again before the next command.

import { gitCommand } from "./gitRetry.ts";

/** A command under way, and how it is ended before its time. */
export interface Hold {
  end?: (why: string) => unknown;
}

export interface Reach {
  /** How long the remote has for the answer to `probe`. */
  readonly answerMs: number;
  /**
   * Runs a command that asks `remote`. `probe` asks the remote something small: false when it did not answer within `answerMs`. Throws
   * without running anything while the remote is taken not to answer.
   */
  guard<T extends { code: number }>(remote: string, probe: () => Promise<boolean>, run: (hold: Hold) => Promise<T>): Promise<T>;
}

export interface ReachOptions {
  now?: () => number;
  /** How long a command runs before the remote is asked beside it, and between two such questions. Default 30 s. */
  checkMs?: number;
  /** Default 30 s: a slow machine's ssh takes some seconds. */
  answerMs?: number;
  /** How long nothing is asked of a remote that did not answer. Default 2 minutes: short beside the hour a claim's renewal has left. */
  pauseMs?: number;
}

/** A command that failed after longer than this may have failed on the connection (a connect that timed out), so the remote is asked. */
const SLOW_MS = 10_000;

/** The commands that ask a remote; each names it as its first argument that is no option. */
const ASKS = new Set(["fetch", "push", "ls-remote"]);

/** The remote a git command asks, or null. */
export function remoteAsked(args: readonly string[]): string | null {
  const command = gitCommand(args);
  if (!ASKS.has(command)) return null;
  return args.slice(args.indexOf(command) + 1).find((arg) => !arg.startsWith("-")) ?? null;
}

const seconds = (ms: number): string => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

export function createReach(options: ReachOptions = {}): Reach {
  const now = options.now ?? Date.now;
  const checkMs = options.checkMs ?? 30_000;
  const answerMs = options.answerMs ?? 30_000;
  const pauseMs = options.pauseMs ?? 120_000;
  /** Until when nothing is asked of a remote; once it is past, the remote is asked before anything else is. */
  const pausedUntil = new Map<string, number>();
  const asking = new Map<string, Promise<boolean>>();

  /** One question at a time per remote, whoever waits for it. */
  const answers = (remote: string, probe: () => Promise<boolean>): Promise<boolean> => {
    const under = asking.get(remote);
    if (under) return under;
    const asked = probe().then((answered) => {
      if (answered) pausedUntil.delete(remote);
      else pausedUntil.set(remote, now() + pauseMs);
      return answered;
    }).finally(() => asking.delete(remote));
    asking.set(remote, asked);
    return asked;
  };

  return {
    answerMs,
    async guard(remote, probe, run) {
      const why = `${remote} did not answer within ${seconds(answerMs)}; it is asked again after ${seconds(pauseMs)}`;
      const until = pausedUntil.get(remote);
      if (until !== undefined && (now() < until || !(await answers(remote, probe)))) throw new Error(why);
      const started = Date.now();
      const hold: Hold = {};
      let over = false;
      let timer: NodeJS.Timeout;
      const watch = (): void => {
        timer = setTimeout(() => {
          void answers(remote, probe).then((answered) => {
            if (over) return;
            if (!answered) hold.end?.(`was ended: ${why}`);
            watch();
          });
        }, checkMs);
      };
      watch();
      let failed = true;
      try {
        const result = await run(hold);
        failed = result.code !== 0;
        return result;
      } finally {
        over = true;
        clearTimeout(timer!);
        // Said for the commands after this one.
        if (failed && Date.now() - started > SLOW_MS && !pausedUntil.has(remote)) await answers(remote, probe);
      }
    },
  };
}
