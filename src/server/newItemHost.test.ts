// The board's New item (`POST /api/items`) on GitHub and Jira with writes on files an issue there, as `item new` does (#459). The
// real adapters on a fake GitHub and a fake Jira; nothing reaches the network. All names are synthetic.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import type { Host } from "../ports/host.ts";
import { createHostActions } from "../orchestrator/hostActions.ts";
import { openStore } from "../store/store.ts";
import { createServer } from "./server.ts";

async function board(on: "github" | "jira") {
  const store = openStore(":memory:");
  let host: Host;
  if (on === "github") {
    const fake = fakeIssues("harbour/tides", [1, 2]);
    host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a"), login: "scopesoup-bot" });
  } else host = writable("cloud").host;
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  // As `src/main.ts` sets them up for a writable GitHub or Jira host: no items host, the board's edits through `hostEdit`.
  const server = createServer({
    store, port: 0, hostEdit: { host: on, edit: actions.editItem! },
    restructure: [{ host: on, write: host.write!, read: (ref: Ref) => host.work!.getWork(ref), ...(on === "github" ? { verificationInBody: true, issueNumbers: true } : {}) }],
  });
  const base = (await server.start()).url;
  const post = async (body: Record<string, unknown>) => {
    const response = await fetch(`${base}/api/items`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const canWrite = async (): Promise<unknown> => ((await (await fetch(`${base}/api/board`)).json()) as { canWrite?: boolean }).canWrite;
  return { host, post, canWrite, stop: async () => { await server.stop(); store.close(); } };
}

describe("New item on an issue host with writes on (#459)", { concurrency: 2 }, () => {
  for (const on of ["github", "jira"] as const) {
    test(`${on}: the board offers New item, and POST /api/items files an issue in Backlog with its text and verification`, async () => {
      const b = await board(on);
      try {
        assert.equal(await b.canWrite(), true);
        const made = await b.post({ title: "Tide table in feet", body: "Show the tides in feet too.", verification: "The table says ft." });
        assert.equal(made.status, 200, JSON.stringify(made.body));
        const ref = made.body.ref as string;
        assert.match(ref, new RegExp(`^${on}:work:`));
        const id = ref.split(":").pop()!;
        const item = (await b.host.work!.getWork({ host: on, kind: "work", id })) as WorkItem;
        assert.equal(item.title, "Tide table in feet");
        assert.match(item.body ?? "", /Show the tides in feet too\./);
        assert.equal(item.verification, "The table says ft.");
        assert.equal(item.backlog, true);
        // A holder on the host is a login, which a board's person is not: claim is refused before anything is filed.
        const claimed = await b.post({ title: "Claimed", claim: true });
        assert.equal(claimed.status, 400);
      } finally {
        await b.stop();
      }
    });
  }
});
