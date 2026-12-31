// Sync now (#594): fetches what the other machines wrote first, and then reads every host. The polls fetch by their own clock
// (`fetchIntervalMs`), so a read alone would show another machine's Item only up to a minute later.

import { FETCH_WITHIN_MS } from "../ports/host.ts";

export interface SyncNowOptions {
  /** Fetches the meta ref, however long ago the last fetch was, and says itself when it failed. */
  fetch: () => Promise<void>;
  /** The fetch has not answered for `ms`: a person who pressed Sync now is told so, and not left to wait for git to give up. */
  late: (ms: number) => void;
  /** Reads the hosts into the store. */
  refresh: () => Promise<void>;
  /** Default `FETCH_WITHIN_MS`. */
  withinMs?: number;
}

/** Waits for `asked`; when it has not ended within `ms`, `late` runs and its end is waited for instead. */
export async function answered(asked: Promise<void>, ms: number, late: () => Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const over = new Promise<"late">((done) => (timer = setTimeout(() => done("late"), ms)));
  try {
    if ((await Promise.race([asked, over])) === "late") await late();
  } finally {
    clearTimeout(timer);
  }
}

/** One round at a time: every press while one runs shares the one that follows it, so presses in a row never fetch side by side. */
export function createSyncNow(options: SyncNowOptions): () => Promise<void> {
  const withinMs = options.withinMs ?? FETCH_WITHIN_MS;
  let running: Promise<void> | null = null;
  let queued: Promise<void> | null = null;

  async function round(): Promise<void> {
    const fetched = options.fetch().catch(() => undefined);
    await answered(fetched, withinMs, async () => {
      // The hosts themselves (GitHub, Jira) may answer all the same: they are read now, and again if the fetch comes through.
      options.late(withinMs);
      await options.refresh();
      await fetched;
    });
    await options.refresh();
  }

  function run(): Promise<void> {
    const current: Promise<void> = round()
      .catch(() => undefined)
      .then(() => {
        running = null;
      });
    running = current;
    return current;
  }

  return () => {
    if (!running) return run();
    queued ??= running.then(() => {
      queued = null;
      return run();
    });
    return queued;
  };
}
