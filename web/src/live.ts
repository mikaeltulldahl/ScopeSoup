// Whether the event stream (/api/events) is open, for the parts of the page that show it.

const watchers = new Set<(live: boolean) => void>();
let live = false;

export const isLive = (): boolean => live;

export function setLive(now: boolean): void {
  if (live === now) return;
  live = now;
  watchers.forEach((watcher) => watcher(now));
}

/**
 * Tells `watcher` the state now and at each change, until the returned function is called. The state now too: a component draws first
 * and watches after, and a stream that opened in between would else never be told (#599).
 */
export function watchLive(watcher: (live: boolean) => void): () => void {
  watchers.add(watcher);
  watcher(live);
  return () => void watchers.delete(watcher);
}
