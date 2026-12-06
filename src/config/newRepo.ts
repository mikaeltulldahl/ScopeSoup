// `pnpm repo:new <folder> [--remote <github url>]`: the "New repository" choice of onboarding (#383). It makes a git repository in a folder that is empty
// or does not exist yet: `git init` on `main`, one commit holding a short README.md titled with the folder's name. Without --remote
// it has no remote and stays local. With --remote the person has made an EMPTY repository on github.com themselves (this never
// creates one) and pastes its URL: it becomes `origin` and `main` is pushed with its upstream. If the push fails, the local
// repository is kept as it is, with the remote set only when the push worked. The onboarding skill then onboards it as any
// existing repository. The commit is the person's own (their git `user.name` and `user.email`); none is invented.

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSyncRetrying } from "../hosts/spawnRetry.ts";

export const FIRST_BRANCH = "main";
export const FIRST_COMMIT_MESSAGE = "First commit";

const git = (cwd: string, ...args: string[]): string => String(execFileSyncRetrying("git", args, { cwd, stdio: "pipe", encoding: "utf8" })).trim();

/** Why `folder` cannot become a new repository, or null: it must be empty or not exist, and not lie inside a git repository. */
export function newRepoProblem(folder: string): string | null {
  const full = resolve(folder);
  let nearest = full;
  while (!existsSync(nearest)) {
    const parent = resolve(nearest, "..");
    if (parent === nearest) break;
    nearest = parent;
  }
  if (existsSync(full)) {
    if (!statSync(full).isDirectory()) return `${full} is a file, not a folder.`;
    const names = readdirSync(full);
    if (names.length > 0) return `${full} is not empty (it holds ${names.length} ${names.length === 1 ? "entry" : "entries"}): pick an empty folder, or one that does not exist yet, or choose "Existing repository".`;
  }
  try {
    const inside = git(nearest, "rev-parse", "--show-toplevel");
    return `${full} lies inside the git repository ${inside}: a new repository must not sit inside another.`;
  } catch {
    return null;
  }
}

/** The README the first commit holds: the folder's name as its title. */
export function firstReadme(name: string): string {
  return `# ${name.replace(/[\r\n]+/g, " ").trim()}\n`;
}

/** Makes the repository and returns its folder. Throws with a plain message when the folder is not suitable or git has no identity. */
export function createRepository(folder: string): string {
  const full = resolve(folder);
  const problem = newRepoProblem(full);
  if (problem) throw new Error(problem);
  mkdirSync(full, { recursive: true });
  git(full, "init", "-q", "-b", FIRST_BRANCH);
  writeFileSync(resolve(full, "README.md"), firstReadme(basename(full)));
  git(full, "add", "README.md");
  try {
    git(full, "commit", "-q", "-m", FIRST_COMMIT_MESSAGE);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`The first commit failed (is git's "user.name" and "user.email" set?): ${detail}`);
  }
  return full;
}

/** Why `url` is not a GitHub repository URL (https `https://github.com/<account>/<repo>[.git]`, or SSH `git@github.com:<account>/<repo>[.git]` / `ssh://git@github.com/<account>/<repo>[.git]`), or null. */
export function githubUrlProblem(url: string): string | null {
  const part = "[A-Za-z0-9_.-]+";
  const ok = new RegExp(`^(https://github\\.com/${part}/${part}|git@github\\.com:${part}/${part}|ssh://git@github\\.com/${part}/${part})/?$`).test(url.trim());
  return ok ? null : `${url} does not look like a GitHub repository URL (https://github.com/<account>/<repo> or git@github.com:<account>/<repo>).`;
}

/** Adds `url` as `origin` and pushes `main` with its upstream. On a failure the remote is taken off again, the local repository is kept, and the error carries git's own words. */
export function pushToRemote(folder: string, url: string): void {
  const full = resolve(folder);
  git(full, "remote", "add", "origin", url);
  try {
    git(full, "push", "-u", "origin", FIRST_BRANCH);
  } catch (error) {
    git(full, "remote", "remove", "origin");
    const text = error as { stderr?: unknown; message?: string };
    const detail = String(text.stderr ?? "").trim() || (text.message ?? String(error));
    throw new Error(`Pushing ${FIRST_BRANCH} to ${url} failed, so the repository stays local only (nothing was deleted). git said:\n${detail}`);
  }
}

/** The optional step: the URL must look like a GitHub repository's, and the repository must have no remote yet. */
export function addGithubRemote(folder: string, url: string): void {
  const problem = githubUrlProblem(url);
  if (problem) throw new Error(problem);
  pushToRemote(folder, url.trim());
}

/** `pnpm repo:new <folder> [--remote <github url>]`. */
export function main(argv: string[]): number {
  const at = argv.indexOf("--remote");
  const url = at < 0 ? null : (argv[at + 1] ?? "");
  const rest = at < 0 ? argv : [...argv.slice(0, at), ...argv.slice(at + 2)];
  const [folder] = rest;
  if (!folder || rest.length !== 1 || url === "") {
    console.error("usage: pnpm repo:new <folder> [--remote <url of an empty GitHub repository you made>]");
    return 2;
  }
  const urlProblem = url === null ? null : githubUrlProblem(url);
  if (urlProblem) {
    console.error(urlProblem);
    return 1;
  }
  try {
    const made = createRepository(folder);
    console.log(`Made a git repository in ${made} on ${FIRST_BRANCH} with one commit (README.md).`);
    if (url === null) console.log("It has no remote: nothing was published.");
    else {
      try {
        addGithubRemote(made, url);
        console.log(`Pushed ${FIRST_BRANCH} to ${url.trim()} as origin.`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        console.log("The local repository is kept, with no remote.");
        return 1;
      }
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
