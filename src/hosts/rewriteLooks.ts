// Which issues a poll of GitHub or Jira reads again for a triage rewrite whose comment was deleted: no list says that a comment is gone.

/** How many waiting rewrites one poll looks at, in turn: the same few however many wait, as each look is at least one request (#543). */
export const REWRITES_A_POLL = 2;

export interface RewriteLooks {
  /** Whether a rewrite with no open question waits on the open issue. */
  waits(id: string, waiting: boolean): void;
  /** A person's answer was refused, as the comment it answers is not there: the next poll looks, whoever's turn it is. */
  soon(id: string): void;
  /** The issues to look at in this poll. The same ones again until `looked`. */
  next(): string[];
  /** The issue was read: its next turn comes after the others'. */
  looked(id: string): void;
}

export function rewriteLooks(): RewriteLooks {
  /** In the order of their turns. */
  const waiting = new Set<string>();
  const asked = new Set<string>();
  return {
    waits(id, waits) {
      if (waits) waiting.add(id);
      else waiting.delete(id);
    },
    soon: (id) => void asked.add(id),
    next: () => [...new Set([...asked, ...[...waiting].slice(0, REWRITES_A_POLL)])],
    looked(id) {
      asked.delete(id);
      if (waiting.delete(id)) waiting.add(id);
    },
  };
}
