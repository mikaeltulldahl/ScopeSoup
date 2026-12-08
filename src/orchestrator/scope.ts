// A job's size and paths in use (#369): a person's newest `scope` line in the Item's log, else its own triage's answer. What reads
// triage's size or paths (the "too large" verdict, the same-files wait, the fence, the model by size, the score) reads them here. Pure.

import type { LogRecord, WorkItem } from "../model/types.ts";
import type { Size } from "../core/scope.ts";
import { personScope } from "../core/scope.ts";
import type { Job } from "./jobs.ts";

/** Triage's "too large" verdict, which a person's smaller size ends (#369). */
export const TOO_LARGE = "Triage: too large for one change (large means a story), and it proposed no split. Split it into smaller Items first, or answer here to have triage propose the split.";
/** The same park when the large size is a person's, not triage's (#369). */
export const SET_LARGE = "Size set to large by a person: too large for one change (large means a story), and triage proposed no split. Split it into smaller Items first, set a smaller size, or answer here to have triage propose the split.";

/** The question of a park for a split: triage's "too large" verdict, or a person's large size. */
export const asksForSplit = (question: unknown): boolean => question === TOO_LARGE || question === SET_LARGE;

/** An Item's log on any host: the meta branch's, or the record of a GitHub or Jira issue. */
export const logOf = (item: Pick<WorkItem, "log" | "hostRecord"> | null | undefined): readonly LogRecord[] => item?.log ?? item?.hostRecord?.log ?? [];

/**
 * The size and paths the job works with: a person's, when the Item's log has a `scope` line, else its triage's; none before a triage.
 * The paths are those that are not blank; `by` names the person whose they are.
 */
export function jobScope(job: Pick<Job, "triage"> | undefined, log: readonly LogRecord[]): { size?: Size; paths: string[]; by?: string } {
  const person = personScope(log);
  if (person) return { size: person.size, paths: person.paths, by: person.who };
  const triage = job?.triage;
  return triage ? { size: triage.size, paths: (triage.paths ?? []).filter((path) => path.trim()) } : { paths: [] };
}
