// Is the git remote the repository Scope Soup is meant to write to? A remote that is a fork or a
// mirror would take a push that was meant for another repository.

import type { Host } from "../ports/host.ts";
import type { Git } from "./process.ts";

/**
 * A repository address reduced to `host/path`: lower case, no user, no port, no trailing `.git`
 * or `/`. `https://`, `ssh://` and `git@host:path` forms of one repository give the same text. A
 * local path is kept as a path, with `/` between folders.
 */
export function repositoryKey(address: string): string {
  let text = address.trim();
  const scp = /^[^/@:\s]+@([^/:\s]+):(?!\/\/)(.+)$/.exec(text);
  if (scp) text = `${scp[1]}/${scp[2]}`;
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      text = `${url.hostname}/${decodeURIComponent(url.pathname)}`;
    } catch {
      // Not a URL after all: compared as written.
    }
  } else text = text.replace(/\\/g, "/");
  return text.toLowerCase().replace(/\/+/g, "/").replace(/\/$/, "").replace(/\.git$/, "").replace(/\/$/, "");
}

/** True when the two addresses name the same repository (see `repositoryKey`). */
export function sameRepository(a: string, b: string): boolean {
  return repositoryKey(a) === repositoryKey(b);
}

/**
 * Null when `remote` in `repo` fetches from and pushes to `expected` only, else why not, naming
 * both. A push goes to `pushurl` (or a `pushInsteadOf` rewrite) when one is set, so every push URL
 * is checked as well as the fetch URL.
 */
export async function remoteMismatch(git: Git, repo: string, remote: string, expected: string): Promise<string | null> {
  for (const args of [["remote", "get-url", remote], ["remote", "get-url", "--push", "--all", remote]]) {
    const got = await git(args, repo);
    if (got.code !== 0) return `git ${args.join(" ")} failed in ${repo}: ${got.stderr.trim() || `code ${got.code}`}`;
    const urls = got.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
    if (urls.length === 0) return `git ${args.join(" ")} gave no address in ${repo}`;
    const other = urls.find((url) => !sameRepository(url, expected));
    if (other !== undefined) {
      const what = args.includes("--push") ? "pushes to" : "is";
      return `the remote ${remote} in ${repo} ${what} ${other}, but the configured repository is ${expected}; they are not the same repository`;
    }
  }
  return null;
}

/** Where the orchestrator's writes go, decided once at start: a host, or why nothing is written, in words for the board. */
export type HostWrites = { host: Host } | { off: string };

/**
 * The host the orchestrator writes to: one that can open changes or comment, else one that keeps items' logs (meta
 * branch). The branches are pushed to the clone's remote and the pull request opened on `github`, so when the host opens
 * changes and `github` is set, the remote must be that repository or writes stay off.
 */
export async function hostWrites(hosts: readonly Host[], github: string | undefined, git: Git, repo: string, remote: string): Promise<HostWrites> {
  const host = hosts.find((each) => each.write?.openChange || each.write?.comment) ?? hosts.find((each) => each.write?.appendLog);
  const why = host?.write?.openChange && github ? await remoteMismatch(git, repo, remote, `https://github.com/${github}`) : null;
  if (host && !why) return { host };
  return { off: `Read-only host: nothing is written to it${why ? ` (${why})` : ""}, and finished work stays on its local branch.` };
}
