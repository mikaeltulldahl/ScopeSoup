// Who may answer on GitHub: a person with push rights to the repository (write, maintain or admin), as GitHub's collaborator
// permission says (decision 221). Asked once per login and kept for a while; a login whose rights cannot be read does not count, and is
// asked again at the next read. An app's or bot's account never counts (only the token's own login, which `trusted` takes first).

import type { Client } from "./client.ts";
import { GitHubError } from "./client.ts";
import type { MayAnswer } from "./conventions.ts";
import { mayMatter } from "./conventions.ts";
import type { RestComment } from "./rest.ts";

/** How long a login's rights are kept before they are asked again. */
export const PUSH_RIGHTS_TTL_MS = 10 * 60_000;

/** The roles that push: `role_name` as GitHub gives it (`permission` says `write` for maintain, `read` for triage). */
const PUSHES = new Set(["admin", "maintain", "write"]);

export interface PushRights {
  /** Whom of these comments' authors may answer: their rights read (or kept) first. `self` is the token's login, lower case. */
  mayAnswer(comments: readonly RestComment[], self: string | null): Promise<MayAnswer>;
}

interface PermissionAnswer {
  permission?: string;
  role_name?: string;
}

export function pushRights(client: Client, now: () => number, ttl = PUSH_RIGHTS_TTL_MS): PushRights {
  const kept = new Map<string, { pushes: boolean; until: number }>();

  async function pushes(login: string): Promise<boolean> {
    const known = kept.get(login);
    if (known && known.until > now()) return known.pushes;
    try {
      const { data } = await client.get<PermissionAnswer>(client.repoPath(`/collaborators/${encodeURIComponent(login)}/permission`));
      const role = data?.role_name ?? data?.permission ?? "none";
      const result = PUSHES.has(role);
      kept.set(login, { pushes: result, until: now() + ttl });
      return result;
    } catch (error) {
      // No such user (or no longer one): no rights, kept as any answer is. Anything else (the token may not read it, GitHub is down):
      // not this time, and asked again next time.
      if (error instanceof GitHubError && error.status === 404) kept.set(login, { pushes: false, until: now() + ttl });
      return false;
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
      for (const login of logins) if (await pushes(login)) allowed.add(login);
      return (comment) => comment.user?.type !== "Bot" && allowed.has(comment.user?.login?.toLowerCase() ?? "");
    },
  };
}
