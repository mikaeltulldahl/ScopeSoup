// A proposed restructuring (decision 179): a list of operations on Items. Each names the Item it changes: the one triage ran on, an
// existing one by its id, or a new one by the name its `create` gives it. The list says the structure wanted, not steps: Scope Soup orders
// the writes itself. Text from an agent or a person: data.

import type { KeptLinkType, Ref } from "./types.ts";
import { plural } from "./plural.ts";

/** The links an operation can add or remove, each from one side: `parent` (its parent is `to`), `blockedBy`, and the others of decision 168. */
export type OpLinkType = "parent" | "blockedBy" | KeptLinkType;

/** A link type in words, between two Items: "A-3 child of A-1". */
export const OP_LINK_WORDS: Record<OpLinkType, string> = { parent: "child of", blockedBy: "blocked by", related: "related to", duplicateOf: "duplicate of", conflictsWith: "conflicts with" };
export const OP_LINK_TYPES = Object.keys(OP_LINK_WORDS) as readonly OpLinkType[];

export type RestructureOp =
  /** A new Item, under the name the other operations use for it. */
  | { op: "create"; item: string; title: string; description: string; verification: string }
  /** An Item's new text; a field left out stays. `seen`: `itemTextHash` of the text it replaces, so a newer text is never overwritten. */
  | { op: "edit"; item: string; seen: string; title?: string; description?: string; verification?: string }
  | { op: "link" | "unlink"; item: string; type: OpLinkType; to: string }
  /** Closed as a duplicate of `duplicateOf`, or without it as replaced. */
  | { op: "close"; item: string; duplicateOf?: string };

/** An operation that has been carried out: its place in `ops`, and for a `create` the Item made. */
export interface DoneOp {
  op: number;
  made?: Ref;
}

/** What a person decides on, as it is kept in the question on the Item. */
export interface ProposedRestructuring {
  /** Its own id, in each new Item's marker line, so a later restructuring of the same Item never takes this one's Items. */
  id: string;
  reason: string;
  ops: RestructureOp[];
  /** The answers recorded on the Item when it was proposed, carried over into each new Item's text. */
  carried?: string;
}

/** A proposed restructuring with what has been done of it (Scope Soup's store; also found on the host). A retry does the rest. */
export interface Restructuring extends ProposedRestructuring {
  done?: DoneOp[];
}

/**
 * What the `restructuring` lines of an Item's log, or of an issue's record, say of one restructuring (decision 183): the machine that
 * decides on it, or did last, and what was done when it wrote its last line.
 */
export interface BegunRestructuring {
  id: string;
  who: string;
  machine: string;
  /** The restructuring is that machine's until then. */
  until: string;
  /** The last line's own id, which the machine's next line names (`follows`). */
  take: string;
  /** The person's own version of the list, when they changed it. */
  ops?: RestructureOp[];
  done: DoneOp[];
}

/**
 * The restructurings begun, from the lines in the file's order, which is the order the remote took them in. A line takes the restructuring
 * when no other machine has it at the line's time. One that `follows` a line of its machine (to keep it, or let it go) counts only right
 * after that line: not once another machine had it in between, also when that one let it go since. The others count for nothing.
 */
export function begunIn(lines: readonly { at: string; kind: string; by: { who: string; machine?: string }; fields: Record<string, unknown> }[]): BegunRestructuring[] {
  const begun = new Map<string, BegunRestructuring>();
  for (const { at, kind, by, fields } of lines) {
    const { id, until, take, follows } = fields;
    if (kind !== "restructuring" || typeof id !== "string" || typeof take !== "string" || typeof until !== "string" || Number.isNaN(Date.parse(until)) || !by.machine) continue;
    const had = begun.get(id);
    if (follows !== undefined ? had?.take !== follows : had && had.machine !== by.machine && Date.parse(had.until) > Date.parse(at)) continue;
    const read = fields.ops === undefined ? undefined : asOps(fields.ops);
    const own = read && "ops" in read ? read.ops : undefined;
    const ops = own ?? had?.ops;
    begun.set(id, { id, who: by.who, machine: by.machine, until, take, ...(ops ? { ops } : {}), done: joinDone(own ? [] : had?.done ?? [], asDone(fields.done)) });
  }
  return [...begun.values()];
}

function asDone(value: unknown): DoneOp[] {
  return (Array.isArray(value) ? (value as unknown[]) : []).flatMap((each) => {
    const { op, made } = (typeof each === "object" && each !== null ? each : {}) as { op?: unknown; made?: Partial<Ref> };
    if (typeof op !== "number" || !Number.isInteger(op) || op < 0) return [];
    return [{ op, ...(typeof made?.host === "string" && made.kind === "work" && typeof made.id === "string" ? { made: { host: made.host, kind: made.kind, id: made.id } } : {}) }];
  });
}

/** Both lists of what is done, each operation once. */
export function joinDone(a: readonly DoneOp[], b: readonly DoneOp[]): DoneOp[] {
  return [...a, ...b.filter((each) => !a.some((had) => had.op === each.op))].sort((x, y) => x.op - y.op);
}

/**
 * What a host's issue types allow as parents, by type name (Jira). A host without it allows any.
 */
export interface Hierarchy {
  /** Where, for the reasons: "Jira project DEMO". */
  of: string;
  /** The type a new Item with no parent gets. */
  top: string;
  /** Per type, the types an Item under it may have; a new one gets the first. */
  below: Record<string, string[]>;
  /** The types that always have a parent (Sub-task). */
  needsParent: string[];
}

/** An Item as an operation names it (`#12`, `12`, `A-3`, `github:work:12`, a new Item's name): its id, or undefined when it is not one. */
export function opItem(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const id = name.trim().replace(/^#/, "").replace(/^[\w.-]+:work:/, "");
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) ? id : undefined;
}

/** The operations as given by triage, a person or a question on a host, or what is wrong with the first that is not one. Blank texts count as left out. */
export function asOps(value: unknown): { ops: RestructureOp[] } | { problem: string } {
  if (!Array.isArray(value) || value.length === 0) return { problem: "A restructuring needs a list of operations." };
  const ops: RestructureOp[] = [];
  for (const [index, entry] of (value as unknown[]).entries()) {
    const given = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const problem = (what: string): { problem: string } => ({ problem: `Operation ${index + 1} ${what}` });
    const text = (field: string): string => (typeof given[field] === "string" ? (given[field] as string).trim() : "");
    const item = opItem(given.item);
    if (!item) return problem("names no Item.");
    switch (given.op) {
      case "create":
        if (!text("title")) return problem("makes a new Item without a title.");
        ops.push({ op: "create", item, title: text("title"), description: text("description"), verification: text("verification") });
        break;
      case "edit": {
        const fields = Object.fromEntries((["title", "description", "verification"] as const).flatMap((field) => (text(field) ? [[field, text(field)]] : [])));
        if (Object.keys(fields).length === 0) return problem(`edits ${item} and gives no new text.`);
        ops.push({ op: "edit", item, seen: text("seen"), ...fields });
        break;
      }
      case "link":
      case "unlink": {
        const to = opItem(given.to);
        if (!to || !OP_LINK_TYPES.includes(given.type as OpLinkType)) return problem(`needs a link type (${OP_LINK_TYPES.join(", ")}) and the Item it goes to.`);
        ops.push({ op: given.op, item, type: given.type as OpLinkType, to });
        break;
      }
      case "close": {
        const of = opItem(given.duplicateOf);
        ops.push({ op: "close", item, ...(of ? { duplicateOf: of } : {}) });
        break;
      }
      default:
        return problem("is none of create, edit, link, unlink and close.");
    }
  }
  return { ops };
}

/** A restructuring as a question line or comment keeps it, or undefined when it is not one. */
export function asProposedRestructuring(value: unknown): ProposedRestructuring | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { id, reason, ops: given, carried } = value as Record<string, unknown>;
  const read = asOps(given);
  if (!("ops" in read) || typeof id !== "string" || !/^[0-9a-f]{6,16}$/.test(id)) return undefined;
  return { id, reason: typeof reason === "string" ? reason : "", ops: read.ops, ...(typeof carried === "string" && carried.trim() ? { carried } : {}) };
}

/** What a person decides on of a restructuring, without what has been done of it. */
export function proposedOf({ id, reason, ops, carried }: Restructuring): ProposedRestructuring {
  return { id, reason, ops, ...(carried ? { carried } : {}) };
}

/** The same restructuring with every text in it passed through `inert` (what goes to a host). */
export function mapTexts(proposal: ProposedRestructuring, inert: (text: string) => string): ProposedRestructuring {
  return {
    ...proposal,
    reason: inert(proposal.reason),
    ops: proposal.ops.map((op) => (op.op === "create" || op.op === "edit" ? { ...op, ...Object.fromEntries((["title", "description", "verification"] as const).flatMap((field) => (op[field] !== undefined ? [[field, inert(op[field])]] : []))) } : op)),
    ...(proposal.carried ? { carried: inert(proposal.carried) } : {}),
  };
}

/** The restructuring in a few words: "2 new Items, 1 edit, 3 link changes, 1 close". */
export function opsWords(ops: readonly { op: RestructureOp["op"] }[]): string {
  const count = (...kinds: string[]): number => ops.filter((each) => kinds.includes(each.op)).length;
  return ([[count("create"), "new Item"], [count("edit"), "edit"], [count("link", "unlink"), "link change"], [count("close"), "close"]] as const)
    .flatMap(([many, word]) => (many > 0 ? [plural(many, word)] : [])).join(", ");
}

/** An Item as an operation names it, in words: a new one by its title, an existing one by its id (`#12` for a number). */
export function opName(ops: readonly RestructureOp[], item: string): string {
  const made = ops.find((each) => each.op === "create" && each.item === item);
  return made?.op === "create" ? `"${made.title}"` : /^\d+$/.test(item) ? `#${item}` : item;
}

/** One operation as a line a person reads. `name` is how an Item is named there; a new Item by its title unless given. */
export function opWords(ops: readonly RestructureOp[], op: RestructureOp, name: (item: string) => string = (item) => opName(ops, item)): string {
  switch (op.op) {
    case "create": return `New Item ${opName(ops, op.item)}`;
    case "edit": return `Edit ${name(op.item)} (${(["title", "description", "verification"] as const).filter((field) => op[field] !== undefined).join(", ")})`;
    case "link": return `Add link: ${name(op.item)} ${OP_LINK_WORDS[op.type]} ${name(op.to)}`;
    case "unlink": return `Remove link: ${name(op.item)} ${OP_LINK_WORDS[op.type]} ${name(op.to)}`;
    case "close": return `Close ${name(op.item)} as ${op.duplicateOf ? `a duplicate of ${name(op.duplicateOf)}` : "replaced"}`;
  }
}
