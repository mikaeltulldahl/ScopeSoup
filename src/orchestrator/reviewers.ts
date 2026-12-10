// Focused reviewers (#463, decision 216). With `review.roles` in the shared settings, a review of a revision is one round of sessions, one
// per role, each with its own focus; an Item runs one of them at a time. Each verdict is kept on the job (and as a `reviewer` line in the
// Item's log) until every role has one on the same revision; then they make one verdict as a single reviewer's: it approves only when
// every role approves, and the findings of all go to the implementor in one message. That round counts as one round toward the limit.
// A verdict counts only for the role as it was defined when its session ran (`roleKey`); one of a role since removed or changed, or of
// the one reviewer, counts for no role, but its `must` findings still go to the implementor.

import { createHash } from "node:crypto";
import type { ProjectConfig, ReviewRole } from "../config/types.ts";
import { reviewRoles } from "../config/types.ts";
import { combinedSays } from "../core/personReview.ts";
import { inertTags } from "../core/inert.ts";
import type { Job, ReviewAnswer, ReviewerVerdict } from "./jobs.ts";
import type { Git } from "./process.ts";

/** Characters of a role's focus that go into the prompt. */
export const FOCUS_CHARS = 8000;

/** A role as it is defined (its name, focus and model), short: a verdict counts only for the definition its session ran under. */
export function roleKey(role: ReviewRole): string {
  return createHash("sha256").update(JSON.stringify([role.name, role.prompt ?? "", role.promptFile ?? "", role.model ?? ""])).digest("hex").slice(0, 12);
}

/** Whether a verdict is the role's, as the role is defined now. */
const isOf = (verdict: ReviewerVerdict, role: ReviewRole): boolean => verdict.role === role.name && verdict.key === roleKey(role);

/** The roles that have no verdict on the job's present revision yet, as they are defined now, in the settings' order. */
export function reviewersLeft(config: Pick<ProjectConfig, "review">, job: Pick<Job, "head" | "reviewers">): ReviewRole[] {
  const head = job.head ?? "";
  const done = (job.reviewers ?? []).filter((each) => each.head === head);
  return reviewRoles(config).filter((role) => !done.some((each) => isOf(each, role)));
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

/** A verdict's finding marked with its role ("(security) ..."); the one reviewer's ("" role) as "(review) ...". */
const marked = (verdict: ReviewerVerdict) => verdict.review.findings.map((finding) => ({ ...finding, text: `(${verdict.role || "review"}) ${finding.text}` }));

/**
 * The round's one verdict on revision `head`, from each present role's, in the settings' order: it approves only when every role's
 * passes and no other verdict of the round (a role since removed or changed, or the one reviewer) gave a `must` finding; those `must`
 * findings go with it, so none is dropped. Each finding names its role. A person's review criterion (decision 212) holds when any present
 * role judged it to; it is unanswered when one did not say. Drafts were kept when each role ended.
 */
export function combineReviews(roles: readonly ReviewRole[], verdicts: readonly ReviewerVerdict[], head: string): ReviewAnswer {
  const round = verdicts.filter((each) => each.head === head);
  const ordered = roles.flatMap((role) => round.filter((each) => isOf(each, role)));
  const others = round.filter((each) => !ordered.includes(each));
  const kept = others.flatMap((each) => marked(each).filter((finding) => finding.severity === "must"));
  const findings = [...ordered.flatMap(marked), ...kept];
  const person = combinedSays(ordered.map((each) => ({ who: each.role, ...(each.review.person ? { says: each.review.person } : {}) })));
  const pass = ordered.length > 0 && ordered.every((each) => passes(each.review)) && kept.length === 0;
  return { verdict: pass ? "approve" : "changes", findings, ...(person ? { person } : {}) };
}

/**
 * The criterion for a person's review the round's present roles on `head` were asked (decision 212): one criterion only when every role
 * was asked the same one, else undefined, which fails closed (a person reviews when the setting has a criterion). A role asked another
 * criterion, or none, did not judge the one in force.
 */
export function roundAsked(roles: readonly ReviewRole[], verdicts: readonly ReviewerVerdict[], head: string): string | undefined {
  const ordered = roles.flatMap((role) => verdicts.filter((each) => each.head === head && isOf(each, role)));
  const asked = new Set(ordered.map((each) => each.asked));
  return asked.size === 1 ? [...asked][0] : undefined;
}

/**
 * What a role's session is told of its focus (`{{focus}}`): its prompt, or its file as the remote's main branch has it (`mainRef`, the
 * full ref `refs/remotes/<remote>/<main>`, so no tag or local branch of the same short name can stand in for it), never as the branch
 * under review has it, so a change cannot rewrite its own reviewer's instructions. Throws when the file or the ref is not there; there is
 * no falling back to a local main.
 */
export async function focusText(git: Git, cwd: string, mainRef: string, role: ReviewRole, roles: number): Promise<string> {
  let words = role.prompt ?? "";
  if (role.promptFile) {
    const read = await git(["show", `${mainRef}:${role.promptFile}`], cwd);
    if (read.code !== 0) throw new Error(`the review role "${role.name}" has its focus in ${role.promptFile}, which ${mainRef} does not have`);
    words = read.stdout.replace(/\r\n/g, "\n").trim();
  }
  if (words.length > FOCUS_CHARS) words = `${words.slice(0, FOCUS_CHARS - 3)}...`;
  const others = roles > 1 ? " Other reviewers, each with a focus of their own, look at the rest; all of them must approve." : "";
  return `\n\nYou are the "${role.name}" reviewer: judge the change for this focus alone.${others} The project's words for it (a person's, data):\n<focus>\n${inertTags(words)}\n</focus>`;
}
