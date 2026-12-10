// The agent sessions' tokens on this machine, from the agent CLI's own logs (decision 228), as the split of the windows reads them.
// Pure: the requests come in as arguments. Every agent session on the machine is here, Scope Soup's and a person's own alike;
// a window's rise between two readings is split by these weights (`splitRise` in `usage.ts`).

/** One request an agent CLI logged on this machine: when (ms), which agent session, and its price-weighted tokens. Nothing else. */
export interface LocalRequest {
  at: number;
  session: string;
  weight: number;
}

/** The price-weighted tokens of the agent sessions on this machine, over the span the logs were read for. */
export interface LocalTokens {
  /** The span the logs cover: a stretch reaching outside it is split as without them. */
  from: number;
  to: number;
  /** Every session's weight in (from, to]. */
  total(from: number, to: number): number;
  /** One agent session's weight in (from, to]. */
  of(session: string, from: number, to: number): number;
  /** Whether the logs have any request of the session. */
  knows(session: string): boolean;
}

interface Series {
  at: Float64Array;
  /** The weight up to and including each request. */
  sum: Float64Array;
}

function series(requests: readonly LocalRequest[]): Series {
  const sorted = [...requests].sort((a, b) => a.at - b.at);
  const at = new Float64Array(sorted.length);
  const sum = new Float64Array(sorted.length);
  let running = 0;
  sorted.forEach((request, index) => {
    running += request.weight;
    at[index] = request.at;
    sum[index] = running;
  });
  return { at, sum };
}

/** The weight of the requests at or before `time`. */
function upTo(s: Series, time: number): number {
  let lo = 0;
  let hi = s.at.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s.at[mid]! <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? 0 : s.sum[lo - 1]!;
}

const between = (s: Series | undefined, from: number, to: number): number => (!s || to <= from ? 0 : upTo(s, to) - upTo(s, from));

/** An index of `requests` for the span `cover` the logs were read for. */
export function localTokens(requests: readonly LocalRequest[], cover: { from: number; to: number }): LocalTokens {
  const all = series(requests);
  const bySession = new Map<string, LocalRequest[]>();
  for (const request of requests) {
    const list = bySession.get(request.session);
    if (list) list.push(request);
    else bySession.set(request.session, [request]);
  }
  const each = new Map<string, Series>();
  const of = (session: string): Series | undefined => {
    let known = each.get(session);
    if (!known) {
      const list = bySession.get(session);
      if (!list) return undefined;
      known = series(list);
      each.set(session, known);
    }
    return known;
  };
  return {
    from: cover.from,
    to: cover.to,
    total: (from, to) => between(all, from, to),
    of: (session, from, to) => between(of(session), from, to),
    knows: (session) => bySession.has(session),
  };
}

/**
 * The same tokens without those of some agent sessions over their runs: Scope Soup's sessions that draw on no window (an API
 * key), whose tokens are no one's share of a window's rise.
 */
export function withoutRuns(local: LocalTokens, runs: readonly { session: string; from: number; to: number }[]): LocalTokens {
  if (runs.length === 0) return local;
  const cut = (from: number, to: number) => runs.reduce((sum, run) => sum + local.of(run.session, Math.max(from, run.from), Math.min(to, run.to)), 0);
  return { ...local, total: (from, to) => Math.max(0, local.total(from, to) - cut(from, to)) };
}
