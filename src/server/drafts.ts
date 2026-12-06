// A person's Approve or Deny of a draft Item (decision 172), from its Item page (`POST /api/item/draft`). A draft is a meta branch
// Item; its text is edited with the Item page's normal edit before Approve. Deny closes it as abandoned (an `edited` line, so History
// keeps it). Approve on a project whose Items are on the meta branch writes an `approved` line, which clears the mark: it stays in
// Backlog for a person to move. On a GitHub or Jira project Approve moves this one Item there through the move a Connect uses
// (`src/items/moveToHost.ts`: one new issue, found again on a retry, its history as a comment, the draft closed), then writes the
// Related link from the new issue to the Item the draft was proposed from, and the `approved` line.

import { proposedWords } from "../core/links.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Host, WritePort } from "../ports/host.ts";
import { moveItems, moveLines } from "../items/moveToHost.ts";
import { keepLink } from "../store/links.ts";
import type { Store } from "../store/store.ts";

/** Where the drafts are, and where an approved one goes. */
export interface DraftsPort {
  /** The meta branch host the drafts are on. */
  host: string;
  write: Pick<WritePort, "editWork" | "appendLog">;
  /**
   * On a GitHub or Jira project: the project's host an approved draft moves to (writes on), and how the Related link to its source is
   * written there (the board's edit of that host). Absent on a meta branch project, where Approve only clears the mark.
   */
  moveTo?: { kind: "github" | "jira"; host: Host; link?(item: Ref, source: Ref): Promise<unknown> };
  /** Why Approve cannot be done here (the project's host is read-only): Deny still can. */
  approveOff?: string;
}

export type DraftAction = "approve" | "deny";

export type DraftDecision =
  | { ok: true; message: string; item: Ref }
  | { ok: false; status: number; code: string; message: string };

/** Reads `POST /api/item/draft`'s body: `{ ref, action }`, or what is wrong with it. */
export function draftRequest(body: Record<string, unknown>): { ref: string; action: DraftAction } | string {
  if (typeof body.ref !== "string" || !body.ref.trim() || (body.action !== "approve" && body.action !== "deny")) return 'Give { "ref": "host:work:id", "action": "approve" | "deny" }.';
  return { ref: body.ref.trim(), action: body.action };
}

/** A person's decision on the draft `draft`. Refused for an Item that is not a draft (any more), and Approve where it cannot be done. */
export async function decideDraft(store: Store, drafts: DraftsPort, draft: WorkItem, action: DraftAction, who: string, at: string): Promise<DraftDecision> {
  if (!draft.draft || draft.ref.host !== drafts.host) return { ok: false, status: 409, code: "NOT_A_DRAFT", message: `${draft.ref.id} is not a draft (any more): reload it.` };
  const by = { who, agent: false };
  if (action === "deny") {
    await drafts.write.editWork!(draft.ref, { state: "abandoned" });
    await drafts.write.appendLog!(draft.ref, { kind: "edited", by, fields: { changed: ["state"], state: "abandoned", via: "draft denied" } });
    return { ok: true, message: `Denied the draft ${draft.ref.id} "${draft.title}": it is closed as abandoned.`, item: draft.ref };
  }
  if (drafts.approveOff) return { ok: false, status: 403, code: "READ_ONLY", message: drafts.approveOff };
  const move = drafts.moveTo;
  if (!move) {
    await drafts.write.appendLog!(draft.ref, { kind: "approved", by });
    return { ok: true, message: `Approved the draft ${draft.ref.id} "${draft.title}": it is an Item in Backlog now.`, item: draft.ref };
  }
  const report = await moveItems({
    kind: move.kind, items: [draft], all: store.list<WorkItem>("work", drafts.host), from: drafts.write, to: move.host, by: who, labels: true,
  });
  const row = report.rows[0];
  if (report.failed || !row?.to) throw new Error(moveLines(report).join(" "));
  const made: Ref = { host: move.host.info.id, kind: "work", id: move.kind === "github" ? row.to.replace(/^#/, "") : row.to };
  await drafts.write.appendLog!(draft.ref, { kind: "approved", by, fields: { to: row.to } });
  // The link to the Item it was proposed from stays: written on the new issue, with who made it in Scope Soup's record.
  const source = draft.proposedBy?.item;
  if (source) {
    await move.link?.(made, source);
    keepLink(store, { from: refKey(made), type: "related", to: refKey(source), by: `${proposedWords(draft.proposedBy!.role)}; approved by ${who}`, at, kept: "host" }, who, `${who} approved the draft ${draft.ref.id}, which became ${row.to}: it stays linked to ${source.id}.`);
  }
  return { ok: true, message: `Approved the draft ${draft.ref.id}: it is ${row.to} on ${move.kind === "github" ? "GitHub" : "Jira"} now.`, item: made };
}
