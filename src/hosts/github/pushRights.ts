// Who may answer on GitHub: a person with push rights to the repository (write or admin, as GitHub's collaborator permission says; a
// maintainer's and a custom role's is said as its base, write), decision 221. Asked once per login and kept for a while. A login whose
// rights cannot be read now keeps what was last read of it (for a few whiles at most), and counts for nothing if nothing was. A failed
// read is not tried again for a while (a minute; a refusal, the whole while), and the caller hears when it may be. An app's or bot's
// account never counts (only the token's own login, which `trusted` takes first).

import type { Client } from "./client.ts";
import { GitHubError, transient } from "./client.ts";
import type { MayAnswer } from "./conventions.ts";
import { mayMatter } from "./conventions.ts";
import type { RestComment } from "./rest.ts";

/** How long a login's rights are kept before they are asked again. */
export const PUSH_RIGHTS_TTL_MS = 10 * 60_000;
/** How long a read that failed by itself (a 5xx, a dropped connection) waits before it is tried again; never longer than the while. */
export const FAILED_READ_MS = 60_000;
/** How many whiles a login's rights read last are still taken while reads of them fail. */
const KEPT_WHILES = 3;

/** `permission` as GitHub gives it: `admin`, `write` (also a maintainer's, and a custom role's on write), `read` (also triage), `none`. */
const PUSHES = new Set(["admin", "write"]);

/**
 * A read of someone's rights that failed: when it may be tried again, and whether the failure may pass by itself (`passing`; a refusal,
 * a 403 say, does not).
 */
export interface FailedRead {
  again: number;
  passing: boolean;
}

/** Whom of some comments' authors may answer, and the failed reads among theirs (null: none failed). */
export interface AnswerRule {
  may: MayAnswer;
  failed: FailedRead | null;
}

export interface PushRights {
  /** Whom of these comments' authors may answer: their rights read (or kept) first. `self` is the token's login, lower case. */
  mayAnswer(comments: readonly RestComment[], self: string | null): Promise<AnswerRule>;
}

interface PermissionAnswer {
  permission?: string;
}

/** `warn` is told once when people's rights cannot be read for a reason that does not pass by itself (a 403, a 401), and again after a read went through. */
export function pushRights(client: Client, now: () => number, warn: (line: string) => void, ttl = PUSH_RIGHTS_TTL_MS): PushRights {
  const kept = new Map<string, { pushes: boolean; until: number }>();
  const failing = new Map<string, FailedRead>();
  let warned = false;

  /** What is kept of a login while its reads fail: nothing once it is a few whiles old. */
  function keptOf(login: string): boolean {
    const known = kept.get(login);
    if (known && now() < known.until + (KEPT_WHILES - 1) * ttl) return known.pushes;
    kept.delete(login);
    return false;
  }

  async function pushes(login: string): Promise<{ pushes: boolean; failed: FailedRead | null }> {
    const known = kept.get(login);
    if (known && known.until > now()) return { pushes: known.pushes, failed: null };
    const failed = failing.get(login);
    if (failed && failed.again > now()) return { pushes: keptOf(login), failed };
    try {
      const { data } = await client.get<PermissionAnswer>(client.repoPath(`/collaborators/${encodeURIComponent(login)}/permission`));
      const result = PUSHES.has(data?.permission ?? "none");
      kept.set(login, { pushes: result, until: now() + ttl });
      failing.delete(login);
      warned = false;
      return { pushes: result, failed: null };
    } catch (error) {
      // No such user (or no longer one): no rights, kept as any answer is.
      if (error instanceof GitHubError && error.status === 404) {
        kept.set(login, { pushes: false, until: now() + ttl });
        failing.delete(login);
        warned = false;
        return { pushes: false, failed: null };
      }
      const passing = transient(error);
      const read: FailedRead = { again: now() + (passing ? Math.min(FAILED_READ_MS, ttl) : ttl), passing };
      failing.set(login, read);
      if (!passing && !warned) {
        warned = true;
        const said = error instanceof GitHubError && error.status === 403 ? "GitHub refused to say who has push rights" : "Who has push rights on GitHub could not be read";
        warn(`${said} (${error instanceof Error ? error.message : String(error)}). A reply on GitHub counts only from someone with push rights: until the token may read the repository's collaborators' permissions, only people whose rights were read before count, for up to ${(KEPT_WHILES * ttl) / 60_000} minutes, and nobody else does.`);
      }
      return { pushes: keptOf(login), failed: read };
    }
  }

  return {
    async mayAnswer(comments, self) {
      const logins = new Set<string>();
      for (const comment of comments) {
        const login = comment.user?.login?.toLowerCase();
        if (!login || login === self || comment.user?.type === "Bot" || !mayMatter(comment.body)) continue;
        logins.add(login);
      }
      const allowed = new Set<string>();
      let failed: FailedRead | null = null;
      for (const login of logins) {
        const read = await pushes(login);
        if (read.pushes) allowed.add(login);
        // The soonest a failed read may be tried again; passing if any of them may pass by itself.
        if (read.failed) failed = failed ? { again: Math.min(failed.again, read.failed.again), passing: failed.passing || read.failed.passing } : read.failed;
      }
      return { may: (comment) => comment.user?.type !== "Bot" && allowed.has(comment.user?.login?.toLowerCase() ?? ""), failed };
    },
  };
}
