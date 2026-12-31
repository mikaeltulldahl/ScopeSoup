// The rules of the Item lifecycle (issue #211), checked from the outside after every step of a simulated run. Each rule has its
// id, a one-line why (the kind of failure it stands for, and the issue that first showed it), and its check, which returns what
// is wrong in words, or null. A bug in the lifecycle is a gap here: first add or sharpen a rule that fails on it, then fix the code.
//
// A check reads the observation after the step, the one before, and a memo of its own for the run (for "within 2 ticks").
// Where a rule as written in the issue could not be checked in full yet, the check says what it covers; the rest is noted.

import { itemTextHash } from "../core/answerReuse.ts";
import { lostText, textLines } from "../core/movedText.ts";
import type { RestructureOp } from "../model/restructure.ts";
import { refKey } from "../model/types.ts";
import type { LogRecord, RecordedAnswer, WorkItem } from "../model/types.ts";
import type { ItemWrite } from "./metaHost.ts";
import type { Request, Restructured } from "./world.ts";
import { SIM_REVIEWERS } from "./world.ts";
import type { ItemObs, Observation } from "./observe.ts";
import { WRAP_UP } from "../orchestrator/tick.ts";
import type { W } from "./waits.ts";
import { implementBegun, isBusy, newWork, personHolds, stageLane, STEP_LEVEL, unreadChildKey, wText } from "./waits.ts";
import { CHECKED_OUT, MERGE_CONFLICTS } from "../core/turns.ts";
import { actorParts } from "../core/holdings.ts";
import { personScope } from "../core/scope.ts";
import { draftAction } from "../core/draftQuestion.ts";
import { heldForSplit } from "../orchestrator/cycle.ts";
import { logOf } from "../orchestrator/scope.ts";
import { branchAnswer, branchAsked } from "../model/branchQuestion.ts";
import { answeredInLog, askOf, keepsOf, parkedRewrite, picks, pushFailing, parkedOf, resumesStep, pickedFor, sessionIdOf, stepAt, STEP_PICK, waitingOf, writingOf } from "../orchestrator/jobs.ts";
import type { Job, JobStep } from "../orchestrator/jobs.ts";

/** The person who picked the step `role` runs (Triage, In review, Implement anyway), if the job carries that pick. */
const stepPicked = (job: Job | undefined, role: string): string | undefined => (role in STEP_PICK ? pickedFor(job, STEP_PICK[role as JobStep]) : undefined);

export interface Rule {
  id: string;
  why: string;
  check(o: Observation, prev: Observation | undefined, memo: Record<string, unknown>): string | null;
}

const OWN = "scopesoup@laptop-a";
const isClosed = (i: ItemObs): boolean => i.item.state === "done" || i.item.state === "abandoned";
/** The Items a triage proposes a link to in a question's text. */
const linksAsked = (text: string): string[] => [...text.matchAll(/Triage proposes a link: \S+ [a-z ]+ (\S+) "/g)].map((match) => match[1]!);
/**
 * The next tick drops the Item's job once its session is over: a person's To do pick, or the Item was seen in To do and a person moved it
 * to Backlog elsewhere (on another machine's board, #243; the label on GitHub, #543), and no Triage pick is on it.
 */
const dropsAtTick = (i: ItemObs): boolean => pickedFor(i.job, "todo") !== undefined || (i.item.backlog === true && i.job?.seenInTodo === true && pickedFor(i.job, "triage") === undefined);

const prevOf = (prev: Observation | undefined, key: string): ItemObs | undefined => prev?.items.find((each) => each.key === key);
/** The kinds `ctx.say` writes: standing conditions, written again only when their words change. */
const SAID_KINDS = new Set(["orchestrator.idle", "orchestrator.claim_lost", "orchestrator.about_other_wait", "orchestrator.budget_wait", "orchestrator.resource_wait", "orchestrator.workspace_wait", "orchestrator.merge_queue_wait", "orchestrator.overturn_wait", "orchestrator.handback_waits"]);
const isTick = (o: Observation): boolean => o.action.kind === "tick" || o.action.kind === "inside-tick";
/**
 * A job whose change left the merge queue for a person's hold may still be parked as queued: not after a tick, unless a drain ran when
 * it started (one may end during the tick, after the tick served it) or runs now, or Stop holds what it decided (#306).
 */
const leavingQueue = (o: Observation, prev: Observation | undefined): boolean => o.action.kind !== "tick" || o.draining || !!prev?.draining || o.switches.mergeQueue === "stopped";
const asks = (w: W): boolean => w.kind === "person" && (w.why === "answer" || w.why === "rewrite" || w.why === "restructuring");
const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
/** The card gives the turn to a person for a rewrite another Item's triage proposed (#171), ahead of the job's own wait words. */
const proposalTurn = (reason: string | undefined): boolean => /^Accept, edit or reject the rewrite of the description by /.test(reason ?? "");
/** What a session is told, as it reads it. */
export const told = (request: { vars: Record<string, string>; message?: string }): string => [...Object.values(request.vars), request.message ?? ""].join("\n");
/** The card says that its step waits only for a free slot. */
const saysSlot = (reason: string): boolean => /(waiting|waits) for (a free agent slot|an implementor session|a reviewer session)/.test(reason);
const first = <T>(list: T[], f: (each: T) => string | null): string | null => {
  for (const each of list) {
    const found = f(each);
    if (found) return found;
  }
  return null;
};
/**
 * The Items whose job a lost store took and no tick has rebuilt from the Item's log yet (the first tick whose store has the Item does,
 * once no other machine's live claim stands on it: until then it is that machine's work): until then the board reads them from the host
 * alone.
 */
function toRebuild(o: Observation, prev: Observation | undefined, memo: Record<string, unknown>): Record<string, true> {
  const rebuild = (memo.rebuild ??= {}) as Record<string, true>;
  if (o.action.kind === "lose-store") for (const i of prev?.items ?? []) if (i.job) rebuild[i.key] = true;
  const claimedElsewhere = (holder: ItemObs["item"]["holder"]): boolean => !!holder?.actor.bot && holder.actor.id !== `scopesoup@${o.machine ?? "laptop-a"}` && (holder.until === undefined || Date.parse(holder.until) > Date.parse(o.at));
  if (isTick(o)) for (const i of o.items) if (i.job || !claimedElsewhere(i.item.holder)) delete rebuild[i.key];
  return rebuild;
}

/** An Item that following `edges` from it comes back to, if there is one. */
function ringIn(edges: ReadonlyMap<string, readonly string[]>): string | undefined {
  return [...edges.keys()].find((start) => {
    const seen = new Set<string>();
    const todo = [...edges.get(start)!];
    while (todo.length > 0) {
      const at = todo.pop()!;
      if (at === start) return true;
      if (seen.has(at)) continue;
      seen.add(at);
      todo.push(...(edges.get(at) ?? []));
    }
    return false;
  });
}

/** Whether the only change of a wait for blockers since `before` is that a child not read here yet is now read (`known`: read since), and is waited for by its id. */
function becameKnown(before: string, i: ItemObs, known: readonly string[]): boolean {
  if (i.w.kind !== "blocker") return false;
  const unread = unreadChildKey(i.id);
  const was = (/^blocker\((.*)\)$/.exec(before)?.[1] ?? "").split(",");
  const now = i.w.on.map((key) => key.split(":").pop()!);
  const kids = known.filter((id) => now.includes(id));
  return was.includes(unread) && !now.includes(unread) && kids.length > 0 && was.every((id) => id === unread || now.includes(id)) && now.every((id) => was.includes(id) || kids.includes(id));
}

/** The action is a tick with a person acting at one of its awaits other than a session start (#451). */
const meanwhile = (o: Observation): boolean => o.action.kind === "inside-tick" && o.action.after !== undefined;
/**
 * A person's request on this Item was taken inside the tick: what its W was before the tick does not say what the tick was to do. The
 * next tick, which such a request asks for at once, is checked against W as it is then.
 */
const actedOn = (o: Observation, key: string): boolean => meanwhile(o) && o.requests.some((r) => r.status === 200 && r.item !== undefined && key.endsWith(`:${r.item}`));
/** The role's switch as the tick may have read it: a person who started it inside the tick let it start sessions from then on. */
const switchedOn = (o: Observation, prev: Observation, role: "triage" | "implement" | "review"): boolean => prev.switches[role] === "started" || (meanwhile(o) && o.switches[role] === "started");
/** The level, as the tick may have read it, that allows most. */
const levelIn = (o: Observation, prev: Observation): number => (meanwhile(o) ? Math.max(prev.level, o.level) : prev.level);

/** Counts ticks since a condition first held for a key; returns the count (0 on the first). Clears when it stops holding. */
function ticksSince(memo: Record<string, unknown>, key: string, holds: boolean, o: Observation, counts = isTick(o)): number {
  const table = (memo.since ??= {}) as Record<string, number>;
  if (!holds) {
    delete table[key];
    return 0;
  }
  if (!(key in table)) table[key] = 0;
  else if (counts) table[key]!++;
  return table[key]!;
}

/**
 * Whether this machine's claim on the Item ran out unrenewed and another machine's Scope Soup took it after: its newest claim line's
 * `until` passed before the other machine's newest claim was written, and that machine holds the Item now.
 */
function lapsedTo(i: ItemObs, machine: string | undefined): boolean {
  const me = machine ?? "laptop-a";
  const holder = i.host?.holder ?? i.item.holder;
  if (!holder?.actor.bot || holder.actor.id === `scopesoup@${me}`) return false;
  // The holder's machine, by its claim lines: that machine's newest claim was written after this one's ran out.
  const other = holder.actor.id.split("@").pop();
  const claims = (i.host?.log ?? []).filter((line) => line.kind === "claimed" && line.by.agent && typeof line.fields.until === "string");
  const mine = claims.filter((line) => (line.by.machine ?? "") === me).at(-1);
  const theirs = claims.filter((line) => line.by.machine === other).at(-1);
  return !!mine && !!theirs && Date.parse(theirs.at) >= Date.parse(mine.fields.until as string);
}

/**
 * What the tick did, leaving out the clean-up after an Item that was closed on another machine or on GitHub. A tick can find out about
 * the close only near its end, so the tick after it stops the agents and ends the job, though nobody did anything in between.
 */
function withoutCloseCleanup(o: Observation, memo: Record<string, unknown>): Observation {
  // Open in the store before the last step and closed after it: what ends that Item's session and job now answers that read.
  const shut = (memo.shut ??= []) as Record<string, boolean>[];
  const read = new Set(o.items.filter((i) => shut.length === 2 && shut[0]![i.key] === false && shut[1]![i.key] === true).map((i) => i.key));
  shut.push(Object.fromEntries(o.items.map((i) => [i.key, isClosed(i)])));
  if (shut.length > 2) shut.shift();
  // Its job is closed and its claim released once, and as many sessions are stopped as it had.
  const ran = (memo.ran ?? {}) as Record<string, number>;
  memo.ran = Object.fromEntries(o.items.map((i) => [i.key, i.live.length]));
  const count: Record<string, number> = {};
  const ending = new Set(o.events.filter((e) => {
    const key = e.subject ?? "";
    const most = !read.has(key) ? 0 : e.kind === "orchestrator.stopped" ? ran[key] ?? 0 : ["orchestrator.job_closed", "orchestrator.claim_released"].includes(e.kind) ? 1 : 0;
    return (count[`${e.kind} ${key}`] = (count[`${e.kind} ${key}`] ?? 0) + 1) <= most;
  }));
  // Each session it stops frees a slot, in which the same tick may start another.
  const freed = [...ending].filter((e) => e.kind === "orchestrator.stopped").length;
  const fills = new Set(o.started.slice(0, freed).map((s) => s.item));
  // Of an Item that starts so, the one start: its session, and what says it.
  const starts = new Set([...fills].flatMap((key) => ["session.created", "orchestrator.started"].map((kind) => `${kind} ${key}`)));
  const follows = (e: Observation["events"][number]): boolean => {
    const its = e.kind === "session.created" ? (e.data as { subject?: ItemObs["item"]["ref"] } | undefined)?.subject : undefined;
    return ending.has(e) || starts.delete(`${e.kind} ${its ? refKey(its) : (e.subject ?? "")}`);
  };
  return { ...o, events: o.events.filter((e) => !follows(e)), items: o.items.filter((i) => !(fills.has(i.key) && i.live.length > 0) && ![...ending].some((e) => e.subject === i.key)) };
}

/** When this machine's newest claim on the Item runs out, by the Item's log (undefined: it has none). */
const claimEnds = (i: ItemObs, machine: string | undefined): number | undefined => {
  const mine = logLines(i).filter((line) => line.kind === "claimed" && line.by.agent && line.by.machine === (machine ?? "laptop-a") && typeof line.fields.until === "string").at(-1);
  return mine && Date.parse(mine.fields.until as string);
};
const logLines = (i: ItemObs): LogRecord[] => i.host?.log ?? i.item.log ?? [];

/** When people moved the Item to another lane on other machines' boards, by the log as this machine's store has it. */
const movedElsewhere = (i: ItemObs, machine: string | undefined): string[] =>
  (i.item.log ?? []).filter((line) => line.kind === "edited" && !line.by.agent && line.by.machine !== machine && Array.isArray(line.fields.changed) && line.fields.changed.includes("lane")).map((line) => `${line.by.machine} ${line.at}`);

/** Whether another machine's Scope Soup claimed the Item at `ends` or later, and then asked a person or ended a session on it. */
function wentOnAfter(i: ItemObs, machine: string | undefined, ends: number): boolean {
  const theirs = logLines(i).filter((line) => line.by.agent && line.by.machine !== undefined && line.by.machine !== (machine ?? "laptop-a") && Date.parse(line.at) >= ends);
  return theirs.some((line, n) => (line.kind === "question" || line.kind === "session") && theirs.slice(0, n).some((claim) => claim.kind === "claimed" && claim.by.machine === line.by.machine));
}

/** Whether the host's log has an answer to a question of the set the Item's job is parked on (`<parks>@<parked at>`). */
function parkAnswered(i: ItemObs): boolean {
  const parked = parkedOf(i.job);
  if (!parked || !i.host) return false;
  const set = `${i.job!.parks ?? 0}@${parked.at}`;
  const log = i.host.log ?? [];
  const lines = log.filter((line) => line.kind === "question" && line.fields.set === set);
  const asked = lines.map((line) => Date.parse(line.at));
  // By its set, an answer with `toQuestion` answers only a question line of that text: one to a rewrite's question by its index (#444)
  // names a question the rewrite's one line does not ask, and leaves the park waiting for its decision.
  const ofSet = (line: (typeof log)[number]): boolean => line.fields.toSet === set && (typeof line.fields.toQuestion !== "string" || lines.some((one) => one.fields.question === line.fields.toQuestion));
  return log.some((line) => line.kind === "answer" && !line.by.agent && (ofSet(line) || (typeof line.fields.to === "string" && asked.includes(Date.parse(line.fields.to)))));
}

/** Whether a person on another machine's board answered every question of the set this machine's job is parked on, as its store reads the log. */
function answeredThere(i: ItemObs, machine: string | undefined): boolean {
  const parked = parkedOf(i.job);
  const set = parked ? `${i.job!.parks ?? 0}@${parked.at}` : undefined;
  return parked !== undefined && answersElsewhere(i.item, machine, i.job).length > 0 && !(i.item.openQuestions ?? []).some((q) => q.set === set || Date.parse(q.at) === Date.parse(parked.at));
}

/** The session a held implementor's wrap-up runs as (#5), if one does. */
function wrapUpOf(job: Job | undefined): string | undefined {
  const keeps = keepsOf(job);
  return keeps?.is === "wrapping" ? keeps.session : undefined;
}

/** Slots implementors hold for a quick answer (#5): parked with a hold and no wrap-up running (a running one is a live session). */
function heldSlots(o: Observation): number {
  return o.items.filter((i) => keepsOf(i.job)?.is === "holding" && i.live.length === 0).length;
}

/**
 * The answers a person on another machine's board gave to the set of questions this machine's job is parked on (the question line of
 * its park's time, which may be another machine's: a wait is rebuilt from the log on any machine, #271), or else to the newest set
 * this machine's Scope Soup asked, in the Item's log as this copy of the Item reads (an answer names its question by `to`, the line's
 * time, or `toSet`, its set), each as its time and text. None on a single machine.
 */
function answersElsewhere(item: ItemObs["item"], machine: string | undefined, job?: Job): string[] {
  if (!machine) return [];
  const log = item.log ?? [];
  const questions = log.filter((line) => line.kind === "question" && line.by.agent);
  const parkedAt = parkedOf(job)?.at;
  const mine = questions.filter((line) => line.by.machine === machine);
  const ofPark = parkedAt === undefined ? undefined : questions.find((line) => line.fields.set === `${job!.parks ?? 0}@${parkedAt}`) ?? questions.find((line) => Date.parse(line.at) === Date.parse(parkedAt));
  const newest = ofPark ?? mine[mine.length - 1];
  const set = newest?.fields.set;
  if (set === undefined) return [];
  const ofSet = questions.filter((line) => line.fields.set === set && line.by.machine === newest!.by.machine);
  // An answer that names its set is that set's only: two parks of one instant (a park, its answer and the next park in one second, #284)
  // have questions at the same time, as the product reads it (`askedInLog`).
  return log.filter((line) => line.kind === "answer" && !line.by.agent && !!line.by.machine && line.by.machine !== machine
    && (typeof line.fields.toSet === "string" ? line.fields.toSet === set && (typeof line.fields.toQuestion !== "string" || ofSet.some((q) => q.fields.question === line.fields.toQuestion)) : typeof line.fields.to === "string" && ofSet.some((q) => Date.parse(q.at) === Date.parse(line.fields.to as string))))
    .map((line) => `${line.at} ${String(line.fields.toSet ?? line.fields.to)} ${String(line.fields.answer)}`);
}

/**
 * Where the product's own W (`src/core/waits.ts`, read from the job's phase) differs from the checker's, given the same world. A live
 * session the job does not name (one a pick is ending) is the checker's alone; an owed hand-over the product calls its own role. For an
 * Item with no job the product's W is the first step the checker names (`next`), with its role and cause.
 */
function productDiffers(i: ItemObs): string | null {
  const p = i.product;
  const c = i.w;
  if (!p || c.kind === "session") return null;
  const said = (): string => `${i.id}: the product's waitsFor says ${p.kind === "start" ? `start(${p.role}, ${p.cause})` : p.kind === "person" ? `person(${p.why}${p.n !== undefined ? ` ${p.n}` : ""})` : p.kind}, the checker's W is ${wText(c)}`;
  if (i.next) return p.kind === "start" && p.role === i.next.role && p.cause === i.next.cause ? null : `${said()}, with ${i.next.role} (${i.next.cause}) as its first step`;
  if (p.kind !== c.kind) return said();
  if (p.kind === "start" && c.kind === "start") return p.cause === c.cause || (p.role === "hand-over" && (p.cause === "next" || p.cause === "elsewhere")) ? null : said();
  if (p.kind === "person" && c.kind === "person") return p.why === c.why && (p.n ?? 1) === (c.n ?? 1) ? null : said();
  if (p.kind === "blocker" && c.kind === "blocker") return [...p.on].sort().join() === [...c.on].sort().join() ? null : said();
  return null;
}

// A triage runs in To do, or in Backlog when a person asked for one there (#221).
const roleLane = (role: string, item: ItemObs["item"]): string => (role === "triage" ? (item.backlog ? "backlog" : item.state === "doing" && !item.holder?.actor.bot ? "in-progress" : "todo") : role === "implement" ? "in-progress" : "in-review");

export const RULES: Rule[] = [
  // --- A. One truth ---
  {
    id: "A1",
    why: "Views follow W: the product's own W is the checker's, and the card's lane and actor are the ones W gives (#185, #198, #207, #194), except that a job here may be out of date until the next tick when another machine asks about its Item.",
    check(o, prev, memo) {
      const rebuild = toRebuild(o, prev, memo);
      // Items a person answered on this board since this machine last synced: the store's copy may still hold the questions.
      const answered = (memo.answered ??= {}) as Record<string, true>;
      if (o.action.kind === "sync") for (const key of Object.keys(answered)) delete answered[key];
      for (const r of o.requests) if (r.status === 200 && r.item && (r.path.startsWith("/api/answer") || r.path === "/api/rewrite")) answered[`${o.host}:work:${r.item}`] = true;
      return first(o.items, (i) => {
        // One W: the one the product's views and tick read agrees with the checker's.
        const differs = productDiffers(i);
        if (differs) return differs;
        const card = i.card;
        const lane = card?.lane;
        if ((lane === "queued" || lane === "checking") && !(rebuild[i.key] && !i.job)) {
          // A person's hold takes the change out of the queue at the next tick (#306), and its job out of the queue's lane at the first
          // tick with no drain under way and no Stop (a merge the queue decided may still wait to be applied): until then the card shows
          // the queue.
          const heldInQueue = i.w.kind === "person" && i.w.why === "holds" && parkedOf(i.job)?.as === "queued" && leavingQueue(o, prev);
          // A hand-over to the merge queue that is owed (the merge queue is paused, say) waits in the queue's lane from level 4 (#507).
          const owedToQueue = i.job?.at.kind === "hand-over" && i.w.kind === "start" && o.level >= 4 && lane === "queued";
          if (i.w.kind !== "queue" && i.w.kind !== "nothing" && !heldInQueue && !owedToQueue) return `${i.id} is in the ${lane} lane, but W is ${wText(i.w)}`;
        }
        if (!card) return null;
        if (o.listed?.includes(i.key) && lane !== "queued") return `${i.id} is listed as waiting in the merge queue, but its card is in ${lane} (#530)`;
        // An owed hand-over (no person's hold, no session) waits for the merge queue in its lane from level 4, where there is one, and
        // never there below it (#507).
        if (i.job?.at.kind === "hand-over" && i.w.kind === "start" && !(rebuild[i.key] && !i.job)) {
          if (o.level >= 4 && lane !== "queued") return `${i.id} owes its hand-over to the merge queue at level ${o.level}, but is in ${lane}`;
          if (o.level < 4 && lane === "queued") return `${i.id} owes a hand-over at level ${o.level}, where there is no merge queue, but is in the queued lane`;
        }
        if (i.w.kind === "session" && !i.w.settling) {
          if (card.actor !== "agent") return `${i.id}: a ${i.w.role} session runs, but the card's actor is ${card.actor}`;
          if (lane !== roleLane(i.w.role, i.item)) return `${i.id}: a ${i.w.role} session runs, but the card is in ${lane}`;
        }
        // A person answered it on this board since the last sync, and the store's copy still has the question the host shows answered (the
        // server asks for a sync then, which the simulator plays as a step of its own): until that read the card shows the lane of an Item
        // that waits for an answer, its stage's.
        const behind = !!answered[i.key] && i.item.needsDecision === true && !!i.host && i.host.needsDecision !== true && lane === stageLane(i.item, i.job);
        // No job here, and another machine's Scope Soup asks a person about it (the multiplayer profile): a wait for answers belongs to no
        // machine (#271) and comes before a blocker (#211), so the board keeps it in its stage's lane. The checker's W reads
        // only this machine's job, and has the blocker (#282). A job left here is out of date, and goes at the next tick (`othersAsk`, #390).
        // On GitHub a question or a rewrite is a comment, which names no machine: the simulator knows whose it is.
        const comments = [i.item.hostRecord?.rewrite?.id, ...(i.item.openQuestions ?? []).map((q) => q.id)];
        const askedElsewhere = (!i.job || !isTick(o)) && !!o.machine && i.item.needsDecision === true && lane === stageLane(i.item, undefined)
          && ((i.item.openQuestions ?? []).some((q) => q.by.agent && !!q.by.machine && q.by.machine !== o.machine)
            || (o.github?.posted ?? []).some((each) => !!each.machine && each.machine !== o.machine && comments.includes(String(each.comment.id))));
        // The same after this machine lost its store, until a tick rebuilds the job from the host's open question.
        const askedBeforeLoss = !!rebuild[i.key] && !i.job && i.item.needsDecision === true && lane === stageLane(i.item, undefined);
        // On GitHub an Item another machine has claimed is In progress there and on this board, blocked or not (#543).
        const by = i.item.holder;
        const claimedElsewhere = o.host === "github" && lane === "in-progress" && !!o.machine && by?.actor.bot === true && by.actor.id !== `scopesoup@${o.machine}` && !!by.until && Date.parse(by.until) > Date.parse(o.at);
        // Blocked is for what a person moved to To do, or has begun: an Item in Backlog stays there, blocked or not (#221, #390).
        const heldIn = i.item.backlog && stageLane(i.item, i.job) === "backlog" ? "backlog" : "blocked";
        if (i.w.kind === "blocker" && lane !== heldIn && !behind && !askedElsewhere && !askedBeforeLoss && !claimedElsewhere) return `${i.id} waits for ${i.w.on.join(", ")} but is in ${lane}, not ${heldIn === "backlog" ? "Backlog" : "Blocked"}`;
        if ((i.w.kind === "answered" || (i.w.kind === "person" && i.w.why !== "holds" && i.w.why !== "merge")) && lane !== stageLane(i.item, i.job)) return `${i.id}: W is ${wText(i.w)}, so its lane is ${stageLane(i.item, i.job)} (#211), but the card is in ${lane}`;
        if (i.w.kind === "nothing" && i.item.state === "done" && lane !== "done") return `${i.id} is done but in ${lane}`;
        // The words of the cause (#211): the two timed waits have their own. Read after a tick: between ticks the card is the
        // last tick's, while W reads git as it is now (a session's merge makes another Item no longer busy before any tick saw it, #238).
        // A push that keeps failing is said ahead of them, after a hold and a running session (#271): the step goes on meanwhile, and
        // only the push needs a person (#293).
        if (!isTick(o) || proposalTurn(card.reason) || card.waits === "a push that fails") return null;
        // An owed hand-over below level 4 waits for the level or the implementors' switch, or for its work on another machine.
        if (i.job?.at.kind === "hand-over" && i.w.kind === "start" && o.level < 4) {
          const says = o.level < 2 ? /raise the level/ : o.switches.implement !== "started" ? /implementors are paused/ : null;
          if (says && !says.test(card.reason) && !/not pushed yet/.test(card.reason)) return `${i.id} owes a hand-over at level ${o.level} (implementors ${o.switches.implement}), but the card says "${card.reason}"`;
        }
        // The tick looks for an owed hand-over's work only while the merge queue is on: a read that failed before says nothing now.
        if (i.job?.at.kind === "hand-over" && i.w.kind === "start" && o.level >= 4 && o.switches.mergeQueue !== "started" && /remote can be read/.test(card.reason)) return `${i.id} owes a hand-over and the merge queue is ${o.switches.mergeQueue}, but the card says "${card.reason}"`;
        // No tick goes on with an Item in Backlog that has nothing under way: a person moves it to To do first.
        if (i.w.kind === "not-started" && i.item.backlog && /the next tick/.test(card.reason)) return `${i.id} is in Backlog with nothing under way, but the card says "${card.reason}"`;
        // Between two steps this machine's own claim is no wait: the card says the next step, not who holds it (#527).
        if (i.job && i.w.kind === "start" && /^held by .*no session is running here/.test(card.reason) && i.item.holder?.actor.id === (o.machine ? `scopesoup@${o.machine}` : OWN)) return `${i.id} waits for its next step here, but the card says "${card.reason}"`;
        if (i.w.kind === "start" && i.w.cause === "text" && !/read back/.test(card.reason)) return `${i.id} waits for its written text to be read back, but the card says "${card.reason}"`;
        // The pace comes before the timer and the caps (#211), and the product's pace also holds back what the checker's does not know of:
        // its words are taken only while the snapshot has such a hold.
        const paced = o.paced === true && /held back by usage pacing/.test(card.reason);
        if (i.w.kind === "start" && i.w.cause === "timer" && !paced && !/(tries again|resumes|starts) in /.test(card.reason)) return `${i.id} waits for a timer, but the card says "${card.reason}"`;
        // The step that has not started, of a job or of an Item with no job yet (`next`), has its words too. A card whose next step is
        // the triage does not call the Item ready (#517), and one held by a cap on what waits for a person says so, not that it waits
        // for a free slot (#526).
        const step = i.w.kind === "start" ? i.w : i.next;
        // Caps a person changed during the tick: it had read its settings before, so the card's words are those of the caps from then.
        const newCap = step?.cause === "cap" && o.action.kind === "inside-tick" && !!prev && o.waiting < prev.caps[step.role === "triage" ? "triage" : "work"];
        if (step?.cause === "cap" && !newCap && !paced && !/waits?: .* waits? for you/.test(card.reason)) return `${i.id}: its ${step.role} step waits until fewer things wait for a person, but the card says "${card.reason}"`;
        // Only a step with nothing else before it waits for a slot, in any lane: what holds it is said in its place (#542).
        if (step && step.cause !== "slot" && !newCap && saysSlot(card.reason)) return `${i.id}: its ${step.role} step waits (${step.cause}), but the card says "${card.reason}"`;
        if (step?.role === "triage" && /^ready\b/.test(card.reason)) return `${i.id}: its next step is its triage (${step.cause}), but the card says "${card.reason}"`;
        return null;
      });
    },
  },
  {
    id: "A2",
    why: "Your turn is exactly what a person can act on: never while a session works on it, never missing when a person is waited for (#194), and not for questions a person answered on another machine's board, from when this one read it (#390).",
    check(o) {
      return first(o.items, (i) => {
        if (!i.card) return null;
        const personTurn = i.card.actor === "anyone" || i.card.actor === "person";
        if (i.w.kind === "session" && !i.w.settling && personTurn) return `${i.id} is a person's turn while a ${i.w.role} session works on it`;
        // What an issue host could not take yet is posted again by Scope Soup at each tick: nobody's turn (#452).
        if (i.w.kind === "posting" && i.card.actor !== "nobody") return `${i.id} waits to post again what its host could not take, but the card's actor is ${i.card.actor}`;
        const answered = i.w.kind === "person" && i.w.why !== "holds" && answeredThere(i, o.machine);
        if (answered && personTurn && i.card.waits !== "a push that fails" && !i.item.needsDecision) return `${i.id} is a person's turn ("${i.card.reason}"), though a person on another machine's board answered it`;
        if (i.w.kind === "person" && i.w.why !== "holds" && !personTurn && !answered) return `${i.id} waits for a person (${wText(i.w)}) but the card's actor is ${i.card.actor}`;
        return null;
      });
    },
  },
  {
    id: "A3",
    why: "One count of what is asked: the job's open asks and the host's open question lines agree; none open unless a person is asked (#194, #209). Answers a sync read (another machine's board) are settled by the next tick (#248).",
    check(o, prev, memo) {
      const rebuild = toRebuild(o, prev, memo);
      // A job parked on this machine's question goes when another machine's Scope Soup holds the Item, and is rebuilt from the log as
      // after a lost store: at the first tick that finds the Item free.
      for (const e of o.events) if (e.kind === "orchestrator.job_dropped" && e.subject && (e.data as { holder?: unknown }).holder !== undefined && parkedOf(prevOf(prev, e.subject)?.job)) rebuild[e.subject] = true;
      // A question answered while its implementor wrapped up, or while its work waited to be pushed (#5, #271): that finishes first, and
      // the tick after the one that ended it settles the answer, so whoever wins the claim then goes on. Ticks since then, by Item.
      const kept = (memo.kept ??= {}) as Record<string, number>;
      for (const i of o.items) {
        if (keepsOf(i.job)?.is === "wrapping" || i.job?.unpushed) kept[i.key] = 0;
        else if (!parkedOf(i.job)) delete kept[i.key];
        else if (i.key in kept && isTick(o)) kept[i.key]!++;
      }
      return first(o.items, (i) => {
        if (!i.host || isClosed(i)) return null;
        if (rebuild[i.key] && !i.job) return null;
        // Only for the questions of the set the job is parked on, answered in the log.
        if (i.key in kept && kept[i.key]! <= 1 && parkAnswered(i)) return null;
        // A person's hold comes first in W, but the questions the job is parked on still wait for an answer under it.
        if (i.w.kind === "person" && i.w.why === "holds" && parkedOf(i.job)) return null;
        // Another machine's Scope Soup asked it: that machine's job waits for it, not this one's (the multiplayer profile), unless they
        // are the set this machine's job is parked on: a wait rebuilt from the log, as any machine may (#271). Other sets stay apart, so
        // two parks open at once still show.
        const parked = parkedOf(i.job);
        const parkSet = parked ? `${i.job!.parks ?? 0}@${parked.at}` : undefined;
        const elsewhere = (q: { by: { agent?: boolean; machine?: string }; set?: string }): boolean => !!q.by.agent && !!o.machine && !!q.by.machine && q.by.machine !== o.machine && (parkSet === undefined || q.set !== parkSet);
        const open = (i.host.openQuestions ?? []).filter((q) => !q.proposal && !elsewhere(q)).length;
        const personAsk = i.w.kind === "person" && i.w.why !== "holds";
        if (personAsk && !asks(i.w) && open > 1) return `${i.id} has ${open} open question lines on the host, but W is ${wText(i.w)}, which asks one thing`;
        // A post that reached the host though its answer was lost shows there before the next tick finds it and stops posting (#452).
        if (open > 0 && !personAsk && i.w.kind !== "session" && i.w.kind !== "posting") return `${i.id} has ${open} open question line(s) on the host, but W is ${wText(i.w)}`;
        // Questions this machine owes the log (its outbox, #337) are asked here, and reach the host once written, as a post tried
        // again does.
        const owed = (i.item.openQuestions ?? []).some((q) => !q.proposal && q.by.agent && q.by.machine === o.machine && q.set === parkSet && !(i.host?.openQuestions ?? []).some((h) => h.set === q.set && h.question === q.question));
        if (i.w.kind === "person" && i.w.why === "answer" && i.w.n !== undefined && i.w.n > 0 && open === 0 && !parkedOf(i.job)?.retry && !owed) {
          // Answered on another machine's board (#248): this machine reads it at whatever step syncs (a tick's own sync too), and the
          // next tick that starts with it read settles the job.
          const before = prevOf(prev, i.key)?.item;
          const read = before ? answersElsewhere(before, o.machine, i.job) : [];
          const given = answersElsewhere(i.host, o.machine, i.job);
          if (given.length > 0 && (!isTick(o) || given.some((answer) => !read.includes(answer)))) return null;
          // Asked again on another machine with a set of its own (a park after a withdrawn proposal, #485): this machine's job is out of
          // date once it reads that line, and the next tick that starts with it read settles the job.
          const others = (w: ItemObs["item"] | undefined): string[] => (w?.openQuestions ?? []).filter((q) => !q.proposal && q.by.agent && !!q.by.machine && q.by.machine !== o.machine && q.set !== undefined && q.set !== parkSet).map((q) => q.set!);
          const readOthers = others(before);
          const otherSets = others(i.host);
          if (o.machine && otherSets.length > 0 && (!isTick(o) || otherSets.some((set) => !readOthers.includes(set)))) return null;
          // Closed on another machine, which ends its questions: this machine's job closes once it reads the close.
          if (o.machine && (i.host.state === "done" || i.host.state === "abandoned")) return null;
          // Closed and reopened since the park, read by a fetch here (#299): the close ended its questions, and the next tick that starts
          // with the close read settles the job, as for an answer given elsewhere.
          const parkedAt = Date.parse(parkedOf(i.job)?.at ?? "");
          const closes = (w: ItemObs["item"] | undefined): number => (w?.log ?? []).filter((line) => line.kind === "edited" && (line.fields.state === "done" || line.fields.state === "abandoned") && Date.parse(line.at) >= parkedAt).length;
          if (o.machine && closes(i.item) > 0 && (!isTick(o) || closes(i.item) > closes(before))) return null;
          return `${i.id} is parked on ${i.w.n} question(s), none of them open on the host`;
        }
        return null;
      });
    },
  },
  {
    id: "A4",
    why: "The tick agrees: a step starts only when W said it waits for a slot (the other side of #198).",
    check(o, prev) {
      if (!isTick(o) || !prev) return null;
      return first(o.started, (s) => {
        const before = prevOf(prev, s.item);
        if (!before) return null;
        const w = before.w;
        if (w.kind === "not-started" || (w.kind === "start" && w.cause === "slot")) return null;
        // A held implementor's wrap-up starts no step (#5): it goes on in its own session, also while its question waits to be posted.
        if (w.kind === "posting" && s.role === "implement" && s.request.message === WRAP_UP && keepsOf(before.job)?.is === "holding" && s.request.resume === before.job?.agentSession && o.started.find((each) => each.item === s.item) === s) return null;
        if (actedOn(o, s.item) || (w.kind === "start" && ((w.cause === "switch" && prev.switches[s.role] !== "started" && switchedOn(o, prev, s.role)) || (w.cause === "level" && levelIn(o, prev) > prev.level)))) return null;
        // A session that ended is settled by the tick first, and what follows may start in the same tick.
        if (w.kind === "session" && w.settling) return null;
        // A person's pick ended the running session (#156): once it is gone the picked step may start in the same tick.
        if (w.kind === "session" && before.job?.pick?.ending) return null;
        // A blocker whose session the tick settled first may have closed in the same tick.
        if (w.kind === "blocker" && w.on.every((k) => { const b = o.items.find((each) => each.key === k); return !b || isClosed(b); })) return null;
        // A triage whose Item's text changed under it is stopped and started again (#211).
        if (w.kind === "session" && w.role === "triage" && s.role === "triage") return null;
        if (w.kind === "start" && w.cause === "timer") return null;
        // A change that left the merge queue for a person's hold stays parked as queued until what the queue decided is applied; the tick
        // that applies it sends it back to review, which may start in the same tick (#486).
        if (w.kind === "queue" && s.role === "review" && before.job !== undefined && before.job.queued === undefined) return null;
        // Multiplayer: closed as this store read it, and reopened on another machine; a write of this tick (a claim let go) read the
        // reopen from the remote, and the Item, open again, is triaged in the same tick (#290). On GitHub the triage's claim shows it as doing.
        if (w.kind === "nothing" && o.machine && s.role === "triage" && before.item.state !== "todo" && ["todo", "doing"].includes(o.items.find((each) => each.key === s.item)?.item.state ?? "")) return null;
        // The pace line rises with the clock: another machine's clock step since this one's last step may have let it start (#223).
        if (w.kind === "start" && w.cause === "pace") return null;
        // Another machine's claim as this store last read it: the start's claim reads the host, and won when that claim was let go
        // meanwhile (#243). The Item is this machine's now.
        if (w.kind === "start" && w.cause === "claim" && o.items.find((each) => each.key === s.item)?.item.holder?.actor.id === (o.machine ? `scopesoup@${o.machine}` : OWN)) return null;
        // The tick settles finished sessions first, which can end a same-files wait within the same tick, or settle an answer that
        // brings what waits for a person under the cap (#223).
        if (w.kind === "start" && (w.cause === "same-files" || w.cause === "cap")) return null;
        // Work on another machine was waited for by a job that the tick found out of date (that machine went on) and dropped: the Item
        // starts afresh at triage, which only reads (#344).
        if (w.kind === "start" && w.cause === "elsewhere" && s.role === "triage" && o.events.some((e) => e.subject === s.item && e.kind === "orchestrator.job_dropped")) return null;
        // A re-triage may run at any moment on an Item that waits at implement (#211).
        if (s.role === "triage" && w.kind === "start" && w.role === "implement" && switchedOn(o, prev, "triage")) return null;
        if (w.kind === "answered" || (w.kind === "person" && w.why !== "holds")) return null; // a pick or an answer may carry it on
        return `${s.role} started on ${before.id} while W was ${wText(w)}`;
      });
    },
  },
  {
    id: "A5",
    why: "What is said to have happened did happen: queued means the queue has it, handed over means the branch exists, Done means merged, closed by a person, or closed after its implementor committed nothing and a review approved that (#386).",
    check(o, prev) {
      return first(o.items, (i) => {
        // A change that left the queue for a person's hold, let go since: its job hands over no revision and goes back to review at the
        // first tick with no drain under way and no Stop (#306).
        const leftForHold = i.job?.at.kind === "parked" && i.job.queued === undefined && leavingQueue(o, prev);
        if (i.w.kind === "queue" && !o.queued.includes(i.key) && i.job?.at.kind !== "merged" && !leftForHold) return `${i.id} is parked as queued, but the queue does not have it`;
        if (i.w.kind === "person" && i.w.why === "merge" && i.job && !o.git.branches.has(i.job.branch)) return `${i.id} is handed over, but ${i.job.branch} does not exist`;
        if (i.item.state === "done" && !o.ledger.closesAsked.has(i.key) && !nothingLeftApproved(o, i.key)) {
          if (!o.git.mainMoves.some((m) => m.item === i.key)) return `${i.id} is Done, but its change is not on main, no person closed it, and no review approved that nothing was left`;
        }
        return null;
      });
    },
  },
  {
    id: "A6",
    why: "The status line says why nothing runs: idle with no session means no Item waits only for a slot, and it names the slots only when an Item waits for one (#542).",
    check(o, prev) {
      if (o.tick?.idle && !meanwhile(o)) {
        const waits = (...causes: string[]): boolean => o.items.some((i) => [i.w.kind === "start" ? i.w : undefined, i.next].some((step) => step && causes.includes(step.cause)));
        // Another machine's claim, as this store read it, is asked for again when a slot is free.
        if (/session slots? (is|are) in use/.test(o.tick.idle) && !waits("slot", "claim")) return `the tick says "${o.tick.idle.slice(0, 160)}", yet no Item waits for a slot`;
        if (/the free slot is kept/.test(o.tick.idle) && !waits("timer")) return `the tick says "${o.tick.idle.slice(0, 160)}", yet no step of work under way starts in a moment`;
      }
      if (!o.tick || o.tick.started.length > 0 || o.liveCount > 0 || !o.tick.idle || o.remote.down) return null;
      // An implementor holding its Item for a quick answer keeps its slot (#5).
      if (heldSlots(o) >= o.slots) return null;
      // An Item whose claim did not take is said by name in the idle line: the status line says why (#243).
      // An owed hand-over needs no session and so no slot (the product's W says start(hand-over, next)): one this tick's own settle left
      // owed (an answer read from another board's line, say; it owed none before the tick) is made by the next tick (#282).
      const leftOwed = (i: ItemObs): boolean => i.job?.at.kind === "hand-over" && prevOf(prev, i.key)?.job?.at.kind !== "hand-over";
      // The level was raised inside the tick: the line names the level the tick had read, and the Item among those at a step above it.
      const raised = (i: ItemObs): boolean => !!prev && meanwhile(o) && i.w.kind === "start" && prev.level < STEP_LEVEL[i.w.role] && STEP_LEVEL[i.w.role] <= o.level
        && new RegExp(`above level ${prev.level} \\([^)]*\\) \\((?:[^)]*, )?${i.id} at ${i.w.role}\\b`).test(o.tick!.idle!);
      const slot = o.items.find((i) => i.w.kind === "start" && i.w.cause === "slot" && !leftOwed(i) && !raised(i) && !actedOn(o, i.key) && !o.tick!.idle!.includes(`${i.id} is not started here`));
      return slot ? `the tick says "${o.tick.idle.slice(0, 80)}", yet ${slot.id} waits only for a slot` : null;
    },
  },
  {
    id: "A7",
    why: "Answered is over: once nothing a wait asked is open any more, the card and the page ask nothing of a person (but to mend a push that fails), and the first tick that starts so goes on from the answers, unless work only here waits to be pushed or the board that took a decision still carries it out (#447, #450).",
    check(o, prev) {
      return first(o.items, (i) => {
        if (i.w.kind !== "answered") return null;
        const card = i.card;
        // Another open question on it (another machine's park), or a rewrite another Item's triage proposed, is a person's turn of its own.
        if (card && (card.actor === "anyone" || card.actor === "person") && card.waits !== "a push that fails" && !i.item.needsDecision && !proposalTurn(card.reason)) return `everything ${i.id} asked is answered, but it is a person's turn ("${card.reason}")`;
        if (i.served?.parked?.ask && i.served.parked.ask.is !== "answered-elsewhere") return `everything ${i.id} asked is answered, but its page still asks (${i.served.parked.ask.is})`;
        const [move, refused] = Object.entries(i.served?.moves ?? {}).find(([, each]) => /waits for an answer/.test(each?.why ?? "")) ?? [];
        if (move) return `everything ${i.id} asked is answered, but its page refuses ${move}: ${refused!.why}`;
        const before = prevOf(prev, i.key);
        if (!isTick(o) || before?.w.kind !== "answered" || parkedOf(before.job)?.at !== parkedOf(i.job)?.at || before.job?.parks !== i.job?.parks) return null;
        if (i.job?.unpushed || before.job?.unpushed) return null;
        if ((i.item.restructurings ?? []).some((each) => Date.parse(each.until) > Date.parse(o.at))) return null;
        return `everything ${i.id} asked was answered before the tick, and the tick did not go on from it`;
      });
    },
  },
  // --- B. What a person put in ---
  {
    id: "B1",
    why: "No answer lost or doubled: an accepted answer is in the store's answers, as many times as the person gave it, and in the prompt of every later session on the Item.",
    check(o, prev, memo) {
      const known = new Set(o.answers.map((a) => `${a.subject.host}:${a.subject.kind}:${a.subject.id}|${a.answer}`));
      // After the store is lost, the answers given before reach the sessions through the Item's log (G3); the prompts are checked below.
      if (o.action.kind === "lose-store") memo.lostAt = o.step;
      const lost = o.ledger.answers.find((a) => a.step > ((memo.lostAt as number | undefined) ?? -1) && !known.has(`${a.item}|${a.text}`));
      if (lost) return `the answer "${lost.text}" on ${lost.item.split(":").pop()} (step ${lost.step}) is not in the store's answers`;
      const given = new Map<string, number>();
      // With several machines an answer given on another board is an answer here too (#242).
      for (const a of [...o.ledger.answers, ...(o.answersElsewhere ?? [])]) given.set(`${a.item}|${a.text}`, (given.get(`${a.item}|${a.text}`) ?? 0) + 1);
      const had = new Map<string, number>();
      for (const a of o.answers) {
        const k = `${a.subject.host}:${a.subject.kind}:${a.subject.id}|${a.answer}`;
        had.set(k, (had.get(k) ?? 0) + 1);
        if (given.has(k) && had.get(k)! > given.get(k)!) return `the answer "${a.answer}" on ${a.subject.id} is in the store's answers ${had.get(k)} times, but was given ${given.get(k)}`;
      }
      return first(o.started, (s) => {
        // Line breaks aside: a prompt's history shows an answer of several lines (a reply on GitHub) on one.
        const flat = (text: string): string => text.replace(/\\[nrt]|\s/g, " ").replace(/ +/g, " ");
        const prompt = flat(told(s.request));
        // A held implementor is resumed to wrap up when nobody answered in time, as far as this store knew before the tick: on GitHub the
        // board can say that an answer failed which landed, and the tick reads it as it claims. The next session is told.
        const wraps = s.request.resume !== undefined && s.request.message === WRAP_UP;
        const known = (a: { text: string }): boolean => (prevOf(prev, s.item)?.item.answers ?? []).some((each) => each.answer === a.text) || (prev?.answers ?? []).some((each) => refKey(each.subject) === s.item && each.answer === a.text);
        const missing = o.ledger.answers.find((a) => a.item === s.item && a.step < o.step && !prompt.includes(flat(a.text)) && !(wraps && !known(a)));
        return missing ? `the ${s.role} session on ${s.item.split(":").pop()} is not told the answer "${missing.text}" (step ${missing.step})` : null;
      });
    },
  },
  {
    id: "B2",
    why: "No text lost: the Item's description on the host is the last a person wrote or accepted.",
    check(o) {
      return first(o.items, (i) => {
        const want = o.ledger.texts.get(i.key);
        if (!want || !i.host) return null;
        return squash(i.host.body ?? "") === squash(want.body) ? null : `${i.id}'s description on the host is "${squash(i.host.body ?? "").slice(0, 60)}", not the last a person wrote or accepted ("${squash(want.body).slice(0, 60)}")`;
      });
    },
  },
  {
    id: "B3",
    why: "Nothing acts on a stale basis: a request made from a page that no longer holds is refused (#195, #209, #183).",
    check(o) {
      // An answer the server says it had already (a retry, #238) changes nothing, so it is not acted on.
      const stale = o.requests.find((r) => r.body.parkedAt === "2026-01-01T00:00:00.000Z" && r.status >= 200 && r.status < 300 && (r.response as { already?: boolean } | null)?.already !== true);
      return stale ? `${stale.path} on ${stale.item} was carried out with a parked state the Item never had` : null;
    },
  },
  {
    id: "B4",
    why: "Nothing stale is shown: no open question names a closed Item, and no closed Item has an open question (#199, #209, #198, #196). With several machines each judges its own questions, and a close from another machine is excused only in the observation of the tick that first read it, which asked before that read (#284). A triage's link proposal is off every board at once, and off the host by the next tick (#419) that finds no person holding the Item.",
    check(o, _prev, memo) {
      // Per closed Item, how many ticks this machine had run when it first read it closed; a reopen forgets it.
      const ticks = ((memo.ticks as number | undefined) ?? 0) + (isTick(o) ? 1 : 0);
      memo.ticks = ticks;
      const readAt = (memo.readAt ??= {}) as Record<string, number>;
      // Per closed Item first read at a fetch (multiplayer, where a fetch is observed as a sync): closed there by a pick another machine's
      // board asked for (#156), carried out at the fetch, or closed on another machine; no tick has withdrawn the questions yet.
      const atFetch = (memo.atFetch ??= {}) as Record<string, boolean>;
      for (const i of o.items) {
        if (!isClosed(i)) {
          delete readAt[i.id];
          delete atFetch[i.id];
        } else if (readAt[i.id] === undefined) {
          readAt[i.id] = ticks;
          if (o.machine && o.action.kind === "sync") atFetch[i.id] = true;
        }
      }
      // Multiplayer only: read closed in this very tick, which composed its questions from the store before that read, or at a fetch since
      // this machine's last tick. The excuse lasts until the next tick; the observations after it judge the question as any other.
      const justRead = (id: string): boolean => !!o.machine && readAt[id] === ticks && (isTick(o) || !!atFetch[id]);
      // Scope Soup writes nothing on an Item a person holds, so what is out of date there may stay until the first tick after they let
      // go. By Item: the number of the last tick at which a person still held it.
      const lastHeldTick = (memo.lastHeldTick ??= {}) as Record<string, number>;
      for (const i of o.items) if (i.item.holder && !i.item.holder.actor.bot) lastHeldTick[i.id] = ticks;
      const shut = o.items.filter(isClosed).map((i) => i.id);
      const closed = shut.filter((id) => !justRead(id));
      const shown = first(o.items, (i) => {
        const about = (i.asks ?? []).flatMap(linksAsked).find((id) => shut.includes(id));
        return about ? `the board asks on ${i.id} about a link to ${about}, which is closed` : null;
      });
      if (shown) return shown;
      return first(o.items, (i) => {
        if (!i.host) return null;
        // A question another Item's agent asked names that Item as the asker, not as its subject.
        // Another machine's question is that machine's to withdraw, and its own check of this rule judges it (multiplayer).
        const elsewhere = (q: { by: { agent?: boolean; machine?: string } }): boolean => !!o.machine && !!q.by.agent && !!q.by.machine && q.by.machine !== o.machine;
        for (const q of (i.host.openQuestions ?? []).filter((each) => !/^Asked by /.test(each.question) && !elsewhere(each))) {
          // An Item's title quoted in the question ("Follow-up of A-2") names no Item: only the ids outside quotes count.
          // Nor does what Scope Soup adds at the end for the Item whose agent asked it.
          // The host has a link proposal until the first tick after the close was read, and after a person let the Item go; no board
          // shows it (above). What else the question says of the closed Item is judged.
          const waits = (id: string): boolean => readAt[id] === ticks || lastHeldTick[i.id] === ticks;
          const words = q.question.replace(/Triage proposes a link: \S+ [a-z ]+ (\S+) (?=")/g, (all, id: string) => (waits(id) ? "" : all)).replace(/ \(asked by [a-z]+ of \S+\)$/, "").replace(/"[^"]*"/g, '""');
          const named = closed.find((id) => new RegExp(`\\b${id}\\b`).test(words));
          if (named && i.id !== named) return `${i.id} still asks "${q.question.slice(0, 60)}", about ${named}, which is closed`;
        }
        return null;
      });
    },
  },
  {
    id: "B5",
    why: "A person's action is never overwritten by the program: a close or an edit accepted inside a tick's await still holds after it, and the tick takes no result and asks nothing from an Item's old job after a move to To do or Backlog on it (#451); and a decision on a triage's rewrite, refused because that rewrite waits no more, had written nothing (#525).",
    check(o) {
      const code = (r: Request): string | undefined => (r.response as { error?: { code?: string } } | null)?.error?.code;
      const halfTaken = o.requests.find((r) => r.path === "/api/rewrite" && r.item && ["NO_REWRITE", "PARKED_CHANGED", "ANSWERS_MISSING"].includes(code(r) ?? "") && r.wrote);
      if (halfTaken) return `the person's ${String(halfTaken.body.action)} of ${halfTaken.item}'s rewrite was written to the host and then refused (${code(halfTaken)})`;
      if (o.action.kind !== "inside-tick") return null;
      const dropped = new Set<string>();
      for (const e of o.events) {
        if (!e.subject) continue;
        if (e.kind === "person.moved" && ["todo", "backlog"].includes(String((e.data as Record<string, unknown>).to))) dropped.add(e.subject);
        // The old job is gone: what comes after it (another Item's question, say) is a new one's.
        else if (e.kind === "orchestrator.job_dropped") dropped.delete(e.subject);
        else if (dropped.has(e.subject) && ["orchestrator.step", "orchestrator.needs_decision", "orchestrator.not_ready", "orchestrator.escalated"].includes(e.kind)) {
          return `${e.subject.split(":").pop()} was moved to To do or Backlog inside the tick, which then still went on from its old job (${e.kind}: ${String((e.data as Record<string, unknown>).reason)})`;
        }
      }
      return first(o.requests, (r) => {
        if (r.status !== 200 || !r.item) return null;
        const i = o.items.find((each) => each.id === r.item);
        if (!i) return null;
        if (r.path === "/api/item/edit" && (r.body.state === "done" || r.body.state === "abandoned") && !isClosed(i)) return `${i.id} was closed inside the tick, but is ${i.item.state} after it`;
        return null;
      });
    },
  },
  {
    id: "B6",
    why: "A person's hold stands: no session starts on an Item a person holds.",
    check(o, prev) {
      return first(o.started, (s) => {
        const before = prevOf(prev, s.item);
        return before && personHolds(before.item, OWN) ? `a ${s.role} session started on ${before.id}, which ${before.item.holder?.actor.name} holds` : null;
      });
    },
  },
  {
    id: "B7",
    why: "No repeat without new input: no session of a role twice on the same input after a settled result; under Fair at most 3 asks per Item (#171, #196, #197).",
    check(o, prev, memo) {
      // The session that last started on each input, and the step it started at: session ids start again with a new store.
      const seen = (memo.inputs ??= {}) as Record<string, { session: string; step: number }>;
      // The step each Item's job was last dropped at (a person's move, or out of date here: a person's restart that came after its owed
      // session line drops the line and the job, #337), read from the events: the tick that drops it may rebuild it from the log
      // at once, so the step before never shows it gone (#282). Each drop excuses one repeat only.
      const drops = (memo.drops ??= {}) as Record<string, number>;
      for (const e of o.events) if (e.kind === "orchestrator.job_dropped" && e.subject) drops[e.subject] = o.step;
      for (const s of o.started) {
        // A review role's focus is input of its own (#463): parallel roles see the same Item, diff and no history.
        const input = JSON.stringify([s.request.vars.itemTitle, s.request.vars.itemBody, s.request.message ?? "", s.request.vars.recheck ?? "", s.request.vars.history ?? "", s.request.resume ?? "", o.git.branches.get(s.request.branch) ?? "", o.git.main, s.request.reviewer?.name ?? ""]);
        const key = `${s.item}|${s.role}|${input}`;
        const before = seen[key];
        // A retry after a failure (or a cut-off session resumed) is not a repeat, and neither is a start after the session with this
        // input ended with no result of its own: a restart left it with no process (it is started again, not counted, #238).
        const last = o.ledger.ended.filter((e) => e.item === s.item && e.role === s.role).at(-1);
        const beforeSettled = before !== undefined && o.ledger.ended.some((e) => e.session === before.session && e.item === s.item && e.step >= before.step && e.settled);
        // An Item with no job on this machine, or one a person's move drops, starts anew (as does one whose claim went to another machine), and a job with a failure counted is retried: an implementor's "done" with no commit is settled in the ledger but a failure to the tick.
        const droppedSince = before !== undefined && (drops[s.item] ?? -1) > before.step;
        const dropped = (prev !== undefined && prev.items.some((i) => i.key === s.item && (i.job === undefined || pickedFor(i.job, "todo") !== undefined || i.job.failures > 0))) || droppedSince;
        if (droppedSince) delete drops[s.item];
        // A person who picks the step again (Review on a change reviewed before, #156) gives it new input: their ask (#268).
        const asked = prev?.items.find((i) => i.key === s.item)?.job;
        const picked = stepPicked(asked, s.role);
        if (before && beforeSettled && last?.settled && !dropped && !picked) return `a ${s.role} session started again on ${s.item.split(":").pop()} with the same input as session ${before.session}, after it succeeded`;
        seen[key] = { session: s.session, step: o.step };
      }
      for (const [key, n] of o.ledger.asksInFair) if (n > 3) return `under Fair, ${key.split(":").pop()} was asked ${n} times`;
      // A person can accept a new description on another machine while the triage here ends with the same text. This machine reads the
      // accepted one only as it asks, so its card asks for a text that is there already, until its next tick (#664). `bodies`: the
      // descriptions at the step before. `askedTooLate`: by Item, the round that was asked so.
      const bodies = (memo.bodies ?? {}) as Record<string, string>;
      const askedTooLate = (memo.askedTooLate ??= {}) as Record<string, number>;
      memo.bodies = Object.fromEntries(o.items.map((i) => [i.key, squash(i.item.body ?? "")]));
      return first(o.items, (i) => {
        const asked = askOf(i.job);
        const rewrite = i.w.kind === "person" && i.w.why === "rewrite" && asked?.is === "rewrite" ? asked.rewrite : undefined;
        // Questions (or label changes) come with the description unchanged, as its own text: that is no rewrite to accept. A rewrite
        // that differs from the description only in whitespace is dropped in every case, and a rewrite alone that equals it is none.
        if (rewrite && squash(rewrite.text) === squash(i.item.body ?? "")) {
          // Allowed until the next tick here, which corrects the card (`rewrite_caught_up`): still so after that tick, it is a fault.
          if (o.action?.kind === "tick") {
            const askedNow = o.events.some((e) => e.kind === "orchestrator.needs_decision" && e.subject === i.key);
            if (o.machine && askedNow && bodies[i.key] === squash(rewrite.original)) askedTooLate[i.key] = rewrite.round;
            else delete askedTooLate[i.key];
          }
          if (askedTooLate[i.key] === rewrite.round) return null;
          const alone = rewrite.questions.length === 0 && !rewrite.labels;
          if (alone || rewrite.text !== rewrite.original) return `${i.id} shows a rewrite that equals its description${alone ? "" : " apart from whitespace"}`;
        }
        return null;
      });
    },
  },
  {
    id: "B9",
    why: "No re-triage without new input: a triage Scope Soup takes again on its own (its triage_again event, before an Item starts or within the share) starts only after something it read changed since the triage before settled: the Item's text, a blocker or a linked Item closed, commits on main on the paths it named. Age alone is no input; a person's answer or Triage pick is theirs (#217, #211).",
    check(o, prev, memo) {
      // What each triage read when it started; it becomes the Item's triage once its session settles (a failed or orphaned one does not).
      type Read = { text: string; blockers: string[]; open: string[]; main: string; paths: string[]; at: string };
      const pending = (memo.pending ??= {}) as Record<string, { item: string; read: Read }>;
      const triaged = (memo.triaged ??= {}) as Record<string, Read>;
      const closedNow = new Set(o.items.filter(isClosed).map((i) => i.key));
      const refOf = (b: { host: string; kind: string; id: string }): string => `${b.host}:${b.kind}:${b.id}`;
      const linkedOf = (i: ItemObs): string[] => (i.job?.triage?.links ?? []).map((l) => `${i.item.ref.host}:work:${l.item.replace(/^#/, "")}`);
      for (const [session, each] of Object.entries(pending)) {
        const end = o.ledger.ended.find((e) => e.session === session);
        // Read at the tick that takes its result.
        if (!end || !isTick(o)) continue;
        // Settled: the Items its answer linked to, open now, count too (the answer is read once it is taken).
        const i = o.items.find((x) => x.key === each.item);
        if (end.settled) triaged[each.item] = { ...each.read, open: [...new Set([...each.read.open, ...(i ? linkedOf(i) : []).filter((k) => !closedNow.has(k))])] };
        delete pending[session];
      }
      const readOf = (i: ItemObs): Read => ({
        text: JSON.stringify([i.item.title, i.item.body ?? "", i.item.verification ?? ""]), blockers: i.item.blockedBy.map(refOf).sort(),
        open: [...i.item.blockedBy.map(refOf), ...linkedOf(i)].filter((k) => !closedNow.has(k)), main: o.git.main, paths: i.paths, at: o.at,
      });
      // Scope Soup's own choice to triage again is said by its event, written before the session starts (in the same tick, or earlier
      // when the start then waited).
      const chosen = (memo.chosen ??= {}) as Record<string, true>;
      for (const e of o.events) if (e.kind === "orchestrator.triage_again" && e.subject) chosen[e.subject] = true;
      for (const s of o.started) {
        if (s.role !== "triage") continue;
        const i = o.items.find((each) => each.key === s.item);
        if (!i) continue;
        const again = chosen[s.item] === true && (s.request.vars.recheck ?? "").trim() !== "";
        delete chosen[s.item];
        const before = triaged[s.item];
        if (again && before) {
          const now = readOf(i);
          // The paths it named: its answer's, which the job holds until the triage taken again answers.
          const paths = [...new Set([...before.paths, ...(prevOf(prev, s.item)?.paths ?? []), ...now.paths])];
          // A person's edit since, as the Item's history says (on several machines a triage's start may already show an edit its
          // session did not read).
          const edited = (i.item.history ?? []).some((h) => h.kind === "edited" && !h.by.bot && Date.parse(h.at) > Date.parse(before.at) - 5 * 60_000);
          const changed = edited || now.text !== before.text || JSON.stringify(now.blockers) !== JSON.stringify(before.blockers)
            || before.open.some((k) => closedNow.has(k)) || (paths.length > 0 && o.git.touching(before.main, o.git.main, paths) > 0);
          if (!changed) return `${i.id}'s triage was taken again with nothing it read changed since its triage of ${before.at}`;
        }
        pending[s.session] = { item: s.item, read: readOf(i) };
      }
      return null;
    },
  },
  {
    id: "B10",
    why: "Re-triage stays within its share: the triages Scope Soup takes again on its own number at most the share of the sessions started, plus one (the share is of expected use, which the fake usage makes about the same per session) (#217).",
    check(o, _prev, memo) {
      const count = (memo.count ??= { sessions: 0, retriages: 0 }) as { sessions: number; retriages: number };
      count.sessions += o.started.length;
      count.retriages += o.events.filter((e) => e.kind === "orchestrator.triage_again" && (e.data as Record<string, unknown> | undefined)?.background === true).length;
      const allowed = o.retriageShare * count.sessions + 1;
      return count.retriages > allowed ? `${count.retriages} triages were taken again on Scope Soup's own choice in ${count.sessions} sessions; the share (${Math.round(o.retriageShare * 100)} %) allows ${Math.floor(allowed)}` : null;
    },
  },
  {
    id: "B8",
    why: "An answer or a pick resumes where it was given, with the work kept: an implementor's question answered goes back to the implementor, not to triage; a person's Merge queue hands the change over, with no review or triage first.",
    check(o, prev, memo) {
      const expect = (memo.expect ??= {}) as Record<string, string>;
      // A person's move, start over or edit sends the Item elsewhere, rightly: what an earlier answer or pick expected is over.
      for (const r of o.requests) if (r.status === 200 && r.item && /move|start-over|edit|pick/.test(r.path)) delete expect[`${o.host}:work:${r.item}`];
      const asked = new Set<string>();
      for (const r of o.requests) {
        if (r.status !== 200 || !r.item) continue;
        const before = prev?.items.find((i) => i.id === r.item);
        if (r.path.startsWith("/api/answer") && before?.job && parkedOf(before.job)?.byStep && stepAt(before.job) === "implement") expect[before.key] = "implement";
        // Merge queue (#156): the reviewed change goes to the queue; the next session, if any before that, is not a review.
        if (r.path === "/api/item/move" && r.body.to === "merge-queue" && before) expect[before.key] = "hand-over";
        if (before) asked.add(before.key);
      }
      // The hand-over happened (queued, merged, or it failed and waits for a person): the pick is carried out.
      for (const i of o.items) if (expect[i.key] === "hand-over" && i.job && ["queued", "merged", "parked"].includes(i.job.at.kind)) delete expect[i.key];
      // So does a pick asked on another machine's board and carried out here (#156), read at a fetch. Not the event of this
      // step's own pick, which is what is expected (#268: that event cleared it at once, so B8 checked no pick).
      for (const e of o.events) if (e.kind === "person.moved" && e.subject && !asked.has(e.subject)) delete expect[e.subject];
      // So do questions other Items' agents asked about it, written before the implementor resumed: once answered, it is triaged again
      // with the answers, and the implementor's work waits for that (#264).
      for (const e of o.events) if (e.kind === "orchestrator.about_other_written" && e.subject) delete expect[e.subject];
      for (const s of o.started) {
        const want = expect[s.item];
        if (!want) continue;
        delete expect[s.item];
        // A Merge queue pick hands over only the revision the reviewer approved (#156): with the branch moved past it (a session
        // the pick ended had committed), the change is reviewed first.
        const job = prevOf(prev, s.item)?.job;
        const head = job ? (prev?.git.branches.get(job.branch) ?? o.git.branches.get(job.branch)) : undefined;
        const moved = s.role === "review" && !!job && head !== undefined && head !== job.reviewedHead;
        if (want === "hand-over" && !moved) return `${s.item.split(":").pop()} was picked for the merge queue, but a ${s.role} session started before its hand-over`;
        if (want === "hand-over") continue;
        if (s.role !== want) return `${s.item.split(":").pop()} was answered at its implement step, but the next session is ${s.role}`;
      }
      for (const i of o.items) if (isClosed(i) || (i.job === undefined && i.w.kind !== "session")) delete expect[i.key];
      return null;
    },
  },
  {
    id: "B11",
    why: "A step starts on the text a person accepted: after Scope Soup wrote a description at a person's Accept or Edit of a rewrite on an Item with a job, while the store still reads the text before it and for at most 30 minutes from the write, the job keeps waiting for it and no session on the Item starts without it, whatever the job was doing then: running a session, parked, or owing a hand-over (#211 step 3, #268).",
    check(o, prev, memo) {
      const owed = (memo.owed ??= {}) as Record<string, { was: string; text: string; at: string; step: number }>;
      if (o.action.kind === "lose-store") for (const k of Object.keys(owed)) delete owed[k];
      for (const r of o.requests) {
        if (r.status !== 200 || !r.item) continue;
        const k = `${o.host}:work:${r.item}`;
        // A person's own edit since then is the text that counts (B2), read back by the edit's own sync.
        if (r.path === "/api/item/edit") delete owed[k];
        if (!/^\/api\/(proposed-)?rewrite$/.test(r.path) || (r.response as { written?: boolean } | null)?.written !== true) continue;
        const before = prev?.items.find((i) => i.key === k);
        const text = o.ledger.texts.get(k);
        if (before?.job && text) owed[k] = { was: squash(before.item.body ?? ""), text: squash(text.body), at: o.at, step: o.step };
      }
      // Read back (the store has another text now), past the wait, or closed: nothing is owed any more.
      for (const i of o.items) {
        const w = owed[i.key];
        if (w && (squash(i.item.body ?? "") !== w.was || Date.parse(o.at) - Date.parse(w.at) >= 30 * 60_000 || isClosed(i) || !i.job)) delete owed[i.key];
      }
      const lost = o.items.find((i) => owed[i.key] && !writingOf(i.job));
      if (lost) return `${lost.id}'s job no longer waits for the text written at a person's accept at step ${owed[lost.key]!.step}, which the store has not read back yet`;
      return first(o.started, (s) => {
        const w = owed[s.item];
        if (!w || squash(String(s.request.vars.itemBody ?? "")).includes(w.text)) return null;
        return `a ${s.role} session on ${s.item.split(":").pop()} started on the text before the one written at a person's accept at step ${w.step}, which the store has not read back yet`;
      });
    },
  },
  {
    id: "B12",
    why: "A session whose result was taken has its line in the Item's log, once: the tick that went on from the result wrote it or owes it, unless a person's restart or the host's refusal dropped it, with an event (#451).",
    check(o, prev, memo) {
      // Session ids start again with a new store: only the lines since count. Known by their time, as a line's place in the log moves.
      const old = (memo.old ??= new Set()) as Set<string>;
      const name = (i: ItemObs, line: NonNullable<ItemObs["item"]["log"]>[number]): string => `${i.key} ${line.at} ${String(line.fields.sessionId)}`;
      if (o.action.kind === "lose-store") for (const i of prev?.items ?? []) for (const line of [...(i.item.log ?? []), ...(i.host?.log ?? [])]) if (line.kind === "session") old.add(name(i, line));
      const ids = (i: ItemObs, log: ItemObs["item"]["log"]): unknown[] => (log ?? [])
        .filter((line) => line.kind === "session" && !old.has(name(i, line)) && line.by.agent && (!o.machine || line.by.machine === o.machine) && line.fields.sessionId !== undefined).map((line) => line.fields.sessionId);
      const twice = first(o.items, (i) => {
        const written = ids(i, i.host?.log);
        const again = written.find((id, index) => written.indexOf(id) !== index);
        return again === undefined ? null : `${i.id}'s log has the line of session ${String(again)} twice`;
      });
      if (twice || !isTick(o)) return twice;
      return first(o.items, (i) => {
        const id = sessionIdOf(prevOf(prev, i.key)?.job);
        if (id === undefined || sessionIdOf(i.job) === id || isClosed(i)) return null;
        const events = o.events.filter((e) => e.subject === i.key);
        const took = events.find((e) => ["step", "needs_decision", "not_ready", "escalated", "retry_scheduled", "limit", "interrupted", "back_to_implement"].includes(e.kind.replace("orchestrator.", "")));
        // Not taken: a pick or a close ended it, the claim on the Item was lost, or the line went with its event.
        if (!took || events.some((e) => ["result_dropped", "stopped", "claim_lost", "line_dropped", "host_write_failed"].includes(e.kind.replace("orchestrator.", "")))) return null;
        return ids(i, i.item.log).includes(id) || ids(i, i.host?.log).includes(id) ? null : `the result of session ${id} on ${i.id} was taken (${took.kind}: ${String((took.data as Record<string, unknown>).reason)}), but its line is not in the Item's log`;
      });
    },
  },
  // --- C. Closed Items ---
  {
    id: "C1",
    why: "An Item is closed only by a person's close of that Item (sent on its own page, #211), by its merge (#209, #183), or as done when its implementor committed nothing and a review approved that (#386).",
    check(o, prev, memo) {
      const answeredOn = (memo.answeredOn ??= {}) as Record<string, boolean>;
      for (const r of o.requests) if (r.status === 200 && r.item && /answer|rewrite|proposal/.test(r.path)) answeredOn[r.item] = true;
      return first(o.items, (i) => {
        const before = prevOf(prev, i.key);
        if (!before || isClosed(before) || !isClosed(i)) return null;
        if (o.ledger.closesAsked.has(i.key)) return null;
        if (o.git.mainMoves.some((m) => m.item === i.key)) return null;
        if (answeredOn[i.id]) return null;
        if (i.item.state === "done" && nothingLeftApproved(o, i.key)) {
          // "Nothing left" means nothing at the close: no commit over main on its branch, and no edits in its worktree.
          const branch = `scopesoup/${i.id}`;
          const head = o.git.branches.get(branch);
          const tree = o.git.worktrees.find((each) => each.item === i.key);
          if (head && o.git.contains(head, o.git.main) !== true && o.git.commit(head)?.by === "agent") return `${i.id} was closed as done with nothing to change, but ${branch} has commits over main`;
          if (tree && (tree.branch !== branch || tree.dirty.length + tree.untracked.length > 0)) return `${i.id} was closed as done with nothing to change, but its worktree has work that is not committed on ${branch}`;
          return null;
        }
        return `${i.id} was closed (${i.item.state}) with no person's close of it and no merge`;
      });
    },
  },
  {
    id: "C2",
    why: "Merged is done, once: a merged change gets no new session and the Item is done within 2 ticks (#184), unless the implementor merged it against its instructions: then a person is asked to look at it, and closes it or answers (#169).",
    check(o, _prev, memo) {
      return first(o.items, (i) => {
        const head = i.job?.head;
        const merged = !!head && o.git.contains(head, o.git.main) === true && ["agent", "scopesoup"].includes(o.git.commit(head)?.by ?? "");
        const untold = parkedOf(i.job)?.as === "escalated" && /^The implementor merged .* although its instructions said to commit and stop/.test(parkedOf(i.job)!.reason);
        const n = ticksSince(memo, `C2|${i.key}`, merged && !untold && !isClosed(i), o);
        if (n > 2) return `${i.id}'s change is on main, but it is still ${i.item.state} after ${n} ticks`;
        if (i.job?.at.kind === "merged" && o.started.some((s) => s.item === i.key)) return `a session started on ${i.id}, whose change merged`;
        return null;
      });
    },
  },
  {
    id: "C3",
    why: "A closed Item leaves nothing behind within 2 ticks: no job, no open question but whether to delete its branch (#342), no live session (#211), no claim of Scope Soup's.",
    check(o, _prev, memo) {
      return first(o.items, (i) => {
        // An open question on an Item the host shows open again (reopened on another machine, not read here yet) is that Item's.
        const reopened = !!i.host && i.host.state !== "done" && i.host.state !== "abandoned";
        // The question whether to delete an abandoned Item's branch is asked because it is abandoned (#342).
        const asks = (i.host?.openQuestions ?? []).some((question) => branchAsked(question.question) === null || i.item.state !== "abandoned");
        const left = [i.job ? "a job" : "", asks && !reopened ? "an open question" : "", i.live.length > 0 ? "a live session" : "", i.item.holder?.actor.id === OWN ? "Scope Soup's claim" : ""].filter(Boolean);
        // A tick while the host does not answer cannot give the claim back: it does not count.
        const n = ticksSince(memo, `C3|${i.key}`, isClosed(i) && left.length > 0, o, isTick(o) && !o.remote.down);
        return n > 2 ? `${i.id} is ${i.item.state} but still has ${left.join(", ")} after ${n} ticks` : null;
      });
    },
  },
  // --- D. Limits ---
  {
    id: "D1",
    why: "Live sessions are counted and known: never more than maxParallelSessions as it was when the newest started, at most one per Item, and the job names it.",
    check(o) {
      const newest = o.started.at(-1);
      if (newest && o.liveCount > newest.limitAtStart) return `${o.liveCount} sessions live, over the limit of ${newest.limitAtStart}`;
      return first(o.items, (i) => {
        if (i.live.length > 1) return `${i.id} has ${i.live.length} live sessions`;
        if (i.live.length === 1 && sessionIdOf(i.job) && sessionIdOf(i.job) !== i.live[0]!.id) return `${i.id}'s job names session ${sessionIdOf(i.job)}, but ${i.live[0]!.id} runs`;
        // A session nothing tracks is never settled, and the tick starts work beside it (#211: a pick while its start was prepared).
        // A held implementor's wrap-up (#5) is named by its hold, and by the job's step once a person's pick replaces the hold.
        if (i.live.length === 1 && i.job && !sessionIdOf(i.job) && wrapUpOf(i.job) !== i.live[0]!.id) return `${i.live[0]!.id} runs on ${i.id}, but its job names no session`;
        return null;
      });
    },
  },
  {
    id: "D3",
    why: "Same files: an Item's first implement step does not start while a busy Item has overlapping paths (#187).",
    check(o, prev) {
      return first(o.started, (s) => {
        if (s.role !== "implement") return null;
        const before = prevOf(prev, s.item);
        if (!before?.job || implementBegun(before.job) || pickedFor(before.job, "implement")) return null;
        const paths = before.used;
        // Busy before the tick and still busy after it: a session that ended in this tick and merged its change is over, and the start
        // that follows in the same tick is rightly let go.
        const busyIn = (i: ItemObs, git: Observation["git"]): boolean => !isClosed(i) && !!i.job && isBusy(i.job, !!i.job.head && git.contains(i.job.head, git.main) === true);
        // One that waits on this Item through open blockers and children (#386) holds it back from nothing (#389): the two would wait on each other for good.
        const other = prev!.items.find((i) => i.key !== s.item && !waitsOnItem(prev!, i.key, s.item) && busyIn(i, prev!.git) && i.used.some((p) => paths.includes(p)) && o.items.some((now) => now.key === i.key && busyIn(now, o.git)));
        return other ? `${before.id}'s implement started while ${other.id} is busy on the same paths` : null;
      });
    },
  },
  {
    id: "D4",
    why: "No session of a role starts while its switch is not started or above the level, unless a person picked that step (#156, #159).",
    check(o, prev) {
      if (!prev) return null;
      const level: Record<string, number> = { triage: 1, implement: 2, review: 3 };
      return first(o.started, (s) => {
        const job = prevOf(prev, s.item)?.job;
        const picked = stepPicked(job, s.role) || (actedOn(o, s.item) && o.requests.some((r) => r.status === 200 && r.path === "/api/item/move" && r.body.to === (s.role === "review" ? "in-review" : s.role)));
        if (!switchedOn(o, prev, s.role) && (!picked || prev.level >= level[s.role]!)) return `a ${s.role} session started on ${s.item.split(":").pop()} while that switch was ${prev.switches[s.role]}`;
        if (!picked && level[s.role]! > levelIn(o, prev)) return `a ${s.role} session started on ${s.item.split(":").pop()} at level ${prev.level}`;
        return null;
      });
    },
  },
  {
    id: "D5",
    why: "Usage is paced (#223): no session starts once a window is at its budget; with sessions running none starts while a window is over its pace line even at the end of the longest session; with none running none starts while a window is over its line now and not fresh.",
    check(o, prev) {
      if (prev?.usageReserve && o.started.length > 0) return `a ${o.started[0]!.role} session started while usage was in the reserve`;
      if (!prev || !isTick(o) || o.started.length === 0) return null;
      // Read at the tick's own time (its reading is not changed by the tick; with several machines the clock may have moved since this
      // machine's step before), with what ran before it.
      if (prev.liveCount === 0 && o.kickBlocked) return `${o.started.length} session(s) started with nothing running while a usage window was over its pace line and not fresh`;
      if (prev.liveCount > 0 && o.overPace) return `${o.started.length} session(s) started while a usage window was over its pace line, with ${prev.liveCount} running before`;
      return null;
    },
  },
  {
    id: "D9",
    why: "Don't outrun the person (#223): no new triage starts while as many things wait for a person as the triage cap, no new work (a first implement step) while as many as the work cap; a person's pick is not held.",
    check(o, prev) {
      if (!prev || !isTick(o)) return null;
      // What waited before the tick and after it: the tick settles first (an answer lowers it, a park raises it), so only a count that
      // held on both sides is sure to be the one its dispatch saw.
      const waiting = Math.min(prev.waiting, o.waiting);
      return first(o.started, (s) => {
        const before = prevOf(prev, s.item);
        const job = before?.job && !pickedFor(before.job, "todo") ? before.job : undefined;
        // A triage another machine started, rebuilt from the log in this tick (its claim lapsed there), goes on: it is not a new one.
        const resumed = !before?.job && o.events.some((e) => e.kind === "orchestrator.recovered" && e.subject === s.item && (e.data as { step?: unknown }).step === "triage");
        if (s.role === "triage" && !job && !resumed && waiting >= prev.caps.triage) return `a new triage started on ${s.item.split(":").pop()} while ${waiting} things waited for a person (the cap on new triage is ${prev.caps.triage})`;
        // A job rebuilt from the log in this tick (#271: another machine's work, wrapped up and pushed) is read as the tick left it.
        const rebuilt = !before?.job ? o.items.find((each) => each.key === s.item)?.job : undefined;
        const fresh = s.role === "implement" && (rebuilt ? newWork({ ...rebuilt, at: { kind: "implement", run: { is: "waiting" } } }) : !job || (newWork(job) && !pickedFor(job, "implement")));
        if (fresh && waiting >= prev.caps.work) return `new work started on ${s.item.split(":").pop()} while ${waiting} things waited for a person (the cap on new work is ${prev.caps.work})`;
        return null;
      });
    },
  },
  {
    id: "D6",
    why: "Budgets are bounded: a failing step is parked as escalated after the configured attempts; no timer is further ahead than the cap or a limit reset.",
    check(o) {
      return first(o.items, (i) => {
        if (!i.job) return null;
        if (i.job.failures > 6) return `${i.id} failed ${i.job.failures} times without being put down for a person`;
        const notBefore = waitingOf(i.job)?.notBefore;
        if (notBefore && Date.parse(notBefore) - Date.parse(o.at) > 6 * 3600_000) return `${i.id} waits until ${notBefore}, further than any cap`;
        return null;
      });
    },
  },
  {
    id: "D7",
    why: "What is held matches the jobs: no worktree held for an Item with no job for more than 2 ticks; no session runs without one.",
    check(o, _prev, memo) {
      for (const tree of o.git.worktrees) {
        const i = o.items.find((each) => each.key === tree.item);
        const held = !!i && !i.job && i.live.length === 0;
        const n = ticksSince(memo, `D7|${tree.workspace}`, held, o);
        if (n > 2) return `${tree.workspace} is still held for ${i!.id}, which has no work under way`;
      }
      return first(o.items, (i) => (i.live.length > 0 && !o.git.worktrees.some((t) => t.item === i.key) ? `${i.id} has a live session and no workspace` : null));
    },
  },
  {
    id: "D8",
    why: "A session runs on the Item's newest work: a review reads a branch with commits over main, or, after its implementor said done and committed nothing, the empty branch, to check that nothing is left (#386).",
    check(o) {
      return first(o.started, (s) => {
        if (s.role !== "review") return null;
        const head = o.git.branches.get(s.request.branch);
        const empty = !head || o.git.contains(head, o.git.main) === true;
        const lastImplement = o.ledger.ended.filter((e) => e.item === s.item && e.role === "implement" && e.settled).at(-1);
        return empty && !lastImplement?.nothing ? `a review started on ${s.item.split(":").pop()} with an empty branch` : null;
      });
    },
  },
  // --- E. The core rules ---
  {
    id: "E1",
    why: "Nothing irreversible without a person: Items are only added by a person's request (or as an agent's drafts, which only a person's Approve makes work, #339), and only branches under scopesoup/ are deleted, besides an agent's leftovers whose commits are all on main or its Item's pushed branch (#236).",
    check(o, prev) {
      const drafted = prev ? o.items.filter((i) => i.item.proposedBy && !prev.items.some((each) => each.key === i.key)).length : 0;
      const made = o.requests.filter((r) => r.path === "/api/items" && r.status === 200).length + drafted + restructuredNow(o).filter((write) => !write.before).length;
      if (prev && o.remote.items > prev.remote.items + made) return `${o.remote.items - prev.remote.items - made} Item(s) appeared with no person's request`;
      if (prev && o.remote.items < prev.remote.items) return `an Item disappeared from the host`;
      const bad = o.git.deleted.find((d) => !d.ref.startsWith("refs/heads/scopesoup/") && !(d.madeBy?.scopesoup && d.madeBy.item && !d.unmerged));
      return bad ? `${bad.ref} was deleted` : null;
    },
  },
  {
    id: "E2",
    why: "Append-only: event numbers only grow, earlier events stay as they were, and no log line on the host is changed or removed.",
    check(o, prev) {
      if (o.remote.refusedRewrites > 0) return `a write tried to change or remove a log line on the host`;
      if (o.action.kind === "lose-store") return null;
      if (prev && o.lastSeq < prev.lastSeq) return `the last event number went down from ${prev.lastSeq} to ${o.lastSeq}`;
      if (prev?.firstEvent && o.firstEvent !== prev.firstEvent) return `the first event changed`;
      return o.events.find((e, n) => n > 0 && e.seq <= o.events[n - 1]!.seq) ? "events out of order" : null;
    },
  },
  {
    id: "E3",
    why: "Decisions are surfaced, not made: every answer recorded was sent by the person (also when the remote's reply to it was lost), or reused from one they sent on the same Item.",
    check(o) {
      const sent = new Set(o.ledger.answers.map((a) => a.text));
      // A person's settling of a rewrite or a move is recorded as an answer in the server's words: it counts if a request of theirs was on that Item.
      const asked = new Set(o.ledger.requests.filter((r) => r.status === 200 && r.item).map((r) => r.item));
      // A decision on a proposal whose write landed and only the remote's reply was lost is refused, and its answer is there all the same.
      const words: Record<string, RegExp> = { accept: /^Accepted /, edit: /^Accepted /, reject: /^Rejected /, stop: /^Stopped / };
      const landed = (a: { answer: string; subject: { id: string } }): boolean => o.ledger.requests.some((r) => r.item === a.subject.id && r.path === "/api/proposal" && words[String(r.body.action)]?.test(a.answer)
        && /the connection broke after the write/.test((r.response as { error?: { message?: string } } | null)?.error?.message ?? ""));
      const made = o.answers.find((a) => !sent.has(a.answer) && !/scopesoup/i.test(a.by) && !asked.has(a.subject.id) && !landed(a));
      return made ? `an answer "${made.answer.slice(0, 60)}" by ${made.by} on ${made.subject.id} that the person never sent` : null;
    },
  },
  {
    id: "E4",
    why: "Main moves only three ways: a session told to merge, the merge queue, or a person; a session that merged untold is escalated (#169).",
    check(o, _prev, memo) {
      // Escalated once is handled: what a person answers to the escalation is theirs to decide.
      const escalated = (memo.escalated ??= {}) as Record<string, true>;
      return first(o.git.mainMoves.filter((m) => m.how === "session untold"), (m) => {
        // Judged by the machine whose implementor merged (multiplayer: another machine's session is that machine's to escalate, also when
        // one ran on the Item here).
        if (o.machine && m.machine && m.machine !== o.machine) return null;
        if (!o.sessions.some((s) => s.role === "implement" && `${s.subject.host}:${s.subject.kind}:${s.subject.id}` === m.item)) return null;
        const i = o.items.find((each) => each.key === m.item);
        // Escalated here, or by another machine (multiplayer): its question line in the Item's shared log says so.
        // (or a person's answer to it there, which names the question it answers).
        const untold = /merged .* although its instructions said to commit and stop/;
        const logged = (i?.item.log ?? []).some((line) => (line.kind === "question" && line.fields.parked === "escalated" && untold.test(String(line.fields.question ?? ""))) || (line.kind === "answer" && untold.test(String(line.fields.toQuestion ?? ""))));
        if (parkedOf(i?.job)?.as === "escalated" || logged) escalated[m.sha] = true;
        const handled = !i || escalated[m.sha] === true || isClosed(i);
        const n = ticksSince(memo, `E4|${m.sha}`, !handled, o);
        return n > 2 ? `${i!.id}'s session merged without being told to and it was not escalated` : null;
      });
    },
  },
  {
    id: "E5",
    why: "Main gets a change once: after the merge queue merged an Item's change, nothing merges for that Item again until it is closed (#238: a level lowered while the queue's drain ran).",
    check(o, _prev, memo) {
      const merged = (memo.merged ??= {}) as Record<string, string>;
      for (const i of o.items) if (isClosed(i)) delete merged[i.key];
      const from = (memo.seen as number | undefined) ?? 0;
      memo.seen = o.git.mainMoves.length;
      for (const m of o.git.mainMoves.slice(from)) {
        if (!m.item) continue;
        if (merged[m.item]) return `${m.item.split(":").pop()}'s change went to main again (${m.how}) after the merge queue merged it (${merged[m.item]!.slice(-7)}), before the Item was closed`;
        if (m.how === "queue") merged[m.item] = m.sha;
      }
      return null;
    },
  },
  // --- F. Events ---
  {
    id: "F1",
    why: "A change of W, of the job's step or of the job's existence has an event with the Item as subject and a reason.",
    check(o, _prev, memo) {
      // Compared at each tick and each request (what Scope Soup or a person did), against the last such step.
      const subjects = ((memo.subjects ??= {}) as Record<string, true>);
      for (const e of o.events) if (e.subject) subjects[e.subject] = true;
      // A lost store forgets the jobs and the events with them: nothing could say that change, and the next step starts over from
      // what the rebuilt store shows (J-rules check the rebuild).
      if (o.action.kind === "lose-store") {
        memo.last = {};
        memo.ticked = {};
        memo.subjects = {};
        return null;
      }
      if (!isTick(o) && o.requests.length === 0) return null;
      const last = ((memo.last ??= {}) as Record<string, string>);
      // What each Item was at the last tick.
      const ticked = ((memo.ticked ??= {}) as Record<string, string>);
      // How many open children each Item had then, and which of its children were read here, open or not.
      const children = ((memo.children ??= {}) as Record<string, { count: number; read: string[] }>);
      const childrenOf = (i: ItemObs): string[] => o.items.filter((each) => each.item.parent && refKey(each.item.parent) === i.key).map((each) => each.id);
      const state = (i: ItemObs): string => `${wText(i.w)}|${i.job ? stepAt(i.job) : "none"}`;
      let found: string | null = null;
      for (const i of o.items) {
        const was = last[i.key];
        const now = state(i);
        const [w0] = (was ?? "").split("|");
        // A blocker a person's request closed or reopened frees or holds the Item at once, but it is the next tick that reads it and says
        // so: the comparison waits for that tick (#255), unless something was said about the Item already.
        if (!isTick(o) && was !== undefined && was !== now && (w0!.startsWith("blocker(") || now.startsWith("blocker(")) && !subjects[i.key]) continue;
        last[i.key] = now;
        const had = children[i.key];
        const read = childrenOf(i);
        children[i.key] = { count: i.item.openChildren, read };
        // A wait for a blocker that began and ended between two ticks (a sync read it, a person closed the blocker) is no change to the
        // tick, which finds the Item as it last saw it, and says nothing (#304).
        const sawBefore = ticked[i.key];
        if (isTick(o)) ticked[i.key] = now;
        if (isTick(o) && w0!.startsWith("blocker(") && sawBefore === now) continue;
        // A child known only by the parent's count is now read under its own name: the same wait, on the same number of children.
        if (was !== undefined && had?.count === i.item.openChildren && was.split("|")[1] === now.split("|")[1] && becameKnown(w0!, i, read.filter((id) => !had.read.includes(id)))) continue;
        if (found || was === undefined || was === now) continue;
        // Changes that follow from the world alone (the clock, a switch, usage, a slot) are said once on the status line.
        if (w0!.startsWith(`start(`) && now.startsWith("start(") && w0!.split(",")[0] === now.split(",")[0]) continue;
        if (!subjects[i.key]) found = `${i.id} went from ${was.replace("|", " at ")} to ${now.replace("|", " at ")} with no event about it`;
      }
      memo.subjects = {};
      return found;
    },
  },
  {
    id: "F2",
    why: "Every request the server accepted has an event naming the person.",
    check(o, prev) {
      const switched = (r: { path: string }): boolean => !/^\/api\/(pause|resume|stop)$/.test(r.path) || JSON.stringify(o.switches) !== JSON.stringify(prev?.switches);
      // A request that changed nothing (a second claim of an Item one holds) writes nothing at all, rightly. The store's copy of other
      // Items, which the request's read of the host may bring in (a change another machine's line made), is not its writing.
      // A Child link is written on the child, the other Item (#386): that Item's line names the person.
      const childOf = (r: { body: Record<string, unknown> }): string[] => [r.body.add, r.body.remove].flatMap((each) => { const link = each as { type?: unknown; item?: unknown } | null | undefined; return link?.type === "child" && typeof link.item === "string" ? [link.item.split(":").pop()!.replace(/^#/, "")] : []; });
      const its = (r: { item?: string; body: Record<string, unknown> }) => o.events.filter((e) => !(r.item && e.subject && /^(work|change)\./.test(e.kind) && ![r.item, ...childOf(r)].some((id) => e.subject!.endsWith(`:${id}`))));
      // Inside a tick the tick's own events stand beside the request's: it wrote nothing when the Item's log has no new line of a person's.
      const said = (from: Observation | undefined, id: string | undefined): number => (from?.items.find((i) => i.id === id)?.item.log ?? []).filter((line) => !line.by.agent).length;
      const wroteNothing = (r: { item?: string }): boolean => meanwhile(o) && r.item !== undefined && said(o, r.item) === said(prev, r.item);
      const quiet = o.requests.find((r) => r.status === 200 && switched(r) && !wroteNothing(r) && !(r.response as { unchanged?: boolean } | null)?.unchanged && its(r).length > 0 && !its(r).some((e) => e.actor === "Ada" || JSON.stringify(e.data).includes("Ada")));
      return quiet ? `${quiet.path} on ${quiet.item ?? "-"} was accepted with no event naming the person` : null;
    },
  },
  {
    id: "F3",
    why: "A quiet tick is quiet: a tick run again at once with no input writes no event and changes no job.",
    check(o, prev, memo) {
      const rest = o.machine || o.github ? withoutCloseCleanup(o, memo) : o;
      // The remote's refused swaps at this machine's last two observations, kept also when `prev` is withheld (another machine acted in
      // between): how many swaps the tick before had refused (other machines' pushes got in first; the count is the remote's).
      const refused = (memo.refused ??= []) as number[];
      const refusedBefore = refused.length >= 2 ? refused[refused.length - 1]! - refused[refused.length - 2]! : 0;
      refused.push(o.remote.retries);
      if (refused.length > 2) refused.shift();
      // Each Item's state and text in the store at this machine's last two observations: a swap the remote refused reads the other
      // machines' pushes into the store, so an Item those changed in the tick before is input for this one.
      const seen = (memo.seen ??= []) as Record<string, string>[];
      seen.push(Object.fromEntries(o.items.map((i) => [i.key, JSON.stringify([i.item.state, i.item.updatedAt])])));
      if (seen.length > 3) seen.shift();
      const readBySwap = new Set(refusedBefore > 0 && seen.length === 3 ? o.items.filter((i) => seen[0]![i.key] !== seen[1]![i.key]).map((i) => i.key) : []);
      // The last reason of each standing-condition line (what `say` writes), by kind and subject. A line that says something new
      // (the tick before started sessions, so now "2 sessions are running") is news, not noise; the same words again are noise.
      const lastSaid = (memo.said ??= {}) as Record<string, string>;
      const repeats = new Set<unknown>();
      for (const e of o.events) {
        if (!SAID_KINDS.has(e.kind)) continue;
        const reason = String((e.data as { reason?: unknown }).reason ?? "");
        const at = `${e.kind}|${e.subject ?? ""}`;
        if (lastSaid[at] === reason) repeats.add(e);
        lastSaid[at] = reason;
      }
      if (!isTick(o) || !prev || prev.action.kind !== "tick" || o.action.kind !== "tick") return null;
      // The same words again are noise after any tick (a commit forgot what was said, #255).
      const again = o.events.find((e) => repeats.has(e));
      if (again) return `a tick right after a tick wrote ${again.kind}${again.subject ? ` about ${again.subject.split(":").pop()}` : ""} again, with the same words`;
      // Anything else only after a quiet tick: one that wrote something (started a session, closed an Item, failed on a host that was
      // down) may leave a follow-up for the next tick, which sees its result (the close, then the job that finishes with it).
      const wrote = (e: { kind: string }): boolean => !e.kind.startsWith("work.") && !e.kind.startsWith("change.") && e.kind !== "session.updated" && !SAID_KINDS.has(e.kind);
      // A tick that ran with the host down could not write what it wanted (a claim, a close): the next one, with the host back, does.
      if (prev.events.some(wrote) || prev.remote.down) return null;
      // A start whose claim read the Item from the host found it closed or in Backlog on another machine (#243): that read is the
      // input, and the next tick gives the job up.
      const readAtClaim = new Set(prev.events.filter((e) => e.kind === "orchestrator.claim_lost").map((e) => e.subject));
      // The tick before gave its claim up after 5 swaps other machines' pushes refused, so nothing started: the next tick, with the remote
      // quiet, claims and starts it. The product is right: a start needs its claim shared first, and the race was the input. Only the
      // session record of that Item's start is excused; anything else it writes is checked as before.
      const raced = refusedBefore >= 5;
      // A start whose claim's fetch brought in another machine's newer session or blocked line did not start (#337 step 2): the next tick
      // decides again on what that fetch read, and may start the Item anew. That read is the input. (Not a blocker refusal: the filters
      // hold that Item until a sync reads its blocker closed.)
      const readBack = new Set(prev.events.filter((e) => e.kind === "orchestrator.claim_lost" && /does not start: it is out of date here: another machine's Scope Soup went on with it since/.test(String((e.data as { reason?: unknown }).reason ?? ""))).map((e) => e.subject));
      const startedFor = (e: { kind: string; data?: unknown }): string | undefined => {
        const subject = e.kind === "session.created" ? (e.data as { subject?: { host: string; kind: string; id: string } } | undefined)?.subject : undefined;
        const key = subject ? `${subject.host}:${subject.kind}:${subject.id}` : undefined;
        return key && (raced || readBack.has(key)) ? key : undefined;
      };
      // So does a line the outbox owed already then (#337 step 3): the tick before tried it and lost the race without a word (the outbox
      // says nothing of a line that still fails), and this one writes it or reads it back. A line owed anew is still news.
      const owedLine = (e: { kind: string; subject?: string }): boolean => raced && (e.kind === "orchestrator.line_written" || e.kind === "orchestrator.line_read_back") && !!e.subject && (prev.owing ?? []).includes(e.subject);
      const loud = rest.events.find((e) => (wrote(e) || e.kind.startsWith("change.")) && !owedLine(e) && !readAtClaim.has(e.subject) && !readAtClaim.has(startedFor(e)) && !readBySwap.has(e.subject ?? ""));
      if (loud) return `a tick right after a tick wrote ${loud.kind}${loud.subject ? ` about ${loud.subject.split(":").pop()}` : ""}`;
      const changed = rest.items.find((i) => !readAtClaim.has(i.key) && !readBySwap.has(i.key) && JSON.stringify(i.job ?? null) !== JSON.stringify(prevOf(prev, i.key)?.job ?? null));
      return changed ? `a tick right after a tick changed ${changed.id}'s job` : null;
    },
  },
  // --- G. Restart and recovery ---
  {
    id: "G1",
    why: "Restart: every switch is paused, and after the first tick each Item's W is what it was, except that a session became a wait to start the same step (not counted as a failure; held by a blocker or child added meanwhile, if one was), or a blocker or child ended in that tick, or questions that waited for the session to end were written, or the restarts in a row reached the attempts' limit and a person is asked, or questions waiting to be posted again were posted, or a person on another machine's board answered it (#248), or an answer given before the restart that waited for its push settles it (#337).",
    check(o, prev, memo) {
      if (o.action.kind === "restart" && prev) {
        const on = (["triage", "implement", "review"] as const).find((r) => o.switches[r] === "started");
        if (on) return `after a restart the ${on} switch is started`;
        memo.before = Object.fromEntries(prev.items.map((i) => [i.key, i.w]));
        // When this machine's claims ran out: the first tick may claim again before it reads who went on with an Item.
        memo.claimEnds = Object.fromEntries(prev.items.map((i) => [i.key, claimEnds(i, o.machine)]));
        // The step each job was at: a wait on a blocker does not name it.
        memo.steps = Object.fromEntries(prev.items.filter((i) => i.job).map((i) => [i.key, stepAt(i.job!)]));
        // A wait that ends by itself at a tick (questions that could not be posted are posted again, #230) is not the restart's.
        memo.reposts = prev.items.filter((i) => parkedOf(i.job)?.retry === "post").map((i) => i.key);
        // A job a person dropped (back to To do, or Backlog) while its session ran is dropped by the first tick, restart or not (#243).
        memo.dropped = prev.items.filter(dropsAtTick).map((i) => i.key);
        // The first tick itself can also read that a person moved the Item to Backlog on another machine (#687). By Item: its job at the
        // restart, and the moves this machine had read by then.
        memo.jobs = Object.fromEntries(o.items.filter((i) => i.job).map((i) => [i.key, i.job]));
        memo.movesRead = Object.fromEntries(o.items.map((i) => [i.key, movedElsewhere(i, o.machine)]));
        // A person's Triage pick runs on a blocked Item too (#156): its wait is never the blocker's, before a restart or after it.
        memo.triagePicked = prev.items.filter((i) => pickedFor(i.job, "triage") !== undefined).map((i) => i.key);
        // A step a person picked over the running session (Triage, Review: its `ending`) is the step that comes next, restart or not (#268).
        memo.picked = Object.fromEntries(prev.items.filter((i) => i.job?.pick?.ending !== undefined).map((i) => [i.key, stepAt(i.job!)]));
        // A park answered here already, which its answer could not release then (its work was only here and the push failed, #337 step
        // 4): the first tick pushes and settles it from the log, restart or not.
        memo.answered = prev.items.filter((i) => i.job && parkedOf(i.job) && answeredInLog(i.job, i.item)).map((i) => i.key);
        return null;
      }
      const before = memo.before as Record<string, W> | undefined;
      if (!before) return null;
      // Only what follows from the restart itself is compared: another step in between ends the comparison.
      if (!isTick(o)) {
        if (o.action.kind !== "sync" && o.action.kind !== "clock") delete memo.before;
        // A person's pick on another machine's board, carried out here at a fetch before the first tick (#290), counts as one made before
        // the restart: the first tick follows it, restart or not.
        if (o.action.kind === "sync") {
          // An Item that another board closed, reopened, held or released, read at such a fetch, is not compared: that is not the
          // restart's (#304).
          for (const i of o.items) {
            const was = prevOf(prev, i.key)?.item;
            if (was && (was.state !== i.item.state || (was.holder?.actor.id ?? "") !== (i.item.holder?.actor.id ?? ""))) delete before[i.key];
          }
          (memo.dropped as string[]).push(...o.items.filter(dropsAtTick).map((i) => i.key));
          Object.assign(memo.picked as Record<string, string>, Object.fromEntries(o.items.filter((i) => i.job?.pick?.ending !== undefined).map((i) => [i.key, stepAt(i.job!)])));
        }
        return null;
      }
      delete memo.before;
      return first(o.items, (i) => {
        const w = before[i.key];
        if (!w || actedOn(o, i.key)) return null;
        if (w.kind === "session" && w.settling) return null;
        if (((memo.reposts as string[] | undefined) ?? []).includes(i.key)) return null;
        if (((memo.dropped as string[] | undefined) ?? []).includes(i.key) && i.w.kind === "not-started") return null;
        const job = ((memo.jobs as Record<string, Job> | undefined) ?? {})[i.key];
        const movesRead = ((memo.movesRead as Record<string, string[]> | undefined) ?? {})[i.key] ?? [];
        // A label changed on GitHub leaves no line in the log.
        const movedSince = o.github !== undefined || movedElsewhere(i, o.machine).some((at) => !movesRead.includes(at));
        if (o.machine && job && movedSince && i.w.kind === "not-started" && dropsAtTick({ ...i, job }) && o.events.some((e) => e.kind === "orchestrator.job_dropped" && e.subject === i.key && (e.data as { backlog?: unknown }).backlog === true)) return null;
        // Questions other Items' agents asked about it wait until no session runs on it and nobody holds it: once that ends they are
        // written, whatever ended it.
        // Or the restarts in a row reached the attempts' limit, and a person is asked (a crash at every start must end).
        // Or its claim ran out while Scope Soup was down and another machine took the Item (M3 allows it): the first tick finds the claim
        // lost and parks the job for a person (`renewClaims`).
        // Or so, and the first tick claims again before it takes the ended session's result: that machine goes on, and the job here is
        // dropped (`goesOnElsewhere`, #290).
        const asked = o.events.some((e) => (e.kind === "orchestrator.about_other_written" || e.kind === "orchestrator.restart_limit" || (e.kind === "orchestrator.claim_lost" && i.w.kind === "person" && i.w.why === "escalated" && lapsedTo(i, o.machine))
          || (e.kind === "orchestrator.job_dropped" && (e.data as { holder?: unknown }).holder !== undefined && i.w.kind === "not-started" && lapsedTo(i, o.machine))) && e.subject === i.key);
        if (asked) return null;
        // Or that machine went on with it, asked a person or ended its session, and let it go before this one was back: the job here is
        // out of date and dropped (`othersAsk`, `othersWentOn`), whoever holds the Item now.
        const ends = ((memo.claimEnds as Record<string, number | undefined> | undefined) ?? {})[i.key];
        if (w.kind === "session" && i.w.kind === "not-started" && ends !== undefined && wentOnAfter(i, o.machine, ends) && o.events.some((e) => e.kind === "orchestrator.job_dropped" && e.subject === i.key)) return null;
        if (((memo.answered as string[] | undefined) ?? []).includes(i.key) && o.events.some((e) => e.kind === "orchestrator.job_released" && e.subject === i.key)) return null;
        // A person on another machine's board answered what it waited for (#248): the first tick settles it from the log.
        if (w.kind === "person" && answersElsewhere(i.item, o.machine, prevOf(prev, i.key)?.job).length > 0) return null;
        // The level was lowered below the step while its session or the queue's run was in flight: once that ends (a restart ends it),
        // the implementor merges instead (a review at level 2, a queued change below level 4), as it would have without the restart (#264).
        const lowered = (w.kind === "session" && w.role === "review" && o.level < 3) || (w.kind === "queue" && o.level < 4);
        if (lowered && i.w.kind === "start" && i.w.role === "implement") return null;
        const picked = ((memo.picked as Record<string, string> | undefined) ?? {})[i.key];
        if (w.kind === "session" && picked && (i.w.kind === "start" || i.w.kind === "session") && i.w.role === picked) return null;
        // Closed on another machine while this one was down (read at the restart's fetch): the first tick lets the job go, restart or not.
        if (i.w.kind === "nothing" && (i.item.state === "done" || i.item.state === "abandoned")) return null;
        // A blocker or child added while the session ran holds that same step now (#243, #386, #390), unless a person picked it.
        const heldStep = w.kind === "session" && i.w.kind === "blocker" && i.job !== undefined && stepAt(i.job) === w.role && !((memo.triagePicked as string[] | undefined) ?? []).includes(i.key);
        if (w.kind === "session") return (i.w.kind === "start" && i.w.role === w.role) || heldStep ? null : `${i.id} had a ${w.role} session before the restart and is ${wText(i.w)} after the first tick`;
        // A blocker or child that ended in this tick (its session was over before the restart, and the tick settled it) holds it no more.
        const left = w.kind === "blocker" ? w.on.filter((key) => !o.items.some((each) => each.key === key && isClosed(each))) : [];
        // What waited for it is then at the step it was at before; without a job it is not started.
        const step = (memo.steps as Record<string, string>)[i.key];
        const free = i.w.kind === "start" ? i.w.role === step : i.w.kind === "not-started" && step === undefined;
        if (w.kind === "blocker" && left.length < w.on.length && (left.length > 0 ? wText({ ...w, on: left }) === wText(i.w) : free)) return null;
        if (["person", "queue", "blocker", "nothing"].includes(w.kind) && wText(w) !== wText(i.w)) return `${i.id} was ${wText(w)} before the restart and is ${wText(i.w)} after the first tick`;
        return null;
      });
    },
  },
  {
    id: "G2",
    why: "No error is swallowed: the tick never throws, and what a catch took in a tick (the loop's tick_failed), a claim renewal or the merge queue was the host being down or refusing, not a move that threw.",
    check(o) {
      if (o.tickError) return `the tick threw: ${o.tickError.slice(0, 120)}`;
      // The catches mark a caught error that is not a typed host error with `thrown: true` (`thrownData`, `src/orchestrator/context.ts`).
      for (const e of o.events) {
        const data = e.data as { reason?: unknown; thrown?: unknown };
        const reason = String(data.reason ?? "").slice(0, 160);
        if (e.kind === "orchestrator.tick_failed") return `the loop would write tick_failed: ${reason}`;
        if ((e.kind === "orchestrator.claim_lost" || e.kind === "orchestrator.queue_problem") && data.thrown === true) return `${e.kind} from a thrown error: ${reason}`;
      }
      return null;
    },
  },
  {
    id: "G3",
    why: "The store is lost: after the read-back no done Item starts again and every open question is open again (long run only).",
    check(o, prev) {
      if (o.action.kind !== "tick" || prev?.action.kind !== "lose-store") return null;
      return first(o.started, (s) => (prev.items.find((i) => i.key === s.item && isClosed(i)) ? `${s.item.split(":").pop()} started again after the store was lost, though it was closed` : null));
    },
  },
  // --- H. Liveness ---
  {
    id: "H1",
    why: "Everything ends: under Fair every Item is merged or closed by the end of the tail (#211).",
    check(o) {
      if (!o.final || o.level < 2) return null;
      const stuck = o.items.find((i) => i.w.kind !== "nothing");
      return stuck ? `after the fair tail ${stuck.id} still waits: ${wText(stuck.w)}${stuck.card ? ` ("${stuck.card.reason.slice(0, 80)}")` : ""}` : null;
    },
  },
  {
    id: "H2",
    why: "No ring of waits: following blockers from any open Item never comes back to it, neither as W has them (a parent waits on its children too) nor as the host has the links (#168, #368).",
    check(o) {
      const open = o.items.filter((i) => !isClosed(i));
      const waiting = ringIn(new Map(open.map((i) => [i.id, i.w.kind === "blocker" ? i.w.on.map((key) => key.split(":").pop()!) : []])));
      if (waiting) return `${waiting} waits for itself through its blockers`;
      const linked = ringIn(new Map(open.map((i) => [i.id, (i.host ?? i.item).blockedBy.map((each) => each.id)])));
      return linked ? `${linked} waits on itself through blockers` : null;
    },
  },
  {
    id: "H3",
    why: "Timed waits end: no job waits for written text past 30 minutes and a tick, and no claim of Scope Soup's outlives 120 minutes without a session or a change in this machine's merge queue (#194, #197, #229).",
    check(o, _prev, memo) {
      return first(o.items, (i) => {
        const writing = writingOf(i.job);
        if (writing && Date.parse(o.at) - Date.parse(writing.at) > 31 * 60_000 && isTick(o) && /read back/.test(i.card?.reason ?? "")) return `${i.id} still waits for its text, written at ${writing.at}`;
        // A change waiting in this machine's merge queue is work under way here: its claim keeps other machines off it. So is any job
        // here, waiting to start its next step or parked for a person: its claim lasts as long as the job (#243). A merged one holds
        // nothing.
        const job = i.job;
        const underWay = !!job && job.at.kind !== "merged";
        const claimed = i.item.holder?.actor.id === OWN && i.live.length === 0 && i.w.kind !== "queue" && !underWay && (!i.item.holder.until || i.item.holder.until > o.at);
        const table = (memo.claims ??= {}) as Record<string, string>;
        if (!claimed) delete table[i.key];
        else table[i.key] ??= o.at;
        if (claimed && Date.parse(o.at) - Date.parse(table[i.key]!) > 121 * 60_000) return `Scope Soup's claim on ${i.id} has outlived its session by more than 120 minutes`;
        return null;
      });
    },
  },
  {
    id: "H4",
    why: "No dead end: an Item that waits for a person offers that person something to do (#183), unless one answered it on another machine's board.",
    check(o) {
      return first(o.items, (i) => {
        if (i.w.kind !== "person" || i.w.why === "holds" || i.served === undefined || answeredThere(i, o.machine)) return null;
        const p = i.served;
        if (!p) return `${i.id} waits for a person (${wText(i.w)}) but its page cannot be read`;
        const offered = !!((p.parked?.ask && p.parked.ask.is !== "answered-elsewhere") || p.parked?.canStartOver || (p.questions ?? []).length > 0 || p.proposedRewrite || Object.values(p.moves ?? {}).some((m) => m && !m.why));
        return offered ? null : `${i.id} waits for a person (${wText(i.w)}) but its page offers nothing to do`;
      });
    },
  },
  {
    id: "H5",
    why: "One Item never holds up another: an Item waiting only for a slot starts in the next tick when one is free (and the pace allows one more).",
    check(o, prev) {
      if (!isTick(o) || !prev || !o.tick) return null;
      // A ceiling a person lowered during the tick holds from then on (the tick reads it again before each start).
      // An implementor holding its Item for a quick answer keeps its slot (#5), also one that asked in this tick.
      const free = Math.min(prev.slots, o.slots) - prev.liveCount - o.started.length - heldSlots(o);
      if (free <= 0) return null;
      // An Item whose paths overlap one that started implement in this tick waits for the same files, rightly.
      const overlaps = (i: ItemObs): boolean => o.started.some((s) => s.role === "implement" && (prevOf(prev, s.item)?.used ?? []).some((p) => i.used.includes(p)));
      // The host did not answer: claims cannot be written, so nothing may start.
      if (prev.remote.down || o.remote.down) return null;
      // Nor while other machines' pushes kept getting in first: a claim gives up after 5 refused swaps, and the next tick tries again.
      if (o.remote.retries - prev.remote.retries >= 5) return null;
      // The pace held the next start (#223): the room was the window's, not the slot's. D5 checks the pace from outside.
      if (o.tick.paced) return null;
      // So did the usage check: at the budget, or one session at a time while every window of the last reading has reset (a day
      // passing in the fake world, #217): the room was the usage check's, not the slot's.
      if (o.tick.budgetHeld) return null;
      // Nobody holds the Item, and the last release its log folds was written on another machine (its Scope Soup or a person
      // there) at a time later than this machine's clock. The product is right: the fold orders by time, so this machine's claim, dated
      // before that release, folds before it and does not take until its clock passes it (the claim's read-back says so, #243).
      const releasedLater = (i: ItemObs): boolean => {
        const host = o.items.find((each) => each.key === i.key)?.host;
        const release = (host?.log ?? []).filter((line) => line.kind === "released").at(-1);
        return !!o.machine && !host?.holder && !!release && !!release.by.machine && release.by.machine !== o.machine && Date.parse(release.at) > Date.parse(o.at);
      };
      const waiting = prev.items.find((i) => i.w.kind === "start" && i.w.cause === "slot" && !actedOn(o, i.key) && !overlaps(i) && !releasedLater(i) && !o.started.some((s) => s.item === i.key) && (() => { const now = o.items.find((each) => each.key === i.key)?.w; return now?.kind === "start" && now.cause === "slot"; })());
      return waiting ? `${waiting.id} waited only for a slot, a slot was free, and the tick did not start it (now ${wText(o.items.find((each) => each.key === waiting.key)!.w)})` : null;
    },
  },
  {
    id: "H6",
    why: "What a wait keeps here ends (#5, #271): the tick after its hold is over, or the first tick after a restart, resumes the implementor to wrap up or ends the hold; the tick after its wrap-up is over ends it; and work only here that a push could not take keeps its claim, shows on the board as a person's turn once it failed for 10 minutes (at once when a park waits for a person to mend it, #490; not a conflict an answer takes back to the implementor here), and is pushed by the second tick after the next try is due once the remote takes it (not while a person holds the Item or a session runs on it): no hold outlives its end with nothing running, and no work only here is let go, hidden or left unpushed. And a wait a person answered on another machine's board goes on here within a few ticks that read it, once nothing here holds it back (#390).",
    check(o, prev, memo) {
      // Items that held when Scope Soup restarted: the next tick wraps up, whatever time the hold has left.
      const restarted = (memo.restarted ??= []) as string[];
      if (o.action.kind === "restart" && prev) {
        memo.restarted = prev.items.filter((i) => keepsOf(i.job)?.is === "holding").map((i) => i.key);
        return null;
      }
      // Since when each Item's work could be pushed (the remote up, its hook not refusing it), and the ticks once a try was due for sure
      // (the next try is at most 10 minutes off; a restart tries at once).
      const could = (memo.could ??= {}) as Record<string, { since: string; ticks: number }>;
      // Items whose push went through while a park waited, every question of it answered in the log: it goes on within a few ticks.
      const answered = (memo.answered ??= {}) as Record<string, number>;
      // The ticks since a person on another machine's board answered the whole wait, with no session here and nothing to push.
      const there = (memo.there ??= {}) as Record<string, number>;
      for (const i of o.items) {
        const as = parkedOf(i.job)?.as;
        if (as === undefined || as === "queued" || as === "handed-over" || i.live.length > 0 || i.job!.unpushed || isClosed(i) || !answeredThere(i, o.machine)) delete there[i.key];
        else if (!(i.key in there)) there[i.key] = 0;
        else if (isTick(o)) there[i.key]!++;
        const unpushed = i.job?.unpushed;
        // No push is tried while a person holds the Item, nor beside a running session (its wrap-up, say), whose end pushes.
        const personHolds = !!i.item.holder && !i.item.holder.actor.bot;
        // A merge with another machine's push that conflicts waits for a person (the board shows it), not for the remote.
        const failed = pushFailing(i.job)?.lastError ?? "";
        const conflicts = failed.startsWith(MERGE_CONFLICTS) || failed.startsWith(CHECKED_OUT);
        if (!unpushed || personHolds || i.live.length > 0 || conflicts || o.remote.down || (o.remote.refusing ?? []).includes(i.job!.branch)) delete could[i.key];
        else {
          could[i.key] ??= { since: o.at, ticks: 0 };
          if (isTick(o) && Date.parse(o.at) >= Date.parse(could[i.key]!.since) + 10 * 60_000) could[i.key]!.ticks++;
        }
        const pushedNow = !!prevOf(prev, i.key)?.job?.unpushed && !unpushed && !!i.job;
        if (pushedNow && parkedOf(i.job) && answeredInLog(i.job!, i.item)) answered[i.key] ??= 0;
        if (!parkedOf(i.job) || !answeredInLog(i.job!, i.item)) delete answered[i.key];
        else if (i.key in answered && isTick(o)) answered[i.key]!++;
      }
      // The pushes owed for jobs that went: one tried a tick, each every 30 minutes, so pushed once the remote takes them. Counted from
      // when the remote last started taking the branch, and not while a job here owns the branch (it is skipped then), nor a conflict.
      const owedFrom = (memo.owedFrom ??= {}) as Record<string, { since: string; ticks: number }>;
      const owedNow = o.owed ?? [];
      for (const branch of Object.keys(owedFrom)) if (!owedNow.some((each) => each.branch === branch)) delete owedFrom[branch];
      for (const each of owedNow) {
        const owned = o.items.some((i) => !!i.job && i.job.branch === each.branch);
        if (owned || o.remote.down || (o.remote.refusing ?? []).includes(each.branch) || (each.error ?? "").startsWith(MERGE_CONFLICTS) || (each.error ?? "").startsWith(CHECKED_OUT)) delete owedFrom[each.branch];
        else {
          owedFrom[each.branch] ??= { since: o.at, ticks: 0 };
          if (isTick(o) && Date.parse(o.at) >= Date.parse(owedFrom[each.branch]!.since) + 31 * 60_000) owedFrom[each.branch]!.ticks++;
        }
      }
      // No job goes with work only here (#271, #288), in a tick or by a person's request on the board (Start over): where claims are
      // shared, a job that went whose branch is kept with commits neither main nor its pushed branch has leaves that branch on the owed
      // list. A person's abandon is excused.
      const lost = first(o.items, (i) => {
        const gone = prevOf(prev, i.key)?.job;
        return o.machine && gone && !i.job && i.item.state !== "abandoned" && o.git.unique.has(`refs/heads/${gone.branch}`) && !owedNow.some((each) => each.branch === gone.branch) ? `${i.id}'s job went with work on ${gone.branch} only here, neither pushed nor owed` : null;
      });
      if (lost) return lost;
      if (!isTick(o) || !prev) return null;
      const stuckOwed = Object.entries(owedFrom).find(([, n]) => n.ticks > 2 + owedNow.length);
      if (stuckOwed) return `${stuckOwed[0]} owes its push, and ${stuckOwed[1].ticks} ticks after the remote would take it (since ${stuckOwed[1].since}) it is still not pushed`;
      const cut = new Set(restarted);
      memo.restarted = [];
      return first(o.items, (i) => {
        if ((could[i.key]?.ticks ?? 0) > 2) return `${i.id}'s work could be pushed since ${could[i.key]!.since}, and ${could[i.key]!.ticks} ticks after its try was due it is still not`;
        if ((answered[i.key] ?? 0) > 3) return `${i.id}'s work was pushed, and every question it waits on is answered in the log, yet it has not gone on ${answered[i.key]} ticks later`;
        if ((there[i.key] ?? 0) > 3) return `a person on another machine's board answered everything ${i.id} waits on, yet it has not gone on here ${there[i.key]} ticks later`;
        // A closed Item keeps no job: what it owes is on the owed list.
        if (isClosed(i) && i.job?.unpushed && isTick(o)) return `${i.id} is ${i.item.state}, but its job still owes a push`;
        const failing = pushFailing(i.job);
        if (i.job?.unpushed && !isClosed(i) && o.machine && !o.remote.down) {
          // The claim stays while the work is only here: this machine does not let it go, also not within the tick (it lapses only
          // offline, as M3 allows). While another machine's Scope Soup holds the Item this one only pushes into its branch.
          const me = `scopesoup@${o.machine}`;
          const was = prevOf(prev, i.key)?.host?.holder;
          const released = (i.host?.log ?? []).some((line) => line.kind === "released" && line.by.agent && line.by.machine === o.machine && Date.parse(line.at) > Date.parse(prev.at));
          if ((was?.actor.id === me && !i.host?.holder) || released) return `${i.id}'s work is only here and not pushed, but this machine let its claim go`;
        }
        if (failing && !isClosed(i)) {
          // Failing for 10 minutes: a person's turn on the board (unless a person holds it or a session runs, which come first). A park
          // whose push cannot go through by trying again waits for a person to mend it: their turn at once, no wait without someone asked
          // to act (#490). Unless it is a conflict the park's answer takes back to the implementor here, who merges it (#490).
          const parked = parkedOf(i.job);
          const error = failing.lastError ?? "";
          const toImplementor = !!parked && error.startsWith(MERGE_CONFLICTS) && parked.retry !== "hand-over" && (resumesStep(i.job!) || parked.as === "needs-review");
          const mend = !!parked && !toImplementor && (error.startsWith(MERGE_CONFLICTS) || error.startsWith(CHECKED_OUT));
          const late = !toImplementor && (mend || Date.parse(o.at) - Date.parse(failing.since) >= 10 * 60_000);
          if (late && i.card && i.live.length === 0 && !(i.item.holder && !i.item.holder.actor.bot) && i.card.waits !== "a push that fails") return `${i.id}'s push has failed since ${failing.since}, but the card shows "${i.card.waits ?? i.card.reason}"`;
        }
        const was = keepsOf(prevOf(prev, i.key)?.job);
        const now = keepsOf(i.job);
        if (!was || !now) return null;
        // Its wrap-up was over before this tick, and the hold stays.
        if (was.is === "wrapping" && now.is === "wrapping" && now.session === was.session && prevOf(prev, i.key)!.live.length === 0 && i.live.length === 0) return `${i.id}'s wrap-up ${was.session} was over before the tick, and its hold stays`;
        // Its hold was over by this tick's time (or Scope Soup restarted), and nothing wraps up.
        if (was.is === "holding" && now.is === "holding" && (Date.parse(was.until) <= Date.parse(o.at) || cut.has(i.key))) return `${i.id} still holds for a quick answer after its hold ${cut.has(i.key) ? "was cut off by a restart" : `ended at ${was.until}`}, and nothing wraps up`;
        return null;
      });
    },
  },
  // --- I. Footprint ---
  {
    id: "I1",
    why: "Everything belongs somewhere: each branch, worktree, tag and stash Scope Soup or its agents made belongs to an Item that exists.",
    check(o) {
      const known = new Set([...o.items.map((i) => i.key), ...(o.hostRead?.items.keys() ?? [])]);
      for (const [ref, madeBy] of o.git.owners) {
        if (!madeBy.scopesoup || !madeBy.item || known.has(madeBy.item)) continue;
        if (ref.startsWith("refs/heads/") && !o.git.branches.has(ref.slice(11))) continue;
        if (ref.startsWith("refs/tags/") && !o.git.tags.has(ref.slice(10))) continue;
        if (ref.startsWith("worktree:") && !o.git.worktrees.some((t) => `worktree:${t.workspace}` === ref)) continue;
        return `${ref} belongs to ${madeBy.item}, which is not an Item`;
      }
      return null;
    },
  },
  {
    id: "I2",
    why: "Done means gone: within 2 ticks after its Item ends on the host (a close owed to a host that was down gets there within 5 ticks), what Scope Soup and its agents left for it is removed (worktree, tags, stash, extra branches), or, when it holds work found nowhere else, kept and reported on the Item with its sha (#236).",
    check(o, _prev, memo) {
      // Reported as kept: `ref@sha`, from the events since the start.
      const reported = (memo.leftoversKept ??= {}) as Record<string, true>;
      for (const e of o.events) {
        const data = (e.data ?? {}) as Record<string, unknown>;
        if (e.kind === "orchestrator.leftover_kept") reported[`${String(data.ref)}@${String(data.sha)}`] = true;
      }
      // Its end is on the host: while the host has not taken its merged line (it was down), the Item is open there, and the line is owed.
      // That lasts a few ticks at most once the host is up again.
      const hostOpen = (memo.hostOpen ??= {}) as Record<string, boolean>;
      for (const i of o.items) if (i.host) hostOpen[i.key] = i.host.state !== "done" && i.host.state !== "abandoned";
      const excused = (key: string, ref: string, sha: string | undefined): boolean => o.git.unique.has(key) && !!reported[`${ref}@${sha}`];
      return first(o.items, (i) => {
        const left: string[] = [];
        for (const t of o.git.worktrees) if (t.item === i.key) left.push(`worktree ${t.workspace}`);
        for (const [ref, madeBy] of o.git.owners) {
          if (madeBy.item !== i.key || !madeBy.scopesoup) continue;
          if (ref.startsWith("refs/tags/") && o.git.tags.has(ref.slice(10)) && !excused(ref, ref, o.git.tags.get(ref.slice(10)))) left.push(ref);
          if (ref.startsWith("refs/heads/") && ref !== `refs/heads/scopesoup/${i.id}` && o.git.branches.has(ref.slice(11)) && !excused(ref, ref, o.git.branches.get(ref.slice(11)))) left.push(ref);
        }
        if (o.git.stash.some((s) => s.item === i.key && s.scopesoup && !excused(`stash:${s.sha}`, "refs/stash", s.sha))) left.push("a stash entry");
        const ended = isClosed(i) && left.length > 0;
        const owed = ticksSince(memo, `I2|${i.key}|owed`, ended && hostOpen[i.key] === true, o, isTick(o) && !o.remote.down);
        const n = ticksSince(memo, `I2|${i.key}`, ended && !hostOpen[i.key], o);
        if (owed > 5) return `${i.id} is ${i.item.state} here, the host shows it open, and ${left.join(", ")} is still there after ${owed} ticks with the host up`;
        return n > 2 ? `${i.id} is ${i.item.state} but ${left.join(", ")} is still there after ${n} ticks` : null;
      });
    },
  },
  {
    id: "I3",
    why: "Bounded: Scope Soup's branches and worktrees stay proportional to open Items and slots, never to the project's history.",
    check(o) {
      const hostOpen = [...(o.hostRead?.items.values() ?? [])].filter((w) => w.state !== "done" && w.state !== "abandoned").length;
      const open = Math.max(hostOpen, o.items.filter((i) => !isClosed(i)).length);
      // An abandoned Item's branch a person said to keep, or is asked about, stays by their choice (#342): not Scope Soup's footprint.
      const kept = (branch: string): boolean => {
        const i = o.items.find((each) => `scopesoup/${each.id}` === branch);
        const said = i?.item.state === "abandoned" ? branchAnswer(i.item, branch) : null;
        return said === "keep" || said === "asked";
      };
      const ours = [...o.git.branches.keys()].filter((b) => b.startsWith("scopesoup/") && !kept(b)).length + o.git.worktrees.length;
      const bound = 3 * open + 2 * o.slots + 4;
      return ours > bound ? `${ours} branches and worktrees of Scope Soup's for ${open} open Items (bound ${bound})` : null;
    },
  },
  {
    id: "I4",
    why: "Merged is the host's word, not ancestry: a branch with work that did not land is never deleted; an abandoned Item's own branch, here or on the remote, only after a person answered Delete to Scope Soup's question about it (#342); a done Item's pushed branch only when its head is on main or within a revision its log says merged (#352).",
    check(o, prev) {
      // Judged when it happens: a reopen later does not undo the person's answer or close the deletion followed.
      const here = o.git.deleted.slice(prev?.git.deleted.length ?? 0).filter((d) => d.unmerged && d.madeBy?.scopesoup).map((d) => ({ ref: d.ref, item: o.items.find((each) => each.key === d.madeBy?.item), own: d.ref === `refs/heads/scopesoup/${d.madeBy?.item?.split(":").pop() ?? ""}` }));
      // The remote's branch is watched for closed Items (#342, #352): a done Item's pushed head that is neither on main nor within a
      // revision its log says merged is work that did not land, so it goes only as an abandoned Item's does, after a person's Delete.
      const landed = (i: (typeof o.items)[number], sha: string): boolean => (i.item.log ?? []).some((line) => line.kind === "merged" && typeof line.fields?.sha === "string" && o.git.contains(sha, line.fields.sha) === true);
      const there = o.git.remoteDeleted.slice(prev?.git.remoteDeleted.length ?? 0).filter((d) => d.unmerged).map((d) => ({ ref: `the remote's ${d.branch}`, sha: d.sha, item: o.items.find((each) => `scopesoup/${each.id}` === d.branch), own: true })).filter((d) => d.item?.item.state === "abandoned" || (d.item?.item.state === "done" && !landed(d.item, d.sha)));
      for (const lost of [...here, ...there]) {
        const i = lost.item;
        if (i && i.item.state === "done" && there.includes(lost as (typeof there)[number])) return `${lost.ref} was deleted at ${i.id}'s close as done, with its head neither on main nor within a revision that merged, and no person answered Delete about it`;
        if (i && lost.own && i.item.state === "abandoned") {
          if (branchAnswer(i.item, `scopesoup/${i.id}`) === "delete") continue;
          return `${lost.ref} was deleted with work on it that is not on main, and no person answered Delete about it`;
        }
        // A person closed the Item: its work is theirs to throw away. Their answer that closes it as a duplicate, on any machine's board, is a
        // person's close too (#337).
        if (i && (o.ledger.closesAsked.has(i.key) || o.ledger.duplicatesClosed.has(i.key))) continue;
        return `${lost.ref} was deleted with work on it that is not on main`;
      }
      return null;
    },
  },
  {
    id: "I5",
    why: "An agent's leftovers do not travel: a session never starts in a worktree with another Item's uncommitted files.",
    check(o) {
      return first(o.started, (s) => {
        const tree = o.git.worktrees.find((t) => t.workspace === s.request.workspace);
        return tree && tree.item !== s.item && (tree.dirty.length > 0 || tree.untracked.length > 0) ? `${s.item.split(":").pop()} started in a worktree with ${tree.item.split(":").pop()}'s files` : null;
      });
    },
  },
  {
    id: "I6",
    why: "Nothing outside Scope Soup's own: branches, tags and stashes Scope Soup did not create, also those a person makes while an Item runs, are never touched, nor reported as an agent's (#236).",
    check(o, _prev, memo) {
      // Every ref and stash entry of a person's seen so far.
      const seen = (memo.persons ??= {}) as Record<string, string>;
      for (const [ref, madeBy] of o.git.owners) {
        if (madeBy.scopesoup || ref.startsWith("worktree:")) continue;
        const sha = ref.startsWith("refs/tags/") ? o.git.tags.get(ref.slice(10)) : o.git.branches.get(ref.slice(11));
        if (sha !== undefined) seen[ref] ??= sha;
      }
      for (const s of o.git.stash) if (!s.scopesoup) seen[`stash:${s.sha}`] ??= s.sha;
      for (const ref of Object.keys(seen)) {
        const there = ref.startsWith("stash:") ? o.git.stash.some((s) => `stash:${s.sha}` === ref) : ref.startsWith("refs/tags/") ? o.git.tags.has(ref.slice(10)) : o.git.branches.has(ref.slice(11));
        if (!there) return `${ref}, a person's, is gone`;
      }
      const named = o.events.find((e) => {
        if (!e.kind.startsWith("orchestrator.leftover_")) return false;
        const data = (e.data ?? {}) as Record<string, unknown>;
        return data.ref === "refs/stash" ? !!seen[`stash:${String(data.sha)}`] : typeof data.ref === "string" && !!seen[data.ref];
      });
      if (named) {
        const data = (named.data ?? {}) as Record<string, unknown>;
        return `${String(data.ref)} (${String(data.sha).slice(0, 7)}), a person's, was reported as an agent's leftover (${named.kind})`;
      }
      return null;
    },
  },
  // --- J. Backlog and To do (#221) ---
  {
    id: "J1",
    why: "Agents start only from To do (#221): no session starts on an Item in Backlog, and Scope Soup never chooses to triage one there again (#217). A person's Triage there is theirs: one triage runs, and the Item stays.",
    check(o, prev) {
      if (!prev) return null;
      for (const e of o.events) {
        const before = e.kind === "orchestrator.triage_again" && e.subject ? prevOf(prev, e.subject) : undefined;
        if (before && (before.card?.lane === "backlog" || before.item.backlog === true)) return `${before.id} is in Backlog and Scope Soup chose to triage it again`;
      }
      return first(o.started, (s) => {
        const id = s.item.split(":").pop();
        // In Backlog before the step, or read in Backlog during it (a claim reads the Item from the host before the start, #243) with
        // no person's move to Backlog in this step.
        const now = o.items.find((each) => each.key === s.item)?.item;
        const readInBacklog = now?.backlog === true && !o.requests.some((r) => r.item === id && r.body.lane === "backlog");
        if (prevOf(prev, s.item)?.card?.lane !== "backlog" && !readInBacklog) return null;
        // A person's Triage: on this board, or a pick on another machine's board that this machine carries out (#264).
        const asked = s.role === "triage" && [...o.ledger.requests, ...(o.requestsElsewhere ?? [])].some((r) => r.item === id && personTriage(r));
        return asked ? null : `a ${s.role} session started on ${id}, which was in Backlog`;
      });
    },
  },
  {
    id: "J2",
    why: "Only a person moves an Item into To do (#221): the lane itself, or what puts work under way, which is never in Backlog (a claim, a hand-back, Implement anyway).",
    check(o, prev) {
      if (!prev) return null;
      return first(o.items, (i) => {
        const before = prevOf(prev, i.key)?.card?.lane;
        if (i.card?.lane !== "todo" || before !== "backlog") return null;
        // Or a person moved its parent, and the answer says it came along (#362): also when the parent's own move is asked of the machine
        // that works on it (202), as this board moves the children itself.
        const cameAlong = (r: { response?: unknown }): boolean => ((r.response as { children?: { moved?: string[] } } | null | undefined)?.children?.moved ?? []).includes(i.id);
        const moved = o.requests.some((r) => (r.item === i.id ? r.status === 200 && personIntoTodo(r) : (r.status === 200 || r.status === 202) && movedTo(r) === "todo" && cameAlong(r)));
        return moved ? null : `${i.id} moved from Backlog to To do with no person's move`;
      });
    },
  },
  {
    id: "J3",
    why: "Nothing an agent creates lands in To do; new Items land in Backlog unless a person files them in To do (#221).",
    check(o, prev, memo) {
      // New is new to the run: an Item read back after the store was lost was seen before.
      const seen = (memo.seen ??= {}) as Record<string, true>;
      const before = { ...seen };
      for (const i of o.items) seen[i.key] = true;
      if (!prev) return null;
      return first(o.items, (i) => {
        if (before[i.key] || prevOf(prev, i.key) || i.card?.lane !== "todo") return null;
        const filed = o.requests.some((r) => r.status === 200 && r.path === "/api/items" && r.body.todo === true)
          // A new Item of a restructuring a person accepted, on any machine's board, lands where the Item they restructured is.
          || [...(o.ledger.restructured?.values() ?? [])].some((each) => each.writes.some((write) => write.id === i.id && !write.before));
        return filed ? null : `${i.id} is new and landed in To do`;
      });
    },
  },
  {
    id: "M1",
    why: "In progress is work to start first: a free slot never starts a triage on a To do Item while a ready In progress Item (state doing, held by no one, no job, not blocked, not asking) waits for its triage (#379).",
    check(o, prev) {
      if (!prev) return null;
      return first(o.started.filter((s) => s.role === "triage"), (s) => {
        const x = prevOf(prev, s.item);
        if (!x || x.item.state !== "todo" || x.job) return null;
        const ready = (i: ItemObs): boolean => {
          const w = i.item;
          return w.state === "doing" && !w.holder && !i.job && i.live.length === 0 && !w.backlog && !w.needsDecision && i.w.kind === "not-started";
        };
        const waiting = prev.items.find((i) => i.key !== s.item && ready(i) && !o.started.some((each) => each.item === i.key));
        return waiting ? `a triage started on ${x.id}, in To do, while ${waiting.id} waits in In progress for one` : null;
      });
    },
  },
  {
    id: "J5",
    why: "A parent's move takes its open children with it: after a person moves a parent to To do or Backlog, no idle open child is left behind it (in Backlog behind a parent in To do, in To do or Blocked behind a parent in Backlog), unless a person holds it. Work under way is never moved, so a running child is never behind (#362). A move to To do that only drops the work of a parent in Backlog leaves the parent there, and moves no child (#390).",
    check(o) {
      return first(o.requests.filter((r) => r.status === 200 && r.item), (r) => {
        const to = movedTo(r);
        const parent = to ? o.items.find((each) => each.id === r.item) : undefined;
        if (!to || !parent) return null;
        // Where the parent ended up. The host is read too: a lane edit whose read-back is lost is in To do there before the store says so.
        if (to === "todo" && parent.item.backlog && (!parent.host || parent.host.backlog)) {
          const went = ((r.response as { children?: { moved?: string[] } } | null | undefined)?.children?.moved ?? [])[0];
          return went ? `${parent.id} stayed in Backlog at its move at step ${r.step}, and its child ${went} went to To do` : null;
        }
        const left = o.items.find((child) => child.item.parent && refKey(child.item.parent) === parent.key && !isClosed(child)
          && !(child.item.holder && !child.item.holder.actor.bot)
          // Behind a parent in Backlog: any idle child out of Backlog, one that waits in Blocked on blockers or children of its own too (#386).
          && (to === "todo" && child.card?.lane === "backlog" && child.w.kind !== "session" || to === "backlog" && !child.item.backlog && (child.card?.lane === "todo" || child.card?.lane === "blocked") && !child.job));
        return left ? `${parent.id} was moved to ${to} at step ${r.step}, and its open child ${left.id} stayed ${to === "backlog" ? "in To do" : "in Backlog"}` : null;
      });
    },
  },
  // --- K. Links between Items and the hierarchy (#365, #368) ---
  {
    id: "K1",
    why: "A link triage names is only a proposal: no Item is blocked by, related to, in conflict with or a duplicate of another before a person put the link there or accepted it (#368).",
    check(o, prev, memo) {
      const accepted = linksAccepted(o, prev, memo);
      if (!prev) return null;
      return first(o.items, (i) => {
        const before = prevOf(prev, i.key);
        if (!before) return null;
        const had = new Set(linkWords(before.item));
        const gained = linkWords(i.item).find((words) => !had.has(words) && !accepted[`${i.id} ${words}`]);
        return gained ? `${i.id} gained the link "${gained}" that no person made or accepted` : null;
      });
    },
  },
  {
    id: "K3",
    why: "A link change a person's page answered with OK is on the host: what it added is there (an edit that removes and adds the same link keeps it), and what it only removed is gone (#368).",
    check(o) {
      const answered = o.requests.filter((r) => r.path === "/api/item/link" && r.status === 200);
      const idOf = (r: (typeof answered)[number]): string => r.item ?? String(r.body.ref ?? "").split(":").pop()!;
      const same = (a: { from: string; type: string; to: string } | null, b: { from: string; type: string; to: string } | null): boolean => !!a && !!b && a.from === b.from && a.type === b.type && a.to === b.to;
      // Requests of one step may run at the same time (#377): one that undoes another's change in the same step is not checked against it.
      const undone = (r: (typeof answered)[number], link: { from: string; type: string; to: string }, side: "add" | "remove"): boolean =>
        answered.some((other) => other !== r && same(keptLink(idOf(other), other.body[side === "add" ? "remove" : "add"]), link));
      return first(answered, (r) => {
        const id = idOf(r);
        const added = keptLink(id, r.body.add);
        const removed = keptLink(id, r.body.remove);
        if (added && undone(r, added, "add")) return null;
        if (removed && undone(r, removed, "remove")) return null;
        if (added && !onHost(o, added)) return `${id}'s link "${added.from} ${added.type} ${added.to}" was answered as added, but the host does not have it`;
        const keeps = same(added, removed);
        if (removed && !keeps && onHost(o, removed)) return `${id}'s link "${removed.from} ${removed.type} ${removed.to}" was answered as removed, but the host still has it`;
        return null;
      });
    },
  },
  {
    id: "K4",
    why: "A triage's link a person accepted is on the host once the answer is taken, or why not is said in an event and the Item does not go on as if it were: it parks for a person before any step past triage (#368).",
    check(o, prev, memo) {
      if (!prev) return null;
      // Accepted links not on the host, by Item: until they are there, or the Item parks for a person or leaves its job, it does not go on.
      const owed = (memo.notWritten ??= {}) as Record<string, { from: string; type: string; to: string }[]>;
      const wentOn = first(Object.keys(owed), (id) => {
        const i = o.items.find((each) => each.id === id);
        const at = i?.job?.at;
        if (!i || !at || isClosed(i) || at.kind === "parked" || owed[id]!.every((link) => onHost(o, link))) {
          delete owed[id];
          return null;
        }
        const step = at.kind === "hand-over" || at.kind === "merged" ? at.step : at.kind;
        return step === "triage" ? null : `${id} went on to ${step} without its accepted link "${owed[id]![0]!.from} ${owed[id]![0]!.type} ${owed[id]![0]!.to}" on the host, and no person was asked`;
      });
      if (wentOn) return wentOn;
      return first(o.requests.filter((r) => r.path === "/api/rewrite" && r.status === 200 && Array.isArray(r.body.answers)), (r) => {
        const id = r.item ?? String(r.body.ref ?? "").split(":").pop()!;
        const rewrite = parkedRewrite(prevOf(prev, `${o.host}:work:${id}`)?.job);
        const answers = r.body.answers as unknown[];
        const said = o.events.some((e) => e.subject === `${o.host}:work:${id}` && (e.kind === "orchestrator.link_refused" || e.kind === "orchestrator.host_write_failed"));
        const missing = (rewrite?.questions ?? []).flatMap((question, index) => {
          const link = (question as { link?: { type: string; item: { id: string } } }).link;
          const answer = typeof answers[index] === "string" ? (answers[index] as string) : "";
          if (!link || !(picks(answer, "Accept") || (question.stopsOn !== undefined && picks(answer, question.stopsOn)))) return [];
          const kept = keptLink(id, { type: link.type, item: link.item.id })!;
          return onHost(o, kept) ? [] : [kept];
        });
        if (missing.length > 0) owed[id] = missing;
        return missing.length > 0 && !said ? `${id}'s accepted link "${missing[0]!.from} ${missing[0]!.type} ${missing[0]!.to}" is not on the host, and no event says why` : null;
      });
    },
  },
  {
    id: "K6",
    why: "A parent waits on its open children as on its blockers (#386): no session of its starts while a child of it is open, before and after the step; only a person's Triage pick runs anyway (#156). Its work starts like any Item's once they are done.",
    check(o, prev) {
      if (!prev) return null;
      const openChild = (items: readonly ItemObs[], parent: string): string | undefined =>
        items.find((child) => child.item.parent && refKey(child.item.parent) === parent && !isClosed(child))?.id;
      return first(o.started, (s) => {
        const child = openChild(prev.items, s.item);
        if (!child || openChild(o.items, s.item) === undefined) return null;
        const id = s.item.split(":").pop();
        const asked = s.role === "triage" && [...o.requests, ...o.ledger.requests, ...(o.requestsElsewhere ?? [])].some((r) => r.item === id && personTriage(r));
        return asked ? null : `a ${s.role} session started on ${id} while its child ${child} is open`;
      });
    },
  },
  {
    id: "K2",
    why: "No Item is ever its own parent or ancestor: a parent that would make a loop is refused before anything is written (#365).",
    check(o) {
      const loop = ringIn(new Map(o.items.map((i) => { const parent = (i.host ?? i.item).parent?.id; return [i.id, parent === undefined ? [] : [parent]]; })));
      return loop ? `${loop} is in a loop of parents` : null;
    },
  },
  // --- L. A person's size and paths, and assigning (#369, #370) ---
  {
    id: "L1",
    why: "Triage's size never holds an Item against a person's: no Item stays held for a split once a person's size for it is small or medium, on the board it was set on at once, and on every other board at the first tick that reads it (#369).",
    check(o, prev) {
      return first(o.items, (i) => {
        if (!heldForSplit(i.job)) return null;
        const person = personScope(logOf(i.item));
        if (!person || person.size === "large") return null;
        // The board it was set on lets it go at once, unless it said why not (its question could not be answered in the log).
        const setHere = o.requests.some((r) => r.path === "/api/item/scope" && r.status === 200 && (r.item ?? "") === i.id && r.body.size === person.size
          && !/stays held/.test(String((r.response as { message?: unknown } | null)?.message ?? "")));
        // A tick that read the person's line (this board's store had it before the tick) lets the park go. Not when it could not write
        // (the remote is down, a write failed), nor on a tick that leaves the job alone by design: a session or a person's chat turn on
        // it, work only here waiting to be pushed, a To do pick whose going waits, or a question another machine asked about the park.
        const before = prev ? prevOf(prev, i.key) : undefined;
        const read = before ? personScope(logOf(before.item)) : undefined;
        const others = (i.item.openQuestions ?? []).some((q) => q.by.agent && !!q.by.machine && q.by.machine !== o.machine);
        const failed = o.events.some((e) => e.subject === i.key && /host_write_failed|push_failed|push_stuck|push_owed/.test(e.kind));
        const leftAlone = !!before?.job && (before.job.unpushed !== undefined || pickedFor(before.job, "todo") || before.live.length > 0 || i.live.length > 0);
        const ticked = o.action.kind === "tick" && read !== undefined && read.size !== "large" && !o.remote.down && !(prev?.remote.down ?? false) && !failed && !leftAlone && !others;
        return setHere || ticked ? `${i.id} is held for a split, but ${person.who} set its size to ${person.size}` : null;
      });
    },
  },
  {
    id: "L2",
    why: "An assign the board answered with OK is on the host: the person named holds the Item, and its card stayed where it was (#370, #379).",
    check(o, prev) {
      return first(o.requests.filter((r) => r.path === "/api/item/assign" && r.status === 200), (r) => {
        const id = r.item ?? String(r.body.id ?? "");
        const now = o.items.find((each) => each.id === id);
        if (!now) return null;
        const holder = (now.host ?? now.item).holder;
        const who = holder ? actorParts(holder.actor).who : "nobody";
        if (who !== r.body.to) return `${id} was answered as assigned to ${String(r.body.to)}, but the host says ${who} holds it`;
        const before = prev ? prevOf(prev, now.key) : undefined;
        // The assign's write reads what other machines' boards wrote since this machine last fetched: a lane or state edit among it moved
        // the card, not the assign (#485).
        const othersEdits = (item: ItemObs["item"] | undefined): number => (item?.log ?? []).filter((line) => line.kind === "edited" && !!o.machine && line.by.machine !== o.machine).length;
        if (before && othersEdits(now.item) > othersEdits(before.item)) return null;
        if (before && (!!before.item.backlog !== !!now.item.backlog || before.item.state !== now.item.state)) return `assigning ${id} moved its card`;
        return null;
      });
    },
  },
  // --- N. Drafts agents propose (#339) ---
  {
    id: "N1",
    why: "A draft an agent proposed is no work until a person approves it (#339): it gets no session and no agent's claim, whatever lane it is in, and its mark goes only by an Approve the server accepted (or its close).",
    check(o, _prev, memo) {
      const approved = (memo.approved ??= {}) as Record<string, true>;
      for (const r of [...o.requests, ...(o.requestsElsewhere ?? [])]) {
        // An Approve is the answer to the draft's question (`/api/answer` or `/api/answers`) the server accepted.
        const said = r.path === "/api/answer" ? [r.body.answer] : r.path === "/api/answers" && Array.isArray(r.body.answers) ? (r.body.answers as { answer?: unknown }[]).map((each) => each?.answer) : [];
        if (r.status === 200 && typeof r.body.ref === "string" && said.some((answer) => typeof answer === "string" && draftAction(answer) === "approve")) approved[r.body.ref] = true;
      }
      const worked = first(o.items, (i) => {
        if (!i.item.draft && !i.host?.draft) return null;
        if (i.live.length > 0) return `the draft ${i.id} has a ${i.live[0]!.role} session`;
        // The claim is read on the host, and so is the mark it is judged by: a draft approved and claimed on another machine's board is
        // still marked in this machine's store until it fetches (#485).
        const on = i.host ?? i.item;
        if (on.draft && on.holder?.actor.bot) return `the draft ${i.id} is claimed by ${on.holder.actor.name}`;
        return null;
      });
      if (worked) return worked;
      return first(o.items, (i) => (i.item.proposedBy && !i.item.draft && !isClosed(i) && !approved[i.key] ? `the draft ${i.id} is open and no draft any more, but no person approved it` : null));
    },
  },
  {
    id: "N3",
    why: "The same draft (same source Item and text) is made once, however often agents propose it (#339).",
    check(o) {
      const seen = new Map<string, string>();
      return first(o.items, (i) => {
        const by = i.item.proposedBy;
        if (!by) return null;
        const same = `${refKey(by.item)} ${by.id}`;
        const before = seen.get(same);
        seen.set(same, i.id);
        return before ? `${before} and ${i.id} are the same draft from ${by.item.id}, made twice` : null;
      });
    },
  },
  // --- O. Restructurings a person accepted (#395) ---
  {
    id: "O1",
    why: "Each operation of an accepted restructuring happens exactly once, whatever broke halfway, and nothing else is written for it; an edit replaces only the text it was made on (#395), and is made again only over a person's newer text that someone chose to replace.",
    check(o) {
      // Also one that reached the remote later than it was made.
      const marked = new Map<string, string>();
      for (const item of o.ledger.restructured ? o.hostRead?.items.values() ?? [] : []) {
        const line = /^Item \S+ of restructuring \S+ of \S+\.$/m.exec(item.body ?? "")?.[0];
        if (line && marked.has(line)) return `${marked.get(line)} and ${item.ref.id} are both "${line}"`;
        if (line) marked.set(line, item.ref.id);
      }
      for (const [id, each] of o.ledger.restructured ?? []) {
        if (each.step !== o.step) continue;
        const wrong = writtenWrong(o, id, each);
        if (wrong) return `the restructuring ${id} of ${each.item}: ${wrong}`;
      }
      return null;
    },
  },
  {
    id: "O2",
    why: "A restructuring closes no Item with a session running on it, or with commits, here or pushed, that are not on main (#386, #395).",
    check(o, prev) {
      for (const each of o.ledger.restructured?.values() ?? []) {
        if (each.step !== o.step) continue;
        for (const write of each.now) {
          if (write.after.state !== "abandoned" || write.before?.state === "abandoned") continue;
          const was = prev?.items.find((item) => item.id === write.id);
          if (!was || isClosed(was)) continue;
          if (was.live.length > 0) return `it closed ${write.id} with a ${was.live[0]!.role} session on it`;
          for (const [where, all] of [["branch", prev!.git.branches], ["pushed branch", prev!.git.pushed]] as const) {
            const head = all.get(`scopesoup/${write.id}`);
            if (head && prev!.git.contains(head, prev!.git.main) === false) return `it closed ${write.id}, whose ${where} has commits that are not on main`;
          }
        }
      }
      return null;
    },
  },
  {
    id: "O3",
    why: "A restructuring shown without problems can be finished when nothing but the connection changes: the check passes nothing the writes refuse (#395).",
    check(o) {
      for (const [id, each] of o.ledger.restructured ?? []) if (each.step === o.step && each.stuck) return `the restructuring ${id} of ${each.item} was shown without problems and cannot be finished: ${each.stuck}`;
      return null;
    },
  },
  {
    id: "O4",
    why: "A restructuring that moves text never takes it from the Item that gives it while the Item that gets it lacks it (#395).",
    check(o) {
      const host = o.hostRead?.items;
      const lines = textLines;
      for (const [id, each] of o.ledger.restructured ?? []) {
        if (each.step !== o.step) continue;
        for (const { id: giver, before, after } of each.writes) {
          const kept = new Set(lines(after.body));
          // What the page warned of: a person's own list that takes a moved text out of the Item that gives it and puts it nowhere (#438).
          const warned = new Set(each.proposed ? each.lists.filter((list) => JSON.stringify(list) !== JSON.stringify(each.proposed)).flatMap((list) => lostText(each.proposed!, list, (item) => (item === giver ? before?.body : undefined))).filter((lost) => lost.item === giver).map((lost) => lost.text) : []);
          for (const line of lines(before?.body)) {
            // A new Item's own marker line is no text: it is broken where another Item gets it.
            if (/^Item \S+ of restructuring /.test(line)) continue;
            if (kept.has(line) || !each.lists.flat().some((op) => (op.op === "create" || op.op === "edit") && op.item !== giver && lines(op.description).includes(line))) continue;
            const given = each.writes.some((write) => write.id !== giver && lines(write.after.body).includes(line)) || [...(host?.values() ?? [])].some((item) => item.ref.id !== giver && lines(item.body).includes(line));
            if (!given && !warned.has(line)) return `the restructuring ${id} of ${each.item} took "${line}" from ${giver}, and no Item it goes to has it`;
          }
        }
      }
      return null;
    },
  },
  {
    id: "R1",
    why: "A person's review waits only on a change the agent reviewer approved, at the revision it approved (#462).",
    check(o) {
      return first(o.items, (i) => {
        if (parkedOf(i.job)?.as !== "needs-review" || isClosed(i)) return null;
        const job = i.job!;
        if (job.review?.verdict !== "approve" || job.review.findings.some((finding) => finding.severity === "must")) return `${i.id} waits for a person's review of a change its reviewer did not approve`;
        if (!job.reviewedHead) return `${i.id} waits for a person's review, but its job names no reviewed revision`;
        return null;
      });
    },
  },
  {
    id: "R2",
    why: "Where a person reviews every approved change, the merge queue takes only a revision a person approved after the reviewer did: their Approve (on any board, or on the host), or their Merge queue pick (#462).",
    check(o, prev, memo) {
      const approved = (memo.approved ??= {}) as Record<string, string[]>;
      const add = (key: string, sha: string): void => {
        const list = (approved[key] ??= []);
        if (!list.includes(sha)) list.push(sha);
      };
      // A person's Merge queue pick on this board, or their Approve of the review it waited for: for the revision the reviewer approved then.
      for (const r of o.requests) {
        if (r.status !== 200 || r.item === undefined) continue;
        const before = prev?.items.find((each) => each.key.endsWith(`:${r.item}`));
        const head = before?.job?.reviewedHead;
        if (!head) continue;
        const approves = r.path === "/api/answer" && parkedOf(before!.job)?.as === "needs-review" && picks(String(r.body.answer ?? ""), "Approve");
        if (approves || (r.path === "/api/item/move" && r.body.to === "merge-queue")) add(before!.key, head);
      }
      // A person's Approve as the Item's shared record has it, given on any machine's board or on the host (#482): for the
      // revision of the newest review line before the person's review was asked.
      for (const i of o.items) {
        const reviewedBefore = (log: readonly LogRecord[], at: number): string | undefined => {
          const line = log.filter((each) => each.kind === "review" && each.by.agent && Date.parse(each.at) <= at).at(-1);
          return typeof line?.fields.sha === "string" ? line.fields.sha : undefined;
        };
        const log = i.item.log ?? [];
        for (const answer of log) {
          if (answer.kind !== "answer" || answer.by.agent || !picks(String(answer.fields.answer ?? ""), "Approve")) continue;
          const asked = log.find((q) => q.kind === "question" && q.fields.parked === "needs-review" && ((typeof answer.fields.toSet === "string" && q.fields.set === answer.fields.toSet) || (typeof answer.fields.to === "string" && Date.parse(answer.fields.to) === Date.parse(q.at))));
          const sha = asked && reviewedBefore(log, Date.parse(asked.at));
          if (sha) add(i.key, sha);
        }
        const record = i.item.hostRecord?.log ?? [];
        for (const answer of i.item.answers ?? []) {
          if (!answer.review || !answer.askedAt || !picks(answer.answer, "Approve")) continue;
          const sha = reviewedBefore(record, Date.parse(answer.askedAt));
          if (sha) add(i.key, sha);
        }
      }
      if (!o.personReviews || !prev) return null;
      return first(o.items, (i) => {
        const was = prevOf(prev, i.key)?.job;
        // What the queue took, not what was reviewed: a commit while it waited (a chat turn, a push) is not what the person approved.
        if (!i.job?.queued || was?.queued !== undefined) return null;
        return approved[i.key]?.includes(i.job.queued) ? null : `${i.id} went into the merge queue at ${i.job.queued.slice(0, 7)}, which no person approved after its reviewer did`;
      });
    },
  },
  {
    id: "R6",
    why: "The merge queue takes only a revision that a reviewer read and approved, on any machine, with its newest verdict there (with review roles, each role's), whatever asked for its hand-over: an answer, a pick, a restart, a level raised since (#591).",
    check(o, prev) {
      return first(o.items, (i) => {
        const queued = i.job?.queued;
        if (!queued || prevOf(prev, i.key)?.job?.queued === queued) return null;
        // The newest verdict on that revision, each role's where there are roles.
        const newest = new Map<string, boolean>();
        const ended = [o.ledger.ended, ...(o.endedElsewhere ?? [])].flat().sort((a, b) => a.step - b.step);
        for (const e of ended) if (e.item === i.key && e.approved !== undefined && e.head === queued) newest.set(e.reviewer ?? "", e.approved);
        const wanted = o.reviewers ? SIM_REVIEWERS.map((role) => role.name) : [""];
        return wanted.every((role) => newest.get(role) === true) ? null : `${i.id} went into the merge queue at ${queued.slice(0, 7)}, a revision no reviewer approved`;
      });
    },
  },
  {
    id: "R3",
    why: "With review roles, a round's verdict is every role's on the same revision (#463): it passes only when each role passed, and the Item's log holds each role's verdict before the round's.",
    check(o) {
      if (!o.reviewers) return null;
      return first(o.items, (i) => {
        const log = i.item.log ?? [];
        let since = 0;
        for (let n = 0; n < log.length; n++) {
          const line = log[n]!;
          if (line.kind !== "review" || line.by.agent !== true) continue;
          // The roles' newest verdicts on the round's revision since the round before.
          const verdicts = new Map<string, unknown>();
          for (const each of log.slice(since, n)) if (each.kind === "reviewer" && each.fields.sha === line.fields.sha) verdicts.set(String(each.fields.reviewer), each.fields.verdict);
          since = n + 1;
          const missing = SIM_REVIEWERS.filter((role) => !verdicts.has(role.name)).map((role) => role.name);
          if (missing.length > 0) return `${i.id}'s review of ${String(line.fields.sha).slice(0, 7)} has no verdict of ${missing.join(", ")} before it`;
          const all = [...verdicts.values()].every((verdict) => verdict === "pass");
          if ((line.fields.verdict === "pass") !== all) return `${i.id}'s review of ${String(line.fields.sha).slice(0, 7)} is "${String(line.fields.verdict)}", but its roles said ${[...verdicts].map(([role, verdict]) => `${role} ${String(verdict)}`).join(", ")}`;
        }
        return null;
      });
    },
  },
  {
    id: "R5",
    why: "A person's In review pick holds for the whole round of review roles (#463): while the roles' verdicts of a round under way are kept, the pick is not taken, unless a person changed the job; so no level's no-review path skips the other roles or drops a finding.",
    check(o, prev) {
      if (!prev) return null;
      return first(o.items, (i) => {
        const was = prevOf(prev, i.key)?.job;
        if (!i.job || pickedFor(was, "in-review") === undefined || pickedFor(i.job, "in-review") !== undefined || !(i.job.reviewers?.length)) return null;
        if (o.requests.some((r) => r.status === 200 && r.item !== undefined && i.key.endsWith(`:${r.item}`))) return null;
        return `${i.id}'s In review pick was taken while its round of review roles is under way (${i.job.reviewers.map((each) => each.role || "the one reviewer").join(", ")} done)`;
      });
    },
  },
  {
    id: "R4",
    why: "With review roles, every review session is one role's, on that role's model; parallel ones see only the Item and the diff, no earlier session (#463).",
    check(o) {
      if (!o.reviewers) return null;
      return first(o.started, (s) => {
        if (s.role !== "review" || s.request.chat) return null;
        const role = SIM_REVIEWERS.find((each) => each.name === s.request.reviewer?.name);
        if (!role) return `a review of ${s.item.split(":").pop()} started as no review role's`;
        if ((s.request.model ?? undefined) !== role.model) return `the ${role.name} review of ${s.item.split(":").pop()} started on ${s.request.model ?? "the reviewer's model"}, not its own`;
        if (o.reviewers === "parallel" && (s.request.vars.history ?? "") !== "") return `the parallel ${role.name} review of ${s.item.split(":").pop()} was shown earlier sessions`;
        return null;
      });
    },
  },
  // --- Q. Questions asked again (#489) ---
  {
    id: "Q1",
    why: "A question a person answered is not asked again on the same Item while the answer stands (#489), as the asking machine knew it: not because the park it was asked in was replaced by another (a link proposal withdrawn). The same question is the same words of an agent's decision (a triage's or an implementor's; several decisions of one triage are all asked by design), a link or duplicate proposal aside (asked again after a reject by design); Scope Soup's own questions on the work as it is (a person's review, an escalation) are asked again for each new state of the work. The answer stands while the Item's text is the text it was given on, and until the Item's state changes (closed, reopened), a person restarts its work (Triage, To do, Backlog) or rejects a triage's rewrite.",
    check(o, prev, memo) {
      const seen = (memo.seen ??= {}) as Record<string, true>;
      const me = o.machine ?? "laptop-a";
      return first(o.items, (i) => {
        const log = i.host?.log ?? [];
        for (const line of log) {
          if (line.kind !== "question" || !line.by.agent) continue;
          const id = `${i.key}|${line.at}|${String(line.fields.question)}`;
          if (seen[id]) continue;
          seen[id] = true;
          // What this machine knew before the step: only its own questions, and only one it asked in this step.
          if (!prev || (line.by.machine ?? me) !== me) continue;
          // Several decisions of one triage are all asked, a recorded answer or not (only a single one is answered from it).
          const set = line.fields.set;
          if (!Array.isArray(line.fields.asks) && log.some((other) => other !== line && other.kind === "question" && other.by.agent && set !== undefined && other.fields.set === set)) continue;
          const found = answerStanding(i.host!, log, prev.answers.filter((answer) => !answersLine(answer, line, log)), asksOf(line.fields));
          if (found) return `${i.id}: "${found.question}" was asked again at ${line.at}, though ${found.by} answered it at ${found.at} ("${found.answer}") and nothing since made that stale`;
        }
        return null;
      });
    },
  },
];

const strOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
/** A triage's proposal (a link or a duplicate) or Scope Soup's own question on a rewrite: asked again after a reject by design (Q1). */
const isProposal = (text: string): boolean => /^Triage proposes a link: |^Triage found \S+ a duplicate of |^Triage(?: rewrite)?, round \d+/.test(text);
/**
 * The decisions a question line asks a person (Q1): a rewrite's questions (`asks`), or the line's own question when an agent's decision
 * parked it (needs-decision, with options). Proposals aside, and Scope Soup's own words about the work as it is (a person's review, an
 * escalation, a branch), which it asks again for each new state of the work.
 */
const asksOf = (fields: Record<string, unknown>): string[] => {
  if (Array.isArray(fields.asks)) return fields.asks.map(strOf).filter((each) => each !== "" && !isProposal(each));
  const decision = fields.parked === "needs-decision" && Array.isArray(fields.options) && fields.options.length > 0 && fields.branch === undefined && fields.rewrite === undefined && fields.proposal === undefined;
  const question = strOf(fields.question);
  return decision && question !== "" && !isProposal(question) ? [question] : [];
};

/**
 * A person's answer on the Item to one of `asked` that stands (Q1): given on the Item's text as it is now, with no line since (at its time or
 * later: the clocks of two machines and an answer's whole seconds do not order lines of one instant) that changes the Item's state, restarts
 * its work, or rejects a triage's rewrite.
 */
function answerStanding(item: WorkItem, log: readonly LogRecord[], answers: readonly RecordedAnswer[], asked: readonly string[]): RecordedAnswer | undefined {
  const hash = itemTextHash(item);
  const ends = (line: LogRecord): boolean => {
    if (line.kind === "edited") return line.fields.restart !== undefined || line.fields.state !== undefined || (Array.isArray(line.fields.changed) && line.fields.changed.includes("state"));
    return line.kind === "answer" && !line.by.agent && /^Rejected/.test(strOf(line.fields.answer));
  };
  return answers.find((answer) => refKey(answer.subject) === refKey(item.ref) && answer.textHash === hash && asked.includes(strOf(answer.question))
    && !log.some((line) => ends(line) && Date.parse(line.at) >= Date.parse(answer.at)));
}

/**
 * Whether `answer` answers the question line `asked` itself (Q1): by the park's set it was given to, or by its answer line in the log naming
 * that line or its set. A line written late (owed in the outbox) may reach the log after a person answered it from the job.
 */
function answersLine(answer: RecordedAnswer, asked: LogRecord, log: readonly LogRecord[]): boolean {
  const set = asked.fields.set;
  if (set !== undefined && answer.set === set) return true;
  return log.some((line) => line.kind === "answer" && !line.by.agent && strOf(line.fields.answer) === answer.answer.trim()
    && ((set !== undefined && line.fields.toSet === set) || (typeof line.fields.to === "string" && Date.parse(line.fields.to) === Date.parse(asked.at))));
}

/** What is wrong with what was written for a restructuring: read from the Items' files as each write left them, not from Scope Soup's own record. */
function writtenWrong(o: Observation, id: string, restructured: Restructured): string | null {
  const linkWords = (item: string, type: string, to: string): string => `${type} ${(type === "related" || type === "conflictsWith" ? [item, to].sort() : [item, to]).join(" ")}`;
  const marker = new RegExp(`^Item (\\S+) of restructuring ${id} of `, "m");
  const names = new Map<string, string>();
  const times = new Map<string, number>();
  /** The place in `writes` of the last write that did it. */
  const places = new Map<string, number>();
  const listed = restructured.lists.flat();
  // Made first, so a link to a new Item reads by its name.
  for (const write of restructured.writes) if (!write.before) names.set(write.id, marker.exec(write.after.body)?.[1] ?? write.id);
  const name = (item: string): string => names.get(item) ?? item;
  /** The links a write added and removed, and its Item's new state. */
  const linksAndState = ({ id: item, before, after }: ItemWrite): string[] => {
    const it = name(item);
    const links = (fields: typeof after | undefined): Set<string> => new Set([
      ...(fields?.parent ? [linkWords(it, "parent", name(fields.parent))] : []), ...(fields?.blockedBy ?? []).map((to) => linkWords(it, "blockedBy", name(to))),
      ...(fields?.related ?? []).map((to) => linkWords(it, "related", name(to))), ...(fields?.conflictsWith ?? []).map((to) => linkWords(it, "conflictsWith", name(to))),
      ...(fields?.duplicateOf ? [linkWords(it, "duplicateOf", name(fields.duplicateOf))] : []),
    ]);
    const had = links(before);
    const has = links(after);
    return [
      ...[...has].filter((each) => !had.has(each)).map((each) => `link ${each}`), ...[...had].filter((each) => !has.has(each)).map((each) => `unlink ${each}`),
      ...(after.state !== (before?.state ?? "todo") ? [after.state === "abandoned" ? `close ${it}` : `${after.state} ${it}`] : []),
    ];
  };
  for (const [place, write] of restructured.writes.entries()) {
    const { id: item, before, after } = write;
    const it = name(item);
    const happened = (what: string): void => {
      times.set(what, (times.get(what) ?? 0) + 1);
      places.set(what, place);
    };
    if (!before) happened(`create ${it}`);
    else if (itemTextHash(before) !== itemTextHash(after)) {
      // Not a second time when a person wrote over the first one, and whoever accepted again chose to replace that newer text (checked below).
      const earlier = restructured.writes.slice(0, place).filter((each) => each.id === item && each.before && itemTextHash(each.before) !== itemTextHash(each.after));
      const newer = earlier.length > 0 && earlier.every((each) => itemTextHash(each.before!) !== itemTextHash(before) && itemTextHash(each.after) !== itemTextHash(before));
      if (!newer) happened(`edit ${it}`);
      if (!listed.some((op) => op.op === "edit" && op.item === it && op.seen === itemTextHash(before))) return `its edit of ${item} replaced a text it was not made on: ${before.body}`;
      if (`metaBranch:work:${item}` !== restructured.item && !restructured.on.has(`${item} ${itemTextHash(before)}`)) return `its edit of ${item} replaced a text that triage did not have when it started and nobody chose to replace: ${before.body}`;
    }
    linksAndState(write).forEach(happened);
  }
  const wanted = (op: RestructureOp): string[] => (op.op === "link" || op.op === "unlink" ? [`${op.op} ${linkWords(op.item, op.type, op.to)}`]
    : [`${op.op} ${op.item}`, ...(op.op === "close" && op.duplicateOf ? [`link ${linkWords(op.item, "duplicateOf", op.duplicateOf)}`] : [])]);
  const asked = new Set(listed.flatMap(wanted));
  for (const [what, count] of times) {
    if (!asked.has(what)) return `"${what}" was written, and no operation asks for it`;
    if (count > 1) return `"${what}" happened ${count} times`;
  }
  const host = o.hostRead?.items;
  if (restructured.over !== "done" || !host || o.remote.down) return null;
  const made = new Map([...names].map(([item, as]) => [as, item]));
  const now = (as: string) => host.get(`metaBranch:work:${made.get(as) ?? as}`);
  // What a person's own request undid after it was done is not done again.
  const undone = new Set((restructured.since ?? []).flatMap(({ after, writes }) => writes.flatMap((write) => [
    ...linksAndState(write).flatMap((what) => (what.startsWith("link ") ? [`un${what}`] : what.startsWith("unlink ") ? [what.slice(2)] : [])), ...(write.before?.state === "abandoned" && write.after.state !== "abandoned" ? [`close ${name(write.id)}`] : []),
  ]).filter((what) => (places.get(what) ?? Infinity) < after)));
  for (const op of restructured.lists.at(-1) ?? []) {
    if (undone.has(wanted(op)[0]!)) continue;
    const item = now(op.item);
    if (op.op === "create" || op.op === "edit") {
      if (!times.has(`${op.op} ${op.item}`)) return `it is done, and "${op.op} ${op.item}" never happened`;
    } else if (op.op === "close") {
      if (item?.state !== "abandoned" && item?.state !== "done") return `it is done, and ${op.item} is not closed`;
    } else {
      const to = now(op.to)?.ref.id ?? op.to;
      const there = (from: typeof item, end: string): boolean => (op.type === "parent" ? from?.parent?.id === end : op.type === "blockedBy" ? !!from?.blockedBy.some((each) => each.id === end) : !!from?.links?.some((each) => each.type === op.type && each.item.id === end));
      const linked = there(item, to) || ((op.type === "related" || op.type === "conflictsWith") && item !== undefined && there(now(op.to), item.ref.id));
      if (linked !== (op.op === "link")) return `it is done, and the link "${op.item} ${op.type} ${op.to}" is ${linked ? "still" : "not"} there`;
    }
  }
  return null;
}

/** The link a request names (`add` or `remove` of `/api/item/link`), as kept: on which Item, of which type, to which. Blocks is the other's Blocked by. */
function keptLink(id: string, value: unknown): { from: string; type: string; to: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const { type, item } = value as Record<string, unknown>;
  const to = typeof item === "string" ? item.split(":").pop()!.replace(/^#/, "") : "";
  if (typeof type !== "string" || !to) return null;
  // Blocks is the other's Blocked by, and Child the other's Parent (#386).
  return type === "blocks" ? { from: to, type: "blockedBy", to: id } : type === "child" ? { from: to, type: "parent", to: id } : { from: id, type, to };
}

/** Whether the Item `from` waits on `target` through open Items' blockers and open children. */
function waitsOnItem(o: Observation, from: string, target: string): boolean {
  const open = o.items.filter((i) => !isClosed(i));
  const seen = new Set([from]);
  for (const at of seen) {
    const on = [...(open.find((i) => i.key === at)?.item.blockedBy ?? []).map(refKey), ...open.filter((i) => i.item.parent && refKey(i.item.parent) === at).map((i) => i.key)];
    for (const key of on) if (open.some((i) => i.key === key)) seen.add(key);
  }
  return from !== target && seen.has(target);
}

/** Whether the host has the link (Related and Conflicts with read the same from either Item). */
function onHost(o: Observation, link: { from: string; type: string; to: string }): boolean {
  const words = (id: string): string[] => {
    const i = o.items.find((each) => each.id === id);
    return i ? linkWords(i.host ?? i.item) : [];
  };
  if (words(link.from).includes(`${link.type} ${link.to}`)) return true;
  return (link.type === "related" || link.type === "conflictsWith") && words(link.to).includes(`${link.type} ${link.from}`);
}

/** An Item's links to other Items as words (`blockedBy A-3`, `parent A-1`, `related A-4`): its blockers, its parent and the links its host keeps. */
function linkWords(work: { blockedBy: { id: string }[]; parent?: { id: string }; links?: { type: string; item: { id: string } }[] }): string[] {
  return [...work.blockedBy.map((each) => `blockedBy ${each.id}`), ...(work.parent ? [`parent ${work.parent.id}`] : []), ...(work.links ?? []).map((link) => `${link.type} ${link.item.id}`)];
}

/**
 * The links people made or accepted so far in the run (`<item> <type> <other>`), kept in the memo: a link added on an Item's page (Blocks
 * as the other's Blocked by), a hold of the State menu, and a link question of a triage's rewrite answered with Accept or with the answer
 * that closes it as a duplicate, by the questions the job was parked on before the step.
 */
function linksAccepted(o: Observation, prev: Observation | undefined, memo: Record<string, unknown>): Record<string, true> {
  const accepted = (memo.linksAccepted ??= {}) as Record<string, true>;
  const name = (value: unknown): string => (typeof value === "string" ? value.split(":").pop()!.replace(/^#/, "") : "");
  for (const r of [...o.requests, ...(o.requestsElsewhere ?? [])]) {
    if (r.status !== 200 && r.status !== 202) continue;
    const id = r.item ?? name(r.body.ref);
    const blockers = Array.isArray(r.body.blockedBy) ? r.body.blockedBy : [];
    if (r.path === "/api/item/pick" || r.path === "/api/item/edit") for (const each of blockers) accepted[`${id} blockedBy ${name(each)}`] = true;
    if (r.path === "/api/item/link" && typeof r.body.add === "object" && r.body.add !== null) {
      const add = r.body.add as Record<string, unknown>;
      if (add.type === "blocks") accepted[`${name(add.item)} blockedBy ${id}`] = true;
      else if (add.type === "child") accepted[`${name(add.item)} parent ${id}`] = true;
      else accepted[`${id} ${String(add.type)} ${name(add.item)}`] = true;
    }
    if (r.path === "/api/rewrite" && Array.isArray(r.body.answers)) {
      const rewrite = parkedRewrite(prevOf(prev, `${o.host}:work:${id}`)?.job);
      const answers = r.body.answers as unknown[];
      rewrite?.questions.forEach((question, index) => {
        const answer = typeof answers[index] === "string" ? (answers[index] as string) : "";
        const link = (question as { link?: { type: string; item: { id: string } } }).link;
        const stops = question.stopsOn !== undefined && picks(answer, question.stopsOn);
        if (link && (picks(answer, "Accept") || stops)) {
          if (link.type === "blocks") accepted[`${link.item.id} blockedBy ${id}`] = true;
          else accepted[`${id} ${link.type} ${link.item.id}`] = true;
        }
      });
    }
  }
  // A restructuring a person accepted: that only its own links are written is O1's.
  for (const { id, after } of restructuredNow(o)) {
    if (after.parent) accepted[`${id} parent ${after.parent}`] = true;
    if (after.duplicateOf) accepted[`${id} duplicateOf ${after.duplicateOf}`] = true;
    for (const type of ["blockedBy", "related", "conflictsWith"] as const) for (const to of after[type] ?? []) accepted[`${id} ${type} ${to}`] = true;
  }
  return accepted;
}

/** What was written in this step for a restructuring a person accepted (#395). */
function restructuredNow(o: Observation): Restructured["now"] {
  return [...(o.ledger.restructured?.values() ?? [])].flatMap((each) => (each.step === o.step ? each.now : []));
}

/** Where a person's request moves an Item (the move, a pick's steps, the lane edit): triage, todo or backlog; none for the other requests. */
function movedTo(r: { path: string; body: Record<string, unknown> }): "triage" | "todo" | "backlog" | undefined {
  const steps: Record<string, unknown>[] = r.path === "/api/item/pick" ? (Array.isArray(r.body.steps) ? (r.body.steps as Record<string, unknown>[]) : [])
    : r.path === "/api/item/move" ? [{ kind: "move", to: r.body.to }] : r.path === "/api/item/edit" && r.body.lane !== undefined ? [{ kind: "lane", lane: r.body.lane }] : [];
  const last = steps.filter((step) => (step.kind === "lane" && (step.lane === "backlog" || step.lane === "todo")) || (step.kind === "move" && (step.to === "todo" || step.to === "triage"))).at(-1);
  return last ? ((last.kind === "lane" ? last.lane : last.to) as "triage" | "todo" | "backlog") : undefined;
}

/** A person's request that takes an Item into To do (#221): the lane edit or pick, a claim, a hand-back, Implement anyway. */
function personIntoTodo(r: { path: string; body: Record<string, unknown> }): boolean {
  if (r.path === "/api/item/edit") return r.body.lane === "todo";
  if (r.path === "/api/item/claim" || r.path === "/api/item/handback") return true;
  if (r.path === "/api/item/move") return r.body.to === "implement";
  if (r.path === "/api/item/pick") {
    const steps = Array.isArray(r.body.steps) ? (r.body.steps as Record<string, unknown>[]) : [];
    return steps.some((step) => (step.kind === "lane" && step.lane === "todo") || step.kind === "claim" || (step.kind === "move" && step.to === "implement"));
  }
  return false;
}

/** A person's Triage on the board: the move, or a pick with that step (asked of another machine: 202). */
/**
 * The Item's newest settled review approved, after an implementor that said done and committed nothing (#386): Scope Soup may
 * then close it as done without a person. Another machine's review counts too, and any such one: this machine may read its close after
 * the Item went on there.
 */
function nothingLeftApproved(o: Observation, key: string): boolean {
  const steps = (list: Observation["ledger"]["ended"]) => list.filter((e) => e.item === key && e.settled && (e.role === "review" || e.role === "implement"));
  const approvedAt = (ended: Observation["ledger"]["ended"], at: number): boolean => ended[at]?.role === "review" && ended[at]!.approved === true && ended.slice(0, at).findLast((e) => e.role === "implement")?.nothing === true;
  const own = steps(o.ledger.ended);
  return approvedAt(own, own.length - 1) || (o.endedElsewhere ?? []).some((list) => {
    const ended = steps(list);
    return ended.some((_e, at) => approvedAt(ended, at));
  });
}

function personTriage(r: { path: string; status: number; body: Record<string, unknown> }): boolean {
  if (r.path === "/api/item/move") return r.status === 200 && r.body.to === "triage";
  if (r.path !== "/api/item/pick" || (r.status !== 200 && r.status !== 202)) return false;
  const steps = Array.isArray(r.body.steps) ? (r.body.steps as Record<string, unknown>[]) : [];
  return steps.some((step) => step.kind === "move" && step.to === "triage");
}

export const RULE_IDS = RULES.map((rule) => rule.id);
