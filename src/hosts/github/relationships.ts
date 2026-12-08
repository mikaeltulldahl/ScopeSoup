// The relationships of every open issue in one listing (decision 180). GitHub leaves `updated_at` as it was on both issues when a parent,
// sub-issue or blocker is added or removed, and on the issue that waits when the one it waits on is closed or reopened, so the issue
// listing with `since` shows none of it. REST would need a request for each blocked issue; GraphQL gives 100 issues in one.

import type { Ref } from "../../model/types.ts";
import type { Relationships } from "../../ports/host.ts";
import type { Client } from "./client.ts";
import { GitHubError } from "./client.ts";
import type { Scope } from "./map.ts";
import { issueRefFromUrl, workRef } from "./map.ts";

/** A page of 100 issues costs 2 of the 5,000 GraphQL points an hour, which are apart from the REST requests. */
export const RELATIONSHIPS_MS = 60_000;

// GitHub allows 50 blockers and 100 sub-issues on an issue.
export const RELATIONSHIPS_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 100, after: $after, states: OPEN, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        parent { url }
        blockedBy(first: 50) { nodes { url state } }
        subIssues(first: 100) { nodes { url state } }
      }
    }
  }
}`;

interface Linked {
  url: string;
  state: "OPEN" | "CLOSED";
}

export interface RelationshipsPage {
  repository: {
    issues: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      /** An issue the token may not read is null. */
      nodes: { number: number; parent: { url: string } | null; blockedBy: { nodes: (Linked | null)[] }; subIssues: { nodes: (Linked | null)[] } }[];
    };
  } | null;
}

/** Reads them at most once in `RELATIONSHIPS_MS`; null in between, and while the GraphQL points are used up (the next try is as late). */
export function relationshipsReader(client: Client, scope: Scope, now: () => number): () => Promise<Relationships[] | null> {
  let last = Number.NEGATIVE_INFINITY;
  const [owner, name] = scope.repo.split("/");
  const refs = (list: (Linked | null)[]): Ref[] => list.flatMap((each) => issueRefFromUrl(scope, each?.url) ?? []);
  const open = (list: (Linked | null)[]): (Linked | null)[] => list.filter((each) => each?.state === "OPEN");
  return async () => {
    if (now() - last < RELATIONSHIPS_MS) return null;
    last = now();
    const all: Relationships[] = [];
    try {
      for (let after: string | null = null; ; ) {
        const page: RelationshipsPage = await client.graphql<RelationshipsPage>(RELATIONSHIPS_QUERY, { owner, name, after });
        if (!page.repository) throw new Error(`GitHub shows no repository ${scope.repo} in GraphQL.`);
        const { nodes, pageInfo } = page.repository.issues;
        for (const { number, parent, blockedBy, subIssues } of nodes) {
          all.push({
            item: workRef(scope, number), parent: issueRefFromUrl(scope, parent?.url), blockedBy: refs(open(blockedBy.nodes)),
            children: refs(subIssues.nodes), openChildren: open(subIssues.nodes).length,
          });
        }
        if (!pageInfo.hasNextPage) return all;
        after = pageInfo.endCursor;
      }
    } catch (error) {
      if (error instanceof GitHubError && error.rateLimited) return null;
      throw error;
    }
  };
}
