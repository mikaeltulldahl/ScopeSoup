// The tray icon's parts that run without showing it: finding csc.exe, the .ico, and compiling the tray once per source.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cscPath, icoOf, prepareTray, startTray } from "./tray.ts";

test("csc.exe is looked for in .NET Framework 4 on Windows only, 64-bit first", () => {
  const seen: string[] = [];
  const found = cscPath({ WINDIR: "C:\\Win" }, "win32", (path) => {
    seen.push(path);
    return path.includes("Framework\\");
  });
  assert.equal(found, join("C:\\Win", "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"));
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

