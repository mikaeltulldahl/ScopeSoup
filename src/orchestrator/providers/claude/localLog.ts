// Claude Code's own logs of every session on this machine (decision 227): each session's transcript, a JSON line per entry, in
// `<config folder>/projects/<folder>/<session id>.jsonl`, and a subagent's in `<folder>/<session id>/subagents/<agent>.jsonl` (its
// lines carry the parent's session id). The config folder is `CLAUDE_CONFIG_DIR`, else `.claude` in the home folder.
//
// Only an assistant entry's `type`, `timestamp`, `sessionId`, `message.id`, `message.model` and `message.usage` are decoded; every
// other value (a message's content, a tool's input or output) is skipped over without being decoded, and nothing else is kept or logged. What is kept per request is its time, its
// session id and a price-weighted sum (`prices.ts`). Files are read incrementally: each file's offset is remembered and only new
// bytes are read; a file not written since the span began is not opened.
//
// Two kinds of repeated line are skipped: a message written as several lines (one per content block, each with the same usage), by
// its id among the file's last few; and the earlier session's lines a resumed session copies into its own file, which keep their
// first session's id (only a line of the file's own session counts).

import { homedir } from "node:os";
import { join } from "node:path";
import type { Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import type { LocalRequest } from "../../../core/localTokens.ts";
import type { Env, LocalLog } from "../../agent.ts";
import { weigh } from "./prices.ts";

/** Where the logs are: `projects` in the config folder. */
export function logsFolder(env: Env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
}

interface FileState {
  session: string;
  offset: number;
  size: number;
  mtimeMs: number;
  /** The bytes after the last full line read. */
  carry: Buffer;
  /** The last message ids read, for a message written as several lines. */
  recent: string[];
  requests: LocalRequest[];
}

const RECENT = 8;
const CHUNK = 1 << 20;

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

const ASSISTANT = Buffer.from('"type":"assistant"');
const USAGE = Buffer.from('"usage"');
const QUOTE = 0x22;

const isSpace = (byte: number | undefined): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
function skipSpace(bytes: Buffer, at: number): number {
  while (at < bytes.length && isSpace(bytes[at])) at++;
  return at;
}

/** Just after the string whose opening quote is at `at`; -1 when it does not end. */
function stringEnd(bytes: Buffer, at: number): number {
  for (let i = at + 1; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === QUOTE) return i + 1;
    if (byte === 0x5c) i++;
  }
  return -1;
}

/** Just after the JSON value that starts at `at`, which is skipped, not read; -1 when it does not end. */
function valueEnd(bytes: Buffer, at: number): number {
  const first = bytes[at];
  if (first === QUOTE) return stringEnd(bytes, at);
  if (first !== 0x5b && first !== 0x7b) {
    let end = at;
    while (end < bytes.length && bytes[end] !== 0x2c && bytes[end] !== 0x7d && bytes[end] !== 0x5d && !isSpace(bytes[end])) end++;
    return end;
  }
  let depth = 0;
  for (let i = at; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === QUOTE) {
      // A string: on to its closing quote, past escapes.
      for (i++; i < bytes.length && bytes[i] !== QUOTE; i++) if (bytes[i] === 0x5c) i++;
    } else if (byte === 0x5b || byte === 0x7b) depth++;
    else if (byte === 0x5d || byte === 0x7d) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * The values of the keys `wanted` in the JSON object at `at`, each parsed alone; every other member's value is skipped without
 * being decoded (a message's content, a tool's input). Undefined when it is not a well-formed object.
 */
function membersOf(bytes: Buffer, at: number, wanted: readonly string[]): Map<string, unknown> | undefined {
  const found = new Map<string, unknown>();
  let i = skipSpace(bytes, at);
  if (bytes[i] !== 0x7b) return undefined;
  i = skipSpace(bytes, i + 1);
  if (bytes[i] === 0x7d) return found;
  for (;;) {
    if (bytes[i] !== QUOTE) return undefined;
    const keyEnd = stringEnd(bytes, i);
    if (keyEnd < 0) return undefined;
    const key = JSON.parse(bytes.toString("utf8", i, keyEnd)) as string;
    i = skipSpace(bytes, keyEnd);
    if (bytes[i] !== 0x3a) return undefined;
    const start = skipSpace(bytes, i + 1);
    const end = valueEnd(bytes, start);
    if (end < 0) return undefined;
    if (wanted.includes(key)) found.set(key, key === "message" ? start : JSON.parse(bytes.toString("utf8", start, end)));
    i = skipSpace(bytes, end);
    if (bytes[i] === 0x7d) return found;
    if (bytes[i] !== 0x2c) return undefined;
    i = skipSpace(bytes, i + 1);
  }
}

/** Each request on the lines of `bytes` before `end` (a newline), in order: only the lines of an assistant message are looked at. */
function* requestsIn(bytes: Buffer, end: number, session: string): Generator<{ id?: string; request: LocalRequest }> {
  let from = 0;
  while (from < end) {
    const hit = bytes.indexOf(ASSISTANT, from);
    if (hit < 0 || hit >= end) return;
    const start = bytes.lastIndexOf(0x0a, hit) + 1;
    let stop = bytes.indexOf(0x0a, hit);
    if (stop < 0 || stop > end) stop = end;
    const found = requestOnLine(bytes.subarray(start, stop), session);
    if (found) yield found;
    from = stop + 1;
  }
}

/**
 * One line's request in the session `session`, with its message id; undefined for a line that is not an assistant message's.
 * Only `type`, `sessionId`, `timestamp`, and the message's `id`, `model` and `usage` are decoded.
 */
export function requestOnLine(line: Buffer, session: string): { id?: string; request: LocalRequest } | undefined {
  if (line.indexOf(ASSISTANT) < 0 || line.indexOf(USAGE) < 0) return undefined;
  let entry: Map<string, unknown> | undefined;
  let message: Map<string, unknown> | undefined;
  try {
    entry = membersOf(line, 0, ["type", "sessionId", "timestamp", "message"]);
    const at = entry?.get("message");
    message = typeof at === "number" ? membersOf(line, at, ["id", "model", "usage"]) : undefined;
  } catch {
    return undefined;
  }
  if (!entry || !message || entry.get("type") !== "assistant" || entry.get("sessionId") !== session) return undefined;
  const timestamp = entry.get("timestamp");
  const usage = message.get("usage");
  if (typeof timestamp !== "string" || !isObj(usage)) return undefined;
  const at = Date.parse(timestamp);
  if (Number.isNaN(at)) return undefined;
  const model = message.get("model");
  const id = message.get("id");
  const weight = weigh(typeof model === "string" ? model : undefined, {
    input: count(usage.input_tokens), output: count(usage.output_tokens), cacheWrite: count(usage.cache_creation_input_tokens), cacheRead: count(usage.cache_read_input_tokens),
  });
  return { ...(typeof id === "string" ? { id } : {}), request: { at, session, weight } };
}

/** A file or folder not written for this long is looked at only every `COLD_EVERY_MS`; one written since, at every refresh. */
const HOT_MS = 60 * 60_000;
const COLD_EVERY_MS = 10 * 60_000;
/** How many files are looked at at once. */
const BATCH = 32;

/** Runs `each` over `items`, `BATCH` at a time. */
async function inBatches<T>(items: readonly T[], each: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH) await Promise.all(items.slice(i, i + BATCH).map(each));
}

async function listing(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Reads a file's new bytes into its state. */
async function readNew(path: string, state: FileState, size: number, since: number): Promise<void> {
  const handle = await open(path, "r");
  try {
    while (state.offset < size) {
      const buffer = Buffer.alloc(Math.min(CHUNK, size - state.offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, state.offset);
      if (bytesRead === 0) break;
      state.offset += bytesRead;
      const bytes = state.carry.length > 0 ? Buffer.concat([state.carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      const end = bytes.lastIndexOf(0x0a);
      if (end < 0) {
        state.carry = Buffer.from(bytes);
        continue;
      }
      state.carry = Buffer.from(bytes.subarray(end + 1));
      for (const found of requestsIn(bytes, end, state.session)) {
        if (found.id !== undefined) {
          if (state.recent.includes(found.id)) continue;
          state.recent.push(found.id);
          if (state.recent.length > RECENT) state.recent.shift();
        }
        if (found.request.weight > 0 && found.request.at >= since) state.requests.push(found.request);
      }
    }
  } finally {
    await handle.close();
  }
}

export interface LocalLogOptions {
  /** The clock, for tests. */
  now?: () => number;
}

/**
 * The log in `folder` (`logsFolder`). Each refresh lists the project folders, and looks at a transcript (its size and time) when it
 * is new, was written in the last `HOT_MS`, or was not looked at for `COLD_EVERY_MS`; a session's subagents likewise, by its own
 * transcript's time. Only the new bytes of a file that changed are read.
 */
export function localLogIn(folder: string, options: LocalLogOptions = {}): LocalLog {
  const now = options.now ?? Date.now;
  const files = new Map<string, FileState>();
  /** Every transcript seen, read or not: its time when last looked at, and when that was. */
  const looked = new Map<string, { mtimeMs: number; at: number }>();
  /** Each session folder's subagent transcripts, and when they were listed. */
  const agents = new Map<string, { at: number; files: string[] }>();
  let all: LocalRequest[] | undefined;
  let running: Promise<boolean> | undefined;
  const due = (path: string, at: number): boolean => {
    const last = looked.get(path);
    return !last || at - last.mtimeMs < HOT_MS || at - last.at >= COLD_EVERY_MS;
  };
  const refresh = async (since: number): Promise<boolean> => {
    const at = now();
    let projects;
    try {
      projects = await readdir(folder, { withFileTypes: true });
    } catch {
      files.clear();
      looked.clear();
      agents.clear();
      all = undefined;
      return false;
    }
    const found: { path: string; session: string }[] = [];
    const sessionDirs: { dir: string; session: string }[] = [];
    await inBatches(projects.filter((entry) => entry.isDirectory()), async (project) => {
      const dir = join(folder, project.name);
      for (const entry of await listing(dir)) {
        if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push({ path: join(dir, entry.name), session: entry.name.slice(0, -".jsonl".length) });
        else if (entry.isDirectory()) sessionDirs.push({ dir: join(dir, entry.name), session: entry.name });
      }
    });
    // A session's subagents write while it runs: listed again when its own transcript is due, else every `COLD_EVERY_MS`.
    const own = new Map(found.map((each) => [each.session, each.path]));
    await inBatches(sessionDirs, async ({ dir, session }) => {
      const known = agents.get(dir);
      const parent = own.get(session);
      if (!known || at - known.at >= COLD_EVERY_MS || (parent !== undefined && due(parent, at))) {
        const sub = join(dir, "subagents");
        agents.set(dir, { at, files: (await listing(sub)).filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).map((entry) => join(sub, entry.name)) });
      }
      for (const path of agents.get(dir)!.files) found.push({ path, session });
    });
    const seen = new Set(found.map((each) => each.path));
    await inBatches(found.filter((each) => due(each.path, at)), async ({ path, session }) => {
      const info = await stat(path).catch(() => undefined);
      if (!info) return;
      looked.set(path, { mtimeMs: info.mtimeMs, at });
      let state = files.get(path);
      if (!state && info.mtimeMs < since) return;
      // A file that shrank was written anew: read it again.
      if (!state || info.size < state.offset) {
        state = { session, offset: 0, size: 0, mtimeMs: 0, carry: Buffer.alloc(0), recent: [], requests: [] };
        files.set(path, state);
      }
      if (info.size === state.size && info.mtimeMs === state.mtimeMs) return;
      try {
        await readNew(path, state, info.size, since);
        state.size = info.size;
        state.mtimeMs = info.mtimeMs;
      } catch {
        // Read on from where it stopped next time.
      }
    });
    for (const [path, state] of files) {
      if (!seen.has(path)) files.delete(path);
      else if (state.requests.some((request) => request.at < since)) state.requests = state.requests.filter((request) => request.at >= since);
    }
    for (const path of looked.keys()) if (!seen.has(path)) looked.delete(path);
    const dirs = new Set(sessionDirs.map((each) => each.dir));
    for (const dir of agents.keys()) if (!dirs.has(dir)) agents.delete(dir);
    all = undefined;
    return true;
  };
  return {
    refresh(since) {
      running ??= refresh(since).finally(() => {
        running = undefined;
      });
      return running;
    },
    requests() {
      all ??= [...files.values()].flatMap((state) => state.requests);
      return all;
    },
  };
}
