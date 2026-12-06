// A job's size and paths in use (#369): a person's newest `scope` line in the Item's log, else its own triage's answer. What reads
// triage's size or paths (the "too large" verdict, the same-files wait, the fence, the model by size, the score) reads them here. Pure.

import type { LogRecord, WorkItem } from "../model/types.ts";
import type { Size } from "../core/scope.ts";
import { personScope } from "../core/scope.ts";
import type { Job } from "./jobs.ts";

/** An Item's log on any host: the meta branch's, or Scope Soup's log on an issue (GitHub, Jira). */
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
