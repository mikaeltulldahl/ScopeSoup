// Which earlier issue a move takes as its own (decision 98, decision 173). All names are synthetic; GitHub is the fake one.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createGitHubHost } from "../hosts/github/index.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { WorkItem } from "../model/types.ts";
import { moveItems } from "./moveToHost.ts";

const AT = "2026-11-25T10:00:00.000Z";

/** A-1, moved to #7 once (since closed) and back on the meta branch, open again. */
function setUp() {
  const fake = fakeIssues("harbour/tides", [7]);
  Object.assign(fake.issues.get("7")!, { title: "Tidy the parser", state: "closed", state_reason: "completed" });
  const to = createGitHubHost({ token: "ghp-synthetic", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a") });
  const item: WorkItem = {
    ref: { host: "metaBranch", kind: "work", id: "A-1" }, title: "Tidy the parser", state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT,
    log: [{ at: AT, by: { who: "mira", agent: false }, kind: "moved", fields: { to: "#7", host: "github" } }],
  };
  const from = { appendLog: async () => ({ shared: "local" as const }), editWork: async () => ({}) } as never;
  return { fake, to, item, from };
}

describe("moveItems: the issue an earlier run made", () => {
  test("a Connect does not take the issue an old `moved` line names: it makes a new one", async () => {
    const { fake, to, item, from } = setUp();
    const report = await moveItems({ kind: "github", items: [item], from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    assert.deepEqual([report.rows[0]!.to, report.rows[0]!.did.includes("created"), fake.issues.size], ["#8", true, 2]);
  });

  test("an issue the caller knows of is taken as it is, closed too; one made is told to the caller before anything else", async () => {
    const { fake, to, item, from } = setUp();
    const known = await moveItems({ kind: "github", items: [item], from, to, by: "mira", known: new Map([["A-1", "#7"]]) });
    assert.deepEqual([known.rows[0]!.to, known.rows[0]!.did[0], fake.issues.size], ["#7", "found", 1]);
    const told: string[] = [];
    const fresh = await moveItems({ kind: "github", items: [{ ...item, log: [] }], from, to, by: "mira", created: async (each, name) => told.push(`${each.ref.id} ${name}`) });
    assert.deepEqual([fresh.rows[0]!.to, told], ["#8", ["A-1 #8"]]);
  });
});
