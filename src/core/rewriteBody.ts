// Whether a triage's rewrite can still be accepted as it is. The server's refusal (`BODY_CHANGED`) and the page's buttons read this one
// function, so the page never offers an Accept the server can only refuse.

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Whether two texts are the same when every run of whitespace counts as one space (a paragraph break, a trailing space). */
export function sameText(a: string, b: string): boolean {
  return squash(a) === squash(b);
}

/**
 * Whether the description reads other than the text the rewrite was written from and other than the rewrite itself: Accept is refused
 * then, and Edit and Reject are left. A rewrite that proposes no text (only questions or labels) writes none, so it never is. A rewrite
 * posted on an issue host is judged as that host judges it: by the body it read (`hostRecord.rewrite.bodyKnown`).
 */
export function descriptionChanged(rewrite: { original: string; text: string }, item: { body?: string; hostRecord?: { rewrite?: { bodyKnown: boolean } } }, posted = false): boolean {
  if (sameText(rewrite.text, rewrite.original)) return false;
  const known = item.hostRecord?.rewrite;
  if (posted) return known !== undefined && !known.bodyKnown && !sameText(item.body ?? "", rewrite.text);
  const now = item.body ?? "";
  return !sameText(now, rewrite.original) && !sameText(now, rewrite.text);
}
