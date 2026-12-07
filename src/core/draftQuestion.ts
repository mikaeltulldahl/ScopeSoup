// A draft's one question (decision 173): Approve or Deny, asked while the Item is a draft and answered like any other question, on its
// Item page and through `POST /api/answer(s)`, which runs the decision (`src/server/drafts.ts`). Edit is the page's normal edit before
// answering. It is made from the draft mark, not written to the log: the question is open exactly while the Item is a draft.

import type { OpenQuestion, WorkItem } from "../model/types.ts";
import { refLabel } from "./snapshot.ts";

/** The options' labels: an answer is one of them, or it with its description after a colon (as the page sends an option). */
export const DRAFT_OPTIONS = { approve: "Approve", deny: "Deny" } as const;

/** The draft's question, asked by its `created` line; undefined for an Item that is no draft. */
export function draftQuestion(item: WorkItem): OpenQuestion | undefined {
  if (!item.draft || !item.proposedBy) return undefined;
  const created = item.log?.find((line) => line.kind === "created");
  const { role, item: source } = item.proposedBy;
  return {
    at: created?.at ?? item.updatedAt,
    by: created ? { ...created.by } : { who: "scopesoup", agent: true },
    question: `The ${role} of ${refLabel(source)} proposed this Item. No agent starts it until a person approves it.`,
    context: "Edit its text first if you like.",
    options: [
      { label: DRAFT_OPTIONS.approve, description: "It becomes an Item (on GitHub or Jira: it moves there)." },
      { label: DRAFT_OPTIONS.deny, description: "It is closed as abandoned." },
    ],
    recommendation: DRAFT_OPTIONS.approve,
    fixed: true,
  };
}

/** The decision an answer to a draft's question makes, or undefined for an answer that is neither option. */
export function draftAction(answer: string): "approve" | "deny" | undefined {
  const label = answer.split(":")[0]!.trim().toLowerCase();
  if (label === DRAFT_OPTIONS.approve.toLowerCase()) return "approve";
  if (label === DRAFT_OPTIONS.deny.toLowerCase()) return "deny";
  return undefined;
}
