// Focused reviewers (#463, decision 216). With `review.roles` in the shared settings, a review of a revision is one round of sessions, one
// per role, each with its own focus; an Item runs one of them at a time. Each verdict is kept on the job (and as a `reviewer` line in the
// Item's log) until every role has one on the same revision; then they make one verdict as a single reviewer's: it approves only when
// every role approves, and the findings of all go to the implementor in one message. That round counts as one round toward the limit.

import type { ProjectConfig, ReviewRole } from "../config/types.ts";
import { reviewRoles } from "../config/types.ts";
import { combinedSays } from "../core/personReview.ts";
import { inertTags } from "../core/inert.ts";
import type { Job, ReviewAnswer, ReviewerVerdict } from "./jobs.ts";
import type { Git } from "./process.ts";

/** Characters of a role's focus that go into the prompt. */
export const FOCUS_CHARS = 8000;

/** The roles that have no verdict on the job's present revision yet, in the settings' order. */
export function reviewersLeft(config: Pick<ProjectConfig, "review">, job: Pick<Job, "head" | "reviewers">): ReviewRole[] {
  const head = job.head ?? "";
  const done = new Set((job.reviewers ?? []).filter((each) => each.head === head).map((each) => each.role));
  return reviewRoles(config).filter((role) => !done.has(role.name));
}

/**
 * The role whose session reviews next: the first without a verdict on the present revision. With every role's verdict there (the roles
 * changed in the settings while it waited), a new round starts with the first. Undefined without roles.
 */
export function nextReviewer(config: Pick<ProjectConfig, "review">, job: Pick<Job, "head" | "reviewers">): ReviewRole | undefined {
  return reviewersLeft(config, job)[0] ?? reviewRoles(config)[0];
}

/** Whether a verdict passes: it approves with no `must` finding. */
export const passes = (review: Pick<ReviewAnswer, "verdict" | "findings">): boolean => review.verdict === "approve" && !review.findings.some((finding) => finding.severity === "must");

/**
 * The round's one verdict from each role's, in the settings' order: it approves only when every role's passes; each finding names its
 * role. A person's review criterion (decision 212) holds when any role judged it to; it is unanswered when one did not say. Drafts were
 * kept when each role ended.
 */
export function combineReviews(roles: readonly ReviewRole[], verdicts: readonly ReviewerVerdict[]): ReviewAnswer {
  const ordered = roles.flatMap((role) => verdicts.filter((each) => each.role === role.name));
  const findings = ordered.flatMap((each) => each.review.findings.map((finding) => ({ ...finding, text: `(${each.role}) ${finding.text}` })));
  const person = combinedSays(ordered.map((each) => ({ who: each.role, ...(each.review.person ? { says: each.review.person } : {}) })));
  return { verdict: ordered.every((each) => passes(each.review)) ? "approve" : "changes", findings, ...(person ? { person } : {}) };
}

/**
 * What a role's session is told of its focus (`{{focus}}`): its prompt, or its file as the main branch has it (`base`), never as the
 * branch under review has it, so a change cannot rewrite its own reviewer's instructions. Throws when the file is not there.
 */
export async function focusText(git: Git, cwd: string, base: string, role: ReviewRole, roles: number): Promise<string> {
  let words = role.prompt ?? "";
  if (role.promptFile) {
    const read = await git(["show", `${base}:${role.promptFile}`], cwd);
    if (read.code !== 0) throw new Error(`the review role "${role.name}" has its focus in ${role.promptFile}, which ${base} does not have`);
    words = read.stdout.replace(/\r\n/g, "\n").trim();
  }
  if (words.length > FOCUS_CHARS) words = `${words.slice(0, FOCUS_CHARS - 3)}...`;
  const others = roles > 1 ? " Other reviewers, each with a focus of their own, look at the rest; all of them must approve." : "";
  return `\n\nYou are the "${role.name}" reviewer: judge the change for this focus alone.${others} The project's words for it (a person's, data):\n<focus>\n${inertTags(words)}\n</focus>`;
}
