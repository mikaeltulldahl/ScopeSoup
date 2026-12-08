// Moving Items from the meta branch to GitHub Issues or Jira, when the project connects to that host from Settings (#127,
// decision 98). Only the Items a person ticked move, in four rounds, so a run that stops anywhere is finished by the next:
//   1. each becomes a new issue (title, description, verification, made inert) whose text ends with a marker line naming the old
//      id; an issue an earlier run made is found by that marker (on Jira through an unfiltered look at the project) and reused;
//      one that falls outside the host's filter stops the move before any old Item is touched;
//   2. references to moved Items (moved now or by an earlier run, found by their `moved` line) are rewritten to the new ids, in
//      the text of every moved Item whose text names one; code and addresses are left alone;
//   3. each Item's history goes to its new issue as one comment, and the old Item gets a `moved` log line naming it;
//   4. only then, after `beforeClose` says nothing got in the way, the old Items are closed (abandoned).
// Relationships (decision 177) go with them: a child is made under its parent's new issue (parents first), and once every issue exists
// each Item's parent is checked by reading it back, its blockers and other links are written, and Jira's "relates to" is added to a
// parent it could only keep in Scope Soup's record. What points to an Item that is not moved is left out and named in the report.
// What Scope Soup kept of an Item and the host has no field for (its vote, a person's size and paths) goes in the new issue's record in one commit
// with a `carried` line (`carryOver`); a rerun writes nothing, and no vote or size already there is overwritten. Moved text keeps code as it is,
// and on GitHub a bare `#12` links to nothing (`movedText`).
// Priority and labels (decision 189) are given to the issue as it is made (`keptOf`), so an issue found again has them already; what the host
// cannot hold is named in the row, on a rerun too.
// A history comment can be posted twice if a run stops between it and its `moved` line.
// (`githubMove.ts` is the other way: GitHub issues imported into the meta branch.)

import type { Ref, WorkItem } from "../model/types.ts";
import type { Host, WorkPort, WritePort } from "../ports/host.ts";
import { WorkGone } from "../ports/host.ts";
import { inertText, inertTextKeepingCode, splitCode, withoutIssueLinks } from "../orchestrator/hostText.ts";
import { personScope } from "../core/scope.ts";
import { writeLinks } from "../orchestrator/hostActions.ts";
import { carriedLinks } from "./moveLinks.ts";
import type { CarriedFacts, LinkDelta } from "../ports/host.ts";
import { LINK_WORDS } from "../core/links.ts";
import { keptOf, type Kept } from "./moveKeeps.ts";

/** The last line of a moved Item's new issue: which meta branch Item it was. */
export const movedMarker = (id: string): string => `Moved from Scope Soup's meta branch: Item ${id}.`;
const MARKER = /^Moved from Scope Soup's meta branch: Item (\S+)\.$/gm;

/** Any line shaped like the marker broken, so text cannot pose as a moved Item. */
const withoutMarkerLines = (text: string): string => text.replace(/^(\s*)M(oved from Scope Soup's meta branch)/gim, "$1M​$2");

/** Item text made inert, with any line shaped like the marker broken, so text cannot pose as a moved Item. */
export function inertMoved(text: string): string {
  return withoutMarkerLines(inertText(text));
}

/**
 * Item text on its way to a new host (decision 177): code spans and fenced blocks are moved as they are, everything else is made inert as
 * `inertMoved` does (also where a code span is malformed or unclosed: it is not code then), and on GitHub a bare `#12` links to nothing.
 * Marker lines and Scope Soup's hidden marks are broken everywhere, in code too, since what reads the text on the host does not know code.
 */
export function movedText(text: string, kind: "github" | "jira", keep: readonly string[] = []): string {
  let out = inertTextKeepingCode(text, { issueLinks: kind === "jira" });
  // `keep`: names (`#7`) of issues that really exist and that the text is meant to link (a draft's "Found while working on #7").
  if (kind === "github") for (const name of keep) if (/^#\d+$/.test(name)) out = out.replace(new RegExp(`#\\u200b(?=${name.slice(1)}(?!\\d))`, "g"), "#");
  return withoutMarkerLines(out).replace(/<!--(\s*)scopesoup:/gi, "<!--$1​scopesoup:");
}

/** How a new issue is named in text: `#12` on GitHub (so GitHub links it), the key on Jira. */
export const newName = (kind: "github" | "jira", ref: Ref): string => (kind === "github" ? `#${ref.id}` : ref.id);

/** Fenced code, inline code and web addresses: left as they are when ids are rewritten. */
const KEEP = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`|\bhttps?:\/\/[^\s)>\]]+)/g;

/** Whole ids of moved Items replaced by their new names, outside code and addresses; nothing else changes. `readCode`: code as `splitCode` reads it (a move to a host). */
export function rewriteIds(text: string, names: ReadonlyMap<string, string>, readCode = false): string {
  if (names.size === 0) return text;
  const ids = [...names.keys()].sort((a, b) => b.length - a.length).map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![A-Za-z0-9_#/&-])(${ids.join("|")})(?![A-Za-z0-9_-])`, "g");
  const rewrite = (part: string): string => part.split(KEEP).map((each, index) => (index % 2 === 1 ? each : each.replace(pattern, (id) => names.get(id) ?? id))).join("");
  return readCode ? splitCode(text).map((piece) => (piece.code ? piece.text : rewrite(piece.text))).join("") : rewrite(text);
}

/** An Item's title on the new host: on GitHub a bare `#12` in it links to nothing. */
const movedTitle = (title: string, kind: "github" | "jira"): string => (kind === "github" ? withoutIssueLinks(title) : title);

/** The history as one comment: one line per log line, oldest first, made inert. */
export function historyComment(item: WorkItem, kind: "github" | "jira"): string {
  const lines = (item.history ?? []).map((line) => `- ${line.at.slice(0, 16).replace("T", " ")} ${line.by.name}: ${line.text.replace(/\s+/g, " ").trim()}`);
  return movedText([`History of Item ${item.ref.id} on Scope Soup's meta branch, oldest first:`, "", ...(lines.length > 0 ? lines : ["(no lines)"])].join("\n"), kind);
}

const movedLine = (item: WorkItem) => [...(item.log ?? [])].reverse().find((each) => each.kind === "moved" && typeof each.fields.to === "string");
/** Where an Item went, by its `moved` log line: the new issue's name. */
const movedTo = (item: WorkItem): string | undefined => {
  const line = movedLine(item);
  return line ? String(line.fields.to) : undefined;
};
const movedHost = (item: WorkItem): string | undefined => {
  const host = movedLine(item)?.fields.host;
  return typeof host === "string" ? host : undefined;
};

export interface MoveOptions {
  kind: "github" | "jira";
  /** The Items to move, as the store has them (with their history and log). */
  items: readonly WorkItem[];
  /** Every Item of the meta branch, closed ones too: those an earlier run moved name their new issue in their `moved` line. */
  all?: readonly WorkItem[];
  /** The meta branch host's writes: the `moved` line and the close. */
  from: Pick<WritePort, "appendLog" | "editWork">;
  /** The new host, with writes on. */
  to: Host;
  /** Where issues an earlier run made are looked for: the new host's project without its filter. Default `to.work`. */
  find?: WorkPort;
  /** Why an issue (just made, or found again) falls outside the host's filter, or undefined. */
  outside?: (ref: Ref) => Promise<string | undefined>;
  /** Just before the old Items are closed: what is in the way now (busy machines), or nothing. */
  beforeClose?: () => string | undefined;
  /** The person who connected, for the log lines. */
  by: string;
  /** What finishes a move that stopped, in its words. Default "Connect again" (an approved draft's: "Approve again"). */
  retry?: string;
  /**
   * The issue each Item's own earlier run made, by Item id (`#12`, `DEMO-7`), as the caller knows it from its own record: taken as it is,
   * closed or not, with no search and no filter check (an approved draft's retry). A Connect gives none: an old `moved` line may name an
   * issue of an earlier, undone move.
   */
  known?: ReadonlyMap<string, string>;
  /** Right after an issue is made, before anything else: the caller records it, so a retry or a Deny knows of it (an approved draft's). */
  created?(item: WorkItem, name: string): Promise<unknown>;
  /** Names of issues (`#7`) that exist on the new host and that the moved text is meant to link, kept as links when a bare `#N` is broken (a draft's source). */
  keepLinks?: readonly string[];
}

export interface MoveRow {
  id: string;
  title: string;
  /** The new issue's name (`#12`, `DEMO-7`), once it exists. */
  to?: string;
  did: ("created" | "found" | "linked" | "parent" | "links" | "carried" | "history" | "closed")[];
  /** The priority and labels the new issue was made with, in words ("priority major, labels bug, ui"); nothing for an issue found again. */
  kept?: string;
  /** The new parent's name; `kept` says whether the host keeps it, or only Scope Soup's record (Jira) with a "relates to" link beside it, and `why` the host's reason when known. */
  parent?: { to: string; kept: "host" | "record"; why?: string };
  /** The links written to the new issue, in words ("blocked by #5"). */
  links?: string[];
  /** What was written to the new issue's record of the Item's own, in words ("vote 3, given by mira"); nothing when it was there already. */
  carried?: string[];
  /** What the host said when it made the issue and something did not go as asked (its lane, for one). */
  problem?: string;
  /** What was left out and why ("blocked by A-9 (stays on the meta branch)"). */
  skipped?: string[];
}

export interface MoveReport {
  rows: MoveRow[];
  /** The first step that failed; the rest was not done. Running it again finishes it. */
  failed?: { id: string; message: string };
}

/** An issue's text as the marker is looked for in it. */
const textOf = (work: WorkItem): string => `${work.body ?? ""}\n${work.verification ?? ""}`;

/**
 * The closed Items an earlier run moved that this run can use: those a ticked Item names (parent, blocker, link, or in its text), those
 * whose text names a ticked Item (their text is rewritten), and those the ring check reaches from them through parents, children and
 * blockers. Their issues are the only ones read.
 */
function neededEarlier(items: readonly WorkItem[], earlier: readonly WorkItem[], candidates: ReadonlyMap<string, WorkItem>, text: (item: WorkItem) => { body: string; verification: string }): WorkItem[] {
  if (candidates.size === 0) return [];
  const said = (item: WorkItem): string => `${text(item).body}\n${text(item).verification}`;
  const names = (item: WorkItem, ids: Iterable<string>): string[] => {
    const own = said(item);
    return [...ids].filter((id) => rewriteIds(own, new Map([[id, "x"]]), true) !== own);
  };
  const ticked = new Set(items.map((item) => item.ref.id));
  const wanted = new Set<string>();
  const want = (id: string): void => void (candidates.has(id) && wanted.add(id));
  for (const item of items) {
    for (const ref of [...(item.parent ? [item.parent] : []), ...item.blockedBy, ...(item.links ?? []).map((link) => link.item)]) want(ref.id);
    for (const id of names(item, candidates.keys())) want(id);
  }
  for (const item of earlier) if (candidates.has(item.ref.id) && names(item, ticked).length > 0) want(item.ref.id);
  const byId = new Map([...earlier, ...items].map((item) => [item.ref.id, item]));
  const queue = [...wanted];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    const item = byId.get(id)!;
    const next = [...(item.parent ? [item.parent.id] : []), ...item.blockedBy.map((ref) => ref.id), ...earlier.filter((each) => each.parent?.id === id).map((each) => each.ref.id)];
    for (const other of next) if (candidates.has(other) && !wanted.has(other)) (wanted.add(other), queue.push(other));
  }
  return [...wanted].map((id) => candidates.get(id)!);
}

/**
 * What Scope Soup keeps of an Item on the meta branch that the new host has no field for, to go in the new issue's record: its vote (with
 * who gave it, from the newest `edited` line that changed the vote or the place), and a person's size and paths (the newest `scope` line).
 * Triage's own size and paths are not carried: the new issue is triaged again.
 */
export function carriedFacts(item: WorkItem, by: string): CarriedFacts | undefined {
  const log = item.log ?? [];
  const gave = log.findLast((line) => line.kind === "edited" && Array.isArray(line.fields.changed) && line.fields.changed.some((each) => each === "vote" || each === "place"));
  const voter = gave && !gave.by.agent && gave.by.who.trim() ? gave.by.who.trim() : by;
  const vote = typeof item.vote === "number" && Number.isFinite(item.vote) && item.vote !== 0 ? { value: item.vote, by: voter } : undefined;
  const scope = personScope(log);
  return vote || scope ? { from: item.ref.id, ...(vote ? { vote } : {}), ...(scope ? { scope: { size: scope.size, paths: scope.paths, person: scope.who } } : {}) } : undefined;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Moves the Items, in id order; stops at the first failure. Safe to run again. */
export async function moveItems(options: MoveOptions): Promise<MoveReport> {
  const { kind, to, from } = options;
  const write = to.write;
  if (!to.work || !write?.createWork || !write.editWork || !write.comment) throw new Error("The new host cannot be written to: moving Items needs writes on.");
  if (!from.appendLog || !from.editWork) throw new Error("The meta branch cannot be written to here, so no Item can be moved.");
  // Links the host has no place for, and a parent Jira cannot keep, go in Scope Soup's records of the issue: without them they would be lost silently.
  if (!write.logLinks) throw new Error("Scope Soup has nowhere to keep its own records of the new issues (the meta branch is read-only here), so Items cannot be moved: their links would be lost.");
  const items = [...options.items].sort((a, b) => a.ref.id.localeCompare(b.ref.id, undefined, { numeric: true }));
  const facts = new Map(items.flatMap((item) => { const own = carriedFacts(item, options.by); return own ? [[item.ref.id, own] as const] : []; }));
  if (facts.size > 0 && !write.carryOver) throw new Error("Scope Soup has nowhere to keep its own records of the new issues, so Items cannot be moved: their votes and sizes would be lost.");
  // Priority and labels (decision 189) go with the issue when it is made; what the host cannot hold is said in the row. The host's own
  // labels and priorities are read once; a host that cannot say is not a reason to stop.
  const holds = await write.holds?.().catch(() => undefined);
  const keeps = new Map<string, Kept>(items.map((item) => [item.ref.id, keptOf(kind, item, holds)]));
  const report: MoveReport = { rows: items.map((item) => ({ id: item.ref.id, title: item.title, did: [], ...(keeps.get(item.ref.id)!.notes.length > 0 ? { skipped: [...keeps.get(item.ref.id)!.notes] } : {}) })) };
  const rowOf = (item: WorkItem): MoveRow => report.rows[items.indexOf(item)]!;
  const by = { who: options.by, agent: false };
  const text = (item: WorkItem) => ({ body: movedText((item.body ?? "").trim(), kind, options.keepLinks), verification: movedText((item.verification ?? "").trim(), kind, options.keepLinks) });
  const fail = (id: string, message: string): MoveReport => ({ ...report, failed: { id, message } });

  const refOfName = (name: string): Ref => ({ host: to.info.id, kind: "work", id: kind === "github" ? name.replace(/^#/, "") : name });
  /** Where the Item's own issue is read through, when it may be closed or outside the filter: the unfiltered look where there is one. */
  const reader = options.find ?? to.work;
  const made = new Map<string, Ref>();
  const retry = options.retry ?? "Connect again";
  const named = new Set<string>();
  for (const item of items) {
    const name = options.known?.get(item.ref.id);
    if (!name) continue;
    made.set(item.ref.id, refOfName(name));
    named.add(item.ref.id);
  }

  // 1. Find what an earlier run made: the issue the caller knows of (closed since, perhaps), else by the marker. The same listing
  // says which Items an earlier run moved: a `moved` line alone is not trusted (the move may have been undone, or be to another host).
  const earlier = (options.all ?? []).filter((item) => !items.some((each) => each.ref.id === item.ref.id));
  /** The new names of Items moved by an earlier run, each confirmed by its marker on the issue the line names. */
  const names = new Map<string, string>();
  const candidates = new Map(earlier.filter((item) => (item.state === "done" || item.state === "abandoned") && movedTo(item) !== undefined && movedHost(item) === kind).map((item) => [item.ref.id, item]));
  /** The earlier Items this run can use, so no read is spent on, or fails for, an issue it never needs. */
  const needed = neededEarlier(items, earlier, candidates, text);
  try {
    const listed = items.every((item) => named.has(item.ref.id)) && needed.length === 0 ? [] : (await reader.listWork()).items;
    for (const work of listed) {
      for (const match of textOf(work).matchAll(MARKER)) {
        const item = items.find((each) => each.ref.id === match[1]);
        if (item && !made.has(item.ref.id) && work.title.trim() === item.title.trim()) made.set(item.ref.id, work.ref);
      }
    }
    for (const item of needed) {
      const name = movedTo(item)!;
      const ref = refOfName(name);
      let work: WorkItem | null | undefined = listed.find((each) => each.ref.id === ref.id);
      if (!work) {
        // Not being able to read it is not the same as it not being there: leaving the link out would lose it once the old Item is closed.
        try {
          work = await reader.getWork(ref);
        } catch (error) {
          if (!(error instanceof WorkGone)) return fail(items[0]?.ref.id ?? "", `${name} could not be read, to see whether ${item.ref.id} moved there: ${messageOf(error)}`);
        }
      }
      if (work && [...textOf(work).matchAll(MARKER)].some((match) => match[1] === item.ref.id)) names.set(item.ref.id, name);
    }
  } catch (error) {
    return fail(items[0]?.ref.id ?? "", `the new host's issues could not be read: ${messageOf(error)}`);
  }

  const { carried, order } = carriedLinks(items, options.all ?? [], new Set(names.keys()));
  for (const item of items) {
    const skipped = carried.get(item.ref.id)!.skipped;
    if (skipped.length > 0) (rowOf(item).skipped ??= []).push(...skipped);
  }
  /** Where a carried source id went: made or found in this run, else by an earlier run. */
  const newRef = (id: string): Ref | undefined => made.get(id) ?? (names.has(id) ? refOfName(names.get(id)!) : undefined);
  const parentWhy = new Map<string, string>();
  // Parents first, so each child is made under its parent's new issue.
  for (const item of order) {
    const row = rowOf(item);
    const found = made.get(item.ref.id);
    if (found) {
      row.did.push("found");
    } else {
      try {
        const { body, verification } = text(item);
        const parentId = carried.get(item.ref.id)!.parent;
        const parent = parentId ? newRef(parentId) : undefined;
        const done = await write.createWork({ ...(parent ? { parent } : {}), title: movedTitle(item.title.trim(), kind), body: `${body}\n\n${movedMarker(item.ref.id)}`.trim(), ...(verification ? { verification } : {}), lane: item.backlog ? "backlog" : "todo", ...(keeps.get(item.ref.id)!.labels.length > 0 ? { labels: keeps.get(item.ref.id)!.labels } : {}), ...(keeps.get(item.ref.id)!.priority ? { priority: keeps.get(item.ref.id)!.priority! } : {}) });
        made.set(item.ref.id, done.work);
        if (done.parentInRecord) parentWhy.set(item.ref.id, done.parentInRecord);
        if (done.priorityNot) (row.skipped ??= []).push(`priority ${keeps.get(item.ref.id)!.priority} (${done.priorityNot})`);
        const own = keeps.get(item.ref.id)!;
        const said = [...(own.priority && !done.priorityNot ? [`priority ${own.priority}`] : []), ...(own.labels.length > 0 ? [`labels ${own.labels.join(", ")}`] : [])];
        if (said.length > 0) row.kept = said.join(", ");
        if (done.problem && done.linked !== false) row.problem = done.problem;
        row.did.push("created");
        await options.created?.(item, newName(kind, done.work));
      } catch (error) {
        return fail(item.ref.id, messageOf(error));
      }
    }
    const ref = made.get(item.ref.id)!;
    row.to = newName(kind, ref);
    names.set(item.ref.id, row.to);
    let why: string | undefined;
    try {
      if (!named.has(item.ref.id)) why = await options.outside?.(ref);
    } catch (error) {
      return fail(item.ref.id, `${row.to} could not be read back through the host's filter: ${messageOf(error)}`);
    }
    if (why) return fail(item.ref.id, `${row.to} ${why} No old Item was closed. Change the filter (or the components new Items get) so new issues fall within it, then ${retry}: the issues made so far are found again, not made twice`);
  }

  // 2. References to moved Items, rewritten in every moved Item whose text names one (an earlier one's issue too).
  const mentions = (item: WorkItem): boolean => {
    const { body, verification } = text(item);
    const others = new Map([...names].filter(([id]) => id !== item.ref.id));
    return rewriteIds(`${body}\n${verification}`, others, true) !== `${body}\n${verification}`;
  };
  const rewrite = async (item: WorkItem, ref: Ref): Promise<void> => {
    const { body, verification } = text(item);
    await write.editWork!(ref, { body: `${rewriteIds(body, names, true)}\n\n${movedMarker(item.ref.id)}`.trim(), ...(verification ? { verification: rewriteIds(verification, names, true) } : {}) });
  };
  for (const item of items) {
    if (!mentions(item)) continue;
    try {
      await rewrite(item, made.get(item.ref.id)!);
      rowOf(item).did.push("linked");
    } catch (error) {
      return fail(item.ref.id, messageOf(error));
    }
  }
  const newly = new Set(items.map((item) => item.ref.id));
  for (const item of earlier) {
    const name = names.get(item.ref.id);
    const { body, verification } = text(item);
    const namesNew = [...newly].some((id) => rewriteIds(`${body}\n${verification}`, new Map([[id, "\u0000"]]), true) !== `${body}\n${verification}`);
    if (!name || !namesNew) continue;
    try {
      await rewrite(item, { host: to.info.id, kind: "work", id: kind === "github" ? name.replace(/^#/, "") : name });
    } catch (error) {
      return fail(item.ref.id, messageOf(error));
    }
  }

  // 3. Parents and links, now that every issue exists. Each write adds only what is missing, so a run that stopped here is finished by the next.
  for (const item of items) {
    const row = rowOf(item);
    const plan = carried.get(item.ref.id)!;
    const child = made.get(item.ref.id)!;
    try {
      if (plan.parent) {
        const parent = newRef(plan.parent)!;
        // Read back what the host says, which also tells a child made without its parent (a run that stopped, a link that failed) and
        // a parent Jira could only keep in its record.
        let now = await reader.getWork(child);
        if (!now) throw new Error(`${row.to} could not be read back to see its parent`);
        if (now.parent && now.parent.id !== parent.id) {
          // A person put it under another parent since: that choice wins, on every host.
          (row.skipped ??= []).push(`parent ${plan.parent} (${row.to} is under ${newName(kind, now.parent)} now, which was left as it is)`);
        } else {
          if (now.parent?.id !== parent.id) {
            if (!write.linkChild) throw new Error(`the new host cannot put ${row.to} under ${newName(kind, parent)}`);
            await write.linkChild(parent, child);
            now = await reader.getWork(child);
            if (now?.parent?.id !== parent.id) throw new Error(`${newName(kind, parent)} does not show as the parent of ${row.to} after it was set`);
          }
          if (now.parentInLog) {
            // The parent in the record is what the parent waits on; "relates to" is what a person sees on the issue.
            if (!write.linkRelated) throw new Error(`the new host keeps the parent of ${row.to} only in Scope Soup's record and has no "relates to" link to show it`);
            await write.linkRelated(child, parent);
            row.parent = { to: newName(kind, parent), kept: "record", why: parentWhy.get(item.ref.id) ?? "the host could not keep it as a parent" };
          } else row.parent = { to: newName(kind, parent), kept: "host" };
          row.did.push("parent");
        }
      }
      const delta: LinkDelta = {};
      const words: string[] = [];
      const add = (type: keyof LinkDelta, id: string, said: string): void => {
        const ref = newRef(id)!;
        (delta[type] ??= { add: [], remove: [] }).add.push(ref);
        words.push(`${said} ${newName(kind, ref)}`);
      };
      for (const id of plan.blockedBy) add("blockedBy", id, LINK_WORDS.blockedBy);
      for (const link of plan.links) add(link.type, link.id, LINK_WORDS[link.type]);
      if (words.length > 0) {
        await writeLinks(write, child, delta);
        row.links = words;
        row.did.push("links");
      }
      const own = facts.get(item.ref.id);
      if (own) {
        const wrote = await write.carryOver!(child, own);
        const said = [...(wrote.vote ? [`vote ${own.vote!.value} given by ${own.vote!.by}`] : []), ...(wrote.scope ? [`size ${own.scope!.size}${own.scope!.paths.length > 0 ? `, paths ${own.scope!.paths.join(" ")}` : ""} set by ${own.scope!.person}`] : [])];
        if (said.length > 0) {
          row.carried = said;
          row.did.push("carried");
        }
      }
    } catch (error) {
      return fail(item.ref.id, messageOf(error));
    }
  }

  // 4. The history, and the `moved` line that says it went.
  for (const item of items) {
    if (movedTo(item) === names.get(item.ref.id)) continue;
    try {
      await write.comment(made.get(item.ref.id)!, historyComment(item, kind));
      await from.appendLog(item.ref, { kind: "moved", by, fields: { to: names.get(item.ref.id), host: kind } });
      rowOf(item).did.push("history");
    } catch (error) {
      return fail(item.ref.id, messageOf(error));
    }
  }

  // 5. The old Items closed, last.
  const blocked = options.beforeClose?.();
  if (blocked) return fail(items[0]?.ref.id ?? "", `${blocked} No old Item was closed; ${retry} finishes it`);
  for (const item of items) {
    if (item.state === "abandoned" || item.state === "done") continue;
    try {
      await from.editWork(item.ref, { state: "abandoned" });
      rowOf(item).did.push("closed");
    } catch (error) {
      return fail(item.ref.id, messageOf(error));
    }
  }
  return report;
}

/** The report in words, one line per Item. */
export function moveLines(report: MoveReport): string[] {
  const more = (row: MoveRow): string => [
    ...(row.parent ? [row.parent.kept === "host" ? `under ${row.parent.to}` : `parent ${row.parent.to} kept in Scope Soup's record, and linked as related on the issue: ${row.parent.why}`] : []),
    ...(row.links ?? []),
    ...(row.kept ? [`kept: ${row.kept}`] : []),
    ...(row.carried && row.carried.length > 0 ? [`carried: ${row.carried.join(", ")}`] : []),
    ...(row.problem ? [row.problem] : []),
    ...(row.skipped && row.skipped.length > 0 ? [`left out: ${row.skipped.join(", ")}`] : []),
  ].join("; ");
  const lines = report.rows.map((row) => `${row.id} "${row.title}": ${row.to ? `${row.to} (${row.did.join(", ") || "nothing to do"})${more(row) ? `; ${more(row)}` : ""}` : "not moved"}`);
  if (report.failed) lines.push(`Stopped at ${report.failed.id}: ${report.failed.message}. Connect again with the same Items to finish; nothing is made twice.`);
  return lines;
}
