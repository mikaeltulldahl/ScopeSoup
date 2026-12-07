// The records of GitHub's and Jira's issues (src/hosts/records.ts) on the meta branch: read from the object store as the Items are, and
// written and shared by the same writer.

import type { LogRecord } from "../../model/types.ts";
import type { Records, RecordsView } from "../records.ts";
import { recordFile, recordOf } from "../records.ts";
import type { RunGit } from "./git.ts";
import { listTree, readObjects, resolveRef } from "./git.ts";
import { parseLog } from "./log.ts";
import type { Writer } from "./writer.ts";

/** The readable lines of a record, in the file's order. */
export function recordLines(text: string): LogRecord[] {
  return parseLog(text).entries.map(({ at, by, kind, data }) => {
    const { at: _at, by: _by, kind: _kind, ...fields } = data;
    return { at, by, kind, fields };
  });
}

export interface MetaRecordsDeps {
  git: RunGit;
  ref: string;
  machine: string;
  writer: Writer;
  /** Fetches and shares when a fetch is due, or `now`; why the two sides do not have each other's lines after it, if so. */
  fetch(now: boolean): Promise<string | undefined>;
}

export function createMetaRecords({ git, ref, machine, writer, fetch }: MetaRecordsDeps): Records {
  /** The records at `commit`: path -> blob. */
  const filesAt = async (commit: string | null): Promise<Map<string, string>> =>
    new Map(commit ? (await listTree(git, commit, ["records"])).filter((entry) => entry.type === "blob" && recordOf(entry.path)).map((entry) => [entry.path, entry.sha]) : []);

  let last: { commit: string | null; files: Map<string, string>; lines: Map<string, LogRecord[]> } | null = null;

  async function load(): Promise<NonNullable<typeof last>> {
    const commit = await resolveRef(git, ref);
    if (last && last.commit === commit) return last;
    const files = await filesAt(commit);
    const had = last?.lines;
    const fresh = await readObjects(git, [...files.values()].filter((sha) => !had?.has(sha)));
    const lines = new Map([...files.values()].map((sha) => [sha, had?.get(sha) ?? recordLines(fresh.get(sha)?.content.toString("utf8") ?? "")]));
    return (last = { commit, files, lines });
  }

  return {
    machine,
    async read(how = "due") {
      const problem = how === "none" ? undefined : await fetch(how === "now");
      const { commit, files, lines } = await load();
      const view: RecordsView = {
        version: commit ?? "",
        of: (item) => lines.get(files.get(recordFile(item) ?? "") ?? "") ?? [],
        ...(problem ? { problem } : {}),
      };
      return view;
    },
    async changedSince(host, version) {
      const now = await load();
      if (version === (now.commit ?? "")) return [];
      let then: Map<string, string>;
      try {
        then = await filesAt(version || null);
      } catch {
        return null;
      }
      return [...now.files].flatMap(([path, sha]) => {
        const record = recordOf(path)!;
        return record.host === host && then.get(path) !== sha ? [record.id] : [];
      });
    },
    async append(lines) {
      const { sharing } = await writer.appendRecords(lines);
      return { shared: sharing.state, ...(sharing.problem ? { problem: sharing.problem } : {}) };
    },
  };
}
