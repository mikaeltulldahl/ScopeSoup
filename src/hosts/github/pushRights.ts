// Who may answer on GitHub: a person with push rights to the repository (write or admin, as GitHub's collaborator permission says; a
// maintainer's and a custom role's is said as its base, write), decision 221. Asked once per login and kept for a while. A login whose
// rights cannot be read now keeps what was last read of it, and counts for nothing if nothing was: the read is reported failed, so the
// caller reads its issue again at the next poll. An app's or bot's account never counts (only the token's own login, which `trusted`
// takes first).

import type { Client } from "./client.ts";
import { GitHubError, transient } from "./client.ts";
import type { MayAnswer } from "./conventions.ts";
import { mayMatter } from "./conventions.ts";
import type { RestComment } from "./rest.ts";

/** How long a login's rights are kept before they are asked again. */
export const PUSH_RIGHTS_TTL_MS = 10 * 60_000;

/** `permission` as GitHub gives it: `admin`, `write` (also a maintainer's, and a custom role's on write), `read` (also triage), `none`. */
const PUSHES = new Set(["admin", "write"]);

/** Whom of some comments' authors may answer, and whether a read of someone's rights failed (read again later). */
export interface AnswerRule {
  may: MayAnswer;
  failed: boolean;
}

export interface PushRights {
  /** Whom of these comments' authors may answer: their rights read (or kept) first. `self` is the token's login, lower case. */
  mayAnswer(comments: readonly RestComment[], self: string | null): Promise<AnswerRule>;
}

interface PermissionAnswer {
  permission?: string;
}

/** `warn` is told once when the token may not read people's rights at all (a 403): then nobody's reply answers. */
export function pushRights(client: Client, now: () => number, warn: (line: string) => void, ttl = PUSH_RIGHTS_TTL_MS): PushRights {
  const kept = new Map<string, { pushes: boolean; until: number }>();
  let warned = false;

  async function pushes(login: string): Promise<{ pushes: boolean; failed: boolean }> {
    const known = kept.get(login);
    if (known && known.until > now()) return { pushes: known.pushes, failed: false };
    try {
      const { data } = await client.get<PermissionAnswer>(client.repoPath(`/collaborators/${encodeURIComponent(login)}/permission`));
      const result = PUSHES.has(data?.permission ?? "none");
      kept.set(login, { pushes: result, until: now() + ttl });
      return { pushes: result, failed: false };
    } catch (error) {
      // No such user (or no longer one): no rights, kept as any answer is.
      if (error instanceof GitHubError && error.status === 404) {
        kept.set(login, { pushes: false, until: now() + ttl });
        return { pushes: false, failed: false };
      }
      if (!transient(error) && !warned) {
        warned = true;
        warn(`GitHub refused to say who has push rights (${error instanceof Error ? error.message : String(error)}): replies on GitHub count only from people with push rights, so none counts until the token may read the repository's collaborators' permissions.`);
      }
      return { pushes: known?.pushes ?? false, failed: true };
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
      let failed = false;
      for (const login of logins) {
        const read = await pushes(login);
        if (read.pushes) allowed.add(login);
        failed ||= read.failed;
      }
      return { may: (comment) => comment.user?.type !== "Bot" && allowed.has(comment.user?.login?.toLowerCase() ?? ""), failed };
    },
  };
}
