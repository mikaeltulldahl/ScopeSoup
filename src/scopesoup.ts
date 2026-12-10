// The one command a person and a project's sessions call: `scopesoup <command> ...`, through the launcher in Scope Soup's
// home (src/upgrade/home.ts), which runs this file of the current version. Each command is one of the scripts a release
// has; this file only picks it, so `scopesoup item list` is `pnpm item list` without a path.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launcherName } from "./hosts/platform.ts";
import { setupHome } from "./upgrade/home.ts";
import { versionOf } from "./upgrade/version.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Each command and the file that runs it, relative to the version's folder. */
export const COMMANDS: Readonly<Record<string, string>> = {
  start: "src/main.ts",
  item: "src/item.ts",
  open: "src/open.ts",
  stop: "src/stop.ts",
  app: "src/app/main.ts",
  shortcut: "src/shortcut.ts",
  "config:check": "src/config/check.ts",
  "config:register": "src/config/register.ts",
  "config:setup": "src/config/setupScript.ts",
  "repo:new": "src/config/newRepo.ts",
  "settings:init": "src/config/settingsInit.ts",
  offboard: "src/offboard/cli.ts",
  "meta:accept": "src/hosts/metaBranch/accept.ts",
  demo: "src/server/demo.ts",
};

const USAGE = [
  "usage: scopesoup <command> [...]",
  "  open            open Scope Soup's app (a tab per project, http://127.0.0.1:4310), starting it in the background if it is not running; in a project's repository, on that project's tab",
  "  stop            quit Scope Soup's app and every project it runs",
  "  start           run one project's Scope Soup in this terminal (on a port the system picks, printed; SCOPESOUP_PORT sets one)",
  "  item ...        file, claim, hand back and list Items",
  "  shortcut        make the Start menu shortcut \"Start Scope Soup\" (--desktop too; --startup / --no-startup: Run on startup or not; --tray / --no-tray: the tray icon) (Windows)",
  "  config:check    check this machine's scopesoup.config.json",
  "  config:register put a project's scopesoup.config.json on this machine's list, so commands run in its repository find it",
  "  demo            the board over made-up data, on http://127.0.0.1:4320; touches no project",
  "  version         print the version that runs",
  "  setup-home      make this release Scope Soup's current version and write the launcher (once, after unpacking)",
  `  also: ${Object.keys(COMMANDS).filter((name) => !["start", "item", "open", "stop", "shortcut", "config:check", "config:register", "demo"].includes(name)).join(", ")}`,
].join("\n");

async function main(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  if (command === "version" || command === "--version") {
    console.log(versionOf(root));
    return;
  }
  if (command === "setup-home") {
    const setup = setupHome(root);
    console.log(`Scope Soup's home: ${setup.home}`);
    console.log(`Current version: ${setup.current}`);
    console.log(`Launcher: ${join(setup.bin, launcherName())}`);
    for (const line of setup.pathAdvice) console.log(line);
    return;
  }
  const file = command ? COMMANDS[command] : undefined;
  if (!file) {
    console.error(USAGE);
    process.exitCode = command ? 2 : 0;
    return;
  }
  // The script sees itself as the program that was started, as under `node <file>`.
  const path = join(root, file);
  process.argv = [process.argv[0]!, path, ...rest];
  await import(pathToFileURL(path).href);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
