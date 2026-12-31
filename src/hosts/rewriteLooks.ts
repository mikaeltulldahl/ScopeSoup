// GitHub and Jira do not say when a comment is deleted: only reading the issue again shows it. Each poll does that for a few of the
// issues that wait for a person's answer to a description that triage proposed (a rewrite). This keeps whose turn it is.

/** How many of those issues one poll reads, so that a poll costs the same however many wait (#543). */
export const REWRITES_A_POLL = 2;

/** How many polls in a row read an issue after `soon`. One is not enough: the host can answer with data some seconds old, in which the deleted comment is still there. */
const SOON_POLLS = 3;

export interface RewriteLooks {
  /** Says whether the issue has a rewrite that waits for a person, and no open question. (An issue with an open question is read at every poll anyway.) */
  setWaiting(id: string, waiting: boolean): void;
  /** What `setWaiting` last said. */
  isWaiting(id: string): boolean;
  /** The next polls read this issue, out of turn: a comment was found gone there, and the board may still show it. */
  soon(id: string): void;
  /** The issues for this poll to read. The answer stays the same until `looked`, so a poll that fails loses nobody's turn. */
  next(): string[];
  /** The issue was read: it goes to the end of the row. */
  looked(id: string): void;
}

export function rewriteLooks(): RewriteLooks {
  /** In the order of their turns. */
  const waiting = new Set<string>();
  /** The issues of `soon`, with the looks left. */
  const asked = new Map<string, number>();
  return {
    setWaiting(id, waits) {
      if (waits) waiting.add(id);
      else waiting.delete(id);
    },
    isWaiting: (id) => waiting.has(id),
    soon: (id) => void asked.set(id, SOON_POLLS),
    next: () => [...new Set([...asked.keys(), ...[...waiting].slice(0, REWRITES_A_POLL)])],
    looked(id) {
      const left = (asked.get(id) ?? 0) - 1;
      if (left > 0) asked.set(id, left);
      else asked.delete(id);
      if (waiting.delete(id)) waiting.add(id);
    },
  };
}
