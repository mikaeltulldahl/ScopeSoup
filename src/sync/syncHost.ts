// One pass over one host: pulls what the host has into the store. Each part fails on its own.

import { childMap } from "../core/links.ts";
import type { Batch, Change, Ref, Run, Runner, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Host, Page, Relationships } from "../ports/host.ts";
import { NotPermitted, WorkGone } from "../ports/host.ts";
import type { Store } from "../store/store.ts";
import { storeRead } from "./storeRead.ts";

export const ACTOR = "sync";

export const cursorKey = (hostId: string, part: "work" | "changes"): string => `sync:${hostId}:cursor:${part}`;
/** The kv key that holds a host's runners as a JSON array of Runner. */
export const runnersKey = (hostId: string): string => `runners:${hostId}`;
/** The kv key that holds when a host was last synced without a failure. */
export const lastOkKey = (hostId: string): string => `sync:${hostId}:lastOk`;

export interface HostSyncOptions {
  /** Pipelines whose history is always pulled, besides those seen in runs. */
  pipelines: string[];
  recentLimit: number;
  batchLimit: number;
  /** Ignore the cursors and list everything, then check what the store has that the list did not. */
  full: boolean;
}

export interface PartFailure {
  part: string;
  error: string;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The stored items, open and closed, whose relationships are others than the host's `now`. A parent kept in the records is not the host's. */
export function outdated(works: readonly WorkItem[], now: readonly Relationships[]): Ref[] {
  const stored = new Map(works.map((work) => [work.ref.id, work]));
  const children = childMap(works.filter((work) => !work.parentInLog));
  const parentOf = (work: WorkItem): string | undefined => (work.parentInLog ? undefined : work.parent?.id);
  const ids = (refs: readonly Ref[]): string => refs.map((ref) => ref.id).sort().join(" ");
  const stale = new Map<string, Ref>();
  const add = (work: WorkItem | undefined): void => void (work && stale.set(work.ref.id, work.ref));
  for (const { item, parent, blockedBy, children: listed, openChildren } of now) {
    const work = stored.get(item.id);
    if (!work) continue;
    if (parentOf(work) !== parent?.id || ids(work.blockedBy) !== ids(blockedBy) || (work.children ?? 0) !== listed.length || work.openChildren !== openChildren) add(work);
    // A closed child is not among `now`: its parent says whether it still is one.
    const has = new Set(listed.map((child) => child.id));
    for (const child of children.get(refKey(item)) ?? []) if (!has.has(child.ref.id)) add(child);
    for (const id of has) {
      const child = stored.get(id);
      if (child && parentOf(child) !== item.id) add(child);
    }
  }
  return [...stale.values()];
}

/** Returns the failures, one per part that threw. A part the host does not permit (`NotPermitted`: a token without a permission) stays empty and is no failure. Never throws. */
export async function syncHost(store: Store, host: Host, options: HostSyncOptions, now: () => string): Promise<PartFailure[]> {
  const hostId = host.info.id;
  const failures: PartFailure[] = [];
  const part = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (error) {
      if (!(error instanceof NotPermitted)) failures.push({ part: name, error: errorText(error) });
    }
  };

  interface Again<T> {
    ref: Ref;
    object: T | null;
    gone?: WorkGone;
  }
  async function readAgain<T>(ref: Ref, get: (ref: Ref) => Promise<T | null>): Promise<Again<T>> {
    try {
      return { ref, object: await get(ref) };
    } catch (error) {
      // Moved elsewhere or deleted on the host: it leaves the store, and the event says why.
      if (!(error instanceof WorkGone)) throw error;
      return { ref, object: null, gone: error };
    }
  }
  const why = (ref: Ref, movedTo: string | undefined, message?: string): Record<string, unknown> | undefined =>
    movedTo ? { reason: `${ref.id} was moved to ${movedTo} on ${hostId}; it leaves the board.`, movedTo } : message ? { reason: message } : undefined;
  /** False when what the store has is newer (`storeRead`). */
  const put = (object: { ref: Ref }, at: string): boolean => {
    if (object.ref.kind === "work") return storeRead(store, object as WorkItem, at);
    store.put(object, ACTOR, at);
    return true;
  };
  const keep = <T extends { ref: Ref }>({ ref, object, gone }: Again<T>, at: string): void => {
    if (object) put(object, at);
    else store.remove(ref, ACTOR, at, why(ref, gone?.movedTo, gone?.message));
  };

  /** A cursor listing, and on a full pass a check of the open objects the listing did not return. */
  async function listed<T extends { ref: Ref; state: string }>(
    kind: "work" | "change",
    key: string,
    list: (since?: string) => Promise<Page<T>>,
    get: (ref: Ref) => Promise<T | null>,
    isOpen: (object: T) => boolean,
    alsoStale: (items: readonly T[]) => Ref[] = () => [],
  ): Promise<void> {
    const stored = store.getValue(key) ?? undefined;
    const cursor = options.full ? undefined : stored;
    const listing = await list(cursor);
    // A full pass lists the open objects: what changed on a closed one since the last pass is listed from its cursor as well, so the
    // full pass has it too and its cursor does not move past it (#486). The later listing is the newer read.
    const since = options.full && stored !== undefined ? await list(stored) : null;
    const page = !since ? listing : {
      items: [...listing.items.filter((item) => !since.items.some((each) => each.ref.id === item.ref.id)), ...since.items],
      cursor: since.cursor,
      removed: [...(listing.removed ?? []).filter((ref) => !since.items.some((each) => each.ref.id === ref.id)), ...(since.removed ?? [])],
      movedTo: { ...listing.movedTo, ...since.movedTo },
    };
    const refetched: Again<T>[] = [];
    const seen = new Set(page.items.map((item) => item.ref.id));
    const again = cursor === undefined ? store.list<T>(kind, hostId).filter(isOpen).map((stored) => stored.ref) : alsoStale(page.items);
    for (const ref of again) {
      if (seen.has(ref.id)) continue;
      seen.add(ref.id);
      refetched.push(await readAgain(ref, get));
    }
    const at = now();
    const whole = store.tx(() => {
      let behind = false;
      for (const item of page.items) if (!put(item, at)) behind = true;
      for (const ref of page.removed ?? []) store.remove(ref, ACTOR, at, why(ref, page.movedTo?.[refKey(ref)]));
      for (const each of refetched) keep(each, at);
      // The next poll reads again what an old read could not say.
      if (!behind) store.setValue(key, page.cursor);
      return !behind;
    });
    if (!whole) return;
    listing.taken?.();
    since?.taken?.();
  }

  /**
   * The open parents of the Items a listing returned, when the host counts more children than the store has (GitHub's sub-issues, Jira's
   * sub-tasks; the ones closed before the first sync are not in the store): closing a child does not change its parent on the host, so
   * the listing leaves the parent out, and its count of open children, which it waits by (`openChildrenOf`), would stay. A child's old
   * parent too, when it was moved away from it.
   */
  const countingParents = (items: readonly WorkItem[]): Ref[] => {
    if (items.length === 0) return [];
    const children = childMap(store.list<WorkItem>("work", hostId));
    const stale: Ref[] = [];
    for (const item of items) {
      const had = store.get<WorkItem>(item.ref)?.parent;
      for (const ref of [had, item.parent]) {
        const parent = ref && store.get<WorkItem>(ref);
        if (!parent || parent.ref.host !== hostId || parent.state === "done" || parent.state === "abandoned" || parent.children === undefined) continue;
        const moved = had?.id !== item.parent?.id;
        if (moved || (children.get(refKey(parent.ref)) ?? []).filter((child) => !child.parentInLog).length < parent.children) stale.push(parent.ref);
      }
    }
    return stale;
  };

  const { work, changes, ci, batches } = host;

  if (work) {
    await part("work", () =>
      listed<WorkItem>("work", cursorKey(hostId, "work"), (since) => work.listWork(since), (ref) => work.getWork(ref), (item) => item.state !== "done" && item.state !== "abandoned", countingParents),
    );
  }

  const relationships = work?.relationships?.bind(work);
  if (work && relationships) {
    await part("relationships", async () => {
      const read = await relationships();
      if (!read) return;
      for (const ref of outdated(store.list<WorkItem>("work", hostId), read)) keep(await readAgain(ref, (each) => work.getWork(each)), now());
    });
  }

  if (changes) {
    await part("changes", () =>
      listed<Change>("change", cursorKey(hostId, "changes"), (since) => changes.listChanges(since), (ref) => changes.getChange(ref), (change) => change.state === "open"),
    );
  }

  if (ci) {
    await part("runs", async () => {
      const stored = store.list<Run>("run", hostId);
      let active: Run[];
      try {
        active = await ci.activeRuns();
      } catch (error) {
        // Not permitted any more: what was read while it was is not kept as if current.
        if (error instanceof NotPermitted && stored.length > 0) {
          const at = now();
          store.tx(() => stored.forEach((run) => store.remove(run.ref, ACTOR, at)));
        }
        throw error;
      }
      const isActive = (run: Run): boolean => run.status === "queued" || run.status === "running";
      const activeIds = new Set(active.map((run) => run.ref.id));

      // Runs the store thinks are going but the host no longer lists: ask how they ended.
      const lost = stored.filter((run) => isActive(run) && !activeIds.has(run.ref.id));
      const ended = new Map<string, Run>();
      for (const sha of new Set(lost.map((run) => run.sha))) {
        for (const run of await ci.runsFor(sha)) ended.set(run.ref.id, run);
      }

      const pipelines = new Set([...options.pipelines, ...active.map((run) => run.pipeline), ...stored.map((run) => run.pipeline)]);
      pipelines.delete("");
      const recent = new Map<string, Run[]>();
      for (const pipeline of pipelines) recent.set(pipeline, await ci.recentRuns(pipeline, options.recentLimit));

      const at = now();
      store.tx(() => {
        for (const run of active) store.put(run, ACTOR, at);
        for (const run of lost) {
          const final = ended.get(run.ref.id);
          if (final) store.put(final, ACTOR, at);
          else store.remove(run.ref, ACTOR, at);
        }
        for (const [pipeline, runs] of recent) {
          for (const run of runs) if (!activeIds.has(run.ref.id)) store.put(run, ACTOR, at);
          // History is the host's recent window: finished runs that fell out of it go.
          const keep = new Set(runs.map((run) => run.ref.id));
          for (const run of stored) {
            if (run.pipeline === pipeline && !isActive(run) && !keep.has(run.ref.id)) store.remove(run.ref, ACTOR, at);
          }
        }
      });
    });

    const runners = ci.runners?.bind(ci);
    if (runners) {
      await part("runners", async () => {
        const save = (read: readonly Runner[]): void => {
          const list = [...read].sort((a, b) => a.id.localeCompare(b.id));
          const json = JSON.stringify(list);
          const key = runnersKey(hostId);
          if (store.getValue(key) === json) return;
          store.tx(() => {
            store.setValue(key, json);
            store.appendEvent({ kind: "runner.updated", actor: ACTOR, data: { host: hostId, runners: list } }, now());
          });
        };
        try {
          save(await runners());
        } catch (error) {
          if (error instanceof NotPermitted) save([]);
          throw error;
        }
      });
    }
  }

  if (batches) {
    await part("batches", async () => {
      const list = await batches.listBatches(options.batchLimit);
      const keep = new Set(list.map((batch) => batch.ref.id));
      const at = now();
      store.tx(() => {
        for (const batch of list) store.put(batch, ACTOR, at);
        for (const stored of store.list<Batch>("batch", hostId)) {
          if (!keep.has(stored.ref.id)) store.remove(stored.ref, ACTOR, at);
        }
      });
    });
  }

  return failures;
}
