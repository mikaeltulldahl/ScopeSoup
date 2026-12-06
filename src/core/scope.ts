// An Item's size and paths (#369): triage's verdict, which a person may change at any time. Triage proposes; its size and paths count
// at once and never make the Item wait. A person's are a `scope` line in the Item's log (on the meta branch, or in Scope Soup's log on a
// GitHub or Jira issue), so every machine reads them; the newest such line is what counts from then on. A triage after it whose size or
// paths differ shows them as a proposal beside the person's, which holds nothing: Accept writes them as a person's line. Pure.

import type { LogRecord } from "../model/types.ts";

export const SIZES = ["small", "medium", "large"] as const;
export type Size = (typeof SIZES)[number];

export const isSize = (value: unknown): value is Size => typeof value === "string" && (SIZES as readonly string[]).includes(value);

/** The most paths a person's line keeps, and the longest path: as a triage's session line keeps them. */
export const MAX_PATHS = 50;
export const MAX_PATH = 300;

/** An Item's size and paths, and who set them. */
export interface Scope {
  size?: Size;
  paths: string[];
}

/** The `scope` line's kind: a person's size and paths for the Item. */
export const SCOPE_KIND = "scope";

/** The zero-width space a host's inert text puts in a word (`res​olve`, `@​acme`); never part of a path. */
const ZERO_WIDTH = /​/g;

/** The paths of a log line's field: strings that are not blank, trimmed, without a host's zero-width spaces, each once. */
export function pathsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((path): path is string => typeof path === "string").map((path) => path.replace(ZERO_WIDTH, "").trim()).filter((path) => path !== ""))];
}

/** A person's size and paths as the newest `scope` line has them, with who wrote it and when; undefined without one. */
export function personScope(log: readonly LogRecord[]): (Scope & { size: Size; at: string; who: string }) | undefined {
  for (let at = log.length - 1; at >= 0; at--) {
    const line = log[at]!;
    if (line.kind !== SCOPE_KIND || !isSize(line.fields.size)) continue;
    // On GitHub and Jira Scope Soup's log writes every line as its own: the person is a field.
    const who = typeof line.fields.person === "string" && line.fields.person.trim() ? line.fields.person.trim() : line.by.who;
    return { size: line.fields.size, paths: pathsOf(line.fields.paths), at: line.at, who };
  }
  return undefined;
}

/** The newest finished triage in the log (its `session` line with a verdict): its size and paths, and when. */
export function triageScope(log: readonly LogRecord[]): (Scope & { at: string }) | undefined {
  for (let at = log.length - 1; at >= 0; at--) {
    const line = log[at]!;
    if (line.kind === "session" && line.fields.role === "triage" && typeof line.fields.ready === "boolean") {
      return { ...(isSize(line.fields.size) ? { size: line.fields.size } : {}), paths: pathsOf(line.fields.paths), at: line.at };
    }
  }
  return undefined;
}

/**
 * The size and paths in use: a person's newest line, else triage's (`triage`, this machine's own answer when it has one, else the
 * newest triage line in the log). `from` says whose; `none` when neither has said.
 */
export function scopeInUse(log: readonly LogRecord[], triage?: { size: Size; paths: readonly string[] }): Scope & { from: "person" | "triage" | "none" } {
  const person = personScope(log);
  if (person) return { size: person.size, paths: person.paths, from: "person" };
  const triaged = triage ? { size: triage.size, paths: pathsOf(triage.paths) } : triageScope(log);
  if (triaged) return { ...(triaged.size ? { size: triaged.size } : {}), paths: triaged.paths, from: "triage" };
  return { paths: [], from: "none" };
}

const samePaths = (a: readonly string[], b: readonly string[]): boolean => {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((path, index) => path === right[index]);
};

/**
 * What a triage after a person's line proposes instead: its size and paths when either differs from the person's, and when it was
 * written. Undefined without a person's line, without a triage after it, or when the newest triage says the same.
 */
export function scopeProposal(log: readonly LogRecord[]): (Scope & { size: Size; at: string }) | undefined {
  const person = personScope(log);
  const triage = triageScope(log);
  // After it in the log, which is in fold order (meta branch) or as written (Scope Soup's log on an issue).
  const place = (at: string, kind: (line: LogRecord) => boolean): number => {
    for (let index = log.length - 1; index >= 0; index--) if (log[index]!.at === at && kind(log[index]!)) return index;
    return -1;
  };
  if (!person || !triage?.size || place(triage.at, (line) => line.kind === "session") < place(person.at, (line) => line.kind === SCOPE_KIND)) return undefined;
  if (triage.size === person.size && samePaths(triage.paths, person.paths)) return undefined;
  return { size: triage.size, paths: triage.paths, at: triage.at };
}

/** A person's size and paths as given to the board: refused in words when they do not fit. */
export function readScope(size: unknown, paths: unknown): Scope & { size: Size } | { problem: string } {
  if (!isSize(size)) return { problem: `The size must be one of ${SIZES.join(", ")}.` };
  if (paths !== undefined && !Array.isArray(paths)) return { problem: "The paths must be a list of paths." };
  const list = pathsOf(paths ?? []);
  if (list.length > MAX_PATHS) return { problem: `At most ${MAX_PATHS} paths.` };
  const long = list.find((path) => path.length > MAX_PATH);
  if (long !== undefined) return { problem: `A path is at most ${MAX_PATH} characters.` };
  if (list.some((path) => /[\u0000-\u001f\u007f]/.test(path))) return { problem: "A path cannot have line breaks or control characters." };
  return { size, paths: list };
}
