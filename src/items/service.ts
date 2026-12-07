// The item commands (docs/PEOPLE.md, "Claiming and handing back"): file, claim, hand back, release, list.
// One set of rules over the host ports, used by the command line (directly on the meta ref or on
// GitHub) and by the server's endpoints (meta branch, when the server is up). It writes through the
// existing writers: a `claimed`, `revision` and `released` line on the meta branch, an assignee, a pull
// request and a label on GitHub, an assignee and a hand-back comment on Jira. A refusal is a `Refused` with the reason in words.

import { inertTags } from "../core/inert.ts";
import { linksOf } from "../core/links.ts";
import { FROM_CLAUDE_CODE, HANDBACK_LABEL, holdStands, PERSON_HOLD_YEARS } from "../model/people.ts";
import { isPriority, PRIORITIES } from "../model/priority.ts";
import type { Priority, Ref, StoredLink, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { inertText } from "../orchestrator/hostText.ts";
import { workBranch } from "../orchestrator/paths.ts";
import type { WorkPort, WriteOutcome, WritePort } from "../ports/host.ts";
import { PartlyAssigned } from "../ports/host.ts";
import type { RemoteBranches } from "./remoteBranch.ts";

export { FROM_CLAUDE_CODE, HANDBACK_LABEL };

/** Why a command did nothing. The text is for the person at the terminal. */
export class Refused extends Error {}

export interface Backend {
  kind: "metaBranch" | "github" | "jira";
  /** The host id in refs. */
  host: string;
  /** Meta branch: this machine's name; a person's claim is `name@machine`. */
  machine?: string;
  /** The person: the name given or read from the config or git (meta branch), the token's login (GitHub), the token's account (Jira: Cloud's account id, Data Center's user name). */
  who: string;
  /** The person as people read them, when `who` is an id (Jira's display name). */
  name?: string;
  /** GitHub and Jira: `Host.agentClaim`. */
  agentClaim?: (ref: Ref) => Promise<string | undefined>;
  /**
   * Jira: the writes go through another account's token (the server's, for the board's picked person), so the host does not say
   * who acted: a hand-back's comment and property name the person, and a release always leaves a comment that names them.
   */
  onBehalf?: boolean;
  work: WorkPort;
  write: WritePort;
  /** GitHub or Jira: the meta branch beside the host, whose drafts (decision 173) `list` shows too. */
  drafts?: WorkPort;
  now: () => Date;
  /** The links only Scope Soup keeps (this machine's record), read when relations are listed; without it only the host's links show. */
  storedLinks?: () => readonly StoredLink[];
  /** The branch changes go to; a hand-back's pull request targets it. */
  mainBranch: string;
  /** The project's remote, where a hand-back reads the Item's branch. Without it nothing can be handed back. */
  branches?: RemoteBranches;
}

export interface Row {
  id: string;
  ref: string;
  title: string;
  state: string;
  priority?: Priority;
  /** Who holds it, in words; absent when nobody does. */
  holder?: string;
  holderKind?: "person" | "agent";
  mine: boolean;
  /** A hold whose clock has run out (an agent's): it counts as free. */
  free: boolean;
  /** Nobody holds it but it has a change (a person handed it back, or an agent built it): it is on its way through review and merging, not free. */
  inReview?: boolean;
}

const open = (item: WorkItem): boolean => item.state !== "done" && item.state !== "abandoned";

/** The id as the user typed it (`A-3`, `#12`, `12`, or a ref key) on this backend's host. */
export function itemRef(backend: Pick<Backend, "kind" | "host">, name: string): Ref {
  const prefix = `${backend.host}:work:`;
  let id = name.trim();
  if (id.startsWith(prefix)) id = id.slice(prefix.length);
  if (backend.kind === "github") id = id.replace(/^#/, "");
  if (id === "" || /[\s/\\]/.test(id)) throw new Refused(`"${name}" is not an item id.`);
  if (backend.kind === "github" && !/^\d+$/.test(id)) throw new Refused(`"${name}" is not an issue number.`);
  if (backend.kind === "jira") {
    if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(id)) throw new Refused(`"${name}" is not a Jira issue key (DEMO-12).`);
    id = id.toUpperCase();
  }
  return { host: backend.host, kind: "work", id };
}

/** The hold is this person's, whatever machine wrote it: a person is not tied to a machine (only agents are). */
const isMe = (backend: Who, item: WorkItem): boolean => {
  const actor = item.holder?.actor;
  if (!actor || actor.bot) return false;
  const at = actor.id.lastIndexOf("@");
  const id = backend.kind === "metaBranch" && at > 0 ? actor.id.slice(0, at) : actor.id;
  // GitHub's logins are the same in any case.
  return backend.kind === "github" ? id.toLowerCase() === backend.who.toLowerCase() : id === backend.who;
};

/** Who acts: enough of a backend to say whether a hold is theirs. */
type Who = Pick<Backend, "kind" | "who" | "name">;

/** The person in words. */
const shown = (backend: Who): string => backend.name ?? backend.who;

/** A hold counts while it has no end (an assignee), it is a person's (no stall timer), or its end is ahead. */
const live = (item: WorkItem, now: Date): boolean => holdStands(item.holder, now.getTime());

async function fetchItem(backend: Backend, ref: Ref): Promise<WorkItem> {
  const item = await backend.work.getWork(ref);
  if (!item) throw new Refused(`There is no item ${ref.id} on ${backend.host}.`);
  return item;
}

const wording = (item: WorkItem): string => `${item.ref.id} "${item.title}"`;

/** The command a refusal suggests, for the person at the terminal; the board has buttons instead and leaves it out. */
const hint = (board: boolean, command: string): string => (board ? "" : `: ${command}`);

/** Whether this person holds the item now. */
export const holdsIt = (backend: Who, item: WorkItem, now: Date): boolean => isMe(backend, item) && live(item, now);

const agentWorking = (item: WorkItem, name: string): string => `${wording(item)} is held by ${name}, an agent that is working on it. Claim does not take it from the agent: wait for it, or pick a state for it on its board (Backlog, for one) to interrupt the agent.`;

/**
 * Why this person cannot claim the item now; nothing when they can (or hold it already). The same words refuse `item claim`
 * and explain a board's Claim button that cannot be pressed (`board`: without the command-line hints).
 */
export function whyNotClaim(backend: Who, item: WorkItem, now: Date, board = false): string | undefined {
  if (!open(item)) return `${wording(item)} is ${item.state}.`;
  if (item.draft) return `${wording(item)} is a draft an agent proposed: a person approves it on the board first.`;
  if (!item.holder || !live(item, now) || isMe(backend, item)) return undefined;
  const who = item.holder.actor;
  if (who.bot) return agentWorking(item, who.name);
  return `${wording(item)} is held by ${who.name}. Ask them, or release it first (anyone may)${hint(board, `item release ${item.ref.id}`)}${board ? "." : ""}`;
}

/** Why this person cannot hand the item back now; nothing when they can. Only the holder hands an item back. */
export function whyNotHandBack(backend: Who, item: WorkItem, now: Date, board = false): string | undefined {
  if (!open(item)) return `${wording(item)} is ${item.state}.`;
  if (holdsIt(backend, item, now)) return undefined;
  if (item.holder && live(item, now)) return `${wording(item)} is held by ${item.holder.actor.name}${item.holder.actor.bot ? " (an agent)" : ""}, not by ${shown(backend)}. Only the holder hands an item back.`;
  return `${wording(item)} is not held by anyone. Claim it first${hint(board, `item claim ${item.ref.id}`)}${board ? "." : ""}`;
}

/** Why this person cannot release the item's hold; nothing when they can. Anyone releases a person's hold, nobody an agent's. */
export function whyNotRelease(item: WorkItem, now: Date): string | undefined {
  const holder = item.holder;
  if (!holder || !live(item, now)) return `${wording(item)} is not held by anyone.`;
  if (holder.actor.bot) return agentWorking(item, holder.actor.name);
  return undefined;
}

const refuse = (why: string | undefined): void => {
  if (why !== undefined) throw new Refused(why);
};

export function farUntil(now: Date): string {
  const end = new Date(now.getTime());
  end.setUTCFullYear(end.getUTCFullYear() + PERSON_HOLD_YEARS);
  return end.toISOString();
}

const byPerson = (backend: Backend) => ({ who: backend.who, agent: false });

// --- new ---

export interface NewItem {
  title: string;
  body?: string;
  priority?: string;
  labels?: string[];
  /** The person holds the item from the start: one write, so Scope Soup cannot pick it up in between. */
  claim?: boolean;
  /** With `claim`: where the hold came from (`claude-code`). */
  from?: string;
  /** The Item it goes under (#365), by its id or number. */
  parent?: string;
}

export async function createItem(backend: Backend, input: NewItem): Promise<{ ref: Ref; shared: WriteOutcome["shared"]; message: string }> {
  if (!backend.write.createWork) throw new Refused(`Items cannot be filed on ${backend.host}: it is read-only here.`);
  const title = input.title.trim();
  if (title === "") throw new Refused("Give the item a title (--title).");
  if (input.priority !== undefined && input.priority !== "" && !isPriority(input.priority)) throw new Refused(`The priority must be one of ${PRIORITIES.join(", ")}.`);
  const priority = input.priority ? (input.priority as Priority) : undefined;
  // Under an existing Item (#365); a new Item can be in no loop.
  const parentId = input.parent?.trim().replace(/^#/, "");
  const parent: Ref | undefined = parentId ? { host: backend.host, kind: "work", id: parentId } : undefined;
  if (parent && !(await backend.work.getWork(parent))) throw new Refused(`There is no item ${parentId} to put it under.`);
  // On Jira the text goes out inert, as Scope Soup's other writes there: no mention, no closing keyword.
  const jira = backend.kind === "jira";
  const done = await backend.write.createWork({
    title: jira ? inertText(title) : title,
    ...(input.body?.trim() ? { body: jira ? inertText(input.body) : input.body } : {}),
    ...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {}),
    ...(priority && backend.kind !== "github" ? { priority } : {}),
    ...(parent ? { parent } : {}),
    // In Backlog (decision 121), unless the person takes it as they file it: then they chose it, and it is in To do.
    lane: input.claim ? "todo" : "backlog",
    // metaBranch: the item and its first lines (`created`, and the person's `claimed`) are one commit. GitHub: the assignee is part of the create call.
    ...(backend.kind === "metaBranch"
      ? {
        log: [
          { kind: "created", by: byPerson(backend) },
          ...(input.claim ? [{ kind: "claimed", by: byPerson(backend), fields: { until: farUntil(backend.now()), ...(input.from ? { from: input.from } : {}) } }] : []),
        ],
      }
      : input.claim ? { assignees: [backend.who] } : {}),
  });
  const notes: string[] = [];
  if (input.claim) notes.push(`${shown(backend)} holds it; Scope Soup will not start it`);
  if (priority && backend.kind === "github") notes.push("GitHub has no priority field; it was not kept (add a label if you want one)");
  if (parent) notes.push(done.linked === false ? `not under ${parent.id}: ${done.problem ?? "the host refused it"}` : `a child of ${parent.id}`);
  if (done.shared === "pending") notes.push(`not shared yet${done.problem ? ` (${done.problem})` : ""}; it goes with the next round`);
  return { ref: done.work, shared: done.shared, message: `Filed ${done.work.id}: ${title}${notes.length > 0 ? `. Note: ${notes.join("; ")}` : ""}` };
}

// --- claim ---

export interface ClaimOptions {
  /** Where the hold came from (`claude-code`), written in the claim. */
  from?: string;
}

/**
 * A person's claim or hand-back puts work under way, which is never in Backlog (decision 121): an Item there moves to To do, with
 * an `edited` line on a host that keeps a log. True when it moved.
 */
async function outOfBacklog(backend: Backend, ref: Ref, before: WorkItem): Promise<boolean> {
  if (!before.backlog || !backend.write.editWork) return false;
  await backend.write.editWork(ref, { lane: "todo" });
  if (backend.kind === "metaBranch" && backend.write.appendLog) await backend.write.appendLog(ref, { kind: "edited", by: byPerson(backend), fields: { changed: ["lane"] } });
  return true;
}

const MOVED_WORDS = " It moved from Backlog to To do.";

export async function claimItem(backend: Backend, name: string, options: ClaimOptions = {}): Promise<{ ref: Ref; shared: WriteOutcome["shared"]; message: string; movedToTodo?: true }> {
  const before = await fetchItem(backend, itemRef(backend, name));
  const done = await claimOnly(backend, name, options);
  return (await outOfBacklog(backend, done.ref, before)) ? { ...done, message: `${done.message}${MOVED_WORDS}`, movedToTodo: true } : done;
}

/**
 * GitHub and Jira, once `person` is assigned: an agent's claim that came first stands, and the assignees are put back. So they are when the
 * agents' claims cannot be fetched: an agent on another machine may be working on it. An agent looks for an assignee after its claim is
 * shared, so of two at the same moment at least one sees the other.
 */
async function yieldToAgent(backend: Backend, item: WorkItem, person: string, whose: string): Promise<void> {
  let why: string;
  try {
    const agent = await backend.agentClaim?.(item.ref);
    if (!agent) return;
    why = `was taken by ${agent} first, an agent that is working on it`;
  } catch (error) {
    why = `cannot be taken now: an agent on another machine may be working on it, and ${error instanceof Error ? error.message : String(error)}`;
  }
  const had = item.holder && !item.holder.actor.bot ? [item.holder.actor.id] : [];
  const refusal = `${wording(item)} ${why}.`;
  try {
    await backend.write.setAssignees!(item.ref, had, [person]);
  } catch (error) {
    throw new Refused(`${refusal} It should not be ${whose}, but ${person} is still assigned on ${backend.kind === "github" ? "GitHub" : "Jira"}, where the assignee could not be put back: ${error instanceof Error ? error.message : String(error)}`);
  }
  throw new Refused(`${refusal} It is not ${whose}.`);
}

async function claimOnly(backend: Backend, name: string, options: ClaimOptions): Promise<{ ref: Ref; shared: WriteOutcome["shared"]; message: string }> {
  const ref = itemRef(backend, name);
  const now = backend.now();
  const item = await fetchItem(backend, ref);
  refuse(whyNotClaim(backend, item, now));
  if (backend.kind !== "metaBranch") {
    if (!backend.write.setAssignees) throw new Refused(`Items cannot be taken on ${backend.host}: it is read-only here.`);
    if (isMe(backend, item)) return { ref, shared: "shared", message: `${wording(item)} is already yours.` };
    await backend.write.setAssignees(ref, [backend.who], []);
    await yieldToAgent(backend, item, backend.who, "yours");
    return { ref, shared: "shared", message: `${shown(backend)} holds ${wording(item)} (assigned on ${backend.kind === "github" ? "GitHub" : "Jira"}). Scope Soup will not start it.` };
  }
  if (!backend.write.appendLog) throw new Refused(`Items cannot be taken on ${backend.host}: it is read-only here.`);
  if (isMe(backend, item) && live(item, now)) return { ref, shared: "shared", message: `${wording(item)} is already yours.` };
  const outcome = await backend.write.appendLog(ref, { kind: "claimed", by: byPerson(backend), fields: { until: farUntil(now), ...(options.from ? { from: options.from } : {}) } });
  // The fold of the log says whose claim stands: the earliest does.
  const after = await backend.work.getWork(ref);
  if (after?.holder && !isMe(backend, after)) throw new Refused(`${wording(item)} was taken by ${after.holder.actor.name} first. It is theirs.`);
  const warn = outcome.shared === "pending" ? ` Not shared with the other machines yet${outcome.problem ? ` (${outcome.problem})` : ""}: until it is, another machine can still start the item.` : "";
  return { ref, shared: outcome.shared, message: `${backend.who} holds ${wording(item)}. Scope Soup will not start it.${warn}` };
}

// --- hand back ---

/**
 * A hand-back names nothing but the Item: its branch is fixed (`scopesoup/<item>`, `workBranch`), and Scope Soup reads the
 * branch's tip from the remote itself, after a fetch. The note is for the reviewer.
 */
export interface HandBack {
  note?: string;
}

/** The commands a person copies to work on an Item's branch: start it from the main branch, or switch to it when it is on the remote; then push. */
export function branchCommands(branch: string, remote: string, mainBranch: string): { start: string; resume: string; push: string } {
  return {
    start: `git fetch ${remote} && git switch -c ${branch} ${remote}/${mainBranch}`,
    resume: `git fetch ${remote} && git switch ${branch}`,
    push: `git push ${remote} ${branch}`,
  };
}

/** The tip of the Item's branch on the remote, after a fetch; or a refusal that says why it cannot be handed back. */
async function remoteTip(backend: Backend, branch: string): Promise<string> {
  const remote = backend.branches;
  if (!remote) throw new Refused(`Scope Soup cannot read the project's remote here, so it cannot read ${branch} to hand it back.`);
  const { remote: name, mainBranch } = remote.names();
  let found;
  try {
    found = await remote.fetch(branch);
  } catch (error) {
    throw new Refused(`${branch} could not be read: ${error instanceof Error ? error.message : String(error)}.`);
  }
  if (found.state === "missing") throw new Refused(`${branch} is not on ${name}. Push it with "${branchCommands(branch, name, mainBranch).push}", then hand back.`);
  if (found.state === "empty") throw new Refused(`${branch} on ${name} has no commits beyond ${mainBranch}: there is nothing to hand back. Commit the work and push it, then hand back.`);
  return found.sha;
}

export async function handBackItem(backend: Backend, name: string, input: HandBack = {}): Promise<{ ref: Ref; change?: Ref; shared: WriteOutcome["shared"]; message: string; movedToTodo?: true }> {
  const before = await fetchItem(backend, itemRef(backend, name));
  const done = await handBackOnly(backend, name, input);
  return (await outOfBacklog(backend, done.ref, before)) ? { ...done, message: `${done.message}${MOVED_WORDS}`, movedToTodo: true } : done;
}

async function handBackOnly(backend: Backend, name: string, input: HandBack): Promise<{ ref: Ref; change?: Ref; shared: WriteOutcome["shared"]; message: string }> {
  const ref = itemRef(backend, name);
  const now = backend.now();
  const item = await fetchItem(backend, ref);
  refuse(whyNotHandBack(backend, item, now));
  const branch = workBranch(ref);
  const sha = await remoteTip(backend, branch);
  const note = input.note?.trim();
  if (backend.kind === "github") {
    const { write } = backend;
    if (!write.openChange || !write.setLabels || !write.setAssignees) throw new Refused(`Items cannot be handed back on ${backend.host}: it is read-only here.`);
    const body = `${note ? `${note}\n\n` : ""}Handed back by ${backend.who} for Scope Soup's review.\n\nCloses #${ref.id}`;
    const change = await write.openChange({ branch: branch, target: backend.mainBranch, title: item.title, body });
    await write.setLabels(change, [HANDBACK_LABEL], []);
    await write.setAssignees(ref, [], [backend.who]);
    return { ref, change, shared: "shared", message: `Handed back ${wording(item)}: pull request #${change.id} from ${branch}, labelled ${HANDBACK_LABEL}. Scope Soup reviews it next.` };
  }
  if (backend.kind === "jira") {
    const { write } = backend;
    if (!write.recordHandback || !write.setAssignees) throw new Refused(`Items cannot be handed back on ${backend.host}: it is read-only here.`);
    // The hand-back comment first: until the assignee is taken off, nothing adopts it.
    await write.recordHandback(ref, { sha, branch, ...(note ? { note: inertText(note) } : {}), ...(backend.onBehalf ? { person: { id: backend.who, name: inertText(shown(backend)) } } : {}) });
    await write.setAssignees(ref, [], [backend.who]);
    return { ref, shared: "shared", message: `Handed back ${wording(item)} on ${branch} (${sha.slice(0, 9)}), with a comment on Jira, and unassigned. Scope Soup reviews it next, then checks and merges it.` };
  }
  const { write } = backend;
  if (!write.appendLog) throw new Refused(`Items cannot be handed back on ${backend.host}: it is read-only here.`);
  // The revision first: until the hold is released nothing reads it. Written again, it is the same revision.
  await write.appendLog(ref, { kind: "revision", by: byPerson(backend), fields: { sha, branch, handback: true, ...(note ? { note } : {}) } });
  const released = await write.appendLog(ref, { kind: "released", by: byPerson(backend), fields: { reason: `handed back on ${branch}${note ? `: ${note}` : ""}` } });
  const warn = released.shared === "pending" ? ` Not shared with the other machines yet${released.problem ? ` (${released.problem})` : ""}.` : "";
  return { ref, shared: released.shared, message: `Handed back ${wording(item)} on ${branch} (${sha.slice(0, 9)}). Scope Soup reviews it next, then checks and merges it.${warn}` };
}

// --- release ---

/**
 * Lets go of an item's hold. People are equals and trust each other, so anyone releases anyone's hold, and the log says
 * who released whose (`of` on the `released` line; a comment on GitHub). An agent's claim is not a person's to end: Scope Soup
 * stops nothing that runs, and the claim ends by itself at its `until`.
 */
export async function releaseItem(backend: Backend, name: string, note?: string): Promise<{ ref: Ref; shared: WriteOutcome["shared"]; message: string }> {
  const ref = itemRef(backend, name);
  const now = backend.now();
  const item = await fetchItem(backend, ref);
  refuse(whyNotRelease(item, now));
  const holder = item.holder!;
  const mine = isMe(backend, item);
  const whose = mine ? "" : `${holder.actor.name}'s hold on `;
  const text = note?.trim();
  if (backend.kind === "github" || backend.kind === "jira") {
    if (!backend.write.setAssignees) throw new Refused(`Items cannot be released on ${backend.host}: it is read-only here.`);
    await backend.write.setAssignees(ref, [], [mine ? backend.who : holder.actor.id]);
    const jira = backend.kind === "jira";
    // Jira names people by account id: the comment names them as people read them, and the text goes out inert.
    const said = `Released by ${shown(backend)}${mine ? "" : `, held by ${jira ? holder.actor.name : holder.actor.id}`}${text ? `: ${text}` : "."}`;
    if ((text || !mine || backend.onBehalf) && backend.write.comment) await backend.write.comment(ref, jira ? inertText(said) : said);
    // An agent's claim may stand beside the assignee; then no agent picks it up, that one has it.
    // It is released already: without the other machines' claims there is only less to say.
    const agent = await backend.agentClaim?.(ref).catch(() => undefined);
    return { ref, shared: "shared", message: `${shown(backend)} released ${whose}${wording(item)} (unassigned). ${agent ? `${agent}, an agent, holds a claim on it.` : "An agent may pick it up."}` };
  }
  if (!backend.write.appendLog) throw new Refused(`Items cannot be released on ${backend.host}: it is read-only here.`);
  const outcome = await backend.write.appendLog(ref, { kind: "released", by: byPerson(backend), fields: { reason: text || (mine ? "released by the person who held it" : `released by ${backend.who}, held by ${holder.actor.name}`), ...(mine ? {} : { of: holder.actor.id }) } });
  return { ref, shared: outcome.shared, message: `${backend.who} released ${whose}${wording(item)}. An agent may pick it up.${outcome.shared === "pending" ? " Not shared with the other machines yet." : ""}` };
}

// --- assign ---

/** Who an Item is assigned to: the meta branch's person name, GitHub's login, or Jira's account (Cloud's account id, Data Center's user name) with the name people read. */
export interface Assignee {
  id: string;
  name?: string;
}

/** Why this person cannot assign the item now; nothing when they can. As Claim: not over, and never from an agent that holds it. */
export function whyNotAssign(item: WorkItem, now: Date): string | undefined {
  if (!open(item)) return `${wording(item)} is ${item.state}.`;
  if (item.draft) return `${wording(item)} is a draft an agent proposed: a person approves it on the board first.`;
  const holder = item.holder;
  if (holder && live(item, now) && holder.actor.bot) return agentWorking(item, holder.actor.name);
  return undefined;
}

/** Whether `to` holds the item now, by the name the backend's people go by. */
const holdsAs = (backend: Backend, item: WorkItem, to: Assignee, now: Date): boolean => holdsIt({ kind: backend.kind, who: to.id, ...(to.name ? { name: to.name } : {}) }, item, now);

/**
 * Gives the Item to `to` (#370): they hold it, as their own claim would, so Scope Soup does not start it. People are equals, so a person's
 * hold (anyone's) is replaced, and the host says who gave it to whom. A hold never moves the Item's card (decision 128). Someone who never
 * used Scope Soup may be named: it is written to the host only. Meta branch: a `released` line for the hold it replaces and a `claimed` line
 * with `for`, in one commit. GitHub: the assignees, and a comment. Jira: the assignee, and a comment.
 */
export async function assignItem(backend: Backend, name: string, to: Assignee): Promise<{ ref: Ref; shared: WriteOutcome["shared"]; message: string }> {
  const ref = itemRef(backend, name);
  const now = backend.now();
  const target = to.id.trim();
  if (target === "" || target.length > 100 || /[\u0000-\u001f\u007f]/.test(target)) throw new Refused("Name the person to give it to.");
  // `@` is where a hold names its machine (`ines@laptop-a`), and no GitHub login has one; Jira's account (a Data Center user name may be
  // an email) is resolved before it gets here.
  if (backend.kind !== "jira" && target.includes("@")) throw new Refused(`"${target}" is not a person's name: a name has no @.`);
  const item = await fetchItem(backend, ref);
  refuse(whyNotAssign(item, now));
  const person: Assignee = { id: target, ...(to.name?.trim() ? { name: to.name.trim() } : {}) };
  const shownTo = person.name ?? person.id;
  if (holdsAs(backend, item, person, now)) return { ref, shared: "shared", message: `${shownTo} holds ${wording(item)} already.` };
  const holder = item.holder && live(item, now) ? item.holder : undefined;
  const replaced = holder ? `, in place of ${holder.actor.name}` : "";
  const given = `${shown(backend)} gave ${wording(item)} to ${shownTo}${replaced}. Scope Soup will not start it.`;
  if (backend.kind === "github" || backend.kind === "jira") {
    const { write } = backend;
    if (!write.setAssignees) throw new Refused(`Items cannot be assigned on ${backend.host}: it is read-only here.`);
    const jira = backend.kind === "jira";
    if (jira) await write.setAssignees(ref, [person.id], []);
    else if (write.assignOnly) {
      // Added and read back before anyone is taken off: a name GitHub does not take leaves the assignees as they were.
      try {
        await write.assignOnly(ref, person.id);
      } catch (error) {
        if (error instanceof PartlyAssigned) throw new Refused(`${shownTo} was given ${wording(item)}, but GitHub kept its other assignees, so it may still show as theirs: ${error.message}. Take them off on GitHub.`);
        throw new Refused(`GitHub did not assign ${shownTo} to ${wording(item)}: is it a login with access to the repository? (${error instanceof Error ? error.message : String(error)})`);
      }
    } else await write.setAssignees(ref, [person.id], holder ? [holder.actor.id] : []);
    await yieldToAgent(backend, item, person.id, `${shownTo}'s`);
    // The host's record says who holds it now, as on the meta branch.
    const after = await backend.work.getWork(ref);
    if (!after || !holdsAs(backend, after, person, now)) throw new Refused(`${wording(item)} is held by ${after?.holder?.actor.name ?? "nobody"} after the change, not by ${shownTo}.`);
    // The host's own record names only the account that wrote: the comment says who gave it to whom. Jira's text goes out inert.
    const said = `Assigned to ${shownTo} by ${shown(backend)}${holder ? `, in place of ${jira ? holder.actor.name : holder.actor.id}` : ""}.`;
    if (write.comment) await write.comment(ref, jira ? inertText(said) : said);
    return { ref, shared: "shared", message: given };
  }
  const { write } = backend;
  if (!write.appendLog) throw new Refused(`Items cannot be assigned on ${backend.host}: it is read-only here.`);
  const lines = [
    // The hold it replaces is let go first, as a release by this person names it (`of`), so the claim for the new person takes.
    ...(holder ? [{ kind: "released", by: byPerson(backend), fields: { reason: `given to ${person.id} by ${backend.who}`, of: holder.actor.id } }] : []),
    { kind: "claimed", by: byPerson(backend), fields: { until: farUntil(now), ...(person.id === backend.who ? {} : { for: person.id }) } },
  ];
  const outcome = lines.length > 1 && write.appendLogs ? await write.appendLogs(ref, lines) : await (async () => {
    let last: WriteOutcome | undefined;
    for (const line of lines) last = await write.appendLog!(ref, line);
    return last!;
  })();
  // The fold of the log says whose claim stands: an agent's written meanwhile does.
  const after = await backend.work.getWork(ref);
  if (!after || !holdsAs(backend, after, person, now)) throw new Refused(`${wording(item)} was taken by ${after?.holder?.actor.name ?? "someone else"} first. It is not ${shownTo}'s.`);
  const warn = outcome.shared === "pending" ? ` Not shared with the other machines yet${outcome.problem ? ` (${outcome.problem})` : ""}: until it is, another machine can still start the item.` : "";
  return { ref, shared: outcome.shared, message: `${given}${warn}` };
}

// --- list ---

export interface ListFilter {
  mine?: boolean;
  free?: boolean;
  /** Also the items that are done or abandoned. */
  all?: boolean;
  /** Only items whose id, title, labels or text hold every word of this (any case). */
  search?: string;
  /** Only items that are not done or abandoned (also with `all`, `childrenOf` or `relatedTo`, which otherwise show closed ones too). */
  open?: boolean;
  /** Only the children of this item, closed ones included. */
  childrenOf?: string;
  /** Only the items linked to this one by any link type, from either side, closed ones included. */
  relatedTo?: string;
}

/** Whether every word of `search` is in the item's id, title, labels, text or verification, in any case. */
export function matchesSearch(item: WorkItem, search: string): boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = [item.ref.id, `#${item.ref.id}`, item.title, ...item.labels, item.body ?? "", item.verification ?? ""].join("\n").toLowerCase();
  return words.every((word) => text.includes(word));
}

export async function listItems(backend: Backend, filter: ListFilter = {}): Promise<Row[]> {
  const now = backend.now();
  const page = await backend.work.listWork();
  // A GitHub or Jira project's drafts are on the meta branch beside it (decision 173).
  const drafts = backend.drafts ? (await backend.drafts.listWork()).items.filter((item) => item.proposedBy) : [];
  const rows: Row[] = [];
  const childrenOf = filter.childrenOf ? refKey(itemRef(backend, filter.childrenOf)) : undefined;
  const relatedTo = filter.relatedTo ? itemRef(backend, filter.relatedTo) : undefined;
  const related = new Set<string>();
  if (relatedTo) {
    const subject = [...page.items, ...drafts].find((each) => refKey(each.ref) === refKey(relatedTo));
    if (!subject) throw new Refused(`There is no item ${relatedTo.id}.`);
    // The parent and the children have their own filter (`--children-of`).
    for (const link of linksOf(subject, [...page.items, ...drafts], backend.storedLinks?.() ?? [])) if (link.side !== "parent" && link.side !== "child") related.add(refKey(link.other));
  }
  for (const item of [...page.items, ...drafts]) {
    if (filter.open ? !open(item) : !filter.all && !childrenOf && !relatedTo && !open(item)) continue;
    if (childrenOf && !(item.parent && refKey(item.parent) === childrenOf)) continue;
    if (relatedTo && !related.has(refKey(item.ref))) continue;
    if (filter.search && !matchesSearch(item, filter.search)) continue;
    const held = live(item, now) ? item.holder : undefined;
    const mine = isMe(backend, item) && !!held;
    // A Jira issue's revisions are in its record (`hostRecord`) and a person's hand-back as `handedBack`.
    const revised = (item.log ?? []).some((line) => line.kind === "revision") || !!item.handedBack || (backend.kind === "jira" && (item.hostRecord?.log ?? []).some((line) => line.kind === "revision"));
    const inReview = open(item) && !held && revised;
    // A draft (decision 173) is nobody's to take until a person approves it.
    const free = open(item) && !held && !inReview && !item.draft;
    if (filter.mine && !mine) continue;
    if (filter.free && !free) continue;
    rows.push({
      id: item.ref.id, ref: refKey(item.ref), title: item.title, state: item.draft ? "draft" : item.state, ...(item.priority ? { priority: item.priority } : {}),
      ...(held ? { holder: held.actor.name, holderKind: held.actor.bot ? ("agent" as const) : ("person" as const) } : {}),
      mine, free, ...(inReview ? { inReview } : {}),
    });
  }
  return rows;
}

/** A row as one line of text. */
export function rowText(row: Row): string {
  const holder = row.holder ? `held by ${row.holder}${row.holderKind === "agent" ? " (agent)" : ""}${row.mine ? " (you)" : ""}` : row.state === "done" || row.state === "abandoned" ? "" : row.inReview ? "in review" : "free";
  return [row.id.padEnd(6), row.state.padEnd(9), (row.priority ?? "").padEnd(8), holder.padEnd(32), row.title].join(" ").trimEnd();
}

// --- show ---

/** One item in full, for `item show`: what a triage reads of another Item. The text is data. */
export interface Details {
  id: string;
  ref: string;
  title: string;
  state: string;
  labels: string[];
  priority?: Priority;
  /** The other items it relates to, each with its state; done and abandoned ones are included. */
  relations: Relations;
  holder?: string;
  url?: string;
  body: string;
  verification?: string;
}

/** An item another item relates to. The title is data from people, with its marker tags made inert. */
export interface Relation {
  id: string;
  ref: string;
  title: string;
  state: string;
}

/** What an item relates to; a kind with none is an empty list (the parent is absent without one). */
export interface Relations {
  parent?: Relation;
  children: Relation[];
  blockedBy: Relation[];
  blocks: Relation[];
  related: Relation[];
  conflictsWith: Relation[];
  duplicateOf: Relation[];
  duplicatedBy: Relation[];
}

/** The relation kinds in the order `item show` prints them, with their labels. */
const RELATION_LABELS: readonly [Exclude<keyof Relations, "parent">, string][] = [
  ["children", "Children"], ["blockedBy", "Blocked by"], ["blocks", "Blocks"], ["related", "Related"],
  ["conflictsWith", "Conflicts with"], ["duplicateOf", "Duplicate of"], ["duplicatedBy", "Duplicated by"],
];

function relationsOf(backend: Backend, item: WorkItem, works: readonly WorkItem[]): Relations {
  const byKey = new Map(works.map((work) => [refKey(work.ref), work]));
  const relation = (ref: Ref): Relation => {
    const work = byKey.get(refKey(ref));
    return { id: ref.id, ref: refKey(ref), title: work ? inertTags(work.title.replace(/\s+/g, " ").trim()) : "(not found)", state: work?.state ?? "unknown" };
  };
  const relations: Relations = { children: [], blockedBy: [], blocks: [], related: [], conflictsWith: [], duplicateOf: [], duplicatedBy: [] };
  if (item.parent) relations.parent = relation(item.parent);
  for (const work of works) if (work.parent && refKey(work.parent) === refKey(item.ref)) relations.children.push(relation(work.ref));
  // The item's own blockers come first, also when the host reports no link for them.
  for (const blocker of item.blockedBy) relations.blockedBy.push(relation(blocker));
  for (const link of linksOf(item, works, backend.storedLinks?.() ?? [])) {
    if (link.side === "blockedBy" && relations.blockedBy.some((each) => each.ref === refKey(link.other))) continue;
    // The parent and the children are listed above.
    if (link.side === "parent" || link.side === "child") continue;
    relations[link.side].push(relation(link.other));
  }
  return relations;
}

export async function itemDetails(backend: Backend, name: string): Promise<Details> {
  const item = await fetchItem(backend, itemRef(backend, name));
  const works = (await backend.work.listWork()).items;
  return {
    id: item.ref.id, ref: refKey(item.ref), title: item.title, state: item.state, labels: item.labels,
    ...(item.priority ? { priority: item.priority } : {}),
    relations: relationsOf(backend, item, works),
    ...(item.holder && live(item, backend.now()) ? { holder: item.holder.actor.name } : {}),
    ...(item.ref.url ? { url: item.ref.url } : {}),
    body: item.body ?? "",
    ...(item.verification ? { verification: item.verification } : {}),
  };
}

/** An item in full as text. */
export function detailsText(details: Details): string {
  const facts = [
    `State: ${details.state}`,
    ...(details.priority ? [`Priority: ${details.priority}`] : []),
    ...(details.labels.length > 0 ? [`Labels: ${details.labels.join(", ")}`] : []),
    ...(details.holder ? [`Held by: ${details.holder}`] : []),
    ...(details.url ? [`Link: ${details.url}`] : []),
  ];
  const one = (relation: Relation): string => `  ${relation.id} (${relation.state}) ${relation.title}`;
  const relations = [
    ...(details.relations.parent ? [`Parent:`, one(details.relations.parent)] : []),
    ...RELATION_LABELS.flatMap(([kind, label]) => (details.relations[kind].length > 0 ? [`${label}:`, ...details.relations[kind].map(one)] : [])),
  ];
  return [`${details.id} ${details.title}`, ...facts, ...(relations.length > 0 ? ["", ...relations] : []), "", details.body.trim() || "(no description)", ...(details.verification ? ["", `Verification: ${details.verification}`] : [])].join("\n");
}
