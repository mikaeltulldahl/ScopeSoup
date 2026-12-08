import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ref, WorkItem } from "../model/types.ts";
import type { Host } from "../ports/host.ts";
import { isDraftRow } from "../orchestrator/drafts.ts";
import { openStore } from "../store/store.ts";
import type { Store } from "../store/store.ts";
import { KEYS } from "../store/keys.ts";
import { keepCurrentHosts } from "./currentHosts.ts";
import type { HostScope } from "./currentHosts.ts";
import { cursorKey, lastOkKey, syncHost } from "./syncHost.ts";

const AT = "2026-12-08T10:00:00Z";
const work = (host: string, id: string, over: Partial<WorkItem> = {}): WorkItem => ({
  ref: { host, kind: "work", id }, title: `Item ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: "2026-12-01T09:00:00Z", ...over,
});
const proposedBy = (id: string): WorkItem["proposedBy"] => ({ item: { host: "github:o/r", kind: "work", id: "1" }, id: `d-${id}`, role: "triage" } as WorkItem["proposedBy"]);
const draft = (host: string, id: string): WorkItem => work(host, id, { draft: true, proposedBy: proposedBy(id) });
const denied = (host: string, id: string): WorkItem => work(host, id, { state: "abandoned", hostState: "closed", proposedBy: proposedBy(id) });

/** A host that lists what a test put in it: the cursor is the number of listings so far, and a cursor read returns only what changed since. */
function fakeHost(id: string, filter: (item: WorkItem) => boolean = () => true) {
  const items = new Map<string, WorkItem>();
  const stamp = new Map<string, number>();
  let clock = 0;
  const host: Host = {
    info: { id, capabilities: new Set(["work"]), whoami: async () => ({ id: "me", name: "me" }) },
    work: {
      async listWork(since) {
        const after = since === undefined ? -1 : Number(since);
        return { items: [...items.values()].filter((item) => (stamp.get(item.ref.id) ?? 0) > after && filter(item)), cursor: String(clock) };
      },
      async getWork(ref) {
        const item = items.get(ref.id);
        return item && filter(item) ? item : null;
      },
    },
  };
  return { host, put: (item: WorkItem) => { items.set(item.ref.id, item); stamp.set(item.ref.id, ++clock); } };
}

const pass = (store: Store, host: Host): Promise<unknown> => syncHost(store, host, { pipelines: [], recentLimit: 5, batchLimit: 5, full: false }, () => AT);
const ids = (store: Store, host?: string): string[] => store.list<WorkItem>("work", host).map((item) => item.ref.id).sort();
const keep = (store: Store, hosts: Record<string, HostScope>) => keepCurrentHosts(store, new Map(Object.entries(hosts)), isDraftRow, AT);

test("from GitHub to the meta branch: the GitHub issues leave the store, the meta branch's stay, and going back reads them again", async () => {
  const store = openStore(":memory:");
  const github = fakeHost("github:o/r");
  const meta = fakeHost("meta:x");
  github.put(work("github:o/r", "1"));
  github.put(work("github:o/r", "2", { state: "done", hostState: "closed" }));
  meta.put(work("meta:x", "M-1"));
  await pass(store, github.host);
  await pass(store, meta.host);
  store.setValue(lastOkKey("github:o/r"), AT);
  store.setValue(KEYS.links, "[]");
  store.put({ ref: { host: "scopesoup", kind: "session", id: "s1" }, role: "triage", status: "done" } as never, "x", AT);
  assert.deepEqual(ids(store), ["1", "2", "M-1"]);
  const events = store.lastSeq();

  const left = keep(store, { "meta:x": "all" });
  assert.deepEqual(left.hosts, ["github:o/r"]);
  assert.equal(left.rows, 2);
  assert.deepEqual(ids(store), ["M-1"]);
  assert.equal(store.getValue(cursorKey("github:o/r", "work")), null);
  assert.equal(store.getValue(lastOkKey("github:o/r")), null);
  assert.ok(store.get({ host: "scopesoup", kind: "session", id: "s1" }), "Scope Soup's own sessions stay");
  assert.equal(store.getValue(KEYS.links), "[]");
  assert.ok(store.lastSeq() > events, "each removal is an event, and the history stays");
  // Again at the next start: nothing more to do.
  assert.equal(keep(store, { "meta:x": "all" }).rows, 0);

  // Back on GitHub: the closed one too is read again, though the cursor was past it.
  keep(store, { "github:o/r": "all" });
  await pass(store, github.host);
  assert.deepEqual(ids(store, "github:o/r"), ["1", "2"]);
  assert.deepEqual(ids(store, "meta:x"), []);
  store.close();
});

test("from the meta branch to GitHub: its closed Items and open ones go, its drafts (also denied ones) stay", async () => {
  const store = openStore(":memory:");
  const meta = fakeHost("meta:x");
  meta.put(work("meta:x", "M-1"));
  meta.put(work("meta:x", "M-2", { state: "done", hostState: "closed" }));
  meta.put(draft("meta:x", "M-3"));
  meta.put(denied("meta:x", "M-4"));
  await pass(store, meta.host);
  assert.deepEqual(ids(store), ["M-1", "M-2", "M-3", "M-4"]);

  const left = keep(store, { "github:o/r": "all", "meta:x": "drafts" });
  assert.equal(left.rows, 2);
  assert.deepEqual(left.hosts, [], "the meta branch is still read, for its drafts");
  assert.deepEqual(ids(store), ["M-3", "M-4"]);

  // A machine that was off during the switch gets the same from the same settings.
  const other = openStore(":memory:");
  await pass(other, meta.host);
  keep(other, { "github:o/r": "all", "meta:x": "drafts" });
  assert.deepEqual(ids(other), ids(store));
  store.close();
  other.close();
});

test("from drafts only to all of the meta branch: a cursor from the drafts' listing is not trusted", async () => {
  const store = openStore(":memory:");
  const only = fakeHost("meta:x", isDraftRow);
  const full = fakeHost("meta:x");
  for (const each of [only, full]) {
    each.put(work("meta:x", "M-1"));
    each.put(draft("meta:x", "M-3"));
  }
  keep(store, { "meta:x": "drafts" });
  await pass(store, only.host);
  assert.deepEqual(ids(store), ["M-3"]);
  assert.notEqual(store.getValue(cursorKey("meta:x", "work")), null);

  keep(store, { "meta:x": "all" });
  await pass(store, full.host);
  assert.deepEqual(ids(store), ["M-1", "M-3"]);
  store.close();
});
