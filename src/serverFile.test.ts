// The running server's address in its data folder: written, found while its process runs, ignored once it is gone.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { answeringServer, claimDataDir, LOCK_FILE, removeServerFile, runningServer, SERVER_FILE, writeServerFile } from "./serverFile.ts";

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
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}

test("a second server on a data folder is refused while the first answers there; a refused address is stale", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  const first = await healthServer(4242);
  try {
    const free = await claimDataDir(dir, 7000, () => false);
    assert.ok("release" in free, "nothing there");
    free.release();
    writeServerFile(dir, first.url, 4242);
    const refused = await claimDataDir(dir, 7000, (pid) => pid === 4242);
    assert.ok("refused" in refused && refused.refused.includes("process 4242") && refused.refused.includes(first.url) && refused.refused.includes(SERVER_FILE));
    assert.ok("release" in (await claimDataDir(dir, 7000, () => false)), "its process is gone");
    rmSync(join(dir, LOCK_FILE), { force: true });
    await first.close();
    assert.equal(await answeringServer(dir, () => true), null, "the process id lives on elsewhere, but the address refuses");
  } finally {
    await first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server slow to answer is running; another server on the reused port is not this one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  const busy = await healthServer(null);
  const other = await healthServer(9999);
  try {
    writeServerFile(dir, busy.url, 4242);
    assert.deepEqual(await answeringServer(dir, () => true, fetch, 200), { pid: 4242, url: busy.url }, "a timeout is not stale");
    writeServerFile(dir, other.url, 4242);
    assert.equal(await answeringServer(dir, () => true), null, "its health names another process");
  } finally {
    await busy.close();
    await other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the data folder's lock lets one starter in; a dead holder's lock is taken over, and only its holder releases it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  try {
    const first = await claimDataDir(dir, 5001, (pid) => pid === 5001);
    assert.ok("release" in first);
    const second = await claimDataDir(dir, 5002, (pid) => pid === 5001);
    assert.ok("refused" in second && second.refused.includes("process 5001") && second.refused.includes(LOCK_FILE));
    const takeover = await claimDataDir(dir, 5002, () => false);
    assert.ok("release" in takeover, "5001 is gone");
    first.release();
    assert.ok(existsSync(join(dir, LOCK_FILE)), "5001 no longer holds it: its release leaves it");
    takeover.release();
    assert.ok(!existsSync(join(dir, LOCK_FILE)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
