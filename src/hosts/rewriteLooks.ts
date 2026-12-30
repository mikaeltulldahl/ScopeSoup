// Which issues a poll of GitHub or Jira reads again for a triage rewrite whose comment was deleted: no list says that a comment is gone.

/** How many waiting rewrites one poll looks at, in turn: the same few however many wait, as each look is at least one request (#543). */
export const REWRITES_A_POLL = 2;

/** How many polls look at an issue after `soon`: the first can read a copy of the host's data that is behind and still has the comment. */
const SOON_POLLS = 3;

export interface RewriteLooks {
  /** Whether a rewrite with no open question waits on the open issue. */
  waits(id: string, waiting: boolean): void;
  /** Whether the issue is one of `waits`. */
  waiting(id: string): boolean;
  /** A read found a comment gone that the board may still show (a person's answer to it was refused, say): the next polls look, whoever's turn it is. */
  soon(id: string): void;
  /** The issues to look at in this poll. The same ones again until `looked`. */
  next(): string[];
  /** The issue was read: its next turn comes after the others'. */
  looked(id: string): void;
}

export function rewriteLooks(): RewriteLooks {
  /** In the order of their turns. */
  const waiting = new Set<string>();
  /** The issues of `soon`, with the looks left. */
  const asked = new Map<string, number>();
  return {
    waits(id, waits) {
      if (waits) waiting.add(id);
      else waiting.delete(id);
    },
    waiting: (id) => waiting.has(id),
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
