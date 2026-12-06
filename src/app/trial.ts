// A trial of the app (decision 174) on synthetic projects: two stand-ins (src/standin.ts) at level 0 (nothing runs, no agent
// starts), on a list of their own in a Scope Soup home of their own, then the app on them in this terminal. Ctrl-C (or the
// app's Quit) quits both projects and the app. Nothing outside the folder is written.
//
//   pnpm app:trial [<folder>]     the folder must not exist or be empty; default: a new one in the temporary folder
//
// The app listens on http://127.0.0.1:4340 here (SCOPESOUP_APP_PORT sets another), not on 4310, so it runs beside a real one.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TRIAL_PEOPLE, trialProjects } from "./trialProjects.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const given = process.argv[2];
const folder = given ? resolve(process.env.INIT_CWD ?? process.cwd(), given) : mkdtempSync(join(tmpdir(), "scopesoup-app-trial-"));
const home = join(folder, "home");
mkdirSync(home, { recursive: true });

const configs = await trialProjects(folder, ["tidepool", "harbour"], TRIAL_PEOPLE);
writeFileSync(join(home, "configs.json"), JSON.stringify({ configs }, null, 2) + "\n");

const port = process.env.SCOPESOUP_APP_PORT || "4340";
console.log(`Two synthetic projects in ${folder}; the app on http://127.0.0.1:${port}. Ctrl-C quits both and the app.`);
const env: Record<string, string | undefined> = {};
for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("SCOPESOUP_")) env[key] = value;
Object.assign(env, { SCOPESOUP_HOME: home, SCOPESOUP_APP_PORT: port, SCOPESOUP_UPDATE_CHECK: "off" });
const app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(root, "src", "app", "main.ts")], { env: env as NodeJS.ProcessEnv, stdio: "inherit" });
// Ctrl-C reaches the app too, which quits; this waits for it.
process.on("SIGINT", () => undefined);
app.on("exit", (code) => process.exit(code ?? 0));
