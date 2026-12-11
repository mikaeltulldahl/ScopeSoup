import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultHome, endGroup, fileManager, isMain, launcherName, onPath, pathKey, posixKeepAwake, scriptCommand, shellCommand, urlOpener } from "./platform.ts";

test("the default home: %LOCALAPPDATA% on Windows, Application Support on macOS, XDG on Linux", () => {
  const windows = { LOCALAPPDATA: "C:\\Users\\sam\\AppData\\Local" };
  assert.equal(defaultHome(windows, "win32"), "C:\\Users\\sam\\AppData\\Local\\ScopeSoup");
  assert.equal(defaultHome({ USERPROFILE: "C:\\Users\\sam" }, "win32"), "C:\\Users\\sam\\AppData\\Local\\ScopeSoup");
  assert.equal(defaultHome({}, "win32"), null);
  assert.equal(defaultHome({ HOME: "/Users/sam" }, "darwin"), "/Users/sam/Library/Application Support/ScopeSoup");
  assert.equal(defaultHome({ HOME: "/home/sam" }, "linux"), "/home/sam/.local/share/scopesoup");
  assert.equal(defaultHome({ HOME: "/home/sam", XDG_DATA_HOME: "/data/sam" }, "linux"), "/data/sam/scopesoup");
  // A relative XDG_DATA_HOME is ignored, as the XDG specification says.
  assert.equal(defaultHome({ HOME: "/home/sam", XDG_DATA_HOME: "data" }, "freebsd"), "/home/sam/.local/share/scopesoup");
});

test("paths compare without case on Windows only", () => {
  assert.equal(pathKey("C:/Work/Shop", "win32"), pathKey("c:\\work\\shop", "win32"));
  assert.notEqual(pathKey("/srv/Shop", "linux"), pathKey("/srv/shop", "linux"));
});

test("the launcher, a script and a shell line are run the platform's way", () => {
  assert.equal(launcherName("win32"), "scopesoup.cmd");
  assert.equal(launcherName("darwin"), "scopesoup");
  assert.deepEqual(scriptCommand("L", ["open"], "win32"), { command: "cmd.exe", args: ["/d", "/c", "L", "open"] });
  assert.deepEqual(scriptCommand("L", ["open"], "linux"), { command: "/bin/sh", args: ["L", "open"] });
  assert.deepEqual(shellCommand("npm ci", {}, "win32"), { command: "cmd.exe", args: ["/d", "/s", "/c", '"npm ci"'], verbatim: true });
  assert.deepEqual(shellCommand("npm ci", {}, "linux"), { command: "/bin/sh", args: ["-c", "npm ci"] });
});

test("a URL and a folder open with the system's own program", () => {
  assert.deepEqual(urlOpener("http://127.0.0.1:4310/", "win32"), { command: "cmd.exe", args: ["/d", "/c", "start", "", "http://127.0.0.1:4310/"] });
  assert.deepEqual(urlOpener("http://x/", "darwin"), { command: "open", args: ["http://x/"] });
  assert.deepEqual(urlOpener("http://x/", "linux"), { command: "xdg-open", args: ["http://x/"] });
  assert.deepEqual([fileManager("win32"), fileManager("darwin"), fileManager("linux")], ["explorer.exe", "open", "xdg-open"]);
});

test("keep-awake: caffeinate on macOS, systemd-inhibit on Linux when there is one, else why not", () => {
  assert.deepEqual(posixKeepAwake(42, "darwin", () => true), { command: "caffeinate", args: ["-i", "-w", "42"], ready: "spawn" });
  const linux = posixKeepAwake(42, "linux", (name) => name === "systemd-inhibit");
  assert.ok("command" in linux && linux.command === "systemd-inhibit" && linux.ready === "held" && linux.args.includes("--mode=block"));
  const none = posixKeepAwake(42, "linux", () => false);
  assert.ok("unavailable" in none && /systemd-inhibit/.test(none.unavailable));
  assert.ok("unavailable" in posixKeepAwake(42, "win32", () => true));
});

test("a group is sent SIGTERM, then SIGKILL after the grace; one already gone is left alone", async () => {
  const sent: [number, string][] = [];
  const kill = ((pid: number, signal: string) => {
    sent.push([pid, signal]);
    return true;
  }) as typeof process.kill;
  endGroup(7, 20, kill);
  assert.deepEqual(sent, [[-7, "SIGTERM"]]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(sent, [[-7, "SIGTERM"], [-7, "SIGKILL"]]);
  const gone: [number, string][] = [];
  endGroup(8, 20, ((pid: number, signal: string) => {
    gone.push([pid, signal]);
    throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  }) as typeof process.kill);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(gone, [[-8, "SIGTERM"], [8, "SIGTERM"]]);
  const now: [number, string][] = [];
  endGroup(9, 0, ((pid: number, signal: string) => (now.push([pid, signal]), true)) as typeof process.kill);
  assert.deepEqual(now, [[-9, "SIGKILL"]]);
});

test("a program is found on PATH, with PATHEXT on Windows only", () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-platform-"));
  try {
    writeFileSync(join(dir, "tool"), "");
    writeFileSync(join(dir, "other.EXE"), "");
    assert.equal(onPath("tool", { PATH: dir }, process.platform), true);
    assert.equal(onPath("absent", { PATH: dir }, process.platform), false);
    if (process.platform === "win32") assert.equal(onPath("other", { PATH: dir, PATHEXT: ".EXE" }, "win32"), true);
    else assert.equal(onPath("other", { PATH: dir }, "linux"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a module is the program when the command line names it, through a link too", () => {
  const self = fileURLToPath(import.meta.url);
  assert.equal(isMain(import.meta.url, self), true);
  assert.equal(isMain(import.meta.url, join(self, "..", "platform.ts")), false);
  if (process.platform === "win32") return; // a symlink needs rights there
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-main-"));
  try {
    symlinkSync(join(self, ".."), join(dir, "linked"), "dir");
    assert.equal(isMain(import.meta.url, join(dir, "linked", "platform.test.ts")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
