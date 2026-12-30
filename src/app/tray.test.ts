// The tray icon's parts that run without showing it: finding csc.exe, the .ico, and compiling the tray once per source.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { test } from "node:test";
import { createTrayKeeper, cscPath, icoOf, prepareTray, removeTray, startTray, TRAY_RESTARTS } from "./tray.ts";

test("csc.exe is looked for in .NET Framework 4 on Windows only, 64-bit first", () => {
  const seen: string[] = [];
  const found = cscPath({ WINDIR: "C:\\Win" }, "win32", (path) => {
    seen.push(path);
    return path.includes("Framework\\");
  });
  assert.equal(found, win32.join("C:\\Win", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"));
  assert.ok(seen[0]!.includes("Framework64"));
  assert.equal(cscPath({ WINDIR: "C:\\Win" }, "win32", () => false), null);
  assert.equal(cscPath({}, "linux", () => true), null);
});

test("there is no tray when it is turned off or on another system, and it says why", async () => {
  assert.deepEqual(await startTray("http://127.0.0.1:4310", null, { SCOPESOUP_TRAY: "off" }, "win32"), { why: "SCOPESOUP_TRAY=off" });
  assert.deepEqual(await startTray("http://127.0.0.1:4310", null, {}, "darwin"), { why: "the tray icon is made on Windows only" });
});

test("the .ico holds one 32-bit image of the asked size", () => {
  const ico = icoOf(48);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 1);
  assert.equal(ico[6], 48);
  assert.equal(ico.readUInt16LE(12), 32);
  const size = ico.readUInt32LE(14);
  assert.equal(ico.length, 22 + size);
  assert.equal(ico.readInt32LE(22 + 8), 96, "the bitmap's height counts the mask too");
  assert.equal(size, 40 + 48 * 48 * 4 + 8 * 48);
});

test("the tray is compiled once per version of its source, under a temporary name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-tray-"));
  try {
    const calls: string[][] = [];
    const fakeCompile = async (_csc: string, args: string[]) => {
      calls.push(args);
      const out = args.find((arg) => arg.startsWith("/out:"))!.slice(5);
      assert.ok(out.endsWith(".tmp"), "not the program's own name while it is written");
      writeFileSync(out, "");
    };
    const first = await prepareTray(dir, "csc.exe", fakeCompile);
    assert.ok(!("why" in first));
    assert.ok(existsSync(first.ico) && existsSync(first.exe));
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
    const again = await prepareTray(dir, "csc.exe", fakeCompile);
    assert.deepEqual(again, first);
    assert.equal(calls.length, 1);
    const failed = await prepareTray(join(dir, "other"), "csc.exe", async () => {
      throw new Error("error CS1002: ; expected\nmore");
    });
    assert.deepEqual(readdirSync(join(dir, "other")).filter((name) => name.endsWith(".tmp") || name.endsWith(".exe")), []);
    assert.deepEqual(failed, { why: "compiling the tray failed: error CS1002: ; expected" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("on Windows with .NET Framework the tray's source compiles", { skip: cscPath(process.env, process.platform) ? false : "no csc.exe here" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-tray-"));
  try {
    const ready = await prepareTray(dir, cscPath(process.env, process.platform)!);
    assert.ok(!("why" in ready), "why" in ready ? ready.why : "");
    assert.ok(readdirSync(dir).some((name) => /^ScopeSoupTray-[0-9a-f]{10}\.exe$/.test(name)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


/** A tray keeper over fake starts: each start either fails or gives a tray whose end the test triggers. */
function keeper(fail: boolean) {
  const state = { wanted: true, key: "a", starts: 0, removed: 0, fail, ends: [] as (() => void)[], logs: [] as string[] };
  const keeping = createTrayKeeper({
    wanted: () => state.wanted,
    key: () => state.key,
    remove: () => void state.removed++,
    log: (line) => void state.logs.push(line),
    start: async () => {
      state.starts++;
      if (state.fail) return { why: "compiling the tray failed: error CS0000" };
      let end: () => void = () => undefined;
      const ended = new Promise<void>((done) => (end = done));
      state.ends.push(end);
      return { ended, stop: async () => end() };
    },
  });
  return { state, keeping };
}

test("turning the tray off deletes what it wrote, and the folder only when nothing else is in it", () => {
  const home = mkdtempSync(join(tmpdir(), "scopesoup-tray-"));
  try {
    const dir = join(home, "tray");
    removeTray(dir); // none there
    mkdirSync(dir);
    const own = ["scopesoup.ico", "ScopeSoupTray-abc123.exe", "ScopeSoupTray-abc123.exe.42.tmp"];
    for (const name of [...own, "mine.txt"]) writeFileSync(join(dir, name), "x");
    removeTray(dir);
    assert.deepEqual(readdirSync(dir), ["mine.txt"]);
    rmSync(join(dir, "mine.txt"));
    for (const name of own) writeFileSync(join(dir, name), "x");
    removeTray(dir);
    assert.equal(existsSync(dir), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a tray that failed to start is not tried again until it is turned off and on, or its source changes", async () => {
  const { state, keeping } = keeper(true);
  for (let i = 0; i < 5; i++) await keeping.apply();
  assert.equal(state.starts, 1, "csc.exe is not run every few seconds");
  assert.equal(state.logs.length, 1, "said once");
  state.key = "b";
  await keeping.apply();
  assert.equal(state.starts, 2, "a new source is tried");
  state.wanted = false;
  await keeping.apply();
  assert.equal(state.removed, 1, "off: deleted");
  state.wanted = true;
  await keeping.apply();
  assert.equal(state.starts, 3, "off and on again: tried again");
});

test("a tray that ends on its own is started again a bounded number of times", async () => {
  const { state, keeping } = keeper(false);
  await keeping.apply();
  assert.ok(keeping.running());
  for (let i = 0; i < TRAY_RESTARTS + 2; i++) {
    state.ends.at(-1)!();
    await new Promise((done) => setImmediate(done));
    assert.equal(keeping.running(), false, "the menu does not say on with no tray");
    await keeping.apply();
  }
  assert.equal(state.starts, TRAY_RESTARTS, "then it waits for the setting or the source to change");
  await keeping.stop();
});
