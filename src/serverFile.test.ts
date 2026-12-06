// The running server's address in its data folder: written, found while its process runs, ignored once it is gone.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { answeringServer, bootTime, claimDataDir, LOCK_FILE, lockHolder, removeServerFile, runningServer, SERVER_FILE, STARTING_MS, writeServerFile } from "./serverFile.ts";

test("a server's address is found while it runs, not after, and only its own process deletes it", () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  try {
    assert.equal(runningServer(dir), null);
    writeServerFile(dir, "http://127.0.0.1:53111", 4242);
    assert.deepEqual(runningServer(dir, (pid) => pid === 4242), { pid: 4242, url: "http://127.0.0.1:53111" });
    assert.equal(runningServer(dir, () => false), null, "its process is gone");
    removeServerFile(dir, 5555);
    assert.ok(existsSync(join(dir, SERVER_FILE)), "another process's file stays");
    removeServerFile(dir, 4242);
    assert.ok(!existsSync(join(dir, SERVER_FILE)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a loopback address is taken from the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  try {
    writeFileSync(join(dir, SERVER_FILE), JSON.stringify({ pid: 1, url: "http://example.com:80" }));
    assert.equal(runningServer(dir, () => true), null);
    writeFileSync(join(dir, SERVER_FILE), JSON.stringify({ pid: 1, url: "http://localhost:4310" }));
    assert.deepEqual(runningServer(dir, () => true), { pid: 1, url: "http://localhost:4310" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fake server: its /api/health answers ok with `pid`, or never answers when `pid` is null. */
async function healthServer(pid: number | null): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((request, response) => {
    if (pid === null) return; // holds the request: a busy server
    response.setHeader("Content-Type", "application/json");
    response.end(request.url === "/api/health" ? JSON.stringify({ ok: true, pid, seq: 1 }) : "{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  let closed = false;
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      });
    },
  };
}

/** Sets a file's time written to `at` (milliseconds). */
const writtenAt = (path: string, at: number) => utimesSync(path, at / 1000, at / 1000);

const NOW = Date.now();
/** This boot started an hour ago. */
const BOOT = NOW - 3_600_000;
const probe = (alive: (pid: number) => boolean) => ({ alive, now: NOW, bootAt: BOOT });

test("this boot started `uptime` seconds before now", () => {
  assert.equal(bootTime(10_000_000, 60), 10_000_000 - 60_000);
});

test("a second server on a data folder is refused while the first answers there; a refused address is stale", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  const first = await healthServer(4242);
  try {
    const free = await claimDataDir(dir, 7000, probe(() => false));
    assert.ok("release" in free, "nothing there");
    free.release();
    writeServerFile(dir, first.url, 4242);
    const refused = await claimDataDir(dir, 7000, probe((pid) => pid === 4242));
    assert.ok("refused" in refused && refused.refused.includes("process 4242") && refused.refused.includes(first.url) && refused.refused.includes(SERVER_FILE));
    const gone = await claimDataDir(dir, 7000, probe(() => false));
    assert.ok("release" in gone, "its process is gone");
    gone.release();
    await first.close();
    assert.equal(await answeringServer(dir, probe(() => true)), null, "the process id lives on elsewhere, but the address refuses");
  } finally {
    await first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server slow to answer is running; another server on the reused port, or a file of an earlier boot, is not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  const busy = await healthServer(null);
  const other = await healthServer(9999);
  try {
    writeServerFile(dir, busy.url, 4242);
    assert.deepEqual(await answeringServer(dir, { ...probe(() => true), timeoutMs: 200 }), { pid: 4242, url: busy.url }, "a timeout is not stale");
    writtenAt(join(dir, SERVER_FILE), BOOT - 60_000);
    assert.equal(await answeringServer(dir, { ...probe(() => true), timeoutMs: 200 }), null, "written before this boot");
    writeServerFile(dir, other.url, 4242);
    assert.equal(await answeringServer(dir, probe(() => true)), null, "its health names another process");
  } finally {
    await busy.close();
    await other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the data folder's lock lets one starter in; a dead holder's lock is taken over, and only its holder releases it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  try {
    const first = await claimDataDir(dir, 5001, probe((pid) => pid === 5001));
    assert.ok("release" in first);
    const second = await claimDataDir(dir, 5002, probe((pid) => pid === 5001));
    assert.ok("refused" in second && second.refused.includes("process 5001") && second.refused.includes(LOCK_FILE), "5001 is starting");
    const takeover = await claimDataDir(dir, 5002, probe(() => false));
    assert.ok("release" in takeover, "5001 is gone");
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".stale")), [], "the stale lock renamed aside is deleted");
    first.release();
    assert.ok(existsSync(join(dir, LOCK_FILE)), "5001 no longer holds it: its release leaves it");
    takeover.release();
    assert.ok(!existsSync(join(dir, LOCK_FILE)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock left by a reboot, or by a live process that is not a server, does not keep a project from starting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  const lock = join(dir, LOCK_FILE);
  const someoneElse = (pid: number) => pid === 6001; // the old process id now belongs to an unrelated program
  try {
    writeFileSync(lock, "6001\n");
    writtenAt(lock, BOOT - 1000);
    assert.equal(await lockHolder(dir, probe(someoneElse)), null, "older than this boot");
    writtenAt(lock, NOW - 1000);
    assert.equal((await lockHolder(dir, probe(someoneElse)))?.pid, 6001, "this boot, live, no server file yet: starting");
    writtenAt(lock, NOW - STARTING_MS - 1000);
    assert.equal(await lockHolder(dir, probe(someoneElse)), null, "no server file for longer than a start takes");
    // Named in a server file whose address refuses: stale at once.
    writtenAt(lock, NOW - 1000);
    const closed = await healthServer(6001);
    await closed.close(); // its port now refuses
    writeServerFile(dir, closed.url, 6001);
    assert.equal(await lockHolder(dir, probe(someoneElse)), null, "its server file's address refuses");
    const claimed = await claimDataDir(dir, 7001, probe(someoneElse));
    assert.ok("release" in claimed, "so the project starts");
    claimed.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock whose holder answers as that process on its server file's address is held", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  const server = await healthServer(6101);
  try {
    writeFileSync(join(dir, LOCK_FILE), "6101\n");
    writeServerFile(dir, server.url, 6101);
    assert.equal((await lockHolder(dir, probe((pid) => pid === 6101)))?.pid, 6101);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
