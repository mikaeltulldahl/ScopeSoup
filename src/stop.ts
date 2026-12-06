// `scopesoup stop`: quits Scope Soup's app and every project it runs, as the app's "Quit Scope Soup" does (decision 174). Each
// project stops as Ctrl-C stops it: running sessions are ended as Stop ends them. Waits until the app no longer answers.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appUrl, askApp, quitApp } from "./open.ts";

export async function stopApp(env: Record<string, string | undefined>, timeoutMs = 90_000): Promise<{ ok: boolean; message: string }> {
  const url = appUrl(env);
  const answer = await askApp(url);
  if (answer === "none") return { ok: true, message: "Scope Soup is not running." };
  if (answer === "other") return { ok: false, message: `Something other than Scope Soup's app answers on ${url}; nothing was stopped.` };
  if (!(await quitApp(url))) return { ok: false, message: `Scope Soup's app on ${url} did not take the quit.` };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await askApp(url)) === "none") return { ok: true, message: "Scope Soup stopped: every project and the app." };
    await new Promise((done) => setTimeout(done, 300));
  }
  return { ok: false, message: `Scope Soup's app still answers on ${url} after ${Math.round(timeoutMs / 1000)} seconds.` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 2) {
    console.error("Usage: scopesoup stop");
    process.exitCode = 2;
  } else {
    const result = await stopApp(process.env);
    (result.ok ? console.log : console.error)(result.message);
    if (!result.ok) process.exitCode = 1;
  }
}
