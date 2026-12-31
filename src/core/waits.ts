// W, what an Item waits for (#211): one value from the job's phase (or that it has no job), the Item and what the caller knows of the
// world. The board and the tick read it instead of working it out each on their own. Pure. The simulator's checker has its own on
// purpose (src/sim/waits.ts).

import { waitingStep } from "./phase.ts";
import type { Phase, Pick, Run, Step } from "./phase.ts";
import type { WaitingCaps } from "./waitingCaps.ts";

export type PersonWhy = "answer" | "rewrite" | "restructuring" | "not-ready" | "escalated" | "merge" | "review" | "holds" | "chat" | "draft";

/**
 * Why a known next step has not started, in the order of #211. `claim`: another machine's agent has the Item; `backlog`: in Backlog, the implement step waits for a person's move
 * to To do; `text`: the description Scope Soup wrote is not read back yet; `elsewhere`: the revision its log names is neither here nor on
 * the remote, so its work is on another machine and not pushed yet (#344); `cap`: too much waits for a person for new triage or new
 * work to start (#223); `unreachable`: the last tick tried to start it, but the git remote, Jira or GitHub could not be read or written (#646); `next`: nothing holds it, the next tick does it (an owed hand-over needs no session).
 */
export type StartCause = "claim" | "backlog" | "text" | "same-files" | "switch" | "level" | "usage" | "pace" | "timer" | "elsewhere" | "cap" | "unreachable" | "slot" | "next";

export type Wait =
  | { kind: "nothing" }
  /** A person moved the job back (To do, Backlog): the next tick drops it, and nothing of it waits. Or no job, in Backlog (#221). */
  | { kind: "not-started" }
  | { kind: "session"; role: Step }
  /** `n`: the questions still unanswered, when it asks several. */
  | { kind: "person"; why: PersonWhy; n?: number }
  /** Parked for a person, and everything it asked is answered: the next tick goes on, or the push it waits for does (#447). */
  | { kind: "answered" }
  /** Parked on questions an issue host could not take yet: nobody's turn, and the next tick posts them again. */
  | { kind: "posting" }
  | { kind: "blocker"; on: string[] }
  | { kind: "queue" }
  /** No job, and an open change that is not Scope Soup's own covers it. */
  | { kind: "change" }
  | { kind: "start"; role: Step | "hand-over"; cause: StartCause };

/** What `waitsFor` reads of the Item. */
export interface WaitFacts {
  closed: boolean;
  /** A person (not an agent) holds it. */
  heldByPerson: boolean;
  /** Everything the parked job asked is answered, as the board shows it. */
  answered: boolean;
  backlog: boolean;
  /** The keys of what holds it as a blocker does: its open blockers, the host's and Scope Soup's own, and its open children (#386). */
  blockers: readonly string[];
  /** `itemTextHash` of the Item as read now. */
  textHash: string;
  /** It states its own size and asks nothing (`clearWithoutTriage`): with no job, its first step from level 2 (or with no level) is implement, not triage. */
  skipsTriage?: boolean;
  /** A person talks to one of its sessions now. */
  chat?: boolean;
  /** An agent proposed it, and no person has approved it yet (#339). */
  draft?: boolean;
  /** With no job: a question of its own is open, and a change that is not Scope Soup's own is open or merged for it. */
  asks?: boolean;
  change?: "open" | "merged";
}

/**
 * What the caller knows of the world, for the causes that are not the job's own. A cause the caller leaves out is not checked: the board
 * knows fewer than the tick, and says those with words of its own.
 */
export interface WaitWorld {
  /** Absent: the timed waits (the text to be read back, a timer) are not looked at. */
  now?: string;
  /** The busy Items it waits for before its first implement step (the same files, or a conflict). */
  sameFiles?: readonly string[];
  switches?: Record<Step, string> & { mergeQueue?: string };
  level?: number;
  /** Whether the usage limit or a budget, and the pace, hold a start of that role back. */
  usageHolds?: (role: Step) => boolean;
  paceHolds?: (role: Step) => boolean;
  /** An agent's claim from another machine stands on it; with no job here, any agent's claim that stands. */
  claimedElsewhere?: boolean;
  /** Its work (the revision its log names, made by another machine) is neither here nor on the remote (#344). */
  workElsewhere?: boolean;
  /** How many things wait for a person, and the caps on new triage and new work (#223). */
  waiting?: { count: number; caps: WaitingCaps };
  /** The last tick tried to start it, but the git remote, or the Item's issue on Jira or GitHub, could not be read or written (`Snapshot.unreachable`). */
  unreachable?: boolean;
}

export interface WaitInput {
  /**
   * Absent for an Item with no job: its job is made when its first step starts. The answer is then for an Item the tick would take as
   * new, held by what `facts` says of it (a draft, a question of its own, someone else's change).
   */
  phase?: Phase;
  /** With no job, the step the caller reads elsewhere is next (an open change on the board of a host alone): work under way, not new. */
  next?: Step;
  pick?: Pick;
  facts: WaitFacts;
  world: WaitWorld;
}

/** How long a job waits at most for the description Scope Soup wrote to be read back from the host (`Run.text`). */
export const WRITING_WAIT_MS = 30 * 60_000;

/** The level from which a role runs by itself. */
export const STEP_LEVEL: Record<Step, number> = { triage: 1, implement: 2, review: 3 };

export function waitsFor(input: WaitInput): Wait {
  const { phase, facts } = input;
  if (facts.closed) return { kind: "nothing" };
  // #211: a person's hold comes first, then the job's own state.
  if (phase?.at !== "merged") {
    if (facts.heldByPerson) return { kind: "person", why: "holds" };
    if (facts.chat) return { kind: "person", why: "chat" };
    if (facts.draft && (!phase || waitingStep(phase) !== null)) return { kind: "person", why: "draft" };
  }
  const answered: Wait | null = facts.answered ? { kind: "answered" } : null;
  // No job: nothing starts in Backlog (#221); in To do its first step waits as any step does. Every new Item starts with its triage,
  // but for one that states its own size, from level 2 (at level 1 nothing goes past triage).
  if (!phase) {
    if (facts.asks) return { kind: "person", why: "answer" };
    if (facts.change) return { kind: facts.change === "open" ? "change" : "nothing" };
    const role: Step = input.next ?? (facts.skipsTriage && (input.world.level ?? 2) >= 2 ? "implement" : "triage");
    return facts.backlog ? { kind: "not-started" } : startWait(role, { is: "waiting" }, !input.next && role === "implement", !input.next, input);
  }
  switch (phase.at) {
    case "merged":
      return { kind: "nothing" };
    case "triage":
    case "implement":
    case "review":
      return phase.run.is === "running" ? { kind: "session", role: phase.at } : startWait(phase.at, phase.run, phase.at === "implement" && phase.why === "first", false, input);
    case "asked":
      return phase.posting ? { kind: "posting" }
        : answered ? answered
        : phase.ask.is === "questions" ? { kind: "person", why: "answer", n: Math.max(0, phase.ask.n - phase.ask.answered) }
        : phase.ask.is === "question" ? { kind: "person", why: "answer", n: 1 }
        : { kind: "person", why: phase.ask.is };
    case "not-ready":
      return answered ?? { kind: "person", why: "not-ready" };
    case "stuck":
      return answered ?? { kind: "person", why: "escalated" };
    case "with-person":
      return { kind: "person", why: "merge" };
    case "person-review":
      return answered ?? { kind: "person", why: "review" };
    case "queued":
      return { kind: "queue" };
    case "hand-over":
      // When another machine has claimed the Item, that machine hands it over, even while the merge queue is paused on this one (#595).
      // `workElsewhere` is the other case: nobody else has claimed it, but its commits are only on another machine.
      return { kind: "start", role: "hand-over", cause: input.world.claimedElsewhere ? "claim" : input.world.workElsewhere ? "elsewhere" : "next" };
  }
}

/**
 * A step that has not started: the first cause in the order of #211 that holds, else a free slot. `first`: a first implement step;
 * `fresh`: the first step of an Item with no job.
 */
function startWait(role: Step, run: Extract<Run, { is: "waiting" }>, first: boolean, fresh: boolean, input: WaitInput): Wait {
  const { pick, facts, world } = input;
  const picked = pick?.to === role;
  // A person's Triage pick runs on a blocked Item too (#156).
  if (facts.blockers.length > 0 && !(picked && role === "triage")) return { kind: "blocker", on: [...facts.blockers] };
  // Put back by a person: the next tick drops it.
  if (pick?.to === "drop") return { kind: "not-started" };
  const start = (cause: StartCause): Wait => ({ kind: "start", role, cause });
  // Another machine works on it: that is what the Item waits for, whatever would hold a start of this machine's back (#595).
  if (world.claimedElsewhere) return start("claim");
  // In Backlog after a one-off triage, new work waits for a person's move to To do (#221).
  if (facts.backlog && first && !picked) return start("backlog");
  const now = world.now === undefined ? NaN : Date.parse(world.now);
  if (run.text && now - Date.parse(run.text.at) < WRITING_WAIT_MS && run.text.from === facts.textHash) return start("text");
  if (first && (world.sameFiles?.length ?? 0) > 0) return start("same-files");
  // Above the level the board shows no switch for the role: raising the level is what lets it go on, whatever that switch says.
  if (world.level !== undefined && STEP_LEVEL[role] > world.level && !picked) return start("level");
  // A pick runs whatever the level, but from the level that shows the role's switch the switch decides (#156); below it, Stop
  // (every switch stopped) holds the pick too, as the tick's `switchOnFor` does (#482).
  const stopped = world.switches !== undefined && Object.values(world.switches).every((each) => each === "stopped");
  if (world.switches && world.switches[role] !== "started" && (!picked || (world.level ?? 0) >= STEP_LEVEL[role] || stopped)) return start("switch");
  if (world.usageHolds?.(role)) return start("usage");
  if (world.paceHolds?.(role)) return start("pace");
  if (run.timer && Date.parse(run.timer.time) > now) return start("timer");
  if (world.workElsewhere) return start("elsewhere");
  // Don't outrun the person (#223): a new Item's triage, and new work (a first implement step), wait while too much waits for a person.
  // Work under way, its fix rounds, the triage of an Item that has its job and a person's own pick go on.
  const capped = capKind(role, first, fresh);
  if (capped && world.waiting && world.waiting.count >= world.waiting.caps[capped] && !picked) return start("cap");
  return start(world.unreachable ? "unreachable" : "slot");
}

/** Which cap holds a step that has not started: new triage's, new work's, or none. */
export function capKind(role: Step, first: boolean, fresh: boolean): keyof WaitingCaps | null {
  if (role === "triage") return fresh ? "triage" : null;
  return role === "implement" && first ? "work" : null;
}
