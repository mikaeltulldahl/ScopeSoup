// Rings of waits made by two machines (#390): a link or a reopen is planned on what the other machines shared, also when this one's poll
// has not read it yet. The machines are clones of one temporary repository. Names are synthetic.

import assert from "node:assert/strict";
import { createServer as listen } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { test } from "node:test";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { arrives, signal } from "../testing/arrives.ts";
import { createServer } from "./server.ts";

/** Enough for a fetch from a folder on a busy machine. */
const WITHIN = 8_000;

interface Board {
  post: (path: string, body: unknown) => Promise<[number, string | undefined]>;
  sync: () => Promise<void>;
  /** Where its remote is: a folder or a URL. */
  remote: (url: string) => void;
  stop: () => Promise<void>;
}

async function board(origin: TestRepo, machine: string, prefix: string): Promise<Board> {
  const clone = cloneTestRepo(origin);
  // A clock that stands still: a poll fetches once a minute, so none does after the first.
  const host = createMetaBranchHost({ repoDir: clone.dir, allowWrites: true, person: { name: "Ada", email: "ada@example.invalid" }, machine, idPrefix: prefix, fetchWithinMs: WITHIN, now: () => "2026-11-22T09:00:00.000Z" });
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
  const server = createServer({ store, port: 0, machine, items: { host: "metaBranch", write: host.write!, work: host.work }, syncNow: () => sync.refreshNow(), fetchWithinMs: WITHIN });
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
    remote: (url) => void clone.git(["remote", "set-url", "origin", url]),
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

    // The link is allowed while A-3, in the middle, is closed (#422): opened again, it closes the ring.
    assert.equal((await a.post(...blockedBy("A-6", "A-7")))[0], 200);
    assert.deepEqual(await b.post("/api/item/edit", { ref: key("A-3"), state: "todo" }), [409, "RING"]);

    // A remote that does not answer stops nobody: the link is planned on what is here, and shared later.
    b.remote(`${origin.dir}-gone`);
    assert.equal((await b.post(...blockedBy("A-5", "A-1")))[0], 200);
  } finally {
    await a.stop();
    await b.stop();
    origin.cleanup();
  }
});

test("a remote that never answers holds up a link for the short time limit only, also behind a poll that waits for it", async () => {
  const origin = createTestRepo();
  origin.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  origin.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  const sockets = new Set<Socket>();
  let asked = signal();
  const silent = listen((socket) => {
    sockets.add(socket.on("error", () => undefined));
    asked.come();
  });
  await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
  const a = await board(origin, "laptop-a", "A");
  try {
    for (const title of ["Tide table", "Tide units", "Moon phases"]) assert.equal((await a.post("/api/items", { title }))[0], 200);
    assert.equal((await a.post(...blockedBy("A-1", "A-2")))[0], 200);
    a.remote(`git://127.0.0.1:${(silent.address() as AddressInfo).port}/meta`);
    const took = async (): Promise<number> => {
      const start = Date.now();
      assert.deepEqual(await a.post(...blockedBy("A-2", "A-1")), [409, "RING"], "planned on what is here");
      return Date.now() - start;
    };
    assert.ok((await took()) < 3 * WITHIN);
    assert.ok(sockets.size > 0, "the remote was asked");
    // The fetch was ended, so the write after it does not wait for it.
    a.remote(origin.dir);
    assert.equal((await a.post(...blockedBy("A-3", "A-1")))[0], 200);
    // A poll's fetch has the long limit, and git calls of the meta branch run one at a time.
    a.remote(`git://127.0.0.1:${(silent.address() as AddressInfo).port}/meta`);
    asked = signal();
    const poll = a.sync();
    await arrives("the poll's fetch", asked.came);
    assert.ok((await took()) < 3 * WITHIN);
    void poll.catch(() => undefined);
  } finally {
    for (const socket of sockets) socket.destroy();
    await a.stop();
    silent.close();
    origin.cleanup();
  }
});
