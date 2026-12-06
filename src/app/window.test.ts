// Opening the installed app's window: its shortcut is found in a made-up Start menu folder, and only a browser's app shortcut counts.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installedAppShortcut, isInstalledAppLink, openWindow } from "./window.ts";

/** The bytes of a browser's app shortcut, as far as the lookup reads them: its arguments in UTF-16, at an odd offset. */
const appLink = (): Buffer => Buffer.concat([Buffer.from("L\0\0"), Buffer.from('--profile-directory="Default" --app-id=abcdefghijklmnopabcdefghijklmnop', "utf16le")]);

test("the installed app's shortcut is found in the Start menu, Chrome's first, and only when it starts a browser's app", () => {
  const appData = mkdtempSync(join(tmpdir(), "scopesoup-window-"));
  const programs = join(appData, "Microsoft", "Windows", "Start Menu", "Programs");
  try {
    const env = { APPDATA: appData };
    mkdirSync(join(programs, "Chrome Apps"), { recursive: true });
    assert.equal(installedAppShortcut(env, "win32"), null, "not installed");
    // A shortcut of that name that is not a browser's app (made by hand) is not taken.
    writeFileSync(join(programs, "Scope Soup.lnk"), Buffer.from("L\0\0C:\\somewhere\\program.exe", "latin1"));
    assert.equal(installedAppShortcut(env, "win32"), null);
    // Edge puts it in Programs itself.
    writeFileSync(join(programs, "Scope Soup.lnk"), appLink());
    assert.equal(installedAppShortcut(env, "win32"), join(programs, "Scope Soup.lnk"));
    writeFileSync(join(programs, "Chrome Apps", "Scope Soup.lnk"), appLink());
    assert.equal(installedAppShortcut(env, "win32"), join(programs, "Chrome Apps", "Scope Soup.lnk"));
    assert.equal(installedAppShortcut(env, "linux"), null);

    const runs: string[][] = [];
    assert.equal(openWindow("http://127.0.0.1:4310/", env, "win32", (command, args) => void runs.push([command, ...args])), "app");
    assert.deepEqual(runs.pop(), ["cmd.exe", "/d", "/c", "start", "", join(programs, "Chrome Apps", "Scope Soup.lnk")]);
    assert.equal(openWindow("http://127.0.0.1:4310/", {}, "win32", (command, args) => void runs.push([command, ...args])), "browser");
    assert.deepEqual(runs.pop(), ["cmd.exe", "/d", "/c", "start", "", "http://127.0.0.1:4310/"]);
  } finally {
    rmSync(appData, { recursive: true, force: true });
  }
});

test("an app shortcut is told by --app-id= in its arguments, in UTF-16 or plain bytes", () => {
  assert.ok(isInstalledAppLink(appLink()));
  assert.ok(isInstalledAppLink(Buffer.from("x --app-id=abc", "latin1")));
  assert.ok(!isInstalledAppLink(Buffer.from("chrome.exe --profile-directory=Default", "utf16le")));
});
