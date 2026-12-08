// A proposed restructuring accepted on a meta branch host, against a real temporary repository: new Items are made
// and linked, text moves into an existing Item, another is closed as a duplicate, and the question in the log is answered. Names are synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import { itemTextHash } from "../core/answerReuse.ts";
import type { ItemPage } from "../core/views.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import { createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { RestructureOp } from "../model/restructure.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { saveJobs } from "../orchestrator/jobs.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createServer } from "./server.ts";

const CARRIED = "- Asked: Which format?\n  Answered: Keep the old one readable.";

test("on a meta branch host, accepting carries out every operation and closes the question in the log", async () => {
  const repo = createTestRepo();
  repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  let tick = 0;
  const clock = (): string => new Date(Date.parse("2026-11-18T09:00:00Z") + 60_000 * tick++).toISOString();
  const host = createMetaBranchHost({ repoDir: repo.dir, allowWrites: true, remote: null, person: { name: "Test Person", email: "test.person@example.invalid" }, machine: "laptop-a", idPrefix: "A", now: clock });
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
  const server = createServer({ store, port: 0, items: { host: "metaBranch", write: host.write!, work: host.work }, restructure: [{ host: "metaBranch", write: host.write!, read: (ref) => host.work.getWork(ref) }], syncNow: () => sync.refreshNow(), planning: () => ({ bugLabels: [] }) });
  const url = (await server.start()).url;
  try {
    const item: Ref = (await host.write!.createWork!({ title: "Change the file format", body: "Everything.", labels: ["scopesoup"] })).work;
    const other: Ref = (await host.write!.createWork!({ title: "Keep old files readable", body: "Old files stay readable." })).work;
    const twin: Ref = (await host.write!.createWork!({ title: "Old files must open", body: "The same." })).work;
    const seen = async (asked: Ref): Promise<string> => itemTextHash((await host.work.getWork(asked))!);
    const ops: RestructureOp[] = [
      { op: "create", item: "new-write", title: "Write the new format", description: "Write the new files.", verification: "A test writes a sample." },
      { op: "create", item: "new-docs", title: "Document the format", description: "Describe the new files.", verification: "" },
      { op: "link", item: "new-write", type: "parent", to: item.id },
      { op: "link", item: "new-docs", type: "related", to: item.id },
      { op: "link", item: "new-docs", type: "blockedBy", to: "new-write" },
      { op: "edit", item: item.id, seen: await seen(item), title: "Read the old format", description: "Parse the old files.", verification: "A test reads a sample." },
      { op: "edit", item: other.id, seen: await seen(other), description: "Old files stay readable.\n\nThey keep opening." },
      { op: "close", item: twin.id, duplicateOf: other.id },
    ];
    const reason = "Triage proposes to restructure the Item.";
    // As park writes it.
    const proposal = { id: "abc12345", reason, ops, carried: CARRIED };
    await host.write!.appendLog!(item, { kind: "question", by: { who: "scopesoup", agent: true }, fields: { question: reason, proposal, parked: "needs-decision" } });
    await sync.refreshNow();
    saveJobs(store, { [`metaBranch:work:${item.id}`]: { item, workspace: "w", branch: `scopesoup/${item.id}`, failures: 0, fixRounds: 0, startedAt: clock(), at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason, at: clock() }, ask: { is: "restructuring", proposal } } } });
    const shown = (await (await fetch(`${url}/api/item?ref=metaBranch:work:${item.id}`)).json()) as ItemPage;
    assert.deepEqual(shown.proposal?.ops, ops);
    assert.deepEqual(shown.proposal?.problems, []);
    assert.match(shown.decision.words, /proposed restructuring/);

    const response = await fetch(`${url}/api/proposal`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: `metaBranch:work:${item.id}`, action: "accept", to: shown.proposal!.at }) });
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.logged, true);
    await sync.refreshNow();
    const works = store.list<WorkItem>("work");
    const children = works.filter((work) => work.parent?.id === item.id);
    assert.deepEqual(children.map((child) => child.title), ["Write the new format"]);
    assert.ok(!children[0]!.labels.includes("scopesoup"), "no invite label");
    assert.equal(children[0]!.verification, "A test writes a sample.");
    assert.match(children[0]!.body ?? "", /## Decisions carried over from A-1[^]*Keep the old one readable[^]*Item new-write of restructuring abc12345 of metaBranch:work:A-1\.$/);
    const docs = works.find((work) => work.title === "Document the format")!;
    assert.equal(docs.parent, undefined);
    assert.deepEqual(docs.blockedBy.map((each) => each.id), [children[0]!.ref.id]);
    assert.deepEqual(docs.links?.map((link) => [link.type, link.item.id]), [["related", item.id]]);
    assert.equal(works.find((work) => work.ref.id === other.id)!.body, "Old files stay readable.\n\nThey keep opening.");
    const closed = works.find((work) => work.ref.id === twin.id)!;
    assert.deepEqual([closed.state, closed.duplicateOf?.id], ["abandoned", other.id]);
    // The item is narrowed, and released so triage looks at it again.
    const kept = works.find((work) => work.ref.id === item.id)!;
    assert.equal(kept.title, "Read the old format");
    assert.equal(kept.body, "Parse the old files.");
    assert.equal(kept.verification, "A test reads a sample.");
    const after = (await (await fetch(`${url}/api/item?ref=metaBranch:work:${item.id}`)).json()) as ItemPage;
    assert.deepEqual(after.questions, [], "the question in the log is answered");
    assert.equal(after.proposal, undefined);
    assert.equal(after.parked, undefined);
  } finally {
    await server.stop();
    await host.stop();
    store.close();
    repo.cleanup();
  }
});

