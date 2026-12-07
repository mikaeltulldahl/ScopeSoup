// What a move to Jira carries of the hierarchy and the links (decision 177), against the fake Jira: where the project's issue types allow
// no child (a Sub-task has nothing below it) the parent is kept in Scope Soup's record, with "relates to" beside it on the issue.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { childMap, openChildrenOf } from "../core/links.ts";
import type { WorkItem } from "../model/types.ts";
import { writable } from "../hosts/jira/testHost.ts";
import { moveItems, moveLines } from "./moveToHost.ts";

const AT = "2026-11-25T10:00:00.000Z";
const m = (id: string) => ({ host: "metaBranch", kind: "work" as const, id });
const meta = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: m(id), title: `Item ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT, ...over });

function source() {
  const closed: string[] = [];
  const from = { appendLog: async () => ({ shared: "local" as const }), editWork: async (item: { id: string }, patch: { state?: string }) => (patch.state === "abandoned" && closed.push(item.id), {}) } as never;
  return { from, closed };
}

/** A-1 is the root, A-2 its child, A-3 the child's child; A-4 blocks A-3 and is related to A-2, A-5 is a duplicate of A-4 and conflicts with it. */
const tree = () => [
  meta("A-1", { title: "Root" }),
  meta("A-2", { title: "Middle", parent: m("A-1"), links: [{ type: "related", item: m("A-4") }] }),
  meta("A-3", { title: "Leaf", parent: m("A-2"), blockedBy: [m("A-4")] }),
  meta("A-4", { title: "Blocker" }),
  meta("A-5", { title: "Copy", links: [{ type: "duplicateOf", item: m("A-4") }, { type: "conflictsWith", item: m("A-4") }] }),
];

for (const deployment of ["cloud", "datacenter"] as const) {
  describe(`moveItems to Jira (${deployment})`, { concurrency: 1 }, () => {
    test("the middle level is a Sub-task: its child is made on its own, kept under its parent in the record and linked \"relates to\"; the rest is carried; run again it writes nothing more", async () => {
      const { fake, host, write, records } = writable(deployment);
      const { from, closed } = source();
      const options = { kind: "jira" as const, items: tree(), all: tree(), from, to: host, by: "mira" };
      const report = await moveItems(options);
      assert.equal(report.failed, undefined, JSON.stringify(report.failed));
      const to = (id: string) => report.rows.find((row) => row.id === id)!.to!;
      const typeOf = (id: string) => fake.issues.get(to(id))!.fields.issuetype?.name;
      assert.deepEqual([typeOf("A-1"), typeOf("A-2"), typeOf("A-3")], ["Task", "Sub-task", "Task"]);
      assert.equal(fake.issues.get(to("A-2"))!.fields.parent?.key, to("A-1"));
      assert.equal(fake.issues.get(to("A-3"))!.fields.parent, undefined);
      const leaf = (await host.work.getWork({ host: "jira", kind: "work", id: to("A-3") }))!;
      assert.deepEqual([leaf.parent?.id, leaf.parentInLog, leaf.blockedBy.map((ref) => ref.id)], [to("A-2"), true, [to("A-4")]]);
      const row = report.rows.find((each) => each.id === "A-3")!;
      assert.deepEqual([row.parent?.to, row.parent?.kept], [to("A-2"), "record"]);
      assert.match(row.parent?.why ?? "", /Sub-task/);
      assert.match(moveLines(report).find((line) => line.startsWith("A-3"))!, /kept in Scope Soup's record, and linked as related/);
      const links = (id: string, type: string) => (fake.issues.get(id)!.fields.issuelinks ?? []).filter((link) => link.type.name === type).length;
      assert.equal(links(to("A-3"), "Relates"), 1, "relates to its parent");
      assert.equal(links(to("A-2"), "Relates"), 2, "to its child, and to the blocker it is related to");
      assert.equal(links(to("A-5"), "Duplicate"), 1);
      // Conflicts with has no Jira link: it is in the record.
      const copy = (await host.work.getWork({ host: "jira", kind: "work", id: to("A-5") }))!;
      assert.deepEqual((copy.links ?? []).map((link) => [link.type, link.item.id, link.inLog === true]).sort(), [["conflictsWith", to("A-4"), true], ["duplicateOf", to("A-4"), false]]);
      // The parent waits on its child, also where Jira could not keep the parent.
      const works = await Promise.all(["A-1", "A-2", "A-3"].map(async (id) => (await host.work.getWork({ host: "jira", kind: "work", id: to(id) }))!));
      const children = childMap(works);
      assert.deepEqual(works.map((work) => openChildrenOf(work, children).count), [1, 1, 0]);
      assert.deepEqual(closed.sort(), ["A-1", "A-2", "A-3", "A-4", "A-5"]);

      // Run again: nothing is made, linked or recorded twice.
      const lines = (id: string) => records.of({ host: "jira", id }).length;
      const before = [fake.issues.size, links(to("A-3"), "Relates"), links(to("A-2"), "Relates"), lines(to("A-3")), lines(to("A-5"))];
      const again = await moveItems({ ...options, items: tree().map((item) => ({ ...item, state: "todo" as const })) });
      assert.equal(again.failed, undefined, JSON.stringify(again.failed));
      assert.deepEqual([fake.issues.size, links(to("A-3"), "Relates"), links(to("A-2"), "Relates"), lines(to("A-3")), lines(to("A-5"))], before);
      void write;
    });

    test("a move stopped between two links is finished by the next run, with no link twice", async () => {
      const { fake, host } = writable(deployment);
      const { from } = source();
      const options = { kind: "jira" as const, items: tree(), all: tree(), from, to: host, by: "mira" };
      // Stopped at the first issue; then at the first link; the third run finishes.
      const before = fake.issues.size;
      fake.fail(/\/issue$/, 500, 1, "POST");
      const none = await moveItems(options);
      assert.equal(none.failed === undefined, false);
      fake.fail(/\/issueLink$/, 500, 1, "POST");
      const first = await moveItems(options);
      assert.equal(first.failed === undefined, false);
      const second = await moveItems(options);
      assert.equal(second.failed, undefined, JSON.stringify(second.failed));
      const to = (id: string) => second.rows.find((row) => row.id === id)!.to!;
      assert.equal(fake.issues.size, before + 5, "no issue twice");
      const count = (id: string) => (fake.issues.get(id)!.fields.issuelinks ?? []).length;
      assert.deepEqual([to("A-1"), to("A-2"), to("A-3"), to("A-4"), to("A-5")].map(count), [0, 2, 2, 3, 1]);
    });
  });
}

for (const deployment of ["cloud", "datacenter"] as const) {
  describe(`moveItems to Jira (${deployment}): a person's changes and what the host said`, { concurrency: 1 }, () => {
    test("a parent a person set on the new issue is not taken away; a rerun gives the reason as unknown; a missed lane is in the report", async () => {
      const { fake, host, write } = writable(deployment);
      const { from } = source();
      const items = tree().map((item) => ({ ...item, backlog: true as const }));
      const options = { kind: "jira" as const, items, all: items, from, to: host, by: "mira" };
      // The lane of every new issue is not reached: its transition is refused.
      fake.fail(/\/transitions$/, 500, 100, "POST");
      const first = await moveItems(options);
      assert.equal(first.failed, undefined, JSON.stringify(first.failed));
      assert.match(first.rows[0]!.problem ?? "", /not in Backlog/);
      assert.match(first.rows[2]!.problem ?? "", /not in Backlog/, "also where the parent is in the record");
      assert.match(first.rows[2]!.parent?.why ?? "", /Sub-task/);
      const middle = first.rows[1]!.to!;
      // A person moves the Sub-task under another issue.
      await write.editWork!({ host: "jira", kind: "work", id: middle }, { parent: { host: "jira", kind: "work", id: "DEMO-1" } });
      const again = await moveItems(options);
      assert.equal(again.failed, undefined, JSON.stringify(again.failed));
      assert.equal(fake.issues.get(middle)!.fields.parent?.key, "DEMO-1");
      assert.match(again.rows[1]!.skipped?.join(" ") ?? "", /left as it is/);
      assert.equal(again.rows[2]!.parent?.why, "the host could not keep it as a parent");
    });
  });
}
