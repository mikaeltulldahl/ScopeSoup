// A proposed restructuring of a Jira Item (decision 179): the project's issue types say which parents it may have, so one that does not fit
// is told to triage, shown on the page and refused at Accept, with Jira's reason; the rest is written through the real adapter on the fake
// Jira. Synthetic data.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import { itemTextHash } from "../core/answerReuse.ts";
import type { ItemPage } from "../core/views.ts";
import type { Writable } from "../hosts/jira/testHost.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { RestructureOp } from "../model/restructure.ts";
import type { WorkItem } from "../model/types.ts";
import { createHostActions, loggedLinkTypes } from "../orchestrator/hostActions.ts";
import { loadJobs, saveJobs } from "../orchestrator/jobs.ts";
import { hierarchyPromptText } from "../orchestrator/tick.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createServer } from "./server.ts";

interface Board {
  w: Writable;
  store: Store;
  actions: ReturnType<typeof createHostActions>;
  propose: (ops: RestructureOp[]) => void;
  page: () => Promise<ItemPage>;
  accept: () => Promise<{ status: number; message: string }>;
  item: (id: string) => WorkItem;
  stop: () => Promise<void>;
}

async function board(deployment: "cloud" | "datacenter"): Promise<Board> {
  const w = writable(deployment);
  // Nobody works on the two it changes.
  w.fake.issues.get("DEMO-2")!.fields.assignee = null;
  w.fake.issues.get("DEMO-3")!.fields.status = w.fake.issues.get("DEMO-5")!.fields.status;
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [w.host], intervalMs: 60_000, now: () => new Date(w.clock.ms), setTimer: () => () => {} });
  await sync.refreshNow();
  const result = validateConfig({ project: "demo", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const actions = createHostActions({ host: w.host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  const server = createServer({
    store, port: 0, now: () => new Date(w.clock.ms), hostEdit: { host: "jira", edit: actions.editItem!, links: w.write.keepsLinks!, logsLinks: loggedLinkTypes(w.write) },
    restructure: [{ host: "jira", write: w.write, verificationInBody: true, read: (asked) => w.host.work.getWork(asked) }], syncNow: () => sync.refreshNow(),
  });
  const base = (await server.start()).url;
  const subject = w.ref("DEMO-2");
  const key = "jira:work:DEMO-2";
  return {
    w, store, actions,
    propose: (ops) => {
      const at = new Date(w.clock.ms).toISOString();
      saveJobs(store, { [key]: { item: subject, workspace: "w", branch: "scopesoup/DEMO-2", failures: 0, fixRounds: 0, startedAt: at, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Restructure it.", at }, ask: { is: "restructuring", proposal: { id: "abc12345", reason: "Restructure it.", ops } } } } });
    },
    page: async () => (await (await fetch(`${base}/api/item?ref=${key}`)).json()) as ItemPage,
    accept: async () => {
      const shown = (await (await fetch(`${base}/api/item?ref=${key}`)).json()) as ItemPage;
      const response = await fetch(`${base}/api/proposal`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref: key, id: shown.proposal?.id, action: "accept" }) });
      const answer = (await response.json()) as { error?: { message: string } };
      return { status: response.status, message: answer.error?.message ?? JSON.stringify(answer) };
    },
    item: (id) => store.get<WorkItem>(w.ref(id))!,
    stop: async () => {
      await server.stop();
      store.close();
    },
  };
}

const create = (item: string, title: string): RestructureOp => ({ op: "create", item, title, description: `Do ${title}.`, verification: "" });

for (const deployment of ["cloud", "datacenter"] as const) {
  describe(`a restructuring on Jira ${deployment}`, { concurrency: 2 }, () => {
    test("a child under a Sub-task is refused with Jira's reason, on the page and at Accept, and nothing is written", async () => {
      const b = await board(deployment);
      try {
        // Triage is told before it proposes.
        assert.match(hierarchyPromptText(b.item("DEMO-2"), await b.actions.hierarchy!(b.w.ref("DEMO-2"))), /What may be under each type: .*Sub-task: nothing.* Always under a parent: Sub-task\./);
        // DEMO-5 is a Sub-task.
        b.propose([create("new-1", "Colour names"), { op: "link", item: "new-1", type: "parent", to: "DEMO-5" }]);
        const issues = b.w.fake.issues.size;
        const why = /DEMO-5 is a Sub-task, and Jira project DEMO has no issue type below Sub-task\./;
        const { proposal } = await b.page();
        assert.deepEqual(proposal?.problems.map((each) => each.op), [1]);
        assert.match(proposal!.problems[0]!.why, why);
        const refused = await b.accept();
        assert.equal(refused.status, 409);
        assert.match(refused.message, why);
        assert.equal(b.w.fake.issues.size, issues);
        assert.ok(loadJobs(b.store)["jira:work:DEMO-2"], "it still waits for the person");
      } finally {
        await b.stop();
      }
    });

    test("an edit that would lose what only Jira can show (a panel, a mention) is refused before anything is written", async () => {
      const b = await board(deployment);
      try {
        b.propose([create("new-1", "Colour names"), { op: "edit", item: "DEMO-2", seen: itemTextHash(b.item("DEMO-2")), description: "Shorter." }]);
        const issues = b.w.fake.issues.size;
        assert.match((await b.page()).proposal?.problems[0]?.why ?? "", /DEMO-2 cannot be edited now: its description on Jira holds what Scope Soup cannot write back/);
        assert.equal((await b.accept()).status, 409);
        assert.equal(b.w.fake.issues.size, issues);
      } finally {
        await b.stop();
      }
    });

    test("one that fits is carried out: a child by its issue type, an edit, a link, and a close as a duplicate", async () => {
      const b = await board(deployment);
      try {
        b.propose([
          create("new-1", "Redirect after a timeout"), { op: "link", item: "new-1", type: "parent", to: "DEMO-2" },
          create("new-2", "Login notes"), { op: "link", item: "new-2", type: "related", to: "DEMO-2" },
          { op: "edit", item: "DEMO-2", seen: itemTextHash(b.item("DEMO-2")), title: "The login redirect only" },
          { op: "edit", item: "DEMO-3", seen: itemTextHash(b.item("DEMO-3")), description: "What is left:\n\n- the redirect\n- its test" },
          { op: "close", item: "DEMO-5", duplicateOf: "new-2" },
        ]);
        assert.deepEqual((await b.page()).proposal?.problems, []);
        const accepted = await b.accept();
        assert.equal(accepted.status, 200, accepted.message);
        const [child, notes] = (JSON.parse(accepted.message) as { created: string[] }).created.map((key) => b.item(key.split(":")[2]!));
        assert.deepEqual([child!.parent?.id, child!.issueType, child!.parentInLog], ["DEMO-2", "Sub-task", undefined]);
        assert.equal(notes!.links?.some((each) => each.type === "related" && each.item.id === "DEMO-2") || b.item("DEMO-2").links?.some((each) => each.type === "related" && each.item.id === notes!.ref.id), true);
        assert.equal(b.item("DEMO-2").title, "The login redirect only");
        assert.match(b.item("DEMO-3").body ?? "", /the redirect[^]*its test/);
        assert.equal(b.item("DEMO-5").state, "abandoned");
        assert.equal(loadJobs(b.store)["jira:work:DEMO-2"], undefined);
      } finally {
        await b.stop();
      }
    });
  });
}
