// A person's restart of an Item, read from its log (meta branch) or its record (GitHub, Jira). Pure.

import type { WorkItem } from "../model/types.ts";

/**
 * A person's To do or Triage move, or Start over, in the Item's log (#271, #277): the work so far is dropped and the Item starts again as
 * new (`todo`) or at triage. Each restart line carries in `after` how many work lines (`workLines`) the log had when it was written, and
 * holds while the log has no more: lines are only ever added (a merge of two machines' logs too), so a work line written after it ends
 * it wherever the clocks put it in the fold. Every restart line is read, not only the one that folds last: a board that had read fewer
 * lines, or whose clock is ahead, writes one that folds later without ending one that still holds. Of those that hold, the newest in the
 * fold says where. Undefined when work came since every one, or there was none. Pure.
 */
export function restartedSince(item: WorkItem): { to: "todo" | "triage"; at: string } | undefined {
  const log = item.log ?? item.hostRecord?.log ?? [];
  const count = workLines(log);
  const restart = [...log].reverse().find((line) => line.kind === "edited" && !line.by.agent && (line.fields.restart === "todo" || line.fields.restart === "triage") && line.fields.after === count);
  return restart ? { to: restart.fields.restart as "todo" | "triage", at: restart.at } : undefined;
}

/**
 * How many lines of an Item's log are work that a restart gives way to: Scope Soup's `session` lines, and a person's hand-back (a
 * `revision` with `handback`), which starts work again on its own. Part of the log's format: a restart's `after` counts these.
 */
export function workLines(log: readonly { kind: string; by: { who: string; agent: boolean }; fields: Record<string, unknown> }[]): number {
  return log.filter((line) => (line.kind === "session" && line.by.agent && line.by.who === "scopesoup") || (line.kind === "revision" && !line.by.agent && line.fields.handback === true)).length;
}
