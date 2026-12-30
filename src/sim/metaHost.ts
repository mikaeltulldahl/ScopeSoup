// The simulator's meta branch: a remote in memory with compare-and-swap writes (#211, and the plan's later remote-only
// writes), and a Host over it built from the pure parts of the real one (`serialize.ts`, `item.ts`, `map.ts`). Every write reads
// the remote's version, builds the next files, and swaps only if the remote has not moved; otherwise it reads again and decides
// again. A write the remote does not get stays in the machine's clone and is merged into the remote's files when it answers again
// (#589), as the real writer's commits are, unless it was only wanted shared (`onlyShared`).
// The remote refuses a write that changes or removes a log line (rule E2).

import { patched } from "../hosts/metaBranch/adapter.ts";
import { parseItem } from "../hosts/metaBranch/item.ts";
import type { ItemFields } from "../hosts/metaBranch/item.ts";
import { mapItems } from "../hosts/metaBranch/map.ts";
import { parseLog } from "../hosts/metaBranch/log.ts";
import { mergeLogs } from "../hosts/metaBranch/merge.ts";
import { canonicalItem, serializeItem, serializeLogLine } from "../hosts/metaBranch/serialize.ts";
import type { Change, Ref, WorkItem } from "../model/types.ts";
import { WriteLater, loggedLines } from "../ports/host.ts";
import type { Host, LogLineInput, NewWork, Page, SharedWrite, WorkPatch, WriteOutcome, WritePort } from "../ports/host.ts";

export interface MetaFiles {
  itemMd: string;
  log: string;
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

/** The remote cannot be reached, or kept moving: a write is not on it, and stays in the clone. */
export class NotReached extends WriteLater {}

/** One machine's clone: the files as it read them last (`seen`), and those with its own writes that the remote does not have yet. */
export class MetaClone {
  seen: ReadonlyMap<string, MetaFiles> = new Map();
  ours: ReadonlyMap<string, MetaFiles> | null = null;
  /** Changes with every write that waits and every push of them. */
  version = 0;

  /**
   * What waits here merged into `files`, by the real merge's rules (`merge.ts`): both sides' log lines, and of an Item's text changed on
   * both sides the other side's. The version it puts aside for a person to settle is left out: nobody settles one in the simulator.
   */
  on(files: ReadonlyMap<string, MetaFiles>): Map<string, MetaFiles> {
    const next = new Map(files);
    for (const [id, mine] of this.ours ?? []) {
      const base = this.seen.get(id);
      const other = files.get(id);
      if (mine === base) continue;
      if (!other || other === base) {
        next.set(id, mine);
        continue;
      }
      const log = mergeLogs(base?.log ?? "", mine.log, other.log);
      if (!log.ok) throw new Error(log.problem);
      next.set(id, { itemMd: other.itemMd === base?.itemMd ? mine.itemMd : other.itemMd, log: log.text });
    }
    return next;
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
  /** The clone, where another host of this machine has it too. Default its own. */
  clone?: MetaClone;
}

const HOST = "metaBranch";

/** A Host over the remote, as the real meta branch host is with writes on and a remote to share with. */
export function metaHost(options: MetaHostOptions): Host {
  const { remote, machine, idPrefix, now } = options;
  const host = options.id ?? HOST;
  const clone = options.clone ?? new MetaClone();
  // As it was cloned.
  if (clone.seen.size === 0) clone.seen = remote.files;
  const scope = () => ({ host, target: "main", fallbackTime: now() });

  /** Swaps in what `change` makes of the remote's files, again on a lost race, at most 5 times. */
  function push(change: (files: ReadonlyMap<string, MetaFiles>) => Map<string, MetaFiles>): void {
    for (let attempt = 0; attempt < 5; attempt++) {
      const { version, files } = remote.read();
      const next = change(files);
      if (remote.swap(version, next)) {
        clone.seen = next;
        return;
      }
      remote.retries++;
    }
    throw new NotReached("the remote kept moving");
  }

  /** Pushes what waits in the clone: no write of what the simulator watches or breaks now. */
  function pushOwn(): void {
    if (!clone.ours) return;
    const { cut, watched } = remote;
    Object.assign(remote, { cut: null, watched: null });
    try {
      push((files) => clone.on(files));
      clone.ours = null;
      clone.version++;
    } finally {
      Object.assign(remote, { cut, watched });
    }
  }

  /** The remote's files, what waited here pushed first; the clone's when the remote cannot be reached. */
  function read(): { version: string; files: ReadonlyMap<string, MetaFiles> } {
    try {
      pushOwn();
      const { version, files } = remote.read();
      clone.seen = files;
      return { version: String(version), files };
    } catch (error) {
      if (!(error instanceof NotReached)) throw error;
      return { version: `${remote.version}+${clone.version}`, files: clone.ours ?? clone.seen };
    }
  }

  function readAll(): { works: WorkItem[]; changes: Change[]; version: string } {
    const { version, files } = read();
    const mapped = mapItems(scope(), [...files].map(([id, f]) => ({ id, itemMd: f.itemMd, log: f.log })));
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
    const outcome = (shared: WriteOutcome["shared"]): WriteOutcome => ({ work: { host, kind: "work", id }, shared, conflict: false });
    try {
      pushOwn();
      push((files) => {
        const next = new Map(files);
        change(next);
        return next;
      });
      return outcome("shared");
    } catch (error) {
      if (!(error instanceof NotReached) || how.onlyShared) throw error;
      const ours = new Map(clone.ours ?? clone.seen);
      change(ours);
      clone.ours = ours;
      clone.version++;
      return { ...outcome("pending"), problem: error.message };
    }
  }

  /** Lines for a log: written once, so a push made again or later has them as they were. */
  const lines = (inputs: readonly LogLineInput[]): ((log: string) => string) => {
    let text: string | undefined;
    return (log) => (text ??= inputs.map((each) => `${line(each, log)}\n`).join(""));
  };

  const fieldsOf = (files: Map<string, MetaFiles>, id: string): ItemFields => {
    const there = files.get(id);
    if (!there) throw new Error(`There is no item ${id}.`);
    const parsed = parseItem(there.itemMd, id);
    if (!parsed.ok) throw new Error(`The item ${id} cannot be read: ${parsed.problems.join("; ")}`);
    return parsed.fields;
  };

  const append = (id: string, inputs: readonly LogLineInput[], how?: SharedWrite): WriteOutcome => {
    const text = lines(inputs);
    return write(id, (files) => {
      const there = files.get(id);
      if (!there) throw new Error(`There is no item ${id}.`);
      files.set(id, { itemMd: there.itemMd, log: `${there.log}${text(there.log)}` });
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
      // Past an Item whose making was told as failed, though it was made (`cut`).
      let n = remote.next.get(idPrefix) ?? 1;
      while ((clone.ours ?? clone.seen).has(`${idPrefix}-${n}`) || remote.files.has(`${idPrefix}-${n}`)) n++;
      const id = `${idPrefix}-${n}`;
      const log = lines(input.log ?? []);
      const made = write(id, (files) => void files.set(id, { itemMd: serializeItem(id, fields), log: log("") }), how);
      remote.next.set(idPrefix, n + 1);
      return made;
    },
    async editWork(target: Ref, patch: WorkPatch, how) {
      const id = idOf(target);
      return write(id, (files) => {
        const next = patched(fieldsOf(files, id), patch, idOf);
        files.set(id, { itemMd: serializeItem(id, next), log: files.get(id)!.log });
      }, how);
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
        const all = readAll();
        return page(all.works, all.version);
      },
      async getWork(ref) {
        return readAll().works.find((w) => w.ref.id === ref.id) ?? null;
      },
      // Every read is of the shared remote, when it answers.
      async fetch() {},
    },
    changes: {
      async listChanges() {
        const all = readAll();
        return page(all.changes, all.version);
      },
      async getChange(ref) {
        return readAll().changes.find((c) => c.ref.id === ref.id) ?? null;
      },
    },
    write: writePort,
  };
}
