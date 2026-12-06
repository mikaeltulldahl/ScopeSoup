// Stopping Scope Soup once (src/main.ts): every way in (Ctrl-C, an upgrade's restart, the app's "quit" line, the app's input
// closing) shares the one stop under way, so none of them exits before it has finished (sessions ended, the stopped event
// written, the store closed). The first reason decides the exit code: an upgrade asks the launcher for a restart.

export interface Stopper {
  /** Starts the stop, or joins the one under way; resolves when it has finished. */
  stop(reason: string): Promise<void>;
  /** The reason of the stop under way or done, or null. */
  reason(): string | null;
}

export function stopOnce(run: (reason: string) => Promise<void>): Stopper {
  let first: string | null = null;
  let stopping: Promise<void> | null = null;
  return {
    stop(reason) {
      if (!stopping) {
        first = reason;
        stopping = run(reason);
      }
      return stopping;
    },
    reason: () => first,
  };
}

/**
 * The app's way to end a project it runs: a line "quit" on `input`, or `input` ending (the app is gone). Either stops it,
 * then exits with `codeFor` the first reason of the stop (an upgrade under way keeps its restart).
 */
export function quitOnInput(input: NodeJS.ReadableStream, stopper: Stopper, exit: (code: number) => void, codeFor: (reason: string) => number): void {
  const quit = (): void => void stopper.stop("quit").then(() => exit(codeFor(stopper.reason() ?? "quit")));
  let buffered = "";
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    buffered = (buffered + chunk).slice(-64);
    if (/(^|\n)quit\r?\n/.test(buffered)) quit();
  });
  input.on("end", quit);
  input.on("error", quit);
}
