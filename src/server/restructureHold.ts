// One machine at a time decides on a restructuring and carries it out (decision 183). It takes the restructuring with a `restructuring`
// line in the Item's log, or in the issue's record (GitHub, Jira): both are on the meta branch, where the line the remote took first
// stands (`begunIn`). Every line also says what is done, and a person's own version of the list, for the machine that goes on from there.

import { randomUUID } from "node:crypto";
import type { BegunRestructuring, DoneOp, RestructureOp } from "../model/restructure.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { WritePort } from "../ports/host.ts";

/** How long a line keeps the restructuring for its machine: when that machine dies, another may go on after it. */
export const HOLD_MS = 5 * 60_000;
/** Taken again before a write when less than this is left: more than one write takes and clocks differ. */
const RENEW_MS = 3 * 60_000;

export interface HoldRefusal {
  status: number;
  code: string;
  message: string;
}

export interface RestructureHold {
  /** Before a write, with what is done so far: why this machine must stop, if it must. `ops`: the person's own version, shared before anything of it is written. */
  keep(done: readonly DoneOp[], ops?: readonly RestructureOp[]): Promise<HoldRefusal | null>;
  /** Another machine may go on at once, from `done`. A line that cannot be written leaves it to run out. */
  letGo(done: readonly DoneOp[]): Promise<void>;
}

export interface HoldOptions {
  subject: Ref;
  /** The restructuring's own id. */
  id: string;
  who: string;
  /** This machine, as its lines name it. */
  machine: string;
  now: () => number;
  write: WritePort;
  /** The Item as its host and the meta branch have it. */
  read: () => Promise<WorkItem | null>;
  /** Why there is nothing to decide any more; asked with the Item as read before the first line, and after it. `last`: this machine had the restructuring last. */
  over: (item: WorkItem, last: boolean) => HoldRefusal | null;
}

const begunOn = (item: WorkItem | null, id: string): BegunRestructuring | undefined => item?.restructurings?.find((each) => each.id === id);

/** Another machine's hold on the restructuring, while it stands. */
export function heldElsewhere(item: WorkItem, id: string | undefined, machine: string, now: number): BegunRestructuring | undefined {
  const begun = item.restructurings?.find((each) => each.id === id);
  return begun && begun.machine !== machine && Date.parse(begun.until) > now ? begun : undefined;
}

export async function holdRestructuring(options: HoldOptions): Promise<RestructureHold | HoldRefusal> {
  const { subject, id, who, machine, now, write, read, over } = options;
  const ref = refKey(subject);
  let until = 0;
  let last = false;
  const line = async (to: number, done: readonly DoneOp[], ops?: readonly RestructureOp[]): Promise<{ shared: string; problem?: string }> => {
    // `take` makes each line its own: an identical one would be dropped.
    const input = { kind: "restructuring", by: { who, agent: false }, fields: { id, until: new Date(to).toISOString(), take: randomUUID(), ...(done.length > 0 ? { done } : {}), ...(ops ? { ops } : {}) } };
    return write.appendLog ? write.appendLog(subject, input) : write.logLine!(subject, input);
  };
  const elsewhere = (by: BegunRestructuring): HoldRefusal => ({
    status: 409, code: "RESTRUCTURE_ELSEWHERE",
    message: `${by.who} decided on the restructuring of ${ref} on ${by.machine}, which carries it out now, so nothing more was done here. If ${by.machine} stops halfway, it can be finished or stopped here after ${by.until}.`,
  });
  const unshared = (why: string): HoldRefusal => ({
    status: 502, code: "NOT_SHARED",
    message: `Nothing more was done of the restructuring of ${ref}: the other machines could not be told that this one carries it out (${why.replace(/[.\s]+$/, "")}). Try again.`,
  });
  const take = async (done: readonly DoneOp[], ops?: readonly RestructureOp[]): Promise<HoldRefusal | null> => {
    const first = until === 0;
    try {
      const before = await read();
      if (first) last = begunOn(before, id)?.machine === machine;
      const decided = before && over(before, last);
      if (decided) return decided;
      const other = before && heldElsewhere(before, id, machine, now());
      if (other) return elsewhere(other);
      const to = now() + HOLD_MS;
      const sent = await line(to, done, ops);
      if (sent.shared === "pending") {
        // One the others cannot see holds nothing, and must not once it is pushed later.
        await line(now(), done).catch(() => undefined);
        return unshared(sent.problem ?? "the push did not land");
      }
      // The push brought the other machines' lines: the one taken first stands.
      const after = await read();
      const stands = begunOn(after, id);
      if (!stands || stands.machine !== machine) return stands ? elsewhere(stands) : unshared("its line is not there");
      until = to;
      return after && over(after, last);
    } catch (error) {
      return unshared(error instanceof Error ? error.message : String(error));
    }
  };
  const letGo = async (done: readonly DoneOp[]): Promise<void> => void (await line(now(), done).catch(() => undefined));
  const refused = await take([]);
  if (refused) {
    if (until > 0) await letGo([]);
    return refused;
  }
  return {
    keep: async (done, ops) => (ops || until - now() < RENEW_MS ? take(done, ops) : null),
    letGo,
  };
}
