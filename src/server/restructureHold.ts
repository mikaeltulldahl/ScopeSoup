// One machine at a time decides on a restructuring and carries it out (#418). It takes the restructuring with a `restructuring`
// line in the Item's log, or in the issue's record (GitHub, Jira): both are on the meta branch, where the line the remote took first
// stands (`begunIn`). Every line also says what is done, and a person's own version of the list, for the machine that goes on from there.

import { randomUUID } from "node:crypto";
import { RefusedWrite } from "../hosts/metaBranch/serialize.ts";
import type { BegunRestructuring, DoneOp, RestructureOp } from "../model/restructure.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { WritePort } from "../ports/host.ts";
import { WriteLater } from "../ports/host.ts";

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
  /** Before a write, with what is done so far: why this machine must stop, if it must. */
  keep(done: readonly DoneOp[]): Promise<HoldRefusal | null>;
  /** The same, and tells the others at once: what is done, or the person's own version (`ops`) before anything of it is written. */
  tell(done: readonly DoneOp[], ops?: readonly RestructureOp[]): Promise<HoldRefusal | null>;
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
  /** This machine's last line that stands. */
  let mine: string | undefined;
  const line = async (take: string, follows: string | undefined, to: number, done: readonly DoneOp[], ops?: readonly RestructureOp[]): Promise<{ shared: string; problem?: string }> => {
    const input = { kind: "restructuring", by: { who, agent: false }, fields: { id, until: new Date(to).toISOString(), take, ...(follows ? { follows } : {}), ...(done.length > 0 ? { done } : {}), ...(ops ? { ops } : {}) } };
    if (!write.appendLog) return write.logLine!(subject, input);
    // Only while it is shared, so one that lost every push to another machine's does not go with a later push (#565).
    return write.appendLog(subject, input, { onlyShared: true }).catch((error: unknown) => {
      if (error instanceof WriteLater) return { shared: "pending", problem: error.message };
      throw error;
    });
  };
  /** Lets go of the line `follows`; one that is not in the log is not let go of, and this line then counts for nothing. */
  const letGoOf = async (follows: string | undefined, done: readonly DoneOp[]): Promise<void> => void (await line(randomUUID(), follows, now(), done).catch(() => undefined));
  const elsewhere = (by: BegunRestructuring): HoldRefusal => ({
    status: 409, code: "RESTRUCTURE_ELSEWHERE",
    message: Date.parse(by.until) > now()
      ? `${by.who} decided on the restructuring of ${ref} on ${by.machine}, which carries it out now, so nothing more was done here. If ${by.machine} stops halfway, it can be finished or stopped here after ${by.until}.`
      : `${by.who} went on with the restructuring of ${ref} on ${by.machine} meanwhile, so nothing more was done here. Reload the item and decide again: it goes on from what both did.`,
  });
  const unshared = (why: string): HoldRefusal => ({
    status: 502, code: "NOT_SHARED",
    message: `Nothing more was done of the restructuring of ${ref}: the other machines could not be told that this one carries it out (${why.replace(/[.\s]+$/, "")}). Try again.`,
  });
  const take = async (done: readonly DoneOp[], ops?: readonly RestructureOp[]): Promise<HoldRefusal | null> => {
    const take = randomUUID();
    try {
      const before = await read();
      if (!mine) last = begunOn(before, id)?.machine === machine;
      const decided = before && over(before, last);
      if (decided) return decided;
      const other = before && (mine ? begunOn(before, id) : heldElsewhere(before, id, machine, now()));
      if (other && other.take !== mine) return elsewhere(other);
      const to = now() + HOLD_MS;
      const sent = await line(take, mine, to, done, ops);
      if (sent.shared === "pending") {
        // One the others cannot see holds nothing, and must not once it is pushed later, or when it landed after all.
        await letGoOf(take, done);
        // Each push that was refused brought the others' lines: they may say who has it, or that it is over (#565).
        const got = await read().catch(() => null);
        const ended = got && over(got, last);
        if (ended) return ended;
        const has = got && (mine ? begunOn(got, id) : heldElsewhere(got, id, machine, now()));
        if (has && has.machine !== machine) return elsewhere(has);
        return unshared(sent.problem ?? "the push did not land");
      }
      // The push brought the other machines' lines: the one taken first stands.
      const after = await read();
      const stands = begunOn(after, id);
      if (stands?.take !== take) return stands ? elsewhere(stands) : unshared("its line is not there");
      until = to;
      mine = take;
      return after && over(after, last);
    } catch (error) {
      if (error instanceof RefusedWrite) return { status: 400, code: "WRITE_REFUSED", message: `Nothing more was done of the restructuring of ${ref}: ${ops ? "your version of the list is too long to share with the other machines. Shorten its texts" : "the other machines cannot be told that this one carries it out"} (${error.message.replace(/[.\s]+$/, "")}).` };
      return unshared(error instanceof Error ? error.message : String(error));
    }
  };
  const letGo = (done: readonly DoneOp[]): Promise<void> => letGoOf(mine, done);
  const refused = await take([]);
  if (refused) {
    if (mine) await letGo([]);
    return refused;
  }
  return {
    keep: async (done) => (until - now() < RENEW_MS ? take(done) : null),
    tell: take,
    letGo,
  };
}
