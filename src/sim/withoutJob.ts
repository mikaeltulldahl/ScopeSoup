// Compares each Item's job with the one `recoverFromLogs` builds from the Item's log alone, to find what only the job holds (#542, answer 3).
//
// It does so for the Items of which nothing is only on this machine (`localOf`): no session, no hold for a quick answer, no person's pick, no
// uncommitted or unpushed work, and no write still owed to the host. Their jobs are left out of a copy of the store and built again; the board
// is built from the store and from the copy, and the cards are compared, and the jobs' fields where both jobs are in the same phase.
//
// It writes nothing to the world. A difference breaks no rule and fails no run, and today's side may be the wrong one.

import { buildBoard } from "../core/board.ts";
import type { CardView } from "../core/views.ts";
import { foldRecord } from "../hosts/records.ts";
import type { WorkItem } from "../model/types.ts";
import { holdStands } from "../model/people.ts";
import { refKey } from "../model/types.ts";
import type { Context } from "../orchestrator/context.ts";
import type { Job, Jobs } from "../orchestrator/jobs.ts";
import { keepsOf, parkedOf, sessionIdOf, settledOf, waitingOf, writingOf } from "../orchestrator/jobs.ts";
import { loadOutbox, owedLines, withOutbox } from "../orchestrator/outbox.ts";
import { phaseOf } from "../orchestrator/phase.ts";
import { recoverFromLogs } from "../orchestrator/recover.ts";
import { loadSnapshot } from "../server/snapshot.ts";
import type { Store } from "../store/store.ts";
import type { SimWorld } from "./world.ts";

export interface Difference {
  item: string;
  /** What sort of difference, to count by: "<phase today> -> <phase rebuilt>", "<phase>: <cause>" or "job.<field>". */
  kind: string;
  /** The parts of the card that differ; for a "job.<field>", the phase of the job instead. */
  parts: string[];
  /** What those parts, or that field, say with today's job, and with the rebuilt one. */
  today: string;
  without: string;
  /** The shared log has lines, or the host questions, that this machine has not read, or the host cannot be reached: the next sync may end the difference. */
  unread: boolean;
  /** The last lines of the Item's log or record, which the job would be built from. */
  lines: string;
}

export interface Compared {
  differences: Difference[];
  /** The Items whose job was left out and rebuilt. */
  compared: string[];
  /** How many Items kept their job, by what `localOf` found only on this machine ("session", "hold", "pick", "work only here", "owed"). */
  local: Record<string, number>;
}

const closed = (item: WorkItem): boolean => item.state === "done" || item.state === "abandoned";

/** What of the job's Item is only on this machine; null when nothing is. */
function localOf(world: SimWorld, job: Job, item: WorkItem, jobs: Jobs): string | null {
  const { at } = job;
  if (sessionIdOf(job) || world.liveFor(item.ref.id)) return "session";
  if (keepsOf(job)) return "hold";
  if (job.pick) return "pick";
  const tree = world.git.worktrees.get(job.workspace);
  if (job.unpushed || world.git.unpushed(job.branch) || (tree && tree.dirty.length + tree.untracked.length > 0)) return "work only here";
  const parked = parkedOf(job);
  // A decision on a rewrite is being carried out.
  const taking = at.kind === "parked" && at.ask?.is === "rewrite" && at.ask.taking !== undefined;
  if (parked?.retry === "post" || writingOf(job) || settledOf(job) || taking || (at.kind === "merged" && at.closeOwed)) return "owed";
  return owedLines(loadOutbox(world.store), item, jobs).length > 0 ? "owed" : null;
}

/** The end of a log in a few words a line. */
function lastLines(item: WorkItem): string {
  const lines = (item.log ?? item.hostRecord?.log ?? []).slice(-6);
  return lines.map(({ kind, by, fields }) => [kind, ...["role", "outcome", "next", "parked", "step", "retry", "verdict", "restart", "state"].flatMap((name) => (typeof fields[name] === "string" ? [`${name}=${fields[name]}`] : [])), ...(by.agent ? [] : ["by a person"])].join(" ")).join(" | ");
}

/** The store, but with these jobs in it. For reading only: a write throws, or is dropped (`setValue`). */
function withJobs(store: Store, jobs: Jobs): Store {
  const text = JSON.stringify(jobs);
  return new Proxy(store, {
    get(of, name) {
      if (name === "getValue") return (key: string) => (key === "orchestrator.jobs" ? text : key === "orchestrator.logs_read" ? null : of.getValue(key));
      if (name === "setValue") return () => {};
      if (["tx", "put", "remove", "appendEvent", "deleteValue", "addUsageSample", "backupTo", "close"].includes(String(name))) throw new Error(`the measurement wrote to the store (${String(name)})`);
      const value: unknown = Reflect.get(of, name, of);
      return typeof value === "function" ? value.bind(of) : value;
    },
  });
}

function phaseWords(job: Job | undefined): string {
  if (!job) return "no job";
  const phase = phaseOf(job);
  switch (phase.at) {
    case "triage":
    case "implement":
      return `${phase.at} next (${phase.why})`;
    case "review":
      return "review next";
    case "asked":
      return `asked by ${phase.from}: ${phase.ask.is}`;
    case "stuck":
      return `stuck: ${phase.from}`;
    default:
      return phase.at;
  }
}

/** Why the cards differ although both jobs are in the same phase. */
function causeOf(was: Job, now: Job, parts: string[]): string {
  if (was.elsewhere || was.remoteUnread) return was.elsewhere ? "its work is on another machine" : "the remote could not be read";
  if (waitingOf(was)?.notBefore && !waitingOf(now)?.notBefore) return waitingOf(was)!.resume ? "the wait for the usage limit" : was.failures > 0 ? "the wait after a failed attempt" : "the pause between steps";
  if (was.nothingLeft?.waits) return "the close waits";
  if (parts.includes("asks")) return "what it asks";
  return parts.length === 1 && parts[0] === "since" ? "since when" : "other words";
}

/** What a person sees of an Item: its card without its place in the lane, and what it is asked. */
function shown(store: Store, world: SimWorld): Map<string, Record<string, unknown>> {
  const snapshot = { ...loadSnapshot(store, world.now(), `scopesoup@${world.machine}`), level: world.configNow.level };
  const parked = new Map((snapshot.parked ?? []).map((each) => [refKey(each.subject), each]));
  const cards = buildBoard(snapshot, new Date(world.ms)).lanes.flatMap((lane) => lane.cards);
  return new Map(cards.map((card: CardView) => {
    const { lane, actor, tone, reason, waits, since, triageAsked, key } = card;
    const { at: _at, reason: _reason, ...asks } = parked.get(key) ?? { at: "", reason: "" };
    return [key, { lane, actor, tone, reason, waits, since, triageAsked, asks }];
  }));
}

/** The job's fields that say what happens next, flat; a time of its own (`startedAt`, `epoch`) says nothing. */
function fieldsOf(job: Job): Record<string, unknown> {
  const { at, item: _item, workspace: _workspace, branch, startedAt: _startedAt, epoch: _epoch, seenInTodo: _seen, triage, review, ...rest } = job;
  const { run: _run, step, parked, ask, ...marks } = at as unknown as Record<string, unknown>;
  const triageParts = Object.fromEntries(Object.entries(triage ?? {}).map(([name, value]) => [`triage.${name}`, value]));
  const parkedParts = Object.fromEntries(Object.entries(parked ?? {}).map(([name, value]) => [`parked.${name}`, value]));
  return { branch, step, ask, ...marks, notBefore: waitingOf(job)?.notBefore, resume: waitingOf(job)?.resume, ...rest, ...triageParts, ...parkedParts, "review.verdict": review?.verdict, "review.findings": review?.findings.map((each) => each.text) };
}

/** A value as text, to compare. Nothing, an empty list, an empty object and 0 all count as the same. */
const asText = (value: unknown): string => {
  const said = JSON.stringify(value) ?? "";
  return said === "[]" || said === "{}" || said === "0" ? "" : said;
};
const differing = (a: Record<string, unknown>, b: Record<string, unknown>): string[] => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((name) => asText(a[name]) !== asText(b[name])).sort();
const wordsOf = (of: Record<string, unknown> | undefined, parts: string[]): string => parts.map((part) => `${part}: ${asText(of?.[part]) || "-"}`).join("; ").slice(0, 600);

const heldElsewhere = (world: SimWorld, item: WorkItem): boolean => !!item.holder && item.holder.actor.id !== `scopesoup@${world.machine}` && holdStands(item.holder, world.ms);

/** The host has lines or questions of the Item that the store does not have, or cannot be reached. */
function unread(world: SimWorld, item: WorkItem): boolean {
  const { github } = world;
  if (!github) return (world.remote.files.get(item.ref.id)?.log ?? "").split("\n").filter((line) => line.trim()).length > (item.log ?? []).length;
  const known = new Set([...(item.openQuestions ?? []).map((each) => each.id), ...(item.answers ?? []).map((each) => each.to)]);
  return !github.records.online || foldRecord(item.ref, github.fake.records.of(item.ref)).log.length > (item.hostRecord?.log.length ?? 0) || github.open(item.ref.id).some((each) => !known.has(String(each.id)));
}

export function compareWithoutJobs(world: SimWorld): Compared {
  const jobs = world.jobs();
  const items = withOutbox(world.items(), loadOutbox(world.store), jobs);
  const local: Record<string, number> = {};
  const kept: Jobs = { ...jobs };
  const compared: WorkItem[] = [];
  for (const item of items) {
    const key = refKey(item.ref);
    const job = jobs[key];
    if (!job || closed(item)) continue;
    const why = localOf(world, job, item, jobs);
    if (why) local[why] = (local[why] ?? 0) + 1;
    else {
      delete kept[key];
      compared.push(item);
    }
  }
  const actions = world.claims ? { claimant: `scopesoup@${world.machine}` } : {};
  // Recovery says only of an Item in Backlog that it builds no job for it.
  const inBacklog = new Set<string>();
  const commit: Context["commit"] = (kind, _reason, subject) => void (kind === "orchestrator.recover_skipped" && inBacklog.add(subject!));
  recoverFromLogs({ deps: { store: withJobs(world.store, kept), actions }, jobs: kept, at: world.now(), commit } as unknown as Context, items);
  const today = shown(world.store, world);
  const without = shown(withJobs(world.store, kept), world);
  const differences: Difference[] = [];
  for (const item of items.filter((each) => !closed(each))) {
    const key = refKey(item.ref);
    const [was, now] = [jobs[key], kept[key]];
    // An Item with no job today counts too: recovery may build one from what is written on it.
    const own = compared.includes(item) || !was;
    const [card, other] = [today.get(key) ?? {}, without.get(key) ?? {}];
    const parts = differing(card, other);
    const from = phaseWords(was);
    const to = `${phaseWords(now)}${!now && was && inBacklog.has(key) ? " (in Backlog)" : !now && was && heldElsewhere(world, item) ? " (held by another machine)" : ""}`;
    const add = (kind: string, of: string[], a: string, b: string): void => void differences.push({ item: item.ref.id, kind, parts: of, today: a, without: b, unread: unread(world, item), lines: lastLines(item) });
    if (parts.length > 0) add(!own ? "only by another Item's job" : was && now && from === to ? `${from}: ${causeOf(was, now, parts)}` : `${from} -> ${to}`, parts, wordsOf(card, parts), wordsOf(other, parts));
    else if (own && from !== to) add(`${from} -> ${to}, the same card`, [], "", "");
    if (!own || !was || !now || from !== to) continue;
    const [a, b] = [fieldsOf(was), fieldsOf(now)];
    for (const field of differing(a, b)) add(`job.${field}`, [from], wordsOf(a, [field]), wordsOf(b, [field]));
  }
  return { differences, compared: compared.map((item) => refKey(item.ref)), local };
}
