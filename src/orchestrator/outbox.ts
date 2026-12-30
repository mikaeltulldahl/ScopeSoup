// This machine's outbox (#337 step 3): the lines it owes its Items' logs, in order, per Item, on a host that keeps the log (meta
// branch). A line is owed from the moment it is decided until the store's copy of the log has it: not written yet (the meta remote did
// not answer), or written and not read back yet (`sent`). It is written with the time it was owed (`since`), so it is the same line
// whenever it lands, and it is read back by its kind, that time and this machine. Every reader of the shared facts reads the log with
// the owed lines folded in (`withOutbox`), so a line counts as soon as it is owed; the other machines read it once it is written. The
// tick writes what is owed first (`flushOutbox`), before it reads its Items; a line is written behind the lines its Item owed before it.

import { isIssue, withLogLines } from "../hosts/localLog.ts";
import { foldLog, parseLog } from "../hosts/metaBranch/log.ts";
import { hasConflict, itemFacts } from "../hosts/metaBranch/map.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { NotScopeSoups, TooLarge, WorkGone } from "../ports/host.ts";
import type { Store } from "../store/store.ts";
import { isOpenItem } from "./aboutOthers.ts";
import type { Context } from "./context.ts";
import { ACTOR, errorText, thrownData } from "./context.ts";
import { SCOPESOUP } from "./hostActions.ts";
import { CLAIM_EXPIRY_MINUTES } from "./ports.ts";
import type { Job, Jobs } from "./jobs.ts";
import { parkedOf, parkSet } from "./jobs.ts";
import { othersLines, restartedSince } from "./recover.ts";

const KEY = "orchestrator.outbox";

/**
 * A line owed to an Item's log since `since` (its time in the log, unique among the Item's owed lines); `sent`: written then. `seen`: for
 * a kind that counts them (`KINDS`), the store's count of a person's restart lines and of other machines' session and blocked lines
 * (`othersLines`) when it was owed. Kept here, never written to the log.
 */
export interface OwedLine {
  kind: string;
  fields: Record<string, unknown>;
  since: string;
  sent?: string;
  seen?: { restarts: number; others: number };
}

/** The Items' owed lines by Item key, oldest first, and the writer (`scopesoup@<machine>`, `Actions.keepsLog`) that owes them. */
export type Outbox = Record<string, { item: Ref; writer: string; lines: OwedLine[] }>;

/**
 * What each kind's owed line does beyond being written in order. `replaces`: a new line of the kind replaces one of the Item's not
 * written yet. `seen`: the line keeps the counts of `OwedLine.seen`. `stale`: why an owed line not written yet is not to be written any
 * more, read from the store's copy of the Item (and this machine's writer); `at`, the tick's time, only at the flush, which may also
 * read what lasts (a claim). `waits`: at the flush, whether the line (and those behind it) is held back this time, still owed; `held`:
 * where claims are shared and this machine has a job on the Item, which then keeps its claim while the line is owed and writes it again
 * once the line is owed (`owedJobLine`).
 * `park`: a park's line, which names it (`set`): not written yet, it counts only while this machine's job waits on that park
 * (`asked`), and the flush drops it otherwise.
 * `job`: a job's line, written only under its claim: while one is owed, not written yet, the job keeps and renews its claim (`owedJobLine`).
 * `fact`: what happened to a commit (a check's result, a merge), true whatever happens to the Item after: it never goes stale or waits
 * for a claim, and it is written to a closed Item's log too.
 */
const KINDS: Record<string, { replaces?: true; seen?: true; park?: true; job?: true; fact?: true; stale?: (line: OwedLine, work: WorkItem, writer: string, at?: string) => string | undefined; waits?: (line: OwedLine, work: WorkItem, writer: string, at: string, held: boolean) => boolean }> = {
  // A blocked line goes when the log has one decided after reading as many blocked lines, or more: another machine's word came
  // meanwhile, and a late write never wins (#298).
  blocked: {
    replaces: true,
    stale: (line, work) => (blockedLines(work.log).some((each) => (each.fields.after as number) >= (line.fields.after as number)) ? "a newer blocked line came meanwhile" : undefined),
  },
  // A session line ends a person's restart from before it (#277): owed, it counts as written. It goes once the Item went on
  // without it (`wentOn`): the job then goes as out of date. A job's line is written only under a live claim written since it was owed
  // (#337): that claim read the remote first, so the line never lands after a close or a restart made elsewhere that this machine
  // had not read. With no job here (or no claims) it waits only while this machine's own claim has run out (a laptop asleep, say).
  session: { seen: true, job: true, stale: wentOn, waits: (line, work, writer, at, held) => (held ? !claimedSince(line, work, writer, at) : ownClaimLapsed(work, writer, at)) },
  // A revision or review line is the job's word on its work, as its session line is (#337 step 3d): written under the job's claim, and
  // dropped once the Item went on without it. Landed late, a revision line would name work a person's restart set aside, and other
  // machines would wait for it (#344).
  revision: { seen: true, job: true, stale: wentOn, waits: (line, work, writer, at, held) => (held ? !claimedSince(line, work, writer, at) : ownClaimLapsed(work, writer, at)) },
  review: { seen: true, job: true, stale: wentOn, waits: (line, work, writer, at, held) => (held ? !claimedSince(line, work, writer, at) : ownClaimLapsed(work, writer, at)) },
  // A check's result on a commit and a merge into main happened, whatever a person or another machine did since: they are always written.
  check: { fact: true },
  merged: { fact: true },
  // A park's question (#337): owed, it counts as asked, and is written only under the job's claim, as a session line. Where it
  // would go stale, it waits instead, so it is never written late; the job that asked it is out of date then (`outOfDate`), and once
  // it is gone, or waits on another park, the line goes (`park`).
  question: { seen: true, park: true, job: true, waits: (line, work, writer, at, held) => (held ? !claimedSince(line, work, writer, at) : ownClaimLapsed(work, writer, at)) || wentOn(line, work, writer, at) !== undefined },
};

/**
 * Why the Item went on without a line owed since `line.seen` was counted (#337). Counts, not clocks: a person's restart that
 * holds arrived after it was owed (the store has more restart lines than then), as that board could not have counted it; or another
 * machine went on with the Item (more of its session or blocked lines, #337), or, at the flush, holds it now by a live claim.
 */
function wentOn(line: OwedLine, work: WorkItem, writer: string, at?: string): string | undefined {
  if (!line.seen) return undefined;
  if (restartedSince(work) && restartLines(work) > line.seen.restarts) return "a person started the Item again since, on a board that had not counted it";
  if (othersLines(writer, work) > line.seen.others) return "another machine's Scope Soup went on with the Item since";
  const held = work.holder;
  if (at === undefined || !held?.actor.bot || held.actor.id === writer || held.until === undefined) return undefined;
  return Date.parse(held.until) > Date.parse(at) ? `${held.actor.name} holds the Item now` : undefined;
}

/** This machine's own claim on the Item, run out by this clock. */
const ownClaimLapsed = (work: WorkItem, writer: string, at: string): boolean => !!work.holder?.actor.bot && work.holder.actor.id === writer && work.holder.until !== undefined && Date.parse(work.holder.until) <= Date.parse(at);

/**
 * When this machine's live claim on the Item was written (a claim lasts `CLAIM_EXPIRY_MINUTES` from its line), to the whole second
 * below, if it holds one.
 */
export function claimedAt(work: WorkItem, writer: string, at: string): number | undefined {
  const until = work.holder?.actor.bot && work.holder.actor.id === writer ? work.holder.until : undefined;
  return until !== undefined && Date.parse(until) > Date.parse(at) ? Math.floor((Date.parse(until) - CLAIM_EXPIRY_MINUTES * 60_000) / 1000) * 1000 : undefined;
}

/**
 * This machine holds the Item by a live claim written since the line was owed, in the same whole second or later: a claim cannot be told
 * apart within its second, and one written in it read the remote within it too, as the line was owed.
 */
const claimedSince = (line: OwedLine, work: WorkItem, writer: string, at: string): boolean => (claimedAt(work, writer, at) ?? Number.NEGATIVE_INFINITY) >= wholeSecond(line.since);

/** The whole second of a line's owed time: a line owed a few milliseconds past it (a time of its own, `writeLine`) was owed in it (#485). */
const wholeSecond = (since: string): number => Math.floor(Date.parse(since) / 1000) * 1000;

/**
 * The oldest of the job's session and question lines the outbox holds not written yet, by when it was owed: the job keeps its claim
 * while one is, and writes it again once it is owed, so the line is written under a claim that read the remote (#337).
 */
export function owedJobLine(store: Store, item: Ref): number | undefined {
  const lines = loadOutbox(store)[refKey(item)]?.lines ?? [];
  const isFact = factOf(lines);
  const owed = lines.filter((line) => KINDS[line.kind]?.job && !isFact(line) && !line.sent);
  return owed.length === 0 ? undefined : Math.min(...owed.map((line) => wholeSecond(line.since)));
}

/** The job waits on the park its question lines name (`set`), here: only then does an unwritten one count (`asked`). */
const parksOn = (job: Job | undefined, line: OwedLine): boolean => !!job && !!parkedOf(job) && parkSet(job) === line.fields.set;

/**
 * Whether an owed line counts: a park's line not written yet only while this machine's job waits on that park (#337). A job
 * that went (out of date, closed, a person's move or pick) or parks on another set takes it with it at once, for every reader; the flush
 * then drops it.
 */
const asked = (line: OwedLine, job: Job | undefined): boolean => !KINDS[line.kind]?.park || !!line.sent || parksOn(job, line);

/** The job's park owes question lines not written yet: it never reached the log, so to other machines the job waits at its step. */
export function owesQuestion(store: Store, job: Job): boolean {
  return (loadOutbox(store)[refKey(job.item)]?.lines ?? []).some((line) => line.kind === "question" && !line.sent && parksOn(job, line));
}

const plain = (ref: Ref): Ref => ({ host: ref.host, kind: ref.kind, id: ref.id });

export function loadOutbox(store: Store): Outbox {
  try {
    const value: unknown = JSON.parse(store.getValue(KEY) ?? "{}");
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Outbox) : {};
  } catch {
    return {};
  }
}

/** The `blocked` lines of a log, as the fold takes them (metaBranch/log.ts): a whole `after` and an `on` that lists ids. */
export const blockedLines = (log: WorkItem["log"]) =>
  (log ?? []).filter((each) => {
    const { after, on } = each.fields;
    return each.kind === "blocked" && typeof after === "number" && Number.isInteger(after) && after >= 0 && Array.isArray(on) && on.every((id) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id));
  });

const stale = (line: OwedLine, work: WorkItem, writer: string, at?: string): string | undefined => (line.sent ? undefined : KINDS[line.kind]?.stale?.(line, work, writer, at));

/** A person's restart lines in the store's copy of the log (To do, Triage, Start over; #277): only ever added. */
export const restartLines = (work: WorkItem): number => (work.log ?? []).filter((each) => each.kind === "edited" && !each.by.agent && (each.fields.restart === "todo" || each.fields.restart === "triage")).length;

/** A line of the store's copy of the log is this machine's own: Scope Soup's, by `writer`. */
const ownLine = (each: NonNullable<WorkItem["log"]>[number], writer: string): boolean => each.by.agent && `${each.by.who}@${each.by.machine}` === writer;

/** The store's copy of the log has the line: one of this machine's own, of its kind, at the time it was owed. */
function readBack(line: OwedLine, writer: string, work: WorkItem | null): boolean {
  const at = Date.parse(line.since);
  return (work?.log ?? []).some((each) => each.kind === line.kind && ownLine(each, writer) && Date.parse(each.at) === at);
}

/** The lines `work` is still owed, as every reader counts them: not read back yet, not stale, and asked by a job here (`jobs`). */
export function owedLines(outbox: Outbox, work: WorkItem, jobs: Readonly<Jobs>): OwedLine[] {
  const key = refKey(work.ref);
  const box = outbox[key];
  const isFact = factOf(box?.lines ?? []);
  return (box?.lines ?? []).filter((line) => !readBack(line, box!.writer, work) && (isFact(line) || !stale(line, work, box!.writer)) && asked(line, jobs[key]));
}

/**
 * The items with the lines this machine owes their logs folded in, as the log will read once they are written: their log and every
 * fact folded from it (`itemFacts`). Items owing nothing are returned as they are.
 */
export function withOutbox(items: WorkItem[], outbox: Outbox, jobs: Readonly<Jobs>): WorkItem[] {
  if (Object.keys(outbox).length === 0) return items;
  return items.map((item) => {
    const owed = owedLines(outbox, item, jobs);
    return owed.length === 0 ? item : folded(item, owed, outbox[refKey(item.ref)]!.writer);
  });
}

function folded(item: WorkItem, owed: readonly OwedLine[], writer: string): WorkItem {
  const by = { who: SCOPESOUP.who, agent: true, machine: writer.slice(writer.indexOf("@") + 1) };
  const lines = [...(item.log ?? []), ...owed.map((line) => ({ at: line.since, by, kind: line.kind, fields: line.fields }))];
  if (isIssue(item)) return withLogLines(item, lines);
  const picture = foldLog(parseLog(lines.map((line) => JSON.stringify({ at: line.at, by: line.by, kind: line.kind, ...line.fields })).join("\n")));
  // The item as its header gives it, then the log's facts again over it. A conflict's wait is the header's, not the log's.
  const { log: _log, history: _history, openQuestions: _open, assumptions: _assumptions, holder: _holder, needsDecision: _needs, headerBlockedBy, ...header } = item;
  return itemFacts({ ...header, blockedBy: headerBlockedBy ?? item.blockedBy, ...(hasConflict(item) ? { needsDecision: true } : {}) }, picture);
}

/** Of `work`'s blocked lines, how many a new one counts as read (its `after`): the store's, and those owed here that are written already. */
export function countedBlocked(store: Store, work: WorkItem | null): number {
  if (!work) return 0;
  const box = loadOutbox(store)[refKey(work.ref)];
  const sent = (box?.lines ?? []).filter((line) => line.kind === "blocked" && line.sent && !readBack(line, box!.writer, work));
  return blockedLines(work.log).length + sent.length;
}

/** A write the host refuses for a reason that does not pass by itself: trying it again gives the same answer. */
export const refusedForGood = (error: unknown): boolean => error instanceof WorkGone || error instanceof TooLarge || error instanceof NotScopeSoups || (error instanceof Error && error.name === "RefusedWrite");

/**
 * Changes one Item's owed lines in the stored outbox, read afresh inside the transaction (a write may have run meanwhile), and writes
 * the event with it.
 */
function change(ctx: Context, item: Ref, writer: string, edit: (lines: OwedLine[]) => OwedLine[], kind: string, reason: string, data: Record<string, unknown>): void {
  const { store } = ctx.deps;
  const key = refKey(item);
  store.tx(() => {
    const outbox = loadOutbox(store);
    const lines = edit(outbox[key]?.lines ?? []);
    if (lines.length === 0) delete outbox[key];
    else outbox[key] = { item: plain(item), writer, lines };
    store.setValue(KEY, JSON.stringify(outbox));
    store.appendEvent({ kind, subject: key, actor: ACTOR, data: { reason, ...data } }, ctx.at);
  });
}

const same = (a: OwedLine) => (b: OwedLine): boolean => a.kind === b.kind && a.since === b.since;

/** Writes one line to the Item's log at its owed time and reads it back: whether the store has it now. Throws when the write fails. */
async function send(ctx: Context, item: Ref, writer: string, line: OwedLine): Promise<boolean> {
  const { actions, store } = ctx.deps;
  await actions.appendLog(item, line.kind, line.fields, line.since);
  try {
    await actions.readBack?.(item);
  } catch {
    // Written: the next sync reads it, and the line stays owed (`sent`) until then.
  }
  return readBack(line, writer, store.get<WorkItem>(item));
}

/**
 * A line to the Item's log, owed until the store has it: written now, behind the lines the Item owes already, and on the next ticks
 * while it cannot be. A kind that `replaces` drops the Item's line of that kind not written yet. One the host refuses for good is said
 * and not owed, and returned (`refused`); nothing is written where writes to the log are off. `why` says what the line records.
 */
export async function writeLine(ctx: Context, item: Ref, kind: string, fields: Record<string, unknown>, why: string): Promise<{ refused: unknown } | undefined> {
  const { store, actions } = ctx.deps;
  const key = refKey(item);
  const writer = actions.keepsLog?.writer;
  if (!writer) {
    ctx.commit("orchestrator.line_dropped", `${why} It is not written to ${item.id}'s log: writes to its log are off.`, key, { line: kind });
    return;
  }
  const before = loadOutbox(store)[key]?.lines ?? [];
  const work = store.get<WorkItem>(item);
  const replaces = (each: OwedLine): boolean => KINDS[kind]?.replaces === true && each.kind === kind && !each.sent;
  const replaced = before.some(replaces);
  // Its time in the log, which names it when it is read back: past every time of this machine's own lines of the Item, owed or in the
  // store's copy of its log (a line written and read back has left the outbox, and would read this one back).
  const taken = new Set([...before.map((each) => Date.parse(each.since)), ...(work?.log ?? []).filter((each) => ownLine(each, writer)).map((each) => Date.parse(each.at))]);
  let ms = Date.parse(ctx.deps.now());
  while (taken.has(ms)) ms++;
  const line: OwedLine = { kind, fields, since: new Date(ms).toISOString(), ...(KINDS[kind]?.seen ? { seen: { restarts: work ? restartLines(work) : 0, others: othersLines(writer, work) } } : {}) };
  const data = { line: kind };
  const keep = (lines: OwedLine[]): OwedLine[] => lines.filter((each) => !replaces(each));
  // A stale line ahead goes at the next flush: it does not hold this one back. A revision this line's merge names is not stale (`factOf`).
  const isFact = factOf([...before, line]);
  if (before.some((each) => !each.sent && !replaces(each) && asked(each, ctx.jobs[key]) && (isFact(each) || !(work && stale(each, work, writer, ctx.at))))) {
    change(ctx, item, writer, (lines) => [...keep(lines), line], "orchestrator.line_owed", `${why} It waits for the lines ${item.id}'s log is owed before it.`, data);
    return;
  }
  try {
    if (await send(ctx, item, writer, line)) {
      if (replaced) change(ctx, item, writer, keep, "orchestrator.line_written", `${why} Written to ${item.id}'s log, in place of the line owed before.`, data);
      return;
    }
    change(ctx, item, writer, (lines) => [...keep(lines), { ...line, sent: ctx.at }], "orchestrator.line_written", `${why} Written to ${item.id}'s log; it counts as owed until it is read back.`, data);
  } catch (error) {
    if (refusedForGood(error)) {
      if (replaced) change(ctx, item, writer, keep, "orchestrator.line_dropped", `${item.id}'s owed ${kind} line is replaced by a newer one the log refused.`, data);
      ctx.commit("orchestrator.host_write_failed", `${why} It could not be written to ${item.id}'s log: ${errorText(error)}`, key, thrownData(error));
      return { refused: error };
    }
    change(ctx, item, writer, (lines) => [...keep(lines), line], "orchestrator.line_owed", `${why} It could not be written to ${item.id}'s log (${errorText(error)}): the next ticks write it again.`, data);
  }
}

/**
 * Of an Item's owed lines, those of what happened to its commits: a `fact`, and a revision an owed merge names, which the merge needs
 * in the log before it (the fold counts a merge of the newest revision only).
 */
const factOf = (lines: readonly OwedLine[]) => (line: OwedLine): boolean =>
  !!KINDS[line.kind]?.fact || (line.kind === "revision" && lines.some((each) => each.kind === "merged" && each.fields.sha === line.fields.sha));

/**
 * A job's line in its Item's log: through the outbox where Scope Soup keeps the log (`writeLine`), else (the records of GitHub and Jira issues)
 * written directly, a failure said and not stopping the step.
 */
export async function logLine(ctx: Context, item: Ref, kind: string, fields: Record<string, unknown>, why: string): Promise<void> {
  if (!ctx.deps.actions.keepsLog) {
    await ctx.act(`write the ${kind} to the item's log`, refKey(item), () => ctx.deps.actions.appendLog(item, kind, fields));
    return;
  }
  await writeLine(ctx, item, kind, fields, why);
}

/**
 * Every line this machine owes, written again in order, before the tick reads its Items. An Item's lines go when it is closed or gone
 * (or writes to its log are off), a line when it is read back or stale; the first line of an Item that still fails stops its Item's
 * lines, without an event. One refused for good is said and dropped.
 */
export async function flushOutbox(ctx: Context): Promise<void> {
  const { store, actions } = ctx.deps;
  for (const owed of Object.values(loadOutbox(store))) {
    let box = owed;
    const { item } = box;
    const work = store.get<WorkItem>(item);
    if (!work || !actions.keepsLog) {
      change(ctx, item, box.writer, () => [], "orchestrator.line_dropped", `${item.id}'s owed lines are not written: ${!actions.keepsLog ? "writes to its log are off" : "it is not known here"}.`, { lines: box.lines.map((each) => each.kind) });
      continue;
    }
    // A closed Item's lines go, but for what happened to its commits (`fact`): a merge stays true after the close it led to.
    if (!isOpenItem(work)) {
      const isFact = factOf(box.lines);
      const facts = box.lines.filter(isFact);
      if (facts.length < box.lines.length) {
        change(ctx, item, box.writer, (lines) => lines.filter(factOf(lines)), "orchestrator.line_dropped", `${item.id}'s owed lines are not written: it is closed${facts.length > 0 ? `; what happened to its commits still is (${facts.map((each) => each.kind).join(", ")})` : ""}.`, { lines: box.lines.filter((each) => !isFact(each)).map((each) => each.kind) });
        box = { ...box, lines: facts };
      }
      if (box.lines.length === 0) continue;
    }
    // This machine was renamed: the lines not written yet are its own under the new name, and those written under the old one are not
    // read back by it (they are on the log already).
    if (actions.keepsLog.writer !== box.writer) {
      const was = box.writer;
      const kept = box.lines.filter((each) => !each.sent);
      change(ctx, item, actions.keepsLog.writer, () => kept, "orchestrator.line_owed", `${item.id}'s owed lines were owed by ${was}, which is now ${actions.keepsLog.writer}: ${kept.length} not written yet ${kept.length === 1 ? "is" : "are"} owed under the new name${box.lines.length > kept.length ? ", and those written already are not looked for" : ""}.`, { lines: kept.map((each) => each.kind) });
      box = { ...box, writer: actions.keepsLog.writer, lines: kept };
    }
    const { writer } = box;
    const isFact = factOf(box.lines);
    for (const line of box.lines) {
      const now = store.get<WorkItem>(item);
      const data = { line: line.kind };
      const drop = (kind: string, reason: string): void => change(ctx, item, writer, (lines) => lines.filter((each) => !same(line)(each)), kind, reason, data);
      if (readBack(line, writer, now)) {
        drop("orchestrator.line_read_back", `${item.id}'s ${line.kind} line of ${line.since} is read back.`);
        continue;
      }
      if (line.sent) continue;
      if (!asked(line, ctx.jobs[refKey(item)])) {
        drop("orchestrator.line_dropped", `${item.id}'s owed ${line.kind} line is not written: no job here waits on the park that asked it any more.`);
        continue;
      }
      const why = now && !isFact(line) ? stale(line, now, writer, ctx.at) : undefined;
      if (why) {
        drop("orchestrator.line_dropped", `${item.id}'s owed ${line.kind} line is not written: ${why}.`);
        continue;
      }
      if (now && !isFact(line) && KINDS[line.kind]?.waits?.(line, now, writer, ctx.at, !!actions.claims && !!actions.claimant && !!ctx.jobs[refKey(item)])) break;
      try {
        const written = `${item.id}'s ${line.kind} line, owed since ${line.since}, is written to its log`;
        if (await send(ctx, item, writer, line)) drop("orchestrator.line_written", `${written}.`);
        else change(ctx, item, writer, (lines) => lines.map((each) => (same(line)(each) ? { ...each, sent: ctx.at } : each)), "orchestrator.line_written", `${written}; it counts as owed until it is read back.`, data);
      } catch (error) {
        if (!refusedForGood(error)) break;
        drop("orchestrator.line_dropped", `${item.id}'s owed ${line.kind} line was refused for good: ${errorText(error)}`);
        ctx.commit("orchestrator.host_write_failed", `${item.id}'s ${line.kind} line could not be written to its log: ${errorText(error)}`, refKey(item), thrownData(error));
      }
    }
  }
}
