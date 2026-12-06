// Scope Soup's log on a host that keeps it in one place it rewrites whole (GitHub's log comment, Jira's log property, #377): a write
// reads the lines, adds one and writes them all, so a write between the read and the write would lose a line. In this process the writes
// of one Item take turns (`inLogTurn`); and each write reads the log back and writes again what it meant to keep and is not there
// (`appendVerified`). That catches another machine's write only when it lands between this write and its read-back; one that lands after
// the read-back can still drop a line, since neither host offers a conditional write of it.

/** One line of the log as written: when, what kind, its fields. */
export interface LogEntry {
  at: string;
  kind: string;
  fields: Record<string, unknown>;
}

const turns = new Map<string, Promise<unknown>>();

/** Runs `work` once the log writes for `key` (one Item on one host) before it in this process are done. */
export function inLogTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const mine = (turns.get(key) ?? Promise.resolve()).then(work, work);
  const tail = mine.then(() => undefined, () => undefined);
  turns.set(key, tail);
  void tail.then(() => {
    if (turns.get(key) === tail) turns.delete(key);
  });
  return mine;
}

const same = (a: LogEntry, b: LogEntry): boolean => a.at === b.at && a.kind === b.kind && JSON.stringify(a.fields) === JSON.stringify(b.fields);

/** The lines of `wanted` that `have` lacks. */
export function missingFrom(wanted: readonly LogEntry[], have: readonly LogEntry[]): LogEntry[] {
  return wanted.filter((line) => !have.some((each) => same(each, line)));
}

/** `have` with `extra` put in by time (a line at the same time after those there). */
export function withLines(have: readonly LogEntry[], extra: readonly LogEntry[]): LogEntry[] {
  const all = [...have];
  for (const line of extra) {
    const at = all.findIndex((each) => each.at > line.at);
    all.splice(at === -1 ? all.length : at, 0, line);
  }
  return all;
}

/** The log as read now (with how many lines were dropped for its length so far), and how to write it whole in its place. */
export interface OpenLog {
  lines: readonly LogEntry[];
  dropped: number;
  write(lines: LogEntry[]): Promise<void>;
}

/**
 * One line more in the log (`line` makes it from the lines there, or says null: nothing to add), then a read-back. A line it meant to
 * keep that is not there (a write in between took it) is written again with what is there then, up to `tries` times; its own line is
 * made again from that log if it is gone. Returns the line written, or null when there was nothing to add.
 */
export async function appendVerified(open: () => Promise<OpenLog>, line: (log: readonly LogEntry[]) => LogEntry | null, tries = 3): Promise<LogEntry | null> {
  let keep: LogEntry[] = [];
  let mine: LogEntry | null = null;
  let state = await open();
  for (let attempt = 1; ; attempt++) {
    const base = withLines(state.lines, missingFrom(keep, state.lines));
    const there = mine !== null && state.lines.some((each) => same(each, mine!));
    if (!there) mine = attempt === 1 || mine ? line(base) : null;
    const wanted = mine && !there ? [...base, mine] : base;
    if (wanted.length === state.lines.length) return mine;
    const dropped = state.dropped;
    await state.write(wanted);
    state = await open();
    // A write over the length limit drops the oldest lines but the newest `links` and `scope` lines (`dropOldest`), and counts them:
    // those are not lost.
    const pinned = new Set([wanted.findLastIndex((each) => each.kind === "links"), wanted.findLastIndex((each) => each.kind === "scope")]);
    const trimmed = new Set(wanted.filter((_each, index) => !pinned.has(index)).slice(0, Math.max(0, state.dropped - dropped)));
    const lost = missingFrom(wanted, state.lines).filter((each) => !trimmed.has(each));
    if (lost.length === 0) return mine;
    if (attempt >= tries) throw new Error(`the log lost ${lost.map((each) => `a ${each.kind} line`).join(", ")} to other writes ${tries} times.`);
    keep = wanted.filter((each) => each !== mine && !trimmed.has(each));
  }
}

/** Whether two lines are the same line. */
export const sameLine = same;

/** The line a `logLine` call asks for, made from the log as it is: its fields with what `fieldsFrom` works out, or null for none. */
export function lineFrom(line: { kind: string; fields: Record<string, unknown>; fieldsFrom?: (log: readonly LogEntry[]) => Record<string, unknown> | null }, log: readonly LogEntry[], at: string, clip: (kind: string, fields: Record<string, unknown>) => Record<string, unknown>): LogEntry | null {
  const from = line.fieldsFrom ? line.fieldsFrom(log) : {};
  return from === null ? null : { at, kind: line.kind, fields: clip(line.kind, { ...line.fields, ...from }) };
}
