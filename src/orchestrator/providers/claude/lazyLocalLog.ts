// The transcripts' reader (`localLog.ts`, decision 228), loaded only when it is first read: it uses Node's file system, and this
// provider's module is also read by the board's build, which has no Node.

import type { Env, LocalLog } from "../../agent.ts";

type Reader = { localLogIn(folder: string): LocalLog; logsFolder(env: Env): string };

/** The log of this machine's transcripts for `env`, its reader loaded at the first refresh. */
export function lazyLocalLog(env: Env): LocalLog {
  let log: LocalLog | undefined;
  return {
    async refresh(since, running) {
      if (!log) {
        // Not a literal, so neither the board's typecheck nor its bundler follows it.
        const path = "./localLog.ts";
        const reader = (await import(/* @vite-ignore */ path)) as Reader;
        log = reader.localLogIn(reader.logsFolder(env));
      }
      return log.refresh(since, running);
    },
    requests: () => log?.requests() ?? [],
  };
}
