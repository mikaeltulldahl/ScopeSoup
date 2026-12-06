// The running server's address in its data folder: written, found while its process runs, ignored once it is gone.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { alreadyRunning, answeringServer, removeServerFile, runningServer, SERVER_FILE, writeServerFile } from "./serverFile.ts";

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

test("a second server on a data folder is refused only while the first answers there; a refused address is stale", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-serverfile-"));
  const first = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(request.url === "/api/health" ? JSON.stringify({ ok: true, seq: 1 }) : "{}");
  });
  await new Promise<void>((done) => first.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(first.address() as AddressInfo).port}`;
  try {
    assert.equal(await alreadyRunning(dir), null, "no file");
    writeServerFile(dir, url, 4242);
    const why = await alreadyRunning(dir, (pid) => pid === 4242);
    assert.ok(why?.includes("process 4242") && why.includes(url) && why.includes(SERVER_FILE), why ?? "");
    assert.equal(await alreadyRunning(dir, () => false), null, "its process is gone");
    await new Promise<void>((done) => first.close(() => done()));
    assert.equal(await answeringServer(dir, () => true), null, "the process id lives on elsewhere, but the address refuses");
  } finally {
    first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
