// The simulator's meta branch: a remote in memory with compare-and-swap writes (#211, and the plan's later remote-only
// writes), and a Host over it built from the pure parts of the real one (`serialize.ts`, `item.ts`, `map.ts`). A write is made on
// the machine's own clone, as it read the remote last, and pushed; when the remote has moved, the write is put on top of its files
// by the real merge's rules (#589, #665), as the real writer puts its commits. A write the remote does not get waits in the clone and
// goes with a later push, unless it was only wanted shared (`onlyShared`).
// The remote refuses a write that changes or removes a log line (rule E2).

import { createHash } from "node:crypto";
import { patched } from "../hosts/metaBranch/adapter.ts";
import { parseItem } from "../hosts/metaBranch/item.ts";
import type { ItemFields } from "../hosts/metaBranch/item.ts";
import { mapItems } from "../hosts/metaBranch/map.ts";
import { foldLog, parseLog } from "../hosts/metaBranch/log.ts";
import { conflictName, mergeLogs } from "../hosts/metaBranch/merge.ts";
import { RefusedWrite, canonicalItem, serializeItem, serializeLogLine } from "../hosts/metaBranch/serialize.ts";
import { actorOfWriter } from "../model/logWords.ts";
import type { Change, Ref, WorkItem } from "../model/types.ts";
import { BodyChanged, WriteLater, loggedLines } from "../ports/host.ts";
import type { Host, LogLineInput, NewWork, Page, SharedWrite, WorkPatch, WriteOutcome, WritePort } from "../ports/host.ts";

export interface MetaFiles {
  itemMd: string;
  log: string;
  /** Versions of `itemMd` put aside, by file name: it was changed on two machines, and waits for a person. */
  aside?: ReadonlyMap<string, string>;
}

/** A write of an Item's file: `before` is missing when it made the Item. */
export interface ItemWrite {
  id: string;
  before?: ItemFields;
  after: ItemFields;
}

const fieldsIn = (id: string, itemMd: string): ItemFields => {
  const parsed = parseItem(itemMd, id);
  if (!parsed.ok) throw new Error(`The item ${id} cannot be read: ${parsed.problems.join("; ")}`);
  return parsed.fields;
};

const blobOf = (text: string): string => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

/** The remote cannot be reached, or kept moving: a write is not on it, and stays in the clone. */
export class NotReached extends WriteLater {}

type Files = ReadonlyMap<string, MetaFiles>;

/** One write of a machine: the clone's files before it and after it, as a commit and its parent. */
interface Commit {
  base: Files;
  files: Files;
}

/** What `mine` changed since `base`, put on top of `files` by the real merge's rules (`mergeTrees`). */
function merged({ base, files: mine }: Commit, files: Files): Map<string, MetaFiles> {
  const next = new Map(files);
  for (const [id, own] of mine) {
    const was = base.get(id);
    const other = files.get(id);
    if (own === was) continue;
    // A side that removed a version put aside settled the conflict, also when it kept the text (#676).
    const settled = (side: MetaFiles): boolean => [...(was?.aside?.keys() ?? [])].some((name) => !side.aside?.has(name));
    if (!other || other === was) {
      next.set(id, own);
      continue;
    }
    const log = mergeLogs(was?.log ?? "", own.log, other.log);
    if (!log.ok) throw new Error(log.problem);
    const chose = (side: MetaFiles): boolean => side.itemMd !== was?.itemMd || settled(side);
    const conflict = chose(own) && chose(other) && own.itemMd !== other.itemMd;
    // A version that one side settled is gone; the others of both sides stay.
    const aside = new Map([...(own.aside ?? []), ...(other.aside ?? [])].filter(([name]) => !was?.aside?.has(name) || (own.aside?.has(name) && other.aside?.has(name))));
    if (conflict) aside.set(conflictName(blobOf(own.itemMd)), own.itemMd);
    next.set(id, { itemMd: chose(other) ? other.itemMd : own.itemMd, log: log.text, ...(aside.size > 0 ? { aside } : {}) });
  }
  return next;
}

/** One machine's clone: the remote's files as it fetched them last (`seen`, at version `at`), and its own writes that are not there yet. */
export class MetaClone {
  seen: Files = new Map();
  at = 0;
  commits: Commit[] = [];
  /** Changes with every write that waits and every push of them. */
  version = 0;
  /** When it fetched last, by its own clock. */
  fetchedAt = Number.NEGATIVE_INFINITY;

  /** The files with the writes that wait, or null when none does. */
  get ours(): Files | null {
    return this.commits.at(-1)?.files ?? null;
  }

  get tip(): Files {
    return this.ours ?? this.seen;
  }

  /** The writes that wait, one by one on top of `files`. */
  private replayed(files: Files): Commit[] {
    let base = files;
    return this.commits.map((commit) => {
      const next = { base, files: merged(commit, base) };
      base = next.files;
      return next;
    });
  }

  /** `files` with what waits here. */
  on(files: Files): Map<string, MetaFiles> {
    return new Map(this.replayed(files).at(-1)?.files ?? files);
  }

  /** Takes the remote's files as fetched, with the own writes put on top. */
  fetched(files: Files, at: number): void {
    if (this.commits.length > 0) this.version++;
    this.commits = this.replayed(files);
    this.seen = files;
    this.at = at;
  }
}

/** The shared remote. Several hosts (machines) may write to it; each write is a compare-and-swap on `version`. */
export class MetaRemote {
  version = 0;
  files: ReadonlyMap<string, MetaFiles> = new Map();
  /** The next number per id prefix. */
  next = new Map<string, number>();
  /** While above 0 the remote does not answer (the world step "the host fails for a few steps"). */
  down = 0;
  /** Writes the remote refused because they changed or removed a log line. */
  refusedRewrites: string[] = [];
  /** How many swaps lost the race and were decided again. */
  retries = 0;
  /** While set, each write that changes an Item's file is noted here (an accepted restructuring, #395). */
  watched: ItemWrite[] | null = null;
  /** The connection breaks at a write, `after` more: before it is made, after it (the answer is lost), or `then` runs after it and the write stands. */
  cut: { after: number; how: "before" | "lost" } | { after: number; then: () => void } | null = null;

  /** Swaps in `next` if the remote is still at `expected`. Throws on a write that is not append-only. */
  swap(expected: number, next: ReadonlyMap<string, MetaFiles>): boolean {
    if (this.down > 0) throw new NotReached("the remote did not answer");
    if (expected !== this.version) return false;
    for (const [id, before] of this.files) {
      const after = next.get(id);
      if (!after || !after.log.startsWith(before.log)) {
        const why = `the write would ${after ? "change" : "remove"} the log of ${id}`;
        this.refusedRewrites.push(why);
        throw new WriteLater(`The remote refused it: ${why}.`);
      }
    }
    const cut = this.cut && this.cut.after-- === 0 ? this.cut : null;
    if (cut) this.cut = null;
    if (cut && "how" in cut && cut.how === "before") throw new WriteLater("the connection broke");
    for (const [id, file] of next) {
      const had = this.files.get(id)?.itemMd;
      if (this.watched && had !== file.itemMd) this.watched.push({ id, ...(had === undefined ? {} : { before: fieldsIn(id, had) }), after: fieldsIn(id, file.itemMd) });
    }
    this.files = next;
    this.version++;
    if (cut && "then" in cut) cut.then();
    else if (cut) throw new WriteLater("the connection broke after the write");
    return true;
  }

  read(): { version: number; files: ReadonlyMap<string, MetaFiles> } {
    if (this.down > 0) throw new NotReached("the remote did not answer");
    return { version: this.version, files: this.files };
  }
}

export interface MetaHostOptions {
  remote: MetaRemote;
  machine: string;
  idPrefix: string;
  now: () => string;
  id?: string;
  /** The machine's clone, shared by its two hosts (its Items, and its drafts). Default: a clone of its own. */
  clone?: MetaClone;
}

const HOST = "metaBranch";

/** A Host over the remote, as the real meta branch host is with writes on and a remote to share with. */
export function metaHost(options: MetaHostOptions): Host {
  const { remote, machine, idPrefix, now } = options;
  const host = options.id ?? HOST;
  const clone = options.clone ?? new MetaClone();
  // As it was cloned.
  if (clone.seen.size === 0 && clone.commits.length === 0) clone.fetched(remote.files, remote.version);
  const scope = () => ({ host, target: "main", fallbackTime: now() });

  function fetch(): void {
    const { version, files } = remote.read();
    clone.fetched(files, version);
  }

  /** Pushes the first `count` writes that wait; when the remote moved, fetches and tries again, at most 5 times (as the writer does). `check` is asked before each. */
  function push(count: number, check?: () => void): void {
    if (count === 0) return;
    for (let attempt = 0; attempt < 5; attempt++) {
      check?.();
      const { files } = clone.commits[count - 1]!;
      if (remote.swap(clone.at, files)) {
        clone.seen = files;
        clone.at++;
        clone.commits.splice(0, count);
        clone.version++;
        return;
      }
      remote.retries++;
      fetch();
    }
    throw new NotReached("the remote kept moving");
  }

  /** Pushes writes from before: none of what the simulator watches or breaks now. */
  function pushEarlier(count: number): void {
    const { cut, watched } = remote;
    Object.assign(remote, { cut: null, watched: null });
    try {
      push(count);
    } finally {
      Object.assign(remote, { cut, watched });
    }
  }

  /** The clone's files. Fetches the remote and pushes what waits here first when `due`, else only when the last fetch is a minute old, as the real clone. */
  function read(due: boolean): { version: string; files: Files } {
    const clock = Date.parse(now());
    if (due || clock - clone.fetchedAt >= 60_000) {
      clone.fetchedAt = clock;
      try {
        fetch();
        pushEarlier(clone.commits.length);
      } catch (error) {
        if (!(error instanceof NotReached)) throw error;
      }
    }
    return { version: `${clone.at}+${clone.version}`, files: clone.tip };
  }

  function readAll(due: boolean): { works: WorkItem[]; changes: Change[]; version: string } {
    const { version, files } = read(due);
    const mapped = mapItems(scope(), [...files].map(([id, f]) => ({ id, itemMd: f.itemMd, log: f.log, conflicts: [...(f.aside?.keys() ?? [])] })));
    return { works: mapped.works, changes: mapped.changes, version };
  }

  const idOf = (ref: Ref): string => {
    if (ref.host !== host || ref.kind !== "work") throw new Error(`${ref.host}:${ref.kind}:${ref.id} is not an item of ${host}.`);
    return ref.id;
  };

  const line = (input: LogLineInput, log = ""): string => {
    const read = input.fieldsFrom ? loggedLines(parseLog(log).entries) : [];
    const fields = input.fieldsFrom ? { ...input.fields, ...input.fieldsFrom(read) } : input.fields;
    return serializeLogLine({ at: input.at ?? now(), by: { who: input.by.who, machine, agent: input.by.agent }, kind: input.kind, ...(fields ? { fields } : {}) });
  };

  /** Writes `change` on top of what the clone has: pushed at once, or kept for a later push (`onlyShared`: not kept, and thrown). */
  function write(id: string, change: (files: Map<string, MetaFiles>) => void, how: SharedWrite = {}): WriteOutcome {
    const outcome = (shared: WriteOutcome["shared"]): WriteOutcome => ({ work: { host, kind: "work", id }, shared, conflict: !!clone.tip.get(id)?.aside });
    // Refuses the claim when another machine holds the Item: asked when the line is written, and before it is pushed on top of newer lines (#674).
    const given = (log = ""): void => {
      const { holder } = foldLog(parseLog(log));
      if (how.unlessHeld?.(holder && { actor: actorOfWriter(holder.by), ...(holder.until ? { until: holder.until } : {}) })) throw new WriteLater("another holds the item since");
    };
    given(clone.tip.get(id)?.log);
    const files = new Map(clone.tip);
    change(files);
    const { at } = clone;
    clone.commits.push({ base: clone.tip, files });
    clone.version++;
    try {
      pushEarlier(clone.commits.length - 1);
      push(1, () => {
        if (clone.at !== at) given(clone.seen.get(id)?.log);
      });
      return outcome("shared");
    } catch (error) {
      const kept = error instanceof NotReached && !how.onlyShared;
      if (!kept) {
        clone.commits.pop();
        clone.version++;
        throw error;
      }
      return { ...outcome("pending"), problem: error.message };
    }
  }

  const lines = (inputs: readonly LogLineInput[], log: string): string => inputs.map((each) => `${line(each, log)}\n`).join("");

  const fieldsOf = (files: Map<string, MetaFiles>, id: string): ItemFields => {
    const there = files.get(id);
    if (!there) throw new Error(`There is no item ${id}.`);
    const parsed = parseItem(there.itemMd, id);
    if (!parsed.ok) throw new Error(`The item ${id} cannot be read: ${parsed.problems.join("; ")}`);
    return parsed.fields;
  };

  const append = (id: string, inputs: readonly LogLineInput[], how?: SharedWrite): WriteOutcome => {
    return write(id, (files) => {
      const there = files.get(id);
      if (!there) throw new Error(`There is no item ${id}.`);
      files.set(id, { ...there, log: `${there.log}${lines(inputs, there.log)}` });
    }, how);
  };

  const writePort: WritePort = {
    async createWork(input: NewWork, how) {
      const fields = canonicalItem({
        title: input.title, ...(input.body !== undefined ? { body: input.body } : {}), ...(input.state ? { state: input.state } : {}),
        ...(input.labels ? { labels: input.labels } : {}), ...(input.blockedBy ? { blockedBy: input.blockedBy.map(idOf) } : {}), ...(input.parent ? { parent: idOf(input.parent) } : {}),
        ...(input.verification ? { verification: input.verification } : {}), ...(input.priority ? { priority: input.priority } : {}),
        // As the real adapter: new Items land in Backlog (#221).
        ...(input.lane !== "todo" && (input.state ?? "todo") === "todo" ? { lane: "backlog" as const } : {}),
      });
      // Skips an id that is taken: an Item may be on the remote though its making was reported as failed (`cut`).
      let n = remote.next.get(idPrefix) ?? 1;
      while (clone.tip.has(`${idPrefix}-${n}`) || remote.files.has(`${idPrefix}-${n}`)) n++;
      const id = `${idPrefix}-${n}`;
      const made = write(id, (files) => void files.set(id, { itemMd: serializeItem(id, fields), log: lines(input.log ?? [], "") }), how);
      remote.next.set(idPrefix, n + 1);
      return made;
    },
    async editWork(target: Ref, patch: WorkPatch, how) {
      const id = idOf(target);
      return write(id, (files) => {
        if (files.get(id)?.aside) throw new RefusedWrite(`${id} is in conflict: item.md was changed on two machines and the other version is kept beside it. Resolve the conflict to edit it.`);
        const now = fieldsOf(files, id);
        if (how?.madeFrom && !how.madeFrom(now.body ?? "")) throw new BodyChanged(`The description of ${id} changed meanwhile.`);
        const { log } = files.get(id)!;
        files.set(id, { itemMd: serializeItem(id, patched(now, patch, idOf)), log: `${log}${lines(how?.lines ?? [], log)}` });
      }, how);
    },
    async conflictVersions(target: Ref) {
      const there = read(false).files.get(idOf(target));
      return there?.aside ? { current: there.itemMd, aside: [...there.aside].map(([name, text]) => ({ id: blobOf(text), name, text })) } : null;
    },
    async resolveConflict(target: Ref, text: string, supersedes: string[]) {
      const id = idOf(target);
      const settled = supersedes.map(conflictName);
      return write(id, (files) => {
        const there = files.get(id)!;
        const left = new Map([...(there.aside ?? [])].filter(([name]) => !settled.includes(name)));
        files.set(id, { itemMd: serializeItem(id, canonicalItem(fieldsIn(id, text))), log: there.log, ...(left.size > 0 ? { aside: left } : {}) });
      });
    },
    async appendLog(target: Ref, input: LogLineInput, how) {
      return append(idOf(target), [input], how);
    },
    async appendLogs(target: Ref, inputs: LogLineInput[]) {
      return append(idOf(target), inputs);
    },
  };

  const page = <T extends { ref: Ref }>(items: T[], version: string): Page<T> => ({ items, cursor: version });

  return {
    info: {
      id: host, capabilities: new Set(["work", "changes", "write"]), machine, shared: true,
      whoami: async () => ({ id: `scopesoup@${machine}`, name: `scopesoup on ${machine}` }),
    },
    work: {
      async listWork() {
        const all = readAll(true);
        return page(all.works, all.version);
      },
      async getWork(ref) {
        return readAll(false).works.find((w) => w.ref.id === ref.id) ?? null;
      },
      async share() {
        clone.fetchedAt = Date.parse(now());
        try {
          fetch();
          pushEarlier(clone.commits.length);
          return undefined;
        } catch (error) {
          if (!(error instanceof NotReached)) throw error;
          return error.message;
        }
      },
      async fetch() {
        clone.fetchedAt = Date.parse(now());
        try {
          fetch();
        } catch (error) {
          if (!(error instanceof NotReached)) throw error;
        }
      },
    },
    changes: {
      async listChanges() {
        const all = readAll(true);
        return page(all.changes, all.version);
      },
      async getChange(ref) {
        return readAll(false).changes.find((c) => c.ref.id === ref.id) ?? null;
      },
    },
    write: writePort,
  };
}
