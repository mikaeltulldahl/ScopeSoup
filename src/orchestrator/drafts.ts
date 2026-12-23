// Item drafts (#339, which replaces #126's store-only drafts): a new Item an agent proposes is an Item on the meta
// branch, in Backlog, marked a draft until a person approves it. Triage, the implementor and the reviewer may list `drafts` in their
// answer; with `review.shouldFindings: "draft"` an approval's `should` findings are one more. Each is made with its text made inert and
// a `created` line naming the Item it was proposed from (`proposedBy`, which is also its link to that Item), its role and its id. The
// same draft (same source Item, normalized title and description) is made once, whatever became of the first. Nothing reaches GitHub
// or Jira before Approve (`src/server/drafts.ts`).

import { createHash } from "node:crypto";
import type { DraftRole, Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Host, NewWork, Page, WritePort } from "../ports/host.ts";
import type { Store } from "../store/store.ts";
import { itemName } from "./assumptions.ts";
import { inertText, withoutMarks } from "./hostText.ts";
import type { Finding } from "./jobs.ts";

/** A draft as an agent gave it. Text from an agent: data. */
export interface ProposedDraft {
  title: string;
  description: string;
  verification: string;
}

/** Most drafts taken from one answer; the rest are dropped. */
export const MAX_DRAFTS = 10;

const text = (value: unknown, chars: number): string => (typeof value === "string" ? value.trim().slice(0, chars) : "");

/** The `drafts` of an answer: each needs a title. At most `MAX_DRAFTS`, each text clipped. Markup is the caller's to check. */
export function asDrafts(value: unknown, hasMarkup: (value: unknown) => boolean): ProposedDraft[] {
  if (!Array.isArray(value)) return [];
  const out: ProposedDraft[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== "object" || entry === null || hasMarkup(entry)) continue;
    const given = entry as Record<string, unknown>;
    const title = text(given.title, 200).replace(/\s+/g, " ");
    if (!title) continue;
    out.push({ title, description: text(given.description, 20_000), verification: text(given.verification, 5_000) });
  }
  return out.slice(0, MAX_DRAFTS);
}

const clipped = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text);

/** The one draft the `should` findings of an approved change of `item` become (`review.shouldFindings: "draft"`). Their text is data from an agent. */
export function shouldDraft(item: Pick<WorkItem, "ref" | "title">, should: readonly Finding[]): ProposedDraft {
  const name = itemName(item as WorkItem);
  const listed = should.map((finding) => `- ${finding.file ? `\`${finding.file}\`: ` : ""}${clipped(finding.text.trim(), 600)}`).join("\n");
  return {
    title: `Follow-ups from the review of ${name} (${clipped(item.title.trim().replace(/\s+/g, " "), 60)})`,
    description: [
      `The review of ${name} ("${item.title}") approved its change and said ${should.length === 1 ? "this finding" : "these findings"} should still change:`,
      listed,
      `${name}'s change went on to the merge without ${should.length === 1 ? "it" : "them"}. One small change that does what the finding${should.length === 1 ? " says" : "s say"}.`,
    ].join("\n\n"),
    verification: `Each finding of the review of ${name} listed above is done.`,
  };
}

/** Text as drafts are compared: case and spacing aside. */
export const normalText = (text: string): string => text.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * A draft's id: its source Item, normalized title and normalized description, so the same draft is one object however often it is
 * proposed, and one with the same title but other text is its own.
 */
export function draftId(from: Ref, draft: Pick<ProposedDraft, "title" | "description">): string {
  return createHash("sha256").update([refKey(from), normalText(draft.title), normalText(draft.description)].join("|")).digest("hex").slice(0, 12);
}

/** A zero-width space: breaks a word or a marker for a host's parser, invisible to a reader. */
const ZWSP = String.fromCharCode(0x200b);

/** Lines shaped like a restructuring's new Item's marker (`withoutMarkers` in restructure.ts) or a draft's. */
const MARKER_LINES = /^(\s*)(I)(tem \S+ of restructuring)|^(\s*)(F)(ound while working on)/gim;

/** Agent text made inert: no mention or closing keyword, no hidden mark, and no line that could pose as a new Item's or a draft's marker. */
export function inertDraft(value: string): string {
  return withoutMarks(inertText(value))
    .replace(MARKER_LINES, (_all: string, a?: string, b?: string, c?: string, d?: string, e?: string, f?: string) => (b ? `${a}${b}${ZWSP}${c}` : `${d}${e}${ZWSP}${f}`));
}

/** The last line of a draft's text: the Item it came from (`#N` on GitHub, which links it there once the draft moves). */
export function draftMarker(from: Ref): string {
  return `Found while working on ${from.host === "github" ? `#${from.id}` : from.id}.`;
}

/** Where drafts are made: a meta branch host with writes on (the project's own, or one kept for drafts beside GitHub or Jira). */
export interface DraftsHost {
  host: string;
  write: Pick<WritePort, "createWork" | "editWork" | "appendLog">;
  /** Reads a draft back, so the store has it before the next sync (and the same draft is not made twice meanwhile). */
  read?(ref: Ref): Promise<WorkItem | null>;
}

/**
 * The new meta branch Item a proposed draft becomes: in Backlog, its text made inert and ending in the draft's marker line, the AI label
 * where the project keeps one, and a `created` line by the agent naming the source Item, the role and the draft's id.
 */
export function draftWork(from: Ref, role: DraftRole, draft: ProposedDraft, label?: string): NewWork {
  const verification = inertDraft(draft.verification);
  return {
    title: inertDraft(draft.title).replace(/\s+/g, " ").slice(0, 200),
    body: `${inertDraft(draft.description)}\n\n${draftMarker(from)}`.trim(),
    ...(verification ? { verification } : {}),
    lane: "backlog",
    labels: label ? [label] : [],
    log: [{ kind: "created", by: { who: "scopesoup", agent: true }, fields: { proposedBy: refKey(from), role, draft: draftId(from, draft) } }],
  };
}

export interface ProposedResult {
  /** The drafts made now. */
  made: { ref: Ref; title: string }[];
  /** Titles of drafts proposed before from the same source Item with the same text (open, approved, moved or denied). */
  known: string[];
  /** A write that failed: the drafts after it (`failed`, their titles) were not made; those before it were. */
  error?: string;
  failed?: string[];
}

/**
 * Makes an agent's drafts for the Item `from` on the drafts host, one write each. One the store has already from the same source (the
 * same draft id, on an Item whatever its state) is left out; so is a second equal one in the same answer.
 */
export async function proposeDrafts(store: Store, drafts: DraftsHost, from: Ref, role: DraftRole, proposed: readonly ProposedDraft[], options: { label?: string; at: string; actor: string }): Promise<ProposedResult> {
  const result: ProposedResult = { made: [], known: [] };
  const fromKey = refKey(from);
  const seen = new Set(store.list<WorkItem>("work").flatMap((work) => (work.proposedBy && refKey(work.proposedBy.item) === fromKey ? [work.proposedBy.id] : [])));
  for (const [index, draft] of proposed.entries()) {
    const id = draftId(from, draft);
    if (seen.has(id)) {
      result.known.push(draft.title);
      continue;
    }
    seen.add(id);
    const work = draftWork(from, role, draft, options.label);
    let done;
    try {
      done = await drafts.write.createWork!(work);
    } catch (error) {
      return { ...result, error: error instanceof Error ? error.message : String(error), failed: proposed.slice(index).map((each) => each.title) };
    }
    const read = await drafts.read?.(done.work).catch(() => null);
    if (read) store.put(read, options.actor, options.at);
    result.made.push({ ref: done.work, title: work.title });
  }
  return result;
}

/** What a project beside GitHub or Jira reads of its meta branch's Items: a draft, or one that was a draft (denied, or moved on Approve). */
export const isDraftRow = (work: WorkItem): boolean => work.proposedBy !== undefined && (work.draft === true || work.state === "done" || work.state === "abandoned");

/**
 * A meta branch host as a GitHub or Jira project reads it beside its own host: only its drafts, still drafts or closed (denied, or moved
 * on Approve), so no open Item there is ever work on this project (an approved draft is its new issue). Its other Items (a move's
 * leftovers) stay off the board; no changes or watch.
 */
export function draftsOnly(host: Host & { work: NonNullable<Host["work"]> }): Host {
  const shown = isDraftRow;
  const only = (page: Page<WorkItem>): Page<WorkItem> => ({ ...page, items: page.items.filter(shown) });
  return {
    info: host.info,
    ...(host.stop ? { stop: () => host.stop!() } : {}),
    work: {
      listWork: async (since) => only(await host.work.listWork(since)),
      getWork: async (ref) => {
        const work = await host.work.getWork(ref);
        return work && shown(work) ? work : null;
      },
    },
    ...(host.write ? { write: host.write } : {}),
  };
}
