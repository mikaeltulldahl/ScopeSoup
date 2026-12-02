// This machine's outbox (#337 step 3): the lines it owes its Items' logs, in order, per Item, on a host that keeps the log (meta
// branch). A line is owed from the moment it is decided until the store's copy of the log has it: not written yet (the meta remote did
// not answer), or written and not read back yet (`sent`). Every reader of the shared facts reads the log with the owed lines folded in
// (`withOutbox`), so a line counts as soon as it is owed; the other machines read it once it is written. The tick writes what is owed
// first (`flushOutbox`), before it reads its Items; a line is written behind the lines its Item owed before it.

import { isDeepStrictEqual } from "node:util";
import { foldLog, parseLog } from "../hosts/metaBranch/log.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { NotScopeSoups, TooLarge, WorkGone } from "../ports/host.ts";
import type { Store } from "../store/store.ts";
import { isOpenItem } from "./aboutOthers.ts";
import type { Context } from "./context.ts";
import { errorText, thrownData } from "./context.ts";

const KEY = "orchestrator.outbox";
const SCOPESOUP_WHO = "scopesoup";

/** A line owed to an Item's log, owed `since`; `sent`: written then, and not read back into the store yet. */
export interface OwedLine {
  kind: string;
  fields: Record<string, unknown>;
  since: string;
  sent?: string;
}

/** The Items' owed lines by Item key, oldest first. */
export type Outbox = Record<string, { item: Ref; lines: OwedLine[] }>;

const plain = (ref: Ref): Ref => ({ host: ref.host, kind: ref.kind, id: ref.id });

export function loadOutbox(store: Store): Outbox {
  try {
    const value: unknown = JSON.parse(store.getValue(KEY) ?? "{}");
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Outbox) : {};
  } catch {
    return {};
  }
}

/** Writes the outbox with its event, in one transaction. */
function save(ctx: Context, outbox: Outbox, kind: string, subject: string, reason: string, data: Record<string, unknown> = {}): void {
  const { store } = ctx.deps;
  store.tx(() => {
    for (const [key, box] of Object.entries(outbox)) if (box.lines.length === 0) delete outbox[key];
    store.setValue(KEY, JSON.stringify(outbox));
    store.appendEvent({ kind, subject, actor: "orchestrator", data: { reason, ...data } }, ctx.at);
  });
}

/** The `blocked` lines of a log, as the fold takes them (metaBranch/log.ts): a whole `after` and an `on` that lists ids. */
export const blockedLines = (log: WorkItem["log"]) =>
  (log ?? []).filter((each) => {
    const { after, on } = each.fields;
    return each.kind === "blocked" && typeof after === "number" && Number.isInteger(after) && after >= 0 && Array.isArray(on) && on.every((id) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id));
  });

/**
 * An owed line that is not to be written any more, and why: a `blocked` line when the log has one decided after reading as many
 * `blocked` lines, or more (another machine's word came meanwhile; a late write never wins, #298).
 */
function stale(line: OwedLine, work: WorkItem): string | undefined {
  if (line.kind === "blocked" && blockedLines(work.log).some((each) => (each.fields.after as number) >= (line.fields.after as number))) return "a newer blocked line came meanwhile";
  return undefined;
}

/** The store's copy of the log has the line: one of Scope Soup's with its kind and fields, written no earlier than it was owed. */
const readBack = (line: OwedLine, work: WorkItem | null): boolean =>
  (work?.log ?? []).some((each) => each.kind === line.kind && each.by.agent && each.by.who === SCOPESOUP_WHO && Date.parse(each.at) >= Date.parse(line.since) && isDeepStrictEqual(each.fields, line.fields));

/**
 * The items with the lines this machine owes their logs folded in, as the log will read once they are written: their `log` and the
 * facts folded from it (Scope Soup's blockers). An owed line that is stale already is left out. Items owing nothing are returned as
 * they are.
 */
export function withOutbox(items: WorkItem[], outbox: Outbox): WorkItem[] {
  if (Object.keys(outbox).length === 0) return items;
  return items.map((item) => {
    const owed = (outbox[refKey(item.ref)]?.lines ?? []).filter((line) => !readBack(line, item) && !stale(line, item));
    return owed.length === 0 ? item : folded(item, owed);
  });
}

function folded(item: WorkItem, owed: readonly OwedLine[]): WorkItem {
  const lines = [
    ...(item.log ?? []).map((line) => ({ at: line.at, by: line.by, kind: line.kind, ...line.fields })),
    ...owed.map((line) => ({ at: line.since, by: { who: SCOPESOUP_WHO, agent: true }, kind: line.kind, ...line.fields })),
  ];
  const picture = foldLog(parseLog(lines.map((line) => JSON.stringify(line)).join("\n")));
  const log = picture.lines.map((entry) => {
    const { at: _at, by: _by, kind: _kind, ...fields } = entry.data;
    return { at: entry.at, by: { ...entry.by }, kind: entry.kind, fields };
  });
  const header = item.headerBlockedBy ?? item.blockedBy;
  const own = (picture.blockedBy ?? []).map((id): Ref => ({ ...item.ref, id })).filter((ref) => !header.some((each) => each.id === ref.id));
  return { ...item, log, ...(picture.blockedBy ? { headerBlockedBy: header, blockedBy: [...header, ...own] } : {}) };
}

/** A write the host refuses for a reason that does not pass by itself: trying it again gives the same answer. */
export const refusedForGood = (error: unknown): boolean => error instanceof WorkGone || error instanceof TooLarge || error instanceof NotScopeSoups || (error instanceof Error && error.name === "RefusedWrite");

/** Writes one line to the Item's log and reads it back: whether the store has it now. Throws when the write fails. */
async function send(ctx: Context, item: Ref, line: OwedLine): Promise<boolean> {
  const { actions, store } = ctx.deps;
  await actions.appendLog(item, line.kind, line.fields);
  try {
    await actions.readBack?.(item);
  } catch {
    // Written: the next sync reads it, and the line stays owed (`sent`) until then.
  }
  return readBack(line, store.get<WorkItem>(item));
}

/**
 * A line to the Item's log, owed until the store has it: written now, behind the lines the Item owes already, and on the next ticks
 * while it cannot be. A new `blocked` line replaces one owed and not written. One the host refuses for good is said and not owed. `why`
 * says what the line records.
 */
export async function writeLine(ctx: Context, item: Ref, kind: string, fields: Record<string, unknown>, why: string): Promise<void> {
  const key = refKey(item);
  const outbox = loadOutbox(ctx.deps.store);
  const box = outbox[key] ?? { item: plain(item), lines: [] };
  const replaced = box.lines.filter((each) => kind === "blocked" && each.kind === "blocked" && !each.sent);
  box.lines = box.lines.filter((each) => !replaced.includes(each));
  outbox[key] = box;
  const line: OwedLine = { kind, fields, since: ctx.at };
  if (box.lines.some((each) => !each.sent)) {
    box.lines.push(line);
    save(ctx, outbox, "orchestrator.line_owed", key, `${why} It waits for the lines ${item.id}'s log is owed before it.`, { line: kind });
    return;
  }
  try {
    if (await send(ctx, item, line)) {
      if (replaced.length > 0) save(ctx, outbox, "orchestrator.line_written", key, `${why} Written to ${item.id}'s log, in place of the line owed before.`, { line: kind });
      return;
    }
    box.lines.push({ ...line, sent: ctx.at });
    save(ctx, outbox, "orchestrator.line_written", key, `${why} Written to ${item.id}'s log; it counts as owed until it is read back.`, { line: kind });
  } catch (error) {
    if (refusedForGood(error)) {
      if (replaced.length > 0) save(ctx, outbox, "orchestrator.line_dropped", key, `${item.id}'s owed ${kind} line is replaced by a newer one the log refused.`, { line: kind });
      ctx.commit("orchestrator.host_write_failed", `${why} It could not be written to ${item.id}'s log: ${errorText(error)}`, key, thrownData(error));
      return;
    }
    box.lines.push(line);
    save(ctx, outbox, "orchestrator.line_owed", key, `${why} It could not be written to ${item.id}'s log (${errorText(error)}): the next ticks write it again.`, { line: kind });
  }
}

/**
 * Every line this machine owes, written again in order, before the tick reads its Items. An Item's lines go when it is closed or gone
 * (or writes to its log are off), a line when it is stale or read back; the first line of an Item that still fails stops its Item's
 * lines, without an event. One refused for good is said and dropped.
 */
export async function flushOutbox(ctx: Context): Promise<void> {
  const { store, actions } = ctx.deps;
  for (const [key, box] of Object.entries(loadOutbox(store))) {
    const outbox = loadOutbox(store);
    const work = store.get<WorkItem>(box.item);
    if (!work || !isOpenItem(work) || !actions.keepsLog) {
      delete outbox[key];
      save(ctx, outbox, "orchestrator.line_dropped", key, `${box.item.id}'s owed lines are not written: ${!actions.keepsLog ? "writes to its log are off" : work ? "it is closed" : "it is not known here"}.`, { lines: box.lines.map((each) => each.kind) });
      continue;
    }
    const lines = outbox[key]!.lines;
    let at = 0;
    while (at < lines.length) {
      const line = lines[at]!;
      const now = store.get<WorkItem>(box.item);
      const drop = (kind: string, reason: string): void => {
        lines.splice(at, 1);
        save(ctx, outbox, kind, key, reason, { line: line.kind });
      };
      if (readBack(line, now)) {
        drop("orchestrator.line_read_back", `${box.item.id}'s ${line.kind} line, written at ${line.sent ?? "an earlier tick"}, is read back.`);
        continue;
      }
      if (line.sent) {
        at++;
        continue;
      }
      const why = now ? stale(line, now) : undefined;
      if (why) {
        drop("orchestrator.line_dropped", `${box.item.id}'s owed ${line.kind} line is not written: ${why}.`);
        continue;
      }
      try {
        const back = await send(ctx, box.item, line);
        const written = `${box.item.id}'s ${line.kind} line, owed since ${line.since}, is written to its log`;
        if (back) drop("orchestrator.line_written", `${written}.`);
        else {
          lines[at] = { ...line, sent: ctx.at };
          save(ctx, outbox, "orchestrator.line_written", key, `${written}; it counts as owed until it is read back.`, { line: line.kind });
          at++;
        }
      } catch (error) {
        if (!refusedForGood(error)) break;
        drop("orchestrator.line_dropped", `${box.item.id}'s owed ${line.kind} line was refused for good: ${errorText(error)}`);
        ctx.commit("orchestrator.host_write_failed", `${box.item.id}'s ${line.kind} line could not be written to its log: ${errorText(error)}`, key, thrownData(error));
      }
    }
  }
}
