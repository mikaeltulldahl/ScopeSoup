// The rules across machines of the multiplayer profile (`multi.ts`, #211 plan step 4): what holds between several Scope Soups on one
// meta remote. `final` rules are checked once, after every machine synced and stopped; the others after every step. Each check
// returns what is wrong in words, or null. The single-machine rules (`rules.ts`) are checked per machine besides these.
// With the Items on GitHub (#543) `remote` holds the issues, each with its state and text as an Item's file and its record as the log.

import { parseItem } from "../hosts/metaBranch/item.ts";
import { mapItems } from "../hosts/metaBranch/map.ts";
import { foldLog, parseLog } from "../hosts/metaBranch/log.ts";
import { REQUEST_TTL_MS, readRequests } from "../hosts/metaBranch/requests.ts";
import type { RecordedAnswer, ScopeSoupEvent, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { foldRecord } from "../hosts/records.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { answeredInLog, askOf, keepsOf, parkedOf } from "../orchestrator/jobs.ts";
import { workLines } from "../orchestrator/recover.ts";
import type { SessionRequest } from "../orchestrator/ports.ts";
import { WRAP_UP } from "../orchestrator/tick.ts";
import type { MetaFiles } from "./metaHost.ts";
import { recordOf } from "./waits.ts";
import type { Ledger, Request } from "./world.ts";

export interface MachineObs {
  name: string;
  /** The Items in this machine's store. */
  items: WorkItem[];
  /** The answers this machine acts on. */
  answers: RecordedAnswer[];
  /** The Items this machine has a live session on (one entry per session). */
  live: string[];
  events: ScopeSoupEvent[];
  ledger: Ledger;
  /** Every session started on this machine so far, with the step. */
  started: { step: number; request: SessionRequest }[];
  /** This machine's clock, in milliseconds. */
  now: number;
  down: boolean;
  /** This machine's jobs, by Item key. */
  jobs: Record<string, Job>;
  /** Ticks this machine ran with the meta remote up and no other machine's push due to get ahead of its swaps. */
  onlineTicks: number;
  /** This machine's local branches: name to head. */
  branches: ReadonlyMap<string, string>;
  /** Whether `ancestor` is reachable from `descendant` in the project's commits (shared by every clone). */
  contains(ancestor: string, descendant: string): boolean | null;
  /** The remote's main. */
  main: string;
  /** The step of this machine's last sync with the meta remote up. */
  syncedAt: number;
  /** The blockers this machine's tick and board read (an owed line too), by Item key: blocker ids, sorted. */
  blockers: Record<string, string[]>;
  /** The Items whose log this machine still owes lines, its outbox (written again by its ticks, #337 step 3). */
  owing: string[];
  /** Items whose job here owes session or question lines not written yet: it keeps its claim for them (#337). */
  owesJobLines: string[];
  /** Whether an answer given here is only in this machine's clone: it has not reached the remote yet. */
  waits?(answer: { item: string; text: string }): boolean;
  /** The step a request's writes reached the remote: its own, or a later one when it was made offline; `Infinity` while they wait. */
  reachedAt?(r: Request): number;
  /** Items this machine let go in its clone, by a line that has not reached the remote yet. */
  letGo?: string[];
}

export interface MultiObs {
  step: number;
  final: boolean;
  machines: MachineObs[];
  /** The Items' host; absent, the meta branch. */
  host?: "github";
  /** On GitHub: whether an answer's comment still stands there, as a person may delete it. */
  answerStands?(answer: { item: string; text: string }): boolean;
  /** The meta remote's files, by Item id. */
  remote: ReadonlyMap<string, MetaFiles>;
  requestLines: string[];
  /** Picks a board wrote as requests for another machine. */
  picks: { id: string; for: string; from: string; step: number; item: string }[];
  /** Items a person filed from another machine while one wrote. */
  filed: { key: string; step: number; title: string; body: string }[];
  /** The newest commit an agent made on each Item branch, on any machine, and that machine. */
  newestWork: ReadonlyMap<string, string>;
  newestOn?: ReadonlyMap<string, string>;
  /** The git remote's Item branches, by name: their heads. */
  remoteBranches?: ReadonlyMap<string, string>;
}

export interface MultiRule {
  id: string;
  why: string;
  /** Checked only at the end, after every machine synced and stopped. */
  final?: true;
  check(o: MultiObs, memo: Record<string, unknown>): string | null;
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
const idOf = (key: string): string => key.split(":").pop() ?? key;
const itemRef = (o: MultiObs, id: string): { host: string; kind: "work"; id: string } => ({ host: o.host ?? "metaBranch", kind: "work", id });

/** The machine whose agent holds the Item on the remote, and until when, as each host reads its lines; whether it stands is the caller's to say. */
function agentOn(o: MultiObs, id: string): { machine: string; until: number } | undefined {
  const { entries } = parseLog(o.remote.get(id)?.log ?? "");
  if (o.host === "github") {
    const claim = foldRecord(itemRef(o, id), entries.map(({ at, by, kind, data }) => ({ at, by, kind, fields: data }))).claim;
    return claim && { machine: claim.machine, until: Date.parse(claim.until) };
  }
  const { holder } = foldLog(parseLog(o.remote.get(id)?.log ?? ""));
  return holder?.by.agent === true && holder.by.machine && holder.until ? { machine: holder.by.machine, until: Date.parse(holder.until) } : undefined;
}

/** The Items with a question about splitting them open: questions are lines of the log, and comments on GitHub, as a machine has read them. */
function askSplit(o: MultiObs): string[] {
  const about = (question: string): boolean => /too large for one change/.test(question);
  if (o.host === "github") return [...o.remote.keys()].filter((id) => o.machines.some((m) => m.items.find((each) => each.ref.id === id)?.openQuestions?.some((each) => about(each.question))));
  return [...o.remote].filter(([, files]) => foldLog(parseLog(files.log)).openQuestions.some((each) => about(each.question))).map(([id]) => id);
}

/** What two machines must agree on about one Item once both have synced. */
function itemFace(item: WorkItem): Record<string, unknown> {
  return {
    state: item.state, title: item.title, body: squash(item.body ?? ""), backlog: item.backlog === true,
    holder: item.holder ? `${item.holder.actor.id}${item.holder.until ? ` until ${item.holder.until}` : ""}` : null,
    log: recordOf(item).map((line) => JSON.stringify([line.at, line.by, line.kind, line.fields])),
    openQuestions: (item.openQuestions ?? []).map((q) => q.at),
  };
}

/**
 * Whether `holder` lost the Item with its work under way (M3 allows a claim to lapse): its newest claim ran out unrenewed before
 * `taker`'s newest claim was written, it wrote no release after that claim in the file (a release means it let go, and pushed first), and the
 * remote's branch does not hold the work (so it was never pushed, and nothing a start could have read had it).
 */
function lapsedFor(o: MultiObs, m: MachineObs, id: string, holder: string, taker: string, branch: string, sha: string): boolean {
  const entries = parseLog(o.remote.get(id)?.log ?? "").entries;
  const newest = (machine: string): { at: number; until: number; line: number } | undefined => {
    let found: { at: number; until: number; line: number } | undefined;
    for (const entry of entries) {
      const until = entry.data.until;
      if (entry.kind === "claimed" && entry.by.agent && entry.by.machine === machine && typeof until === "string" && (!found || Date.parse(entry.at) >= found.at)) found = { at: Date.parse(entry.at), until: Date.parse(until), line: entry.line };
    }
    return found;
  };
  const theirs = newest(holder);
  const mine = newest(taker);
  if (!theirs || !mine || mine.at < theirs.until) return false;
  if (entries.some((entry) => entry.kind === "released" && entry.by.agent && entry.by.machine === holder && entry.line > theirs.line)) return false;
  const pushed = o.remoteBranches?.get(branch);
  return pushed === undefined || m.contains(sha, pushed) !== true;
}

/**
 * A held implementor's wrap-up (#5): its own session resumed in its own worktree to commit what it did and sum up, told to change
 * nothing else. It goes on with no answer and no other machine's work: the fresh implementor after it is told the answers and starts on
 * the branch as pushed (M6, M10 check that one).
 */
const wrapUp = (request: SessionRequest): boolean => request.resume !== undefined && request.message === WRAP_UP;

export const MULTI_RULES: MultiRule[] = [
  {
    id: "M1",
    final: true,
    why: "Convergence: after every machine synced and stopped, they agree on every Item's state, text, lane, holder and log, and on the answers they act on.",
    check(o) {
      const [first, ...rest] = o.machines;
      if (!first) return null;
      const faces = (m: MachineObs): Map<string, Record<string, unknown>> => new Map(m.items.map((item) => [refKey(item.ref), itemFace(item)]));
      const answers = (m: MachineObs, key: string): string[] => m.answers.filter((a) => refKey(a.subject) === key).map((a) => a.answer).sort();
      const mine = faces(first);
      for (const other of rest) {
        const theirs = faces(other);
        for (const key of new Set([...mine.keys(), ...theirs.keys()])) {
          const a = mine.get(key);
          const b = theirs.get(key);
          if (!a || !b) return `${idOf(key)} is in ${a ? first.name : other.name}'s store but not in ${a ? other.name : first.name}'s`;
          for (const field of Object.keys(a)) {
            if (JSON.stringify(a[field]) !== JSON.stringify(b[field])) return `${first.name} and ${other.name} disagree on ${idOf(key)}'s ${field}: ${JSON.stringify(a[field]).slice(0, 120)} against ${JSON.stringify(b[field]).slice(0, 120)}`;
          }
          const x = answers(first, key);
          const y = answers(other, key);
          const more = (these: string[], those: string[]): string[] => those.reduce((left, each) => (left.includes(each) ? left.toSpliced(left.indexOf(each), 1) : left), these);
          if (JSON.stringify(x) !== JSON.stringify(y)) return `the machines act on different answers on ${idOf(key)}: only ${first.name} has ${JSON.stringify(more(x, y).map((each) => each.slice(0, 120)))}, only ${other.name} ${JSON.stringify(more(y, x).map((each) => each.slice(0, 120)))}`;
        }
      }
      return null;
    },
  },
  {
    id: "M2",
    final: true,
    why: "No answer lost across machines: every answer a machine's server accepted is on the meta remote, in its Item's log, where the other machines read it.",
    check(o) {
      for (const m of o.machines) {
        for (const a of m.ledger.answers) {
          const files = o.remote.get(idOf(a.item));
          const quoted = JSON.stringify(a.text).slice(1, -1);
          if (!files || !files.log.includes(quoted)) return `the answer "${a.text.slice(0, 60)}" on ${idOf(a.item)}, accepted on ${m.name} at step ${a.step}, is not in the Item's log on the meta remote`;
        }
      }
      return null;
    },
  },
  {
    id: "M3",
    why: "One holder: an Item never has sessions running on two machines at once, unless one machine's claim ran out unrenewed (it was offline or did not tick) and another rightly took the Item after it.",
    check(o) {
      const where = new Map<string, Set<string>>();
      for (const m of o.machines) for (const key of m.live) (where.get(key) ?? where.set(key, new Set()).get(key)!).add(m.name);
      for (const [key, names] of where) {
        if (names.size < 2) continue;
        // Each machine's last claim on the meta remote. A machine whose claim ran out before another machine's newer claim was
        // written lost the Item rightly (claims lapse); it stops its session once it reads that (`renewClaims`).
        const last = new Map<string, { at: number; until: number }>();
        for (const line of (o.remote.get(idOf(key))?.log ?? "").split("\n")) {
          if (!line.trim()) continue;
          const entry = JSON.parse(line) as { at: string; kind: string; until?: string; by: { machine?: string; agent?: boolean } };
          if (entry.kind !== "claimed" || !entry.by.agent || !entry.by.machine || !entry.until) continue;
          last.set(entry.by.machine, { at: Date.parse(entry.at), until: Date.parse(entry.until) });
        }
        const lapsed = (name: string): boolean => {
          const mine = last.get(name);
          return !!mine && [...names].some((other) => other !== name && (last.get(other)?.at ?? -Infinity) >= mine.until);
        };
        const holding = [...names].filter((name) => !lapsed(name));
        if (holding.length > 1 || holding.length === 0) return `${idOf(key)} has sessions running on ${[...names].join(" and ")} at once`;
      }
      return null;
    },
  },
  {
    id: "M4",
    why: "A pick requested of another machine is carried out once, by that machine, and its answer reaches the meta remote; by the end every request reached in time is carried out.",
    check(o) {
      const taken = new Map<string, string[]>();
      for (const m of o.machines) {
        for (const e of m.events) {
          if (e.kind !== "orchestrator.pick_request_taken") continue;
          const id = String((e.data as Record<string, unknown> | undefined)?.request ?? "");
          (taken.get(id) ?? taken.set(id, []).get(id)!).push(m.name);
        }
      }
      for (const pick of o.picks) {
        const by = taken.get(pick.id) ?? [];
        if (by.length > 1) return `the pick ${pick.id.slice(0, 8)} on ${idOf(pick.item)} (asked of ${pick.for}) was taken ${by.length} times (${by.join(", ")})`;
        if (by.length === 1 && by[0] !== pick.for) return `the pick ${pick.id.slice(0, 8)} on ${idOf(pick.item)}, asked of ${pick.for}, was carried out by ${by[0]}`;
      }
      const answers = new Map<string, number>();
      for (const line of o.requestLines) {
        const fields = JSON.parse(line) as Record<string, unknown>;
        if ((fields.kind === "pick-done" || fields.kind === "pick-refused") && typeof fields.request === "string") answers.set(fields.request, (answers.get(fields.request) ?? 0) + 1);
      }
      for (const [id, n] of answers) if (n > 1) return `the pick ${id.slice(0, 8)} has ${n} answers on the meta remote`;
      if (!o.final) return null;
      const requests = readRequests(o.requestLines.join("\n"));
      for (const pick of o.picks) {
        const request = requests.find((r) => r.id === pick.id);
        if (request?.answer) continue;
        if ((taken.get(pick.id) ?? []).length > 0) return `${pick.for} carried out the pick ${pick.id.slice(0, 8)} on ${idOf(pick.item)}, but its answer is not on the meta remote, so other boards show it waiting`;
        const target = o.machines.find((m) => m.name === pick.for);
        const at = request ? Date.parse(request.at) : NaN;
        if (target && !Number.isNaN(at) && target.now - at < REQUEST_TTL_MS) return `the pick ${pick.id.slice(0, 8)} on ${idOf(pick.item)}, asked of ${pick.for} at step ${pick.step}, was never carried out though ${pick.for} fetched since`;
      }
      return null;
    },
  },
  {
    id: "M5",
    final: true,
    why: "No edit lost across machines: an Item's description on the meta remote is the last a person wrote or accepted on any machine.",
    check(o, memo) {
      void memo;
      const last = (memo.last ??= {}) as Record<string, { step: number; body: string; on: string }>;
      for (const [key, entry] of Object.entries(last)) {
        const files = o.remote.get(idOf(key));
        if (!files) continue;
        const body = /\n---\n([\s\S]*)$/.exec(files.itemMd)?.[1] ?? "";
        const item = o.machines[0]!.items.find((i) => refKey(i.ref) === key);
        const now = squash(item?.body ?? body);
        if (now !== squash(entry.body)) return `${idOf(key)}'s description is "${now.slice(0, 60)}", not the last a person wrote or accepted ("${squash(entry.body).slice(0, 60)}", on ${entry.on} at step ${entry.step})`;
      }
      return null;
    },
  },
  {
    id: "M6",
    why: "Answers travel: a session on any machine is told every answer given on any machine on its Item that reached the remote before it started.",
    check(o, memo) {
      const done = (memo.done ??= {}) as Record<string, number>;
      for (const m of o.machines) {
        const from = done[m.name] ?? 0;
        done[m.name] = m.started.length;
        for (const s of m.started.slice(from)) {
          if (wrapUp(s.request)) continue;
          const key = refKey(s.request.subject);
          // Line breaks aside, as B1: a prompt's history shows an answer of several lines (a reply on GitHub) on one.
          const flat = (text: string): string => squash(text.replace(/\\[nrt]/g, " "));
          const prompt = flat(JSON.stringify(s.request.vars) + (s.request.message ?? ""));
          for (const other of o.machines) {
            if (other === m) continue;
            const missing = other.ledger.answers.find((a) => a.item === key && a.step < s.step && !prompt.includes(flat(a.text)) && (o.answerStands?.(a) ?? true) && !other.waits?.(a));
            if (missing) return `the ${s.request.role} session on ${idOf(key)} on ${m.name} (step ${s.step}) is not told the answer "${missing.text.slice(0, 60)}" given on ${other.name} at step ${missing.step}`;
          }
        }
      }
      return null;
    },
  },
  {
    id: "M7",
    why: "Items appear only by a person's request on some machine (or as an agent's drafts, as E1), and never disappear from the meta remote.",
    check(o, memo) {
      const had = (memo.items as number | undefined) ?? o.remote.size;
      const made = o.machines.reduce((n, m) => n + m.ledger.requests.filter((r) => r.path === "/api/items" && r.status === 200).length, 0) + o.filed.length
        // Made by a restructuring a person accepted, on one list for all machines; O1 checks that each was made once.
        + [...(o.machines[0]?.ledger.restructured?.values() ?? [])].reduce((n, each) => n + each.writes.filter((write) => !write.before).length, 0);
      const madeBefore = (memo.made as number | undefined) ?? made;
      // An agent's draft names its source in its `created` line; one session may propose several, all made in one step (#665).
      const known = (memo.known as Set<string> | undefined) ?? new Set(o.remote.keys());
      const drafts = [...o.remote].filter(([id, file]) => !known.has(id) && parseLog(file.log).entries.some((line) => line.kind === "created" && line.by.agent === true && typeof line.data.draft === "string")).length;
      memo.known = new Set(o.remote.keys());
      memo.items = o.remote.size;
      memo.made = made;
      if (o.remote.size < had) return "an Item disappeared from the meta remote";
      // Filed by the racer inside a swap: its record lands a moment after its write, so one step of slack.
      if (o.remote.size - had > made - madeBefore + drafts + 1) return `${o.remote.size - had - (made - madeBefore) - drafts} Item(s) appeared on the meta remote with no person's request`;
      return null;
    },
  },
  {
    id: "M8",
    why: "Decisions are surfaced, not made, across machines: every answer a machine acts on was sent by a person on some machine.",
    check(o) {
      const sent = new Set(o.machines.flatMap((m) => m.ledger.answers.map((a) => a.text)));
      // A person's request on any board: carried out there (200), or a pick asked of the machine where the work runs (202).
      const asked = new Set(o.machines.flatMap((m) => m.ledger.requests.filter((r) => (r.status === 200 || r.status === 202) && r.item).map((r) => r.item)));
      for (const m of o.machines) {
        const made = m.answers.find((a) => !sent.has(a.answer) && !/scopesoup/i.test(a.by) && !asked.has(a.subject.id));
        if (made) return `${m.name} acts on an answer "${made.answer.slice(0, 60)}" by ${made.by} on ${made.subject.id} that no person sent`;
      }
      return null;
    },
  },
  {
    id: "M9",
    why: "A wait for a person's answers belongs to no machine, and one machine goes on after the answer (#271): no machine holds a live claim on an Item while its job there only waits for a person's answers (its questions posted; not a person's review of the approved change, which keeps it as the hand-over does, #482), once it has ticked with the remote up since; and between one person's input on an Item (an answer, or a pick that changes its job, or a smaller size where it waited for a split, on any board) and the next, one machine only acts on it (starts a session, or writes a line of Scope Soup's to its log: a question, a revision, a merge, a close), unless that machine's claim ran out before the other's claim was written or it has no job on the Item any more (it let it go: blocked, dropped), or all it did was start a session before the input, made on another machine, reached the remote, whose result it dropped and let the Item go (#651); a machine whose claim lapsed may still write up what it began under it.",
    check(o, memo) {
      // 1. No claim on a wait for answers. The tick that parks lets the claim go; a tick that could not write (offline, or other
      // machines' pushes kept getting in first) leaves it to the next one, so a claim is wrong once the machine ticked online since.
      const seen = (memo.seen ??= {}) as Record<string, number>;
      for (const m of o.machines) {
        for (const [key, job] of Object.entries(m.jobs)) {
          const id = `${m.name}|${key}`;
          const parked = parkedOf(job);
          // Holding for a quick answer, or wrapping up, it keeps the claim (#5): it has what no other machine can reach. So does work not
          // pushed yet, but only while this machine's remote is down or a person was told it keeps failing: a claim kept on it otherwise
          // is a claim kept for good.
          const keeps = keepsOf(job);
          // So does a job whose session or question lines are owed: they are written only under a claim written since (#337). Online,
          // the next tick's renewal writes that claim and the lines in the same tick, so at most 3 ticks online, as for an answered park
          // below (a tick whose swaps other machines' pushes got in ahead of leaves them to the next): a claim kept longer is kept for good.
          const owedFrom = (memo.owedFrom ??= {}) as Record<string, number>;
          if (m.owesJobLines.includes(key)) owedFrom[id] ??= m.onlineTicks;
          else delete owedFrom[id];
          const owes = owedFrom[id] !== undefined && m.onlineTicks <= owedFrom[id]! + 3;
          const excused = keeps?.is === "holding" || keeps?.is === "wrapping" || !!job.unpushed || owes;
          // A person's review of the approved change keeps the claim, as the hand-over it comes before does (#462, #482).
          const waits = !!parked && parked.as !== "queued" && parked.as !== "handed-over" && parked.as !== "needs-review" && parked.retry !== "post" && !excused;
          const holder = agentOn(o, idOf(key));
          const holds = holder?.machine === m.name && holder.until > m.now;
          // Its release is written in its clone, and goes out at its next sync (#589).
          if (!waits || !holds || m.down || m.live.includes(key) || m.letGo?.includes(key)) {
            delete seen[id];
            delete seen[`${id}|answered`];
            continue;
          }
          // Every question of its park answered in the log already (on this board, while its questions could not be posted): it keeps the
          // claim to go on here, as `answeredInLog` says, but goes on (starts, or lets go) within a few ticks online.
          const item = m.items.find((each) => refKey(each.ref) === key);
          if (item && answeredInLog(job, item)) {
            seen[`${id}|answered`] ??= m.onlineTicks;
            if (m.onlineTicks > seen[`${id}|answered`]! + 3) return `${idOf(key)}'s park on ${m.name} has every answer in the log, and it still holds a claim on it without going on, ${m.onlineTicks - seen[`${id}|answered`]!} ticks later`;
            continue;
          }
          seen[id] ??= m.onlineTicks;
          if (m.onlineTicks > seen[id]!) return `${idOf(key)} only waits for a person's answers on ${m.name} (${parked!.as}), which still holds a claim on it until ${new Date(holder!.until).toISOString()}`;
        }
      }
      // 2. One machine goes on after a person's input: an answer (a decision on a triage rewrite or a restructuring too), or a pick that
      // changes the job (a move, a pick asked of another machine, start over), on any board; questions other Items' agents wrote on it count as input too. The first machine to act on
      // the Item after it goes on: it starts a session, or writes a line of Scope Soup's to the Item's log (a session's end, a question
      // posted, a revision, a merge, a close). Another may act only once that machine's claim ran out unrenewed (offline, as M3 allows)
      // or it has no job on the Item any more (a triage that found it blocked lets it go). A job there that waits for a person's answers
      // is not gone: the Item waits for a person, and a machine that acts on it acts on the same input again.
      const done = (memo.started ??= {}) as Record<string, number>;
      const read = (memo.lines ??= {}) as Record<string, number>;
      const written = (memo.written ??= {}) as Record<string, number>;
      const goesOn = (memo.goesOn ??= {}) as Record<string, { machine: string; since: number; from: number; last: number }>;
      // The step at which the newest input, an answer or a restart, reached the remote.
      const shared = (memo.shared ??= {}) as Record<string, number>;
      const inputs = (memo.inputs ??= {}) as Record<string, number>;
      // The machine a person's newest input on the Item was made on.
      const madeOn = (memo.madeOn ??= {}) as Record<string, string>;
      const note = (key: string, step: number, on: string): void => {
        if (step < (inputs[key] ?? 0)) return;
        inputs[key] = step;
        madeOn[key] = on;
      };
      // The Items that waited for a split before this step: only there is a smaller size an answer (#369).
      const split = (memo.split ?? []) as string[];
      memo.split = askSplit(o);
      const sized = (memo.sized as number | undefined) ?? -1;
      memo.sized = o.step;
      for (const m of o.machines) {
        for (const a of m.ledger.answers) note(a.item, a.step, m.name);
        for (const r of m.ledger.requests) {
          if (!r.item || (r.status !== 200 && r.status !== 202) || !/^\/api\/(item\/move|item\/pick|item\/scope|item\/resolve|start-over|rewrite|proposal)$/.test(r.path)) continue;
          const item = m.items.find((each) => each.ref.id === r.item);
          if (r.path === "/api/item/scope" && (r.body.size === "large" || r.step <= sized || !split.includes(r.item))) continue;
          if (item) note(refKey(item.ref), r.step, m.name);
        }
        const asked = m.events.filter((e) => e.kind === "orchestrator.about_other_written" && e.subject);
        for (const e of asked.slice(written[m.name] ?? 0)) note(e.subject!, o.step, m.name);
        written[m.name] = asked.length;
      }
      const lastClaim = (key: string, machine: string): { at: number; until: number } | undefined => {
        let last: { at: number; until: number } | undefined;
        for (const entry of parseLog(o.remote.get(idOf(key))?.log ?? "").entries) {
          const until = entry.data.until;
          if (entry.kind === "claimed" && entry.by.agent && entry.by.machine === machine && typeof until === "string") last = { at: Date.parse(entry.at), until: Date.parse(until) };
        }
        return last;
      };
      const acts: { key: string; machine: string; what: string; step: number; began?: number }[] = [];
      for (const m of o.machines) {
        const from = done[m.name] ?? 0;
        done[m.name] = m.started.length;
        for (const s of m.started.slice(from)) acts.push({ key: refKey(s.request.subject), machine: m.name, what: `started a ${s.request.role} session`, step: s.step });
      }
      for (const [id, files] of o.remote) {
        const key = refKey(itemRef(o, id));
        const entries = parseLog(files.log).entries;
        const brought = entries.slice(read[id] ?? 0);
        if (brought.some((each) => !each.by.agent && each.by.machine === madeOn[key] && (each.kind === "answer" || (each.kind === "edited" && each.data.restart !== undefined)))) shared[key] = o.step;
        for (const [at, entry] of brought.entries()) {
          if (!entry.by.agent || !entry.by.machine || entry.kind === "claimed" || entry.kind === "released") continue;
          // Written offline before a person's answer or restart on the same machine, and pushed together with it (#589): from before the
          // input, as a machine's lines keep their order.
          if (brought.slice(at + 1).some((each) => !each.by.agent && each.by.machine === entry.by.machine && (each.kind === "answer" || (each.kind === "edited" && each.data.restart !== undefined)))) continue;
          // GitHub's records name Scope Soup as the writer of what a person did on a board: an edit (all but the blockers a triage found),
          // the links they set or accepted, and their answer, which on the meta branch are the person's lines.
          if (o.host === "github" && (entry.kind === "answered" || entry.kind === "links" || (entry.kind === "edited" && entry.data.via !== "triage"))) continue;
          // A question whether to delete a closed Item's branch or keep it (#342) is no going on: it is asked because the work ended.
          if (entry.kind === "question" && entry.data.branch !== undefined) continue;
          // Nor does a machine go on that ends its own question (a size set smaller, #369): whoever wins the claim then does.
          if (entry.kind === "answer" && entries.some((each) => each.kind === "question" && each.by.machine === entry.by.machine && Date.parse(each.at) === Date.parse(String(entry.data.to)))) continue;
          // A session's end line is the write-up of the session it ends: the step that session started at.
          const began = entry.kind === "session" ? o.machines.find((m) => m.name === entry.by.machine)?.started.filter((s) => refKey(s.request.subject) === key).at(-1)?.step : undefined;
          acts.push({ key, machine: entry.by.machine, what: `wrote a ${entry.kind} line`, step: o.step, ...(began !== undefined ? { began } : {}) });
        }
        read[id] = entries.length;
      }
      for (const act of acts) {
        const since = inputs[act.key] ?? 0;
        const before = goesOn[act.key];
        // The end of a session the machine started before the input (a held implementor's wrap-up that an answer came during, #5), or
        // before the other took the Item over (its claim ran out while it ran, as M3 allows): it writes up earlier work, not this input's.
        if (act.began !== undefined && act.began < since) continue;
        if (before && before.since === since && before.machine !== act.machine && act.began !== undefined && act.began < before.from) continue;
        if (before && before.since === since && before.machine !== act.machine) {
          const theirs = lastClaim(act.key, before.machine);
          const mine = lastClaim(act.key, act.machine);
          // Either claim ran out before the other was written: the newcomer took a lapsed Item, or the one acting is the machine whose
          // claim lapsed, writing up what it began under it (a session's end, the escalation of the claim it lost).
          const lapsed = !!theirs && !!mine && (mine.at >= theirs.until || theirs.at >= mine.until);
          const other = o.machines.find((each) => each.name === before.machine);
          const gone = !other?.jobs[act.key];
          // It could not know of an input made offline on another machine: it started a session before that reached the remote, wrote nothing of it since, and
          // has let the Item go. The new job it has there waits like any machine's.
          const unaware = before.machine !== madeOn[act.key] && before.last < (shared[act.key] ?? 0) && !other?.live.includes(act.key) && agentOn(o, idOf(act.key))?.machine !== before.machine;
          if (!lapsed && !gone && !unaware) return `${idOf(act.key)}: ${before.machine} went on after the last person's input on it (step ${since}), and ${act.machine} ${act.what} on it too, at step ${act.step}`;
        }
        if (!before || before.since !== since || before.machine !== act.machine) goesOn[act.key] = { machine: act.machine, since, from: act.step, last: act.step };
        else before.last = Math.max(before.last, act.step);
      }
      return null;
    },
  },
  {
    id: "M10",
    why: "No work lost across machines (#271): an implement or review session that starts on any machine starts on a branch that holds the newest commit an agent made on the Item's branch on any machine, unless main holds it already, or a person abandoned the Item after it (closing ends what it owns, #211).",
    check(o, memo) {
      const done = (memo.started ??= {}) as Record<string, number>;
      // The newest work on each Item branch while the meta remote reads the Item abandoned (a person's close; a session the close stops
      // may still commit before the tick ends it): the job that held it dropped that work. Only the remote's state counts, not a store
      // that has not read a reopen yet; and only work never pushed is excused (`unpushedDrop`): the remote's branch keeps the rest.
      const dropped = (memo.dropped ??= {}) as Record<string, string>;
      for (const [branch, sha] of o.newestWork) {
        const files = o.remote.get(branch.replace(/^scopesoup\//, ""));
        if (files && /^state: abandoned\s*$/m.test(files.itemMd.split("\n---\n")[0] ?? "")) dropped[branch] = sha;
      }
      const unpushedDrop = (m: MachineObs, branch: string, sha: string): boolean => {
        const pushed = o.remoteBranches?.get(branch);
        return dropped[branch] === sha && (pushed === undefined || m.contains(sha, pushed) !== true);
      };
      for (const m of o.machines) {
        const from = done[m.name] ?? 0;
        done[m.name] = m.started.length;
        for (const s of m.started.slice(from)) {
          if (s.request.role === "triage" || wrapUp(s.request)) continue;
          const sha = o.newestWork.get(s.request.branch);
          if (!sha || m.contains(sha, m.main) === true || unpushedDrop(m, s.request.branch, sha)) continue;
          const head = m.branches.get(s.request.branch);
          if (head !== undefined && m.contains(sha, head) === true) continue;
          // The machine that made it lost its claim unrenewed (offline, as M3 allows), with its work under way: this one took the Item
          // rightly, and that work was never pushed (only a wait pushes).
          const maker = o.newestOn?.get(s.request.branch);
          if (maker && maker !== m.name && lapsedFor(o, m, s.request.subject.id, maker, m.name, s.request.branch, sha)) continue;
          return `${s.request.subject.id}: the ${s.request.role} session on ${m.name} at step ${s.step} starts on ${s.request.branch} at ${head?.slice(-7) ?? "nothing"}, which does not hold ${sha.slice(-7)}, the newest work an agent committed on it`;
        }
      }
      return null;
    },
  },
  {
    id: "M11",
    why: "A person's To do or Triage move, or Start over, starts the Item again from triage on every machine (#271, #277): once a board carried one out while no other machine's agent held the Item, no machine starts an implement or review session on the Item until a triage session has started on it since (on any machine) or a person's later input on it (an answer, another move or pick, a rewrite's settle, a hand-back).",
    check(o, memo) {
      const done = (memo.started ??= {}) as Record<string, number>;
      const read = (memo.requests ??= {}) as Record<string, number>;
      // Per Item: the restarts (a To do move or a Start over carried out on some board) and a person's other inputs, and the triage
      // sessions started on any machine.
      interface Input { by: string; step: number; r?: Request; restart: boolean; heldThen: boolean; heldShared?: boolean }
      const all = (memo.inputs ??= {}) as Record<string, Input[]>;
      const triaged = (memo.triaged ??= {}) as Record<string, number>;
      const keyOf = (m: MachineObs, id: string): string | undefined => {
        const item = m.items.find((each) => each.ref.id === id);
        return item ? refKey(item.ref) : undefined;
      };
      // A move carried out while another machine's agent held the Item is not this rule's case (a board that read that claim asks that
      // machine instead, M12; one that had not read it yet acts on its own copy only).
      const heldBeside = (id: string, m: MachineObs): boolean => {
        const holder = agentOn(o, id);
        return !!holder && holder.machine !== m.name && holder.until > m.now;
      };
      for (const m of o.machines) {
        const from = read[m.name] ?? 0;
        read[m.name] = m.ledger.requests.length;
        for (const r of m.ledger.requests.slice(from)) {
          if (!r.item || (r.status !== 200 && r.status !== 202) || !/^\/api\/(item\/move|item\/pick|item\/handback|start-over|rewrite|proposed-rewrite|answers?)$/.test(r.path)) continue;
          const key = keyOf(m, r.item);
          if (!key) continue;
          const restart = r.status === 200 && (r.path === "/api/start-over" || (r.path === "/api/item/move" && (r.body.to === "todo" || r.body.to === "triage")) || (r.path === "/api/item/pick" && /"to":"(todo|triage)"/.test(JSON.stringify(r.body.steps ?? []))));
          (all[key] ??= []).push({ by: m.name, step: r.step, r, restart, heldThen: heldBeside(r.item, m) });
        }
        for (const a of m.ledger.answers) if (!(all[a.item] ??= []).some((each) => !each.restart && each.by === m.name && each.step === a.step)) {
          all[a.item]!.push({ by: m.name, step: a.step, r: m.ledger.requests.find((r) => r.step === a.step && r.item === idOf(a.item)), restart: false, heldThen: false });
        }
      }
      // When a machine can know of an input: its own at once, another's once it reached the remote (one made offline later, #589).
      const at = (input: Input, machine: string): number => {
        const maker = input.r && machine !== input.by ? o.machines.find((each) => each.name === input.by) : undefined;
        return maker?.reachedAt?.(input.r!) ?? input.step;
      };
      // For the other machines: whether an agent elsewhere held the Item when the restart reached the remote.
      for (const [key, list] of Object.entries(all)) {
        for (const each of list) if (each.restart && each.heldShared === undefined && at(each, "") <= o.step) each.heldShared = heldBeside(idOf(key), o.machines.find((m) => m.name === each.by)!);
      }
      const starts: { key: string; machine: string; role: string; step: number }[] = [];
      for (const m of o.machines) {
        const from = done[m.name] ?? 0;
        done[m.name] = m.started.length;
        for (const s of m.started.slice(from)) starts.push({ key: refKey(s.request.subject), machine: m.name, role: s.request.role, step: s.step });
      }
      for (const s of starts.sort((x, y) => x.step - y.step)) {
        if (s.role === "triage") triaged[s.key] = Math.max(triaged[s.key] ?? 0, s.step);
        if (s.role !== "implement" && s.role !== "review") continue;
        const known = (all[s.key] ?? []).filter((each) => at(each, s.machine) < s.step);
        const held = (each: Input): boolean => (each.by === s.machine ? each.heldThen : each.heldShared === true);
        const last = known.filter((each) => each.restart && !held(each)).sort((x, y) => at(x, s.machine) - at(y, s.machine) || x.step - y.step).at(-1);
        if (!last) continue;
        const restart = at(last, s.machine);
        // A person's later input on the Item, or a triage since on any machine: the restart no longer counts. Also a triage by a machine that had
        // not read the restart: it holds only while no other work line came in (`restartedSince`, #277).
        if (known.some((each) => (!each.restart || held(each)) && (at(each, s.machine) > restart || (each.by === last.by && each.step > last.step)))) continue;
        if ((triaged[s.key] ?? 0) > last.step) continue;
        return `${idOf(s.key)} was put back in To do or Triage (or started over) by a person at step ${last.step}, and ${s.machine} started a ${s.role} session on it at step ${s.step} with no triage since`;
      }
      return null;
    },
  },
  {
    id: "M12",
    why: "A move goes to the machine that holds the Item (#281): a board carries out a person's move, pick or Start over on an Item's work (a move, Abandoned, Start over) itself only while no other machine's agent holds a live claim on it as that board's store read it before; otherwise it asks that machine, even when a job of its own on the Item is left (a stale one: the claim decides who goes on).",
    check(o, memo) {
      const read = (memo.requests ??= {}) as Record<string, number>;
      // Each board's store before this step: the Items another machine's agent held, and until when.
      const holders = (memo.holders ??= {}) as Record<string, Record<string, { machine: string; until: number }>>;
      let found: string | null = null;
      for (const m of o.machines) {
        const before = holders[m.name] ?? {};
        const from = read[m.name] ?? 0;
        read[m.name] = m.ledger.requests.length;
        for (const r of m.ledger.requests.slice(from)) {
          if (r.status !== 200 || !r.item || found) continue;
          const moves = r.path === "/api/item/move" || r.path === "/api/start-over" || (r.path === "/api/item/pick" && /"kind":"move"|"state":"abandoned"/.test(JSON.stringify(r.body.steps ?? [])));
          const held = before[r.item];
          if (moves && held && held.until > m.now) found = `${r.item}: a person's ${r.path === "/api/item/move" ? `move to ${String(r.body.to)}` : r.path === "/api/start-over" ? "Start over" : "pick"} on ${m.name}'s board at step ${r.step} was carried out there, while ${held.machine}'s agent held a live claim on it as ${m.name}'s store read it: it goes to ${held.machine} as a pick request`;
        }
        holders[m.name] = {};
        for (const item of m.items) {
          const holder = item.holder;
          const machine = holder?.actor.bot ? /^scopesoup@(.+)$/.exec(holder.actor.id)?.[1] : undefined;
          if (machine && machine !== m.name && holder!.until) holders[m.name]![item.ref.id] = { machine, until: Date.parse(holder!.until) };
        }
      }
      return found;
    },
  },
  {
    id: "M13",
    why: "An Accept never writes over a description changed since the rewrite was made (#285): a board's Accept that writes the description finds, on the remote just before it, the text the rewrite was made from (or the rewrite itself), never a newer one another board or a person wrote that this board had not read.",
    check(o, memo) {
      const read = (memo.rewrites ??= {}) as Record<string, number>;
      // The remote's descriptions and each board's jobs before this step.
      const bodies = (memo.bodies ??= {}) as Record<string, string>;
      const jobs = (memo.jobs ??= {}) as Record<string, Record<string, Job>>;
      let found: string | null = null;
      for (const m of o.machines) {
        const from = read[m.name] ?? 0;
        read[m.name] = m.ledger.requests.length;
        for (const r of m.ledger.requests.slice(from)) {
          const response = r.response as { settled?: string; written?: boolean } | null;
          if (found || r.path !== "/api/rewrite" || r.status !== 200 || !r.item || response?.settled !== "accepted" || response.written !== true) continue;
          const ask = askOf(jobs[m.name]?.[refKey(itemRef(o, r.item))]);
          const before = bodies[r.item];
          if (ask?.is !== "rewrite" || before === undefined) continue;
          const { original, text } = ask.rewrite;
          if (squash(before) !== squash(original) && squash(before) !== squash(text)) found = `${r.item}: ${m.name}'s board accepted a rewrite at step ${r.step} and wrote it over a description the rewrite was not made from ("${before.slice(0, 80)}")`;
        }
        jobs[m.name] = structuredClone(m.jobs);
      }
      for (const [id, files] of o.remote) {
        const parsed = parseItem(files.itemMd, id);
        if (parsed.ok) bodies[id] = parsed.fields.body;
      }
      return found;
    },
  },
  {
    id: "M14",
    why: "Every machine reads the same blockers (#298): right after a machine synced, the blockers it reads for each Item are those the meta remote says (the header and the log), so nothing of Scope Soup's blockers is this machine's alone; and at the end no machine still owes the remote a line (its outbox is empty).",
    check(o) {
      const remote = new Map(mapItems({ host: "metaBranch", target: "main", fallbackTime: new Date(0).toISOString() }, [...o.remote].map(([id, f]) => ({ id, itemMd: f.itemMd, log: f.log }))).works
        .map((work) => [refKey(work.ref), work.blockedBy.map((each) => each.id).sort()]));
      for (const m of o.machines) {
        if (o.final && m.owing.length > 0) return `${m.name} still owes the meta remote lines of ${m.owing.map(idOf).join(", ")} at the end`;
        // GitHub's own links are read at most once a minute: P1 checks them, per machine.
        if (o.host === "github" || m.syncedAt !== o.step || m.down) continue;
        for (const [key, theirs] of remote) {
          // A line this machine owes is its own until written: the end checks that none is left.
          if (m.owing.includes(key)) continue;
          const mine = m.blockers[key] ?? [];
          if (JSON.stringify(mine) !== JSON.stringify(theirs)) return `${m.name} synced and reads ${idOf(key)} blocked by ${JSON.stringify(mine)}, but the meta remote says ${JSON.stringify(theirs)}`;
        }
      }
      return null;
    },
  },
  {
    id: "M15",
    why: "Work on another machine is waited for, not started over by accident (#344): an implement or review session starts on a branch that holds the newest revision the Item's log names (on the meta remote, as of that step), unless main holds it, or a person's restart (To do, Triage, Start over) or a close or reopen was written after it.",
    check(o, memo) {
      const done = (memo.started ??= {}) as Record<string, number>;
      for (const m of o.machines) {
        const from = done[m.name] ?? 0;
        done[m.name] = m.started.length;
        for (const s of m.started.slice(from)) {
          if (s.request.role === "triage" || wrapUp(s.request)) continue;
          let named: string | undefined;
          for (const entry of parseLog(o.remote.get(s.request.subject.id)?.log ?? "").entries) {
            if (entry.kind === "revision" && typeof entry.data.sha === "string") named = entry.data.sha;
            // A person's restart, or a state line (a close, a reopen), sets the work before it aside.
            else if (entry.kind === "edited" && (typeof entry.data.state === "string" || (!entry.by.agent && (entry.data.restart === "todo" || entry.data.restart === "triage")))) named = undefined;
          }
          if (!named || m.contains(named, m.main) === true) continue;
          const head = m.branches.get(s.request.branch);
          if (head !== undefined && m.contains(named, head) === true) continue;
          return `${s.request.subject.id}: the ${s.request.role} session on ${m.name} at step ${s.step} starts on ${s.request.branch} at ${head?.slice(-7) ?? "nothing"}, which does not hold ${named.slice(-7)}, the revision the Item's log names`;
        }
      }
      return null;
    },
  },
  {
    id: "M16",
    why: "What a person answered is over on every machine, also while the machine that asked is off (#437): a smaller size set on any board ends the question of an Item held for a split at once, unless that board said it could not; and once the implement step's question is answered, or a smaller size is set for a split, no machine starts a triage on the Item before its implement step, unless a person restarted, closed or reopened it, a session ran since, or a triage that went out of date is taken again.",
    check(o, memo) {
      const done = (memo.started ??= {}) as Record<string, number>;
      const read = (memo.requests ??= {}) as Record<string, number>;
      const forSplit = (question: unknown): boolean => /too large for one change/.test(String(question));
      for (const m of o.machines) {
        const requests = m.ledger.requests.slice(read[m.name] ?? 0);
        read[m.name] = m.ledger.requests.length;
        for (const r of requests) {
          if (r.path !== "/api/item/scope" || r.status !== 200 || !r.item || r.body.size === "large" || /stays held/.test(String((r.response as { message?: unknown } | null)?.message ?? ""))) continue;
          const open = foldLog(parseLog(o.remote.get(r.item)?.log ?? "")).openQuestions.find((each) => forSplit(each.question));
          if (open) return `${r.item}: a person set its size to ${String(r.body.size)} on ${m.name}'s board at step ${r.step}, and the question ${open.by.machine} asked, whether to split it, is still open`;
        }
        const starts = m.started.slice(done[m.name] ?? 0);
        done[m.name] = m.started.length;
        for (const s of starts) {
          if (s.request.role !== "triage") continue;
          const at = m.jobs[refKey(s.request.subject)]?.at;
          if (at?.kind === "triage" && at.recheck) continue;
          // In the file's order: the order the lines reached the remote, whatever the clocks say.
          const entries = parseLog(o.remote.get(s.request.subject.id)?.log ?? "").entries;
          const last = entries.findLastIndex((each) => each.kind === "question" && each.by.agent && each.data.branch === undefined);
          const asked = entries[last];
          if (!asked) continue;
          const since = entries.slice(last + 1);
          if (since.some((each) => each.kind === "edited" && (typeof each.data.state === "string" || each.data.restart !== undefined))) continue;
          // A person's restart that reached the remote before the question of a machine that had not read it (#665): it still holds while no
          // work line came since it was written (`restartedSince`).
          const work = workLines(entries.map((each) => ({ kind: each.kind, by: each.by, fields: each.data })));
          if (entries.slice(0, last).some((each) => each.kind === "edited" && !each.by.agent && (each.data.restart === "todo" || each.data.restart === "triage") && each.data.after === work)) continue;
          // The session that asked writes its own line after its question.
          const [own, ...more] = since.filter((each) => each.kind === "session" && each.data.wrapUp !== true);
          if (more.length > 0 || (own && (own.by.machine !== asked.by.machine || own.data.next !== undefined))) continue;
          const size = entries.findLast((each) => each.kind === "scope")?.data.size;
          const answered = asked.data.step === "implement" && since.some((each) => each.kind === "answer" && !each.by.agent && each.data.toSet === asked.data.set);
          if (answered || (forSplit(asked.data.question) && size !== undefined && size !== "large")) {
            return `${s.request.subject.id}: ${m.name} started a triage at step ${s.step}, though ${answered ? `a person answered the implement step's question ("${String(asked.data.question).slice(0, 60)}")` : `a person set its size to ${String(size)}`} and its implement step is next`;
          }
        }
      }
      return null;
    },
  },
];

/** The rules across machines that cannot be read on GitHub, each with its reason; the rest hold there as on the meta branch. */
const NOT_ON_GITHUB: Record<string, string> = {
  M2: "an answer is a comment there, not a line of the log, and a person may delete it: P4 checks each question's answer on GitHub against every machine's store",
  M15: "a person's restart, close or reopen is not in the record there (or not with the state), so it does not say whether the revision it names was set aside; M10 checks the newest work itself",
  M16: "a question is a comment there, so the record has no question line to say which step asked or what came after it",
};

export const multiRulesFor = (on?: "github"): MultiRule[] => (on === "github" ? MULTI_RULES.filter((rule) => !(rule.id in NOT_ON_GITHUB)) : MULTI_RULES);

/**
 * Keeps M5's record of the last text a person wrote or accepted per Item, across machines, in step order. Called after every step,
 * before the checks: a machine's ledger keeps only its own last text per Item, so the step it changed is noted here.
 */
export function noteTexts(o: MultiObs, memo: Record<string, unknown>): void {
  const last = (memo.last ??= {}) as Record<string, { step: number; body: string; on: string }>;
  const seen = (memo.seenTexts ??= {}) as Record<string, unknown>;
  for (const m of o.machines) {
    for (const [key, text] of m.ledger.texts) {
      const id = `${m.name}|${key}`;
      // Compared as objects, one for each write: the same text written again counts as the newest.
      if (seen[id] === text) continue;
      seen[id] = text;
      last[key] = { step: o.step, body: text.body, on: m.name };
    }
  }
  for (const f of o.filed) if (!last[f.key] || last[f.key]!.step < f.step) last[f.key] ??= { step: f.step, body: f.body, on: "another machine" };
}

export const MULTI_RULE_IDS = MULTI_RULES.map((rule) => rule.id);
