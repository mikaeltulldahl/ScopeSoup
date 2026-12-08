// Rings of waits made by two machines (#390): a link or a reopen is planned on what the other machines shared, also when this one's poll
// has not read it yet. The machines are clones of one temporary repository. Names are synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createServer } from "./server.ts";

interface Board {
  post: (path: string, body: unknown) => Promise<[number, string | undefined]>;
  sync: () => Promise<void>;
  online: (on: boolean) => void;
  stop: () => Promise<void>;
}

async function board(origin: TestRepo, machine: string, prefix: string): Promise<Board> {
  const clone = cloneTestRepo(origin);
  // A clock that stands still: a poll fetches once a minute, so none does after the first.
  const host = createMetaBranchHost({ repoDir: clone.dir, allowWrites: true, person: { name: "Ada", email: "ada@example.invalid" }, machine, idPrefix: prefix, now: () => "2026-11-22T09:00:00.000Z" });
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
  const server = createServer({ store, port: 0, machine, items: { host: "metaBranch", write: host.write!, work: host.work }, syncNow: () => sync.refreshNow() });
  const { url } = await server.start();
  return {
    post: async (path, body) => {
      const response = await fetch(url + path, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
      return [response.status, ((await response.json()) as { error?: { code: string } }).error?.code];
    },
    sync: async () => {
      await host.writer!.share();
      await sync.refreshNow();
    },
    online: (on) => void clone.git(["remote", "set-url", "origin", on ? origin.dir : `${origin.dir}-gone`]),
    stop: async () => {
      await server.stop();
      await host.stop();
      store.close();
      clone.cleanup();
    },
  };
}

const key = (id: string): string => `metaBranch:work:${id}`;
const blockedBy = (id: string, other: string): [string, unknown] => ["/api/item/link", { ref: key(id), add: { type: "blockedBy", item: other } }];

test("a link, a child and a reopen that would close a ring with what another machine shared meanwhile are refused; offline a link is still taken", async () => {
  const origin = createTestRepo();
  origin.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  origin.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  const a = await board(origin, "laptop-a", "A");
  const b = await board(origin, "laptop-b", "B");
  try {
    for (const title of ["Tide table", "Tide units", "Moon phases", "Harbour map", "Harbour legend", "Buoy list", "Buoy colours"]) assert.equal((await a.post("/api/items", { title }))[0], 200);
    assert.equal((await a.post("/api/item/edit", { ref: key("A-3"), state: "abandoned" }))[0], 200);
    assert.equal((await a.post(...blockedBy("A-3", "A-6")))[0], 200);
    assert.equal((await a.post(...blockedBy("A-7", "A-3")))[0], 200);
    await b.sync();

    assert.equal((await a.post(...blockedBy("A-1", "A-2")))[0], 200);
    assert.deepEqual(await b.post(...blockedBy("A-2", "A-1")), [409, "RING"]);

    // A parent waits on its children: A-5 would wait on A-4, which waits on it.
    assert.equal((await a.post(...blockedBy("A-4", "A-5")))[0], 200);
    assert.deepEqual(await b.post("/api/item/link", { ref: key("A-4"), add: { type: "parent", item: "A-5" } }), [409, "RING"]);

    // The link is allowed while A-3, in the middle, is closed (decision 184): opened again, it closes the ring.
    assert.equal((await a.post(...blockedBy("A-6", "A-7")))[0], 200);
    assert.deepEqual(await b.post("/api/item/edit", { ref: key("A-3"), state: "todo" }), [409, "RING"]);

    // A remote that does not answer stops nobody: the link is planned on what is here, and shared later.
    b.online(false);
    assert.equal((await b.post(...blockedBy("A-5", "A-1")))[0], 200);
  } finally {
    await a.stop();
    await b.stop();
    origin.cleanup();
  }
});
