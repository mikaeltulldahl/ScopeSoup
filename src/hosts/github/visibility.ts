// Whether a GitHub repository is public, for the warning about a private tracker beside a public code repository (decision 178).
// One `GET /repos/{owner}/{name}`, which says `private`. With the token from the environment when there is one (it also sees private
// repositories), else as anyone. Anything but a plain answer (404, 403, a rate limit, offline) is "unknown": a guess is never made.
// Each repository keeps its own client, so a repeated read is a conditional request that GitHub answers 304 without using the budget.

import type { Visibility } from "../../core/publicCode.ts";
import { createClient, type Client, type FetchLike } from "./client.ts";

export interface VisibilityReaderConfig {
  /** `SCOPESOUP_GITHUB_TOKEN` from the environment; empty or absent: the repository is read as anyone may. */
  token?: string | undefined;
  fetchImpl?: FetchLike;
  apiUrl?: string;
  /** Milliseconds since the epoch. */
  now?: () => number;
}

export type VisibilityReader = (repo: string) => Promise<Visibility>;

export function createVisibilityReader(config: VisibilityReaderConfig): VisibilityReader {
  const clients = new Map<string, Client>();
  return async (repo) => {
    let client = clients.get(repo);
    if (!client) {
      client = createClient({ token: config.token ?? "", repo, ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}), ...(config.apiUrl ? { apiUrl: config.apiUrl } : {}), ...(config.now ? { now: config.now } : {}) });
      clients.set(repo, client);
    }
    try {
      const found = (await client.get<{ private?: unknown }>(client.repoPath(""))).data;
      return typeof found.private === "boolean" ? (found.private ? "private" : "public") : "unknown";
    } catch {
      return "unknown";
    }
  };
}
