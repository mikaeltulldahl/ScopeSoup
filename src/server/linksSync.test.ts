/**
 * The link turn's sync (#377): a turn that wrote on the meta branch is followed by a sync that began after the write, whatever other
 * syncs were queued or running; a turn that wrote nothing answers at once. Syncs and meta branch writes are slowed so the order is certain.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { MetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { refKey } from "../model/types.ts";
import { createSync } from "../sync/index.ts";
import { arrives, signal } from "../testing/arrives.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let repo: TestRepo;
let host: MetaBranchHost;
let store: Store;
let server: ScopeSoupServer;
let base: string;
let syncsBegun = 0;
/** Called when the server reads an Item: a link request reads its own and takes its turn in one stretch. */
let onRead: ((ref: string) => void) | undefined;
let clockTick = 0;
const clock = (): string => new Date(Date.parse("2026-11-18T09:00:00Z") + 60_000 * clockTick++).toISOString();

before(async () => {
  repo = createTestRepo();
  repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  host = createMetaBranchHost({ repoDir: repo.dir, allowWrites: true, remote: null, person: { name: "Test Person", email: "test.person@example.invalid" }, machine: "laptop-a", idPrefix: "A", now: clock });
  store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
  const real = host.write!;
  const write = { ...real, editWork: async (...args: Parameters<NonNullable<typeof real.editWork>>) => { await sleep(500); return real.editWork!(...args); } };
  const read: Store["get"] = (ref) => {
    onRead?.(refKey(ref));
    return store.get(ref);
  };
  server = createServer({
    store: { ...store, get: read }, port: 0, items: { host: "metaBranch", write },
    syncNow: async () => { syncsBegun++; await sync.refreshNow(); await sleep(100); },
  });
  base = (await server.start()).url;
});

after(async () => {
  await server.stop();
  await host.stop();
  store.close();
  repo.cleanup();
});

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
const make = async (title: string): Promise<string> => {
  const made = await post("/api/items", { title });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return made.body.ref as string;
};
const idOf = (ref: string): string => ref.split(":").pop()!;
const blockedBy = (ref: string, other: string): Promise<{ status: number; body: Record<string, unknown> }> => post("/api/item/link", { ref, add: { type: "blockedBy", item: idOf(other) } });

test("a turn that wrote nothing answers at once, with no sync", async () => {
  const a = await make("Dune map");
  const b = await make("Dune legend");
  assert.equal((await blockedBy(a, b)).status, 200);
  await sleep(300);
  const before = syncsBegun;
  assert.equal((await blockedBy(b, a)).status, 409);
  await sleep(300);
  assert.equal(syncsBegun, before);
});

test("syncs queued by turns that wrote nothing do not hide a meta branch write: the next turn plans on it", async () => {
  const a = await make("Reef chart");
  const b = await make("Reef legend");
  const c = await make("Kelp chart");
  const d = await make("Kelp legend");
  assert.equal((await blockedBy(a, b)).status, 200);
  await sleep(300);
  // Two refused turns, then a write that takes a while, then a turn whose ring check needs that write.
  const requests: Promise<{ status: number; body: Record<string, unknown> }>[] = [];
  for (const [ref, other] of [[b, a], [b, a], [c, d], [d, c]] as const) {
    const turn = signal();
    onRead = (read) => {
      if (read === ref) turn.come();
    };
    requests.push(blockedBy(ref, other));
    await arrives(`the request on ${ref}`, turn.came);
  }
  onRead = undefined;
  const [first, second, write, ring] = await Promise.all(requests);
  assert.deepEqual([first!.status, second!.status, write!.status, ring!.status], [409, 409, 200, 409]);
});
