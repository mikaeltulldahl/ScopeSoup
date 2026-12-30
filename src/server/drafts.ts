// A person's Approve or Deny of a draft Item (#339): the answer to its one question (`src/core/draftQuestion.ts`), sent
// through `POST /api/answer(s)`. A draft is a meta branch Item; its text is edited with the Item page's normal edit before Approve.
// Deny closes it as abandoned (an `edited` line, so History keeps it). Approve on a project whose Items are on the meta branch writes
// an `approved` line, which clears the mark: it stays in Backlog for a person to move. On a GitHub or Jira project Approve first
// writes (and pushes) an `approving` line and reads it back: while another machine's line is under five minutes old, Approve and Deny
// are refused (two at once both stop); then it moves this one Item there through the move a Connect uses (`src/items/moveToHost.ts`:
// one new issue, found again on a retry, its history as a comment, the draft closed) on a host of its own, writes the `approved` line,
// and the Related link from the new issue to the Item the draft was proposed from. A move that stopped part way, or an `approved` line
// that was not written, is finished by Approve again: the draft stays one until that line.

import { randomUUID } from "node:crypto";
import { proposedWords } from "../core/links.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Host, WorkPort, WritePort } from "../ports/host.ts";
import { WriteLater } from "../ports/host.ts";
import { moveItems } from "../items/moveToHost.ts";
import { keepLink } from "../store/links.ts";
import type { Store } from "../store/store.ts";

/** The project's host as one Approve moves a draft to it: its own instance, so the sync's reads of the host are not disturbed. */
export interface MoveTarget {
  to: Host;
  /** Where an earlier Approve's issue is looked for: the project without its filter (Jira). Default `to.work`. */
  find?: WorkPort;
  /** Why the new issue falls outside the host's filter, or undefined. */
  outside?(made: Ref): Promise<string | undefined>;
}

/** Where the drafts are, and where an approved one goes. */
export interface DraftsPort {
  /** The meta branch host the drafts are on. */
  host: string;
  write: Pick<WritePort, "editWork" | "appendLog">;
  /** This machine's name, as its log lines name it: its own `approving` lines do not hold its Approve back. */
  machine?: string;
  /** A draft as the meta branch has it now, other machines' writes fetched first. Absent: the store's copy is decided on. */
  read?(ref: Ref): Promise<WorkItem | null>;
  /**
   * On a GitHub or Jira project: the project's host an approved draft moves to (a new instance for each Approve, with writes on), and
   * how the Related link to its source is written there (the board's edit of that host). Absent on a meta branch project, where
   * Approve only clears the mark.
   */
  moveTo?: { kind: "github" | "jira"; open(): MoveTarget; link?(item: Ref, source: Ref): Promise<unknown> };
  /** Why Approve cannot be done here (the project's host is read-only): Deny still can. */
  approveOff?: string;
}

export type DraftAction = "approve" | "deny";

export type DraftDecision =
  | { ok: true; message: string; item: Ref }
  | { ok: false; status: number; code: string; message: string };

/** How long an Approve's `approving` line keeps the draft for its machine: after it, another machine may take over, or Deny it. */
export const APPROVING_MS = 5 * 60_000;

const refused = (status: number, code: string, message: string): DraftDecision => ({ ok: false, status, code, message });

/** A person's decision on the draft `given`. Refused for an Item that is not a draft (any more), and Approve where it cannot be done. */
export async function decideDraft(store: Store, drafts: DraftsPort, given: WorkItem, action: DraftAction, who: string, at: string): Promise<DraftDecision> {
  const notDraft = (id: string) => refused(409, "NOT_A_DRAFT", `${id} is not a draft (any more): reload it.`);
  if (given.ref.host !== drafts.host) return notDraft(given.ref.id);
  // As the meta branch has it now: another machine may have decided it since this one's last sync.
  const draft = drafts.read ? await drafts.read(given.ref) : given;
  if (!draft?.draft) return notDraft(given.ref.id);
  const by = { who, agent: false };
  // Another machine's Approve under way: its `approving` line, written less than APPROVING_MS ago (this machine's own does not count).
  // The age is by that machine's clock: under clock skew two Approves may both go on, and then the move's search for the issue
  // carrying the draft's marker (and an `approving` line naming one already made) is what keeps them to one issue.
  const othersApproving = (work: WorkItem, token?: string) => (work.log ?? []).find((line) => line.kind === "approving" && line.fields.token !== token
    && (drafts.machine === undefined || line.by.machine !== drafts.machine) && Date.parse(at) - Date.parse(line.at) < APPROVING_MS);
  const busy = (line: { by: { who: string; machine?: string } }) => refused(409, "DECIDING", `${draft.ref.id} is being approved on ${line.by.machine ?? "another machine"} (by ${line.by.who}): try again in a few minutes.`);
  const moved = (draft.log ?? []).some((line) => line.kind === "moved");
  // The issue an Approve made, as its `moved` line, else an `approving` line written right after the issue was made, names it.
  const madeBefore = (work: WorkItem): string | undefined => {
    const lines = [...(work.log ?? [])].reverse();
    const named = lines.find((line) => line.kind === "moved" && typeof line.fields.to === "string") ?? lines.find((line) => line.kind === "approving" && typeof line.fields.to === "string");
    return named ? String(named.fields.to) : undefined;
  };
  if (action === "deny") {
    // Moved already: Approve finishes it. An Approve that keeps failing is denied once its line is old.
    if (moved) return refused(409, "DECIDING", `${draft.ref.id} has moved to the project's host on Approve: Approve again finishes it; it cannot be denied now.`);
    const recent = (draft.log ?? []).find((line) => line.kind === "approving" && Date.parse(at) - Date.parse(line.at) < APPROVING_MS);
    if (recent) return busy(recent);
    await drafts.write.editWork!(draft.ref, { state: "abandoned" });
    await drafts.write.appendLog!(draft.ref, { kind: "edited", by, fields: { changed: ["state"], state: "abandoned", via: "draft denied" } });
    // An Approve that stopped after making its issue: that issue stays on the host, for a person to close there.
    const orphan = madeBefore(draft);
    const left = orphan ? ` An Approve that stopped had already made ${orphan} on the project's host for it: close that issue there.` : "";
    return { ok: true, message: `Denied the draft ${draft.ref.id} "${draft.title}": it is closed as abandoned.${left}`, item: draft.ref };
  }
  if (drafts.approveOff) return refused(403, "READ_ONLY", drafts.approveOff);
  const move = drafts.moveTo;
  if (!move) {
    await drafts.write.appendLog!(draft.ref, { kind: "approved", by });
    return { ok: true, message: `Approved the draft ${draft.ref.id} "${draft.title}": it is an Item in Backlog now.`, item: draft.ref };
  }
  // Another machine approves it now: refused until its line is old (then this one takes over, and the move finds that one's issue).
  const before = othersApproving(draft);
  if (before) return busy(before);
  // This Approve's `approving` line, pushed; then read back: another machine's recent line there means both approve at once, and
  // neither goes on (the one the push order put first may be on its way; both may try again later). A push that did not land stops it.
  const token = randomUUID();
  const wrote = await drafts.write.appendLog!(draft.ref, { kind: "approving", by, fields: { token } }, { onlyShared: true }).catch((error: unknown) => {
    if (error instanceof WriteLater) return { shared: "pending" as const };
    throw error;
  });
  const moving = drafts.read ? await drafts.read(draft.ref) : draft;
  // Also when the push did not land: the refused ones brought the other machine's line (#565).
  const other = moving && othersApproving(moving, token);
  if (other) return busy(other);
  if (!moving?.draft) return notDraft(draft.ref.id);
  if (wrote.shared === "pending") return refused(502, "NOT_SHARED", `${draft.ref.id} is not approved: the approval could not be shared with the other machines (the push did not land). Try again.`);
  const target = move.open();
  const report = await moveItems({
    kind: move.kind, items: [moving], all: store.list<WorkItem>("work", drafts.host), from: drafts.write, to: target.to, by: who, retry: "Approve again",
    ...(moving.proposedBy?.item?.host === "github" ? { keepLinks: [`#${moving.proposedBy.item.id}`] } : {}),
    ...(madeBefore(moving) ? { known: new Map([[moving.ref.id, madeBefore(moving)!]]) } : {}),
    created: (_item, name) => drafts.write.appendLog!(draft.ref, { kind: "approving", by, fields: { token, to: name } }),
    ...(target.find ? { find: target.find } : {}), ...(target.outside ? { outside: target.outside } : {}),
  });
  const row = report.rows[0];
  if (report.failed || !row?.to) throw new Error(`Approve stopped: ${report.failed?.message ?? "the new issue was not made"}. Approve again finishes it; nothing is made twice.`);
  const made: Ref = { host: target.to.info.id, kind: "work", id: move.kind === "github" ? row.to.replace(/^#/, "") : row.to };
  await drafts.write.appendLog!(draft.ref, { kind: "approved", by, fields: { to: row.to } });
  const where = move.kind === "github" ? "GitHub" : "Jira";
  // The link to the Item it was proposed from stays: written on the new issue, with who made it in Scope Soup's record. The draft is
  // approved either way; a link that could not be written is said, for a person to add.
  const source = moving.proposedBy?.item;
  let note = "";
  if (source) {
    try {
      await move.link?.(made, source);
      keepLink(store, { from: refKey(made), type: "related", to: refKey(source), by: `${proposedWords(moving.proposedBy!.role)}; approved by ${who}`, at, kept: "host" }, who, `${who} approved the draft ${draft.ref.id}, which became ${row.to}: it stays linked to ${source.id}.`);
    } catch (error) {
      note = ` Its Related link to ${source.id} could not be written (${error instanceof Error ? error.message : String(error)}): add it on its Item page.`;
    }
  }
  const left = row.skipped && row.skipped.length > 0 ? ` Left out, since it is not on ${where}: ${row.skipped.join(", ")}.` : "";
  return { ok: true, message: `Approved the draft ${draft.ref.id}: it is ${row.to} on ${where} now.${note}${left}`, item: made };
}
