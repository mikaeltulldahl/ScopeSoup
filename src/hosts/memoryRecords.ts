// The records (records.ts) in memory, for tests and the demo: one remote, and machines that fetch from it and push to it as the meta
// branch's writer does, in its line format.

import type { LogRecord, Ref } from "../model/types.ts";
import { recordLines } from "./metaBranch/records.ts";
import { serializeLogLine } from "./metaBranch/serialize.ts";
import type { Records } from "./records.ts";

interface Line {
  key: string;
  text: string;
}

export interface MemoryRecords extends Records {
  /** False: no fetch and no push gets through, and what is written waits here. */
  online: boolean;
  /** The next write throws this, and nothing is written. */
  refuse?: string;
}

/** The remote. */
export interface MemoryRemote {
  /** The lines of an issue's record on the remote. */
  of(item: Pick<Ref, "host" | "id">): LogRecord[];
  /** A machine's records, with nothing fetched yet. `clock`: that machine's own clock, which dates its lines; absent, the remote's. */
  machine(name: string, clock?: () => string): MemoryRecords;
}

export function memoryRecords(now: () => string = () => new Date().toISOString()): MemoryRemote {
  const lines: Line[] = [];
  const keyOf = (item: Pick<Ref, "host" | "id">): string => `${item.host}/${item.id}`;
  return {
    of: (item) => recordLines(lines.filter((line) => line.key === keyOf(item)).map((line) => line.text).join("\n")),
    machine(machine, clock = now) {
      let fetched: Line[] = [];
      let waiting: Line[] = [];
      const textOf = (key: string): string => [...fetched, ...waiting].filter((line) => line.key === key).map((line) => line.text).join("\n");
      /** Every state read, by its version. */
      const states = new Map<string, Map<string, string>>([["", new Map()]]);
      const state = (): Map<string, string> => new Map([...new Set([...fetched, ...waiting].map((line) => line.key))].map((key) => [key, textOf(key)]));
      const share = (): void => {
        if (!records.online) return;
        lines.push(...waiting);
        waiting = [];
        fetched = [...lines];
      };
      const records: MemoryRecords = {
        machine,
        online: true,
        async read(fetch = "due") {
          if (fetch !== "none") share();
          const at = state();
          const version = JSON.stringify([...at]);
          states.set(version, at);
          const parsed = new Map<string, LogRecord[]>([...at].map(([key, text]) => [key, recordLines(text)]));
          return { version, of: (item) => parsed.get(keyOf(item)) ?? [], ...(fetch === "now" && !records.online ? { problem: "the remote cannot be reached" } : {}) };
        },
        async changedSince(host, version) {
          const then = states.get(version);
          if (!then) return null;
          return [...state()].flatMap(([key, text]) => (key.startsWith(`${host}/`) && then.get(key) !== text ? [key.slice(host.length + 1)] : []));
        },
        async append(writes) {
          if (records.refuse) {
            const { refuse } = records;
            delete records.refuse;
            throw new Error(refuse);
          }
          for (const { item, kind, by, fields, fieldsFrom, at } of writes) {
            const key = keyOf(item);
            const text = serializeLogLine({ at: at ?? clock(), by: { ...by, machine }, kind, fields: { ...fields, ...fieldsFrom?.(recordLines(textOf(key))) } });
            if (at === undefined || !textOf(key).split("\n").includes(text)) waiting.push({ key, text });
          }
          share();
          return records.online ? { shared: "shared" } : { shared: "pending", problem: "the remote cannot be reached" };
        },
      };
      return records;
    },
  };
}
