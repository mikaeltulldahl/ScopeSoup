// A project whose host Scope Soup may not write to (`write: false`), in singleplayer (#551): the agents run, and the lines of the Items'
// logs are kept on this machine's own meta ref, which is never pushed. The host then has a write port that adds log lines and does
// nothing else, so whatever edits an Item, comments or closes finds no way to. A meta branch Item's lines go in its own log. A GitHub or
// Jira issue's go in Scope Soup's record of it; no question or answer is a comment there, so the record is all there is, and the
// Item is read with it as its log, as a meta branch Item is.

import type { LogRecord, WorkItem } from "../model/types.ts";
import type { Host, WritePort } from "../ports/host.ts";
import { foldLog, parseLog } from "./metaBranch/log.ts";
import { itemFacts } from "./metaBranch/map.ts";
import type { Records } from "./records.ts";

/** A meta branch host made with writes on, with all but its log lines off. */
export function logLinesOnly<T extends Host>(host: T): T {
  const { appendLog, appendLogs } = host.write ?? {};
  if (!appendLog || !appendLogs) throw new Error(`${host.info.id} keeps no log Scope Soup can write.`);
  return { ...host, info: host.info, write: { appendLog, appendLogs } };
}

/** A GitHub or Jira host with writes off, whose Items have their record as their log and can have lines added to it. */
export function logInRecords<T extends Host>(host: T, records: Records): T {
  const append: NonNullable<WritePort["appendLogs"]> = async (item, lines) => {
    if (item.host !== host.info.id) throw new Error(`${item.id} is not an item of ${host.info.id}.`);
    const { shared, problem } = await records.append(lines.map((line) => ({ item, ...line })));
    return { work: item, shared, conflict: false, ...(problem ? { problem } : {}) };
  };
  const { work } = host;
  return {
    ...host,
    info: { ...host.info, machine: records.machine, logOnly: true },
    ...(work
      ? {
        work: {
          ...work,
          async listWork(since) {
            const page = await work.listWork(since);
            return { ...page, items: page.items.map((item) => withLogLines(item, item.hostRecord?.log ?? [])) };
          },
          async getWork(ref) {
            const item = await work.getWork(ref);
            return item && withLogLines(item, item.hostRecord?.log ?? []);
          },
        } satisfies Host["work"],
      }
      : {}),
    write: { appendLog: (item, line) => append(item, [line]), appendLogs: append },
  };
}

/** The host ids of issues (the adapters' defaults, which the hosts set up never change). */
const ISSUE_HOSTS: readonly string[] = ["github", "jira"];

export const isIssue = (item: Pick<WorkItem, "ref">): boolean => ISSUE_HOSTS.includes(item.ref.host);

/**
 * An issue with `lines` as its log, and the facts folded from it over what the host and earlier comments say. The issue's own state stays:
 * nothing closes it on the host, and a merge is told in `merged`. A question asked in a comment (while writes were on) stays open until a line answers it.
 * An issue that has a log already may be given a longer one (the outbox's owed lines).
 */
export function withLogLines(item: WorkItem, lines: readonly LogRecord[]): WorkItem {
  if (lines.length === 0) return item;
  const picture = foldLog(parseLog(lines.map((line) => JSON.stringify({ at: line.at, by: line.by, kind: line.kind, ...line.fields })).join("\n")));
  const { log: _log, history: _history, openQuestions, assumptions, needsDecision: _needs, headerBlockedBy, ...rest } = item;
  const facts = itemFacts({ ...rest, blockedBy: headerBlockedBy ?? item.blockedBy }, picture);
  const answered = new Set(lines.flatMap((line) => (line.kind === "answer" && typeof line.fields.to === "string" ? [Date.parse(line.fields.to)] : [])));
  const open = [...(openQuestions ?? []).filter((question) => question.id !== undefined && !answered.has(Date.parse(question.at))), ...(facts.openQuestions ?? [])];
  // One settled while writes were on has its verdict in the record beside the log.
  const logged = (facts.assumptions ?? []).map((each) => (each.settled ? each : (assumptions ?? []).find((one) => one.id === each.id) ?? each));
  const decisions = [...(assumptions ?? []).filter((each) => !logged.some((one) => one.id === each.id)), ...logged];
  const { needsDecision: _folded, openQuestions: _open, assumptions: _decisions, ...out } = facts;
  return {
    ...out, state: item.state, hostState: item.hostState, ...(item.backlog ? { backlog: true as const } : {}),
    ...(open.length > 0 ? { openQuestions: open } : {}), ...(decisions.length > 0 ? { assumptions: decisions } : {}),
    ...(open.length > 0 || item.hostRecord?.rewrite ? { needsDecision: true } : {}),
  };
}

/**
 * Whether the store holds open issues of a GitHub or Jira `host` that were read before its writes were turned on or off (#551). With writes off,
 * `log` of an issue is Scope Soup's record of it; with writes on, `log` is absent and the record is in `hostRecord`. An incremental sync reads
 * only issues that changed on the host, so the others would keep the old form, without the questions and decisions of the record. When this is
 * true, the first sync must be a full one.
 */
export const readBeforeWritesSwitched = (host: Host, items: readonly WorkItem[]): boolean =>
  items.some((item) => isIssue(item) && item.ref.host === host.info.id && item.state !== "done" && item.state !== "abandoned" && (host.info.logOnly ? !item.log && (item.hostRecord?.log.length ?? 0) > 0 : item.log !== undefined));
