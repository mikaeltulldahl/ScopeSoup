// What a move keeps of an Item's priority and labels (decision 189), and what it says it cannot. Pure: no host is called here; what a
// host has now (`HostHolds`) is given. Used by the move itself and by the preview before it, so both say the same.

import type { Priority, WorkItem } from "../model/types.ts";
import type { HostHolds } from "../ports/host.ts";
import { priorityFromLabels } from "../model/priority.ts";

/** Scope Soup's own bookkeeping labels on GitHub (`scopesoup:*`) and Jira (`scopesoup-*`). Never copied as labels. */
export const ownLabel = (label: string): boolean => /^scopesoup[:-]/i.test(label.trim());

/** GitHub's longest label name. */
const GITHUB_LABEL_LONGEST = 50;

export interface Kept {
  /** The labels to give the new issue. */
  labels: string[];
  /** The priority to give it, when the host can hold it. */
  priority?: Priority;
  /** Of `labels` (and the priority's own on GitHub), those the host does not have yet; empty when the host could not say. */
  fresh: string[];
  /** What is not kept as it was, in words, with what happens to it. */
  notes: string[];
}

/** The priority's label on GitHub. */
export const priorityLabel = (priority: Priority): string => `priority:${priority}`;

/**
 * An Item's labels and priority as the new host takes them. Labels: Scope Soup's own are left out; on GitHub a `priority:*` label (which
 * GitHub's reading would take as the priority) and a name over 50 characters are left out; on Jira a space becomes "-". Two that are the
 * same but for case are one. The priority goes to GitHub as its label; on Jira only when the site has a name for it.
 */
export function keptOf(kind: "github" | "jira", item: Pick<WorkItem, "labels" | "priority">, holds?: HostHolds): Kept {
  const labels: string[] = [];
  const notes: string[] = [];
  const has = (name: string): boolean => labels.some((each) => each.toLowerCase() === name.toLowerCase());
  for (const raw of item.labels) {
    const label = raw.trim();
    if (label === "") continue;
    if (ownLabel(label)) notes.push(`label ${label} is Scope Soup's own bookkeeping, so it is not copied`);
    else if (kind === "github" && /^priority:/i.test(label)) notes.push(`label ${label} would be read as the priority on GitHub, so it is not copied`);
    else if (kind === "github" && label.length > GITHUB_LABEL_LONGEST) notes.push(`label "${label.slice(0, 20)}..." is longer than the ${GITHUB_LABEL_LONGEST} characters GitHub allows, so it is not copied`);
    else {
      const taken = kind === "jira" ? label.replace(/\s+/g, "-") : label;
      if (taken !== label) notes.push(`label "${label}" becomes "${taken}" (Jira labels hold no spaces)`);
      if (!has(taken)) labels.push(taken);
    }
  }
  let priority: Priority | undefined;
  if (item.priority) {
    if (kind === "jira" && holds?.priorities && holds.priorities[item.priority] === undefined) notes.push(`priority ${item.priority} is not kept: this Jira has no priority that host.priorities maps to it`);
    else priority = item.priority;
  }
  const names = [...labels, ...(priority && kind === "github" ? [priorityLabel(priority)] : [])];
  const fresh = holds?.labels ? names.filter((name) => !holds.labels!.some((each) => each.toLowerCase() === name.toLowerCase())) : [];
  return { labels, ...(priority ? { priority } : {}), fresh, notes };
}

/** What the preview says before Items move to a host: what goes along, which labels are new there, and what is not kept (the Item and the reason). */
export function keepLines(kind: "github" | "jira", items: readonly Pick<WorkItem, "ref" | "labels" | "priority">[], holds?: HostHolds): string[] {
  const kept = items.map((item) => ({ item, kept: keptOf(kind, item, holds) }));
  const lines: string[] = [];
  if (kept.some(({ item, kept }) => kept.labels.length > 0 || kept.priority || item.labels.length > 0 || item.priority)) {
    lines.push(kind === "github"
      ? "Priority and labels go along: the priority as the label priority:<name>, the labels as they are."
      : "Priority and labels go along: the priority as Jira's priority (by host.priorities), the labels as they are.");
  }
  const fresh = [...new Set(kept.flatMap((each) => each.kept.fresh))];
  if (fresh.length > 0) lines.push(kind === "github" ? `New labels on the repository (made when the first issue gets them): ${fresh.join(", ")}.` : `New labels on Jira (a label exists by being used): ${fresh.join(", ")}.`);
  const notes = kept.flatMap(({ item, kept }) => kept.notes.map((note) => `${item.ref.id}: ${note}`));
  if (notes.length > 0) lines.push(`Not kept as they were: ${notes.join("; ")}.`);
  return lines;
}

/** One open issue as it is on the host a move goes back from. */
export interface HeldIssue {
  id: string;
  labels: readonly string[];
  priority?: Priority | undefined;
  /** The host's priority name when none of Scope Soup's matches it (Jira). */
  unmappedPriority?: string | undefined;
}

/** The label as the meta branch's list holds it: no comma or bracket (the list would split it), on one line. */
export const metaLabel = (label: string): string => label.replace(/[,[\]]/g, " ").replace(/\s+/g, " ").trim();

/**
 * The labels and priority a move back brings to the meta branch, and what it leaves. GitHub: `priority:*` labels are the priority (the
 * most urgent one counts), `scopesoup:*` are Scope Soup's own; Jira: its priority by `host.priorities`, `scopesoup-*` are Scope Soup's own.
 */
export function keptBack(kind: "github" | "jira", issue: HeldIssue): { labels: string[]; priority?: Priority; notes: string[] } {
  const labels: string[] = [];
  const notes: string[] = [];
  const priority = issue.priority ?? (kind === "github" ? priorityFromLabels([...issue.labels]) : undefined);
  for (const raw of issue.labels) {
    if (ownLabel(raw)) {
      notes.push(`label ${raw.trim()} is Scope Soup's own bookkeeping, so it is not copied`);
      continue;
    }
    if (kind === "github" && /^priority:/i.test(raw.trim())) {
      if (priorityFromLabels([raw]) === undefined) notes.push(`label ${raw.trim()} names no priority Scope Soup knows, so it is not copied`);
      else if (priorityFromLabels([raw]) !== priority) notes.push(`label ${raw.trim()} is not the most urgent priority label, so it is not copied`);
      continue;
    }
    const clean = metaLabel(raw);
    if (clean !== raw.trim()) notes.push(`label "${raw.trim()}" becomes "${clean}" (the meta branch's list takes no comma or bracket)`);
    if (clean !== "" && !labels.some((each) => each.toLowerCase() === clean.toLowerCase())) labels.push(clean);
  }
  if (!priority && issue.unmappedPriority) notes.push(`priority "${issue.unmappedPriority}" is not one of Scope Soup's (host.priorities names no match), so the Item has none`);
  return { labels, ...(priority ? { priority } : {}), notes };
}

/** The preview before a move back: what is not kept as it was. Nothing is said when everything is. */
export function keepBackLines(kind: "github" | "jira", issues: readonly HeldIssue[]): string[] {
  const notes = issues.flatMap((issue) => keptBack(kind, issue).notes.map((note) => `${issue.id}: ${note}`));
  return notes.length > 0 ? [`Priority and labels come along. Not kept as they were: ${notes.join("; ")}.`] : issues.some((issue) => issue.labels.length > 0 || issue.priority) ? ["Priority and labels come along."] : [];
}
