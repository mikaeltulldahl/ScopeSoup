// The app's shortcuts: with a fake PowerShell, and on Windows once for real, in a temporary folder only.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { manifestPath, parseManifest } from "./config/manifest.ts";
import { appShortcutsIn, makeShortcuts, manifestConfigs, parseArgs, removeStartup, shortcutFolders, startupFile } from "./shortcut.ts";

function fixture(run: (folder: string, home: string, configs: string[]) => void): void {
  const folder = mkdtempSync(join(tmpdir(), "scopesoup-shortcut-"));
  try {
    const home = join(folder, "home");
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "bin", "scopesoup.cmd"), "@echo off");
    const configs = ["one", "two"].map((name) => {
      mkdirSync(join(folder, name));
      return join(folder, name, "scopesoup.config.json");
    });
    writeFileSync(join(home, "configs.json"), JSON.stringify({ configs }));
    run(folder, home, configs);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("each shortcut runs the launcher's `open` (at login: `open --background`) and goes on every listed project's manifest", () => fixture((folder, home, configs) => {
  const seen: Record<string, string>[] = [];
  const result = makeShortcuts({ places: ["Programs", "Startup"], home, platform: "win32", folders: { Startup: join(folder, "startup") }, configFiles: manifestConfigs(home, null) }, (_script, env) => {
    seen.push(env);
    return `C:/x/${env.SS_NAME}.lnk\r\n`;
  });
  assert.ok(result.ok);
  assert.deepEqual(seen.map((env) => [env.SS_PLACE, env.SS_NAME, env.SS_ARGS, env.SS_FOLDER]), [
    ["Programs", "Start Scope Soup", "open", ""],
    ["Startup", "Scope Soup at login", "open --background", join(folder, "startup")],
  ]);
  assert.equal(seen[0]!.SS_TARGET, join(home, "bin", "scopesoup.cmd"));
  assert.equal(seen[0]!.SS_WORKDIR, home);
  for (const config of configs) {
    const manifest = parseManifest(readFileSync(manifestPath(config), "utf8"));
    assert.deepEqual(manifest.map((entry) => entry.kind === "folder" && entry.path), ["C:/x/Start Scope Soup.lnk", "C:/x/Scope Soup at login.lnk"]);
  }
}));

test("on another system it says so, and without a launcher it asks for setup-home", () => fixture((_folder, home) => {
  const linux = makeShortcuts({ places: ["Programs"], home, platform: "linux", configFiles: [] }, () => assert.fail("must not run"));
  assert.match(linux.ok ? "" : linux.error, /not supported on this system yet/);
  const none = makeShortcuts({ places: ["Programs"], home: null, platform: "win32", configFiles: [] }, () => assert.fail("must not run"));
  assert.match(none.ok ? "" : none.error, /setup-home/);
}));

test("options", () => {
  assert.deepEqual(parseArgs(["--desktop", "--startup"]), { desktop: true, startup: true, tray: null });
  assert.deepEqual(parseArgs(["--no-startup"]), { desktop: false, startup: false, tray: null });
  assert.deepEqual(parseArgs(["--tray"]), { desktop: false, startup: null, tray: true });
  assert.equal(parseArgs(["--tray", "--no-tray"]), null);
  assert.equal(parseArgs(["--startup", "--no-startup"]), null);
  assert.equal(parseArgs(["--bogus"]), null);
});

test("on Windows, starting at login on writes the shortcut in the folder given, and off removes it", { skip: process.platform !== "win32" }, () => fixture((folder, home, configs) => {
  const startup = join(folder, "startup");
  mkdirSync(startup);
  const made = makeShortcuts({ places: ["Startup"], home, platform: "win32", folders: { Startup: startup }, configFiles: configs });
  assert.ok(made.ok, made.ok ? "" : made.error);
  assert.ok(existsSync(startupFile(startup)));
  assert.match(readFileSync(manifestPath(configs[0]!), "utf8"), /Scope Soup at login\.lnk/);
  assert.deepEqual(appShortcutsIn([startup]).map((each) => each.path), [startupFile(startup)], "a real shortcut is told by the launcher it runs");
  assert.equal(removeStartup(startup), true);
  assert.equal(existsSync(startupFile(startup)), false);
  assert.equal(removeStartup(startup), false);
}));

test("the last offboarding finds the app's shortcuts by name in the person's own folders", () => {
  const folders = shortcutFolders({ APPDATA: "C:\A", USERPROFILE: "C:\U" }, "win32");
  assert.deepEqual(folders, [join("C:\A", "Microsoft", "Windows", "Start Menu", "Programs"), join("C:\A", "Microsoft", "Windows", "Start Menu", "Programs", "Startup"), join("C:\U", "Desktop")]);
  assert.deepEqual(shortcutFolders({ APPDATA: "/a" }, "linux"), []);
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-shortcut-find-"));
  try {
    const ours = Buffer.from("L\0\0C:\\Users\\someone\\ScopeSoup\\bin\\scopesoup.cmd", "utf16le");
    writeFileSync(join(dir, "Start Scope Soup.lnk"), ours);
    writeFileSync(join(dir, "Scope Soup at login.lnk"), Buffer.from("L C:\\Users\\someone\\ScopeSoup\\BIN\\SCOPESOUP.CMD", "latin1"));
    writeFileSync(join(dir, "Scope Soup.lnk"), ours); // the installed app's own name: not one of ours
    mkdirSync(join(dir, "other"));
    writeFileSync(join(dir, "other", "Start Scope Soup.lnk"), Buffer.from("L C:\\Tools\\something-else.exe", "latin1")); // same name, another program
    assert.deepEqual(appShortcutsIn([dir, join(dir, "other")]).map((each) => each.path).sort(), [join(dir, "Scope Soup at login.lnk"), join(dir, "Start Scope Soup.lnk")]);
    assert.ok(appShortcutsIn([dir]).every((each) => each.what.startsWith("Scope Soup's shortcut")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
