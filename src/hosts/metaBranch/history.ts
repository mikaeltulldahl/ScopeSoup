// The meta branch's history, for Replay (#454): the commits that changed an Item, and the Items as they were in one of them. Only
// reads, and only when asked.

import type { Change, WorkItem } from "../../model/types.ts";
import type { RunGit } from "./git.ts";
import { readMetaTree, resolveRef } from "./git.ts";
import { isFullSha } from "./ids.ts";
import { mapItems } from "./map.ts";

/** The most steps a replay has: the newest. */
export const MAX_STEPS = 5000;

export interface MetaHistory {
  /** The commits that changed an Item, oldest first, each with its committer time. */
  steps(): Promise<{ commit: string; at: string }[]>;
  /** The Items and their changes as they were in `commit`, and its time; null for a commit that is not in the meta ref's history. */
  at(commit: string): Promise<{ works: WorkItem[]; changes: Change[]; at: string } | null>;
}

export function metaHistory(git: RunGit, ref: string, host: string, target: string): MetaHistory {
  return {
    async steps() {
      const tip = await resolveRef(git, ref);
      if (!tip) return [];
      const log = await git(["log", "--format=%H %ct", `--max-count=${MAX_STEPS}`, tip, "--", "items"]);
      if (log.code !== 0) return [];
      return log.stdout.toString("utf8").trim().split("\n").filter(Boolean).map((line) => {
        const [commit = "", seconds = "0"] = line.split(" ");
        return { commit, at: new Date(Number(seconds) * 1000).toISOString() };
      }).reverse();
    },
    async at(commit) {
      const tip = await resolveRef(git, ref);
      if (!tip || !isFullSha(commit) || (await git(["merge-base", "--is-ancestor", commit, tip])).code !== 0) return null;
      const tree = await readMetaTree(git, commit, () => new Date().toISOString());
      return { ...mapItems({ host, target, fallbackTime: tree.time }, tree.files, tree.skipped), at: tree.time };
    },
  };
}
