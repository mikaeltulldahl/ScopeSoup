// The meta branch's history, for Replay (#454): the commits that changed an Item, and the Items as they were in one of them. Only
// reads, and only when asked.

import type { Change, WorkItem } from "../../model/types.ts";
import type { RunGit } from "./git.ts";
import { readMetaTree, resolveRef } from "./git.ts";
import { isFullSha } from "./ids.ts";
import { mapItems } from "./map.ts";

/** The most steps a replay has: the newest. */
export const MAX_STEPS = 5000;

/** A commit that changed an Item: one step of Replay. */
export interface MetaStep {
  commit: string;
  /** Its committer time. */
  at: string;
  /** The Items whose files it changed. */
  items: string[];
  /** The log lines it added, each with its Item's id: the events of the step. Data written by people and agents. */
  lines: { item: string; fields: Record<string, unknown> }[];
}

export interface MetaHistory {
  /** The commits that changed an Item, oldest first, each with its time, its Items and the log lines it added. */
  steps(): Promise<MetaStep[]>;
  /**
   * The Items and their changes as they were in `commit`, and its time, and the log lines this commit added (a `session` line among
   * them is an agent at work in that step); null for a commit that is not in the meta ref's history.
   */
  at(commit: string): Promise<{ works: WorkItem[]; changes: Change[]; at: string; lines: MetaStep["lines"] } | null>;
}

export function metaHistory(git: RunGit, ref: string, host: string, target: string): MetaHistory {
  return {
    async steps() {
      const tip = await resolveRef(git, ref);
      if (!tip) return [];
      const log = await git(["log", "-p", "-U0", "--no-renames", "--no-ext-diff", "--format=%x01%H %ct", `--max-count=${MAX_STEPS}`, tip, "--", "items"]);
      if (log.code !== 0) return [];
      return readDiff(log.stdout.toString("utf8")).reverse();
    },
    async at(commit) {
      const tip = await resolveRef(git, ref);
      if (!tip || !isFullSha(commit) || (await git(["merge-base", "--is-ancestor", commit, tip])).code !== 0) return null;
      const tree = await readMetaTree(git, commit, () => new Date().toISOString());
      const diff = await git(["diff-tree", "-p", "-r", "--root", "--no-renames", "--no-ext-diff", "-U0", "--format=%x01%H %ct", commit, "--", "items"]);
      const lines = diff.code === 0 ? readDiff(diff.stdout.toString("utf8"))[0]?.lines ?? [] : [];
      return { ...mapItems({ host, target, fallbackTime: tree.time }, tree.files, tree.skipped), at: tree.time, lines };
    },
  };
}

const FILE = /^diff --git a\/items\/([^/]+)\/(\S+) /;

/**
 * Commits with their patches, as `git log -p --format=%x01%H %ct` (or diff-tree) prints them: per commit the Items it changed and the
 * lines it added to their logs. A merge shows no patch, so it adds none: the commits it brings in added them.
 */
function readDiff(text: string): MetaStep[] {
  const steps: MetaStep[] = [];
  let step: MetaStep | undefined;
  let log: string | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("\x01")) {
      const [commit = "", seconds = "0"] = line.slice(1).split(" ");
      step = { commit, at: new Date(Number(seconds) * 1000).toISOString(), items: [], lines: [] };
      steps.push(step);
      log = undefined;
    } else if (!step) continue;
    else if (line.startsWith("diff ")) {
      const file = FILE.exec(line);
      log = file?.[2] === "log.jsonl" ? file[1] : undefined;
      if (file?.[1] && !step.items.includes(file[1])) step.items.push(file[1]);
    } else if (log && line.startsWith("+{")) {
      try {
        const fields: unknown = JSON.parse(line.slice(1));
        if (typeof fields === "object" && fields !== null && !Array.isArray(fields)) step.lines.push({ item: log, fields: fields as Record<string, unknown> });
      } catch {
        // Not a line the log reader reads either.
      }
    }
  }
  return steps;
}
