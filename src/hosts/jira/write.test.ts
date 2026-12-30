// The Jira host's writes against the fake Jira, Cloud and Data Center: each write, then what the fake holds and what a re-read shows.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BodyChanged, TooLarge, WriteLater } from "../../ports/host.ts";
import { CLOUD_ROBIN, DC_ROBIN } from "./fixtures.ts";
import { FAKE_DC_SITE, FAKE_SITE } from "./fakeJira.ts";
import { CUSTOM_ISSUE_TYPES, STANDARD_ISSUE_TYPES } from "./fakeJiraWrites.ts";
import { writable } from "./testHost.ts";

for (const deployment of ["cloud", "datacenter"] as const) {
  const cloud = deployment === "cloud";
  describe(`Jira ${deployment} writes`, { concurrency: 4 }, () => {
    test("with writes on the host has the write capability and no change ports", () => {
      const { host } = writable(deployment);
      assert.deepEqual([...host.info.capabilities].sort(), ["work", "write"]);
      assert.equal(host.info.claimMachine, "laptop-a");
      assert.equal(host.write?.openChange, undefined);
      assert.equal(host.write?.merge, undefined);
      assert.equal(host.info.commentLimit, 32_000);
    });

    test("a claim while Jira cannot be reached (it reads the assignee first) is a failure that can pass by itself", async () => {
      const { fake, write, ref } = writable(deployment);
      fake.fail(/\/issue\/DEMO-1/, 503, 20, "GET");
      await assert.rejects(write.claim!(ref("DEMO-1"), { until: "2026-11-21T10:00:00Z" }), WriteLater);
    });

    test("creates an issue with its description, verification, labels and priority; the text is the deployment's format", async () => {
      const { fake, host, write } = writable(deployment);
      const outcome = await write.createWork!({ title: "Tide table in metres", body: "Show **metres**.", verification: "The table says m.", labels: ["units"], priority: "critical" });
      assert.deepEqual(outcome, { work: { host: "jira", kind: "work", id: "DEMO-7", url: `${cloud ? FAKE_SITE : FAKE_DC_SITE}/browse/DEMO-7` }, shared: "shared", conflict: false });
      const stored = fake.issues.get("DEMO-7")!;
      assert.equal(stored.fields.issuetype?.name, "Task");
      assert.equal(stored.fields.priority?.name, "High");
      if (cloud) assert.equal((stored.fields.description as { type: string }).type, "doc");
      else assert.equal(stored.fields.description, "Show *metres*.\n\nh2. Verification\n\nThe table says m.");
      const item = await host.work.getWork(outcome.work);
      assert.equal(item?.body, "Show **metres**.");
      assert.equal(item?.verification, "The table says m.");
      assert.deepEqual(item?.labels, ["units"]);
      assert.equal(item?.priority, "critical");
    });

    test("Backlog and To do (#221): a new issue goes to the Backlog status, To do on a person's pick; an edit moves it", async () => {
      const { fake, host, write } = writable(deployment);
      const backlog = await write.createWork!({ title: "Tide graph" });
      assert.equal(fake.issues.get(backlog.work.id)!.fields.status?.name, "Backlog");
      assert.equal((await host.work.getWork(backlog.work))?.backlog, true);
      const todo = await write.createWork!({ title: "Tide graph now", lane: "todo" });
      assert.equal(fake.issues.get(todo.work.id)!.fields.status?.name, "To Do");
      assert.equal((await host.work.getWork(todo.work))?.backlog, undefined);
      await write.editWork!(backlog.work, { lane: "todo" });
      assert.equal(fake.issues.get(backlog.work.id)!.fields.status?.name, "To Do");
      await write.editWork!(todo.work, { lane: "backlog" });
      assert.equal(fake.issues.get(todo.work.id)!.fields.status?.name, "Backlog");
      // A reopen into To do: the state's transition first, then the lane.
      await write.editWork!(backlog.work, { state: "done" });
      await write.editWork!(backlog.work, { state: "todo", lane: "todo" });
      assert.equal(fake.issues.get(backlog.work.id)!.fields.status?.name, "To Do");
    });

    test("a claim on an issue in the Backlog status leaves it in Backlog; in To do it makes it doing (#543)", async () => {
      const { host, write } = writable(deployment);
      const read = async (lane: "backlog" | "todo") => {
        const { work } = await write.createWork!({ title: "Tide graph", lane });
        assert.deepEqual(await write.claim!(work, { until: "2100-01-01T00:00:00Z" }), { won: true });
        const item = await host.work.getWork(work);
        return [item?.state, item?.backlog, item?.holder?.actor.id];
      };
      assert.deepEqual(await read("backlog"), ["todo", true, "scopesoup@laptop-a"]);
      assert.deepEqual(await read("todo"), ["doing", undefined, "scopesoup@laptop-a"]);
    });

    test("a claim behind an assignee or a closed issue is read beside the holder, until it is let go (#543)", async () => {
      const { fake, host, write, ref } = writable(deployment);
      const issue = fake.issues.get("DEMO-1")!;
      delete issue.fields.assignee;
      await write.claim!(ref("DEMO-1"), { until: "2100-01-01T00:00:00Z" });
      const read = async () => { const item = await host.work.getWork(ref("DEMO-1")); return [item?.holder?.actor.name, item?.claimBehind?.actor.id]; };
      assert.deepEqual(await read(), ["scopesoup on laptop-a", undefined]);
      issue.fields.assignee = cloud ? CLOUD_ROBIN : DC_ROBIN;
      assert.deepEqual(await read(), [(cloud ? CLOUD_ROBIN : DC_ROBIN).displayName, "scopesoup@laptop-a"]);
      await write.releaseClaim!(ref("DEMO-1"));
      assert.deepEqual(await read(), [(cloud ? CLOUD_ROBIN : DC_ROBIN).displayName, undefined]);
    });

    test("a project without the Backlog status: a new Item is refused before anything is made, To do still works", async () => {
      const { fake, write } = writable(deployment, { transitions: { backlog: "Icebox" } });
      const before = fake.issues.size;
      await assert.rejects(write.createWork!({ title: "Tide graph" }), /has no status "Icebox"/);
      assert.equal(fake.issues.size, before);
      await write.createWork!({ title: "Tide graph", lane: "todo" });
      assert.equal(fake.issues.size, before + 1);
    });

    test("a split's child is a Sub-task under its parent; a hierarchy the project refuses gives an issue of its own with its parent in the log", async () => {
      const { fake, host, write, ref } = writable(deployment);
      const child = await write.createWork!({ title: "Part one", parent: ref("DEMO-3") });
      assert.equal(child.linked, undefined);
      assert.equal(fake.issues.get(child.work.id)!.fields.issuetype?.name, "Sub-task");
      assert.equal(fake.issues.get(child.work.id)!.fields.parent?.key, "DEMO-3");
      // DEMO-5 is a Sub-task itself: nothing can go under it.
      const deeper = await write.createWork!({ title: "Part two", parent: ref("DEMO-5") });
      assert.deepEqual([deeper.linked, deeper.problem], [undefined, undefined]);
      assert.equal(fake.issues.get(deeper.work.id)!.fields.issuetype?.name, "Task");
      assert.equal(fake.issues.get(deeper.work.id)!.fields.parent, undefined);
      const read = async () => {
        const item = (await host.work.getWork(deeper.work))!;
        return [item.parent?.id, item.parentInLog];
      };
      assert.deepEqual(await read(), ["DEMO-5", true]);
      // A restructuring's link of a part made before uses the log too.
      await write.linkChild!(ref("DEMO-4"), deeper.work);
      assert.deepEqual(await read(), ["DEMO-4", true]);
    });

    test("the issue type is read with the issue: an Item has it", async () => {
      const { host, ref } = writable(deployment);
      assert.equal((await host.work.getWork(ref("DEMO-4")))?.issueType, "Sub-task");
      assert.equal((await host.work.getWork(ref("DEMO-1")))?.issueType, "Story");
    });

    test("a split's child gets the type one level below its parent's: a Story's is a Sub-task, an Epic's a Task (Data Center: an Epic's has none)", async () => {
      const { fake, host, write, another, ref } = writable(deployment);
      const story = await another("laptop-b", { issueType: "Story" }).write!.createWork!({ title: "A story" });
      const epic = await another("laptop-b", { issueType: "Epic" }).write!.createWork!({ title: "An epic" });
      assert.equal(fake.issues.get(story.work.id)!.fields.issuetype?.name, "Story");
      const underStory = await write.createWork!({ title: "Part", parent: story.work });
      assert.equal(underStory.linked, undefined);
      assert.equal(fake.issues.get(underStory.work.id)!.fields.issuetype?.name, "Sub-task");
      const underEpic = await write.createWork!({ title: "Part", parent: epic.work });
      if (cloud) {
        assert.equal(underEpic.linked, undefined);
        assert.equal(fake.issues.get(underEpic.work.id)!.fields.issuetype?.name, "Task");
        assert.equal(fake.issues.get(underEpic.work.id)!.fields.parent?.key, epic.work.id);
        assert.equal((await host.work.getWork(underEpic.work))?.parent?.id, epic.work.id);
      } else {
        // The Epic Link field is not written: nothing is below an Epic for a split, so the part is on its own, with its parent in the log.
        assert.equal(underEpic.linked, undefined);
        assert.equal(fake.issues.get(underEpic.work.id)!.fields.parent, undefined);
        assert.equal((await host.work.getWork(underEpic.work))?.parentInLog, true);
      }
      void ref;
    });

    test("a parent with nothing below it (a Sub-task) whose record cannot be written either gives an issue of its own, unlinked, with the reason", async () => {
      const { fake, ref, another, records } = writable(deployment);
      const full = Object.assign(records.machine("laptop-b"), { refuse: "the disk is full" });
      const part = await another("laptop-b", { records: full }).write!.createWork!({ title: "Part", parent: ref("DEMO-5") });
      assert.equal(part.linked, false);
      assert.match(part.problem ?? "", /could not put it under DEMO-5: Jira has no issue type below Sub-task in project DEMO/);
      assert.equal(fake.issues.get(part.work.id)!.fields.issuetype?.name, "Task");
    });

    test("a type the project refuses children under without saying so (a Bug here) is the same: made on its own, its parent in the log", async () => {
      const { fake, host, write, another } = writable(deployment, { fake: { issueTypes: { ...STANDARD_ISSUE_TYPES, Bug: { subtask: false, level: 0, noChildren: true } } } });
      const bug = await another("laptop-b", { issueType: "Bug" }).write!.createWork!({ title: "A bug" });
      const part = await write.createWork!({ title: "Part", parent: bug.work });
      assert.equal(part.linked, undefined);
      assert.equal(fake.issues.get(part.work.id)!.fields.parent, undefined);
      assert.equal((await host.work.getWork(part.work))?.parent?.id, bug.work.id);
    });

    if (cloud) {
      test("a custom level (Epic 2, Story 1, Task 0): a Story's child is a Task, an Epic's a Story; childIssueType picks among several", async () => {
        const { fake, write, another } = writable(deployment, { fake: { issueTypes: { ...CUSTOM_ISSUE_TYPES, Chore: { subtask: false, level: 0 } } } });
        const story = await another("laptop-b", { issueType: "Story" }).write!.createWork!({ title: "A story" });
        const epic = await another("laptop-b", { issueType: "Epic" }).write!.createWork!({ title: "An epic" });
        const task = await write.createWork!({ title: "Part", parent: story.work });
        assert.equal(task.linked, undefined);
        assert.equal(fake.issues.get(task.work.id)!.fields.issuetype?.name, "Task");
        const inEpic = await write.createWork!({ title: "Part", parent: epic.work });
        assert.equal(inEpic.linked, undefined);
        assert.equal(fake.issues.get(inEpic.work.id)!.fields.issuetype?.name, "Story");
        const chore = await another("laptop-b", { childIssueType: "Chore" }).write!.createWork!({ title: "Part", parent: story.work });
        assert.equal(fake.issues.get(chore.work.id)!.fields.issuetype?.name, "Chore");
      });
    }

    test("edits the summary and the description; a new verification alone keeps the rest of the description as it is", async () => {
      const { fake, host, write, ref } = writable(deployment);
      const before = JSON.stringify(fake.issues.get("DEMO-1")!.fields.description);
      await write.editWork!(ref("DEMO-1"), { verification: "Open the board, see DEMO-1 and DEMO-2." });
      const after = fake.issues.get("DEMO-1")!.fields.description;
      const item = await host.work.getWork(ref("DEMO-1"));
      assert.equal(item?.verification, "Open the board, see DEMO-1 and DEMO-2.");
      if (cloud) {
        const nodes = (after as { content: unknown[] }).content;
        const old = (JSON.parse(before) as { content: unknown[] }).content;
        assert.deepEqual(nodes.slice(0, 4), old.slice(0, 4), "the nodes before the section are kept as they were");
      } else assert.match(after as string, /^h2\. Goal\nShow \*every\* Item, see \[the notes\|https:\/\/example\.test\/notes\]\.\n\* columns\n\* cards\n\nh2\. Verification\n\n/);
      await write.editWork!(ref("DEMO-1"), { title: "Board shows DEMO", body: "Show every Item." });
      const edited = await host.work.getWork(ref("DEMO-1"));
      assert.equal(edited?.title, "Board shows DEMO");
      assert.equal(edited?.body, "Show every Item.");
      assert.equal(edited?.verification, "Open the board, see DEMO-1 and DEMO-2.");
    });

    test("a description with what Scope Soup cannot write is not replaced, but its verification can be added", async () => {
      const { fake, write, ref } = writable(deployment);
      await assert.rejects(write.editWork!(ref("DEMO-2"), { body: "Flattened." }), (error: Error) => error instanceof BodyChanged && /cannot write back \((mention|panel)/.test(error.message));
      const kept = JSON.stringify(fake.issues.get("DEMO-2")!.fields.description);
      await write.editWork!(ref("DEMO-2"), { verification: "Log in on a Friday." });
      const after = fake.issues.get("DEMO-2")!.fields.description;
      if (cloud) assert.deepEqual((after as { content: unknown[] }).content.slice(0, 2), (JSON.parse(kept) as { content: unknown[] }).content);
      else assert.ok((after as string).startsWith(JSON.parse(kept) as string));
    });

    test("labels are added and removed, never replaced; a label with a space is refused", async () => {
      const { fake, write, ref } = writable(deployment);
      await write.setLabels!(ref("DEMO-1"), ["units"], ["frontend"]);
      assert.deepEqual(fake.issues.get("DEMO-1")!.fields.labels, ["units"]);
      assert.deepEqual(fake.calls.filter((call) => call.method === "PUT").map((call) => call.body), [{ update: { labels: [{ add: "units" }, { remove: "frontend" }] } }]);
      await assert.rejects(write.setLabels!(ref("DEMO-1"), ["two words"], []), /hold no spaces/);
      assert.deepEqual(await write.changeLabels!(ref("DEMO-1"), ["units", "docs"], ["missing"]), { added: ["docs"], removed: [] });
    });

    test("priority by the configured names", async () => {
      const { fake, write, ref } = writable(deployment);
      await write.editWork!(ref("DEMO-3"), { priority: "blocker" });
      assert.equal(fake.issues.get("DEMO-3")!.fields.priority?.name, "Highest");
    });

    test("done, abandoned and back to todo are transitions; a done screen gets its resolution", async () => {
      const { fake, host, write, ref } = writable(deployment);
      await write.editWork!(ref("DEMO-3"), { state: "done" });
      assert.deepEqual([fake.issues.get("DEMO-3")!.fields.status?.name, fake.issues.get("DEMO-3")!.fields.resolution?.name], ["Done", "Done"]);
      await write.editWork!(ref("DEMO-3"), { state: "todo" });
      assert.equal((await host.work.getWork(ref("DEMO-3")))?.state, "todo");
      // No transition is called "Won't Do": the one into the done category, with the "won't do" resolution.
      await write.editWork!(ref("DEMO-3"), { state: "abandoned" });
      assert.equal((await host.work.getWork(ref("DEMO-3")))?.state, "abandoned");
      assert.equal(fake.issues.get("DEMO-3")!.fields.resolution?.name, "Won't Do");
      await assert.rejects(write.editWork!(ref("DEMO-1"), { state: "waiting" }), /waiting is not a state/);
    });

    test("a configured transition name the workflow lacks falls back to a transition into the same category", async () => {
      const { write, ref, fake } = writable(deployment, { transitions: { doing: "Start Work" } });
      // Into the doing category anyway: the configured name is tried first, then the category.
      fake.issues.get("DEMO-3")!.fields.status = { name: "To Do", statusCategory: { key: "new" } };
      await write.editWork!(ref("DEMO-3"), { state: "doing" });
      assert.equal(fake.issues.get("DEMO-3")!.fields.status?.name, "In Progress");
    });

    test("blockers are Blocks links: added, and removed only by an edit, never by a triage", async () => {
      const { host, write, ref } = writable(deployment);
      await write.addBlockers!(ref("DEMO-1"), [ref("DEMO-3")]);
      assert.deepEqual((await host.work.getWork(ref("DEMO-1")))?.blockedBy.map((each) => each.id), ["DEMO-3"]);
      await write.addBlockers!(ref("DEMO-1"), [ref("DEMO-5")]);
      assert.deepEqual((await host.work.getWork(ref("DEMO-1")))?.blockedBy.map((each) => each.id), ["DEMO-3", "DEMO-5"]);
      await write.editWork!(ref("DEMO-1"), { blockedBy: [ref("DEMO-5")] });
      assert.deepEqual((await host.work.getWork(ref("DEMO-1")))?.blockedBy.map((each) => each.id), ["DEMO-5"]);
    });

    test("a duplicate is abandoned with the Duplicate resolution and a Duplicate link", async () => {
      const { fake, write, ref } = writable(deployment);
      await write.editWork!(ref("DEMO-3"), { state: "abandoned", duplicateOf: ref("DEMO-1") });
      assert.equal(fake.issues.get("DEMO-3")!.fields.resolution?.name, "Duplicate");
      assert.ok(fake.issues.get("DEMO-3")!.fields.issuelinks?.some((link) => link.type.name === "Duplicate" && link.outwardIssue?.key === "DEMO-1"));
      // Done again (a retry): no second Duplicate link.
      await write.editWork!(ref("DEMO-3"), { state: "abandoned", duplicateOf: ref("DEMO-1") });
      assert.equal(fake.issues.get("DEMO-3")!.fields.issuelinks?.filter((link) => link.type.name === "Duplicate").length, 1);
    });

    test("two Items are linked \"relates to\" once, however often it is asked", async () => {
      const { fake, write, ref } = writable(deployment);
      const related = await write.createWork!({ title: "Tide chart" });
      const relates = (): number => (fake.issues.get("DEMO-1")!.fields.issuelinks ?? []).filter((link) => link.type.name === "Relates").length;
      const before = relates();
      await write.linkRelated!(ref("DEMO-1"), related.work);
      await write.linkRelated!(ref("DEMO-1"), related.work);
      assert.equal(relates(), before + 1);
      assert.ok(fake.issues.get(related.work.id)!.fields.issuelinks?.some((link) => link.type.name === "Relates"));
    });

    test("a person's hold is the assignee, set and taken off", async () => {
      const { host, write, ref, person } = writable(deployment);
      const id = person.accountId ?? person.name!;
      await write.setAssignees!(ref("DEMO-3"), [id], []);
      assert.equal((await host.work.getWork(ref("DEMO-3")))?.holder?.actor.id, id);
      await write.setAssignees!(ref("DEMO-3"), [], [id]);
      assert.equal((await host.work.getWork(ref("DEMO-3")))?.holder, undefined);
    });

    test("a comment is converted; over the host's limit, counted on the body as sent, it is refused before anything is posted", async () => {
      const { fake, write, ref } = writable(deployment, { commentLimit: 300 });
      await write.comment!(ref("DEMO-3"), "**Done** on main.");
      assert.equal(fake.comments["DEMO-3"]?.length, 1);
      await assert.rejects(write.comment!(ref("DEMO-3"), "x".repeat(301)), (error: Error) => error instanceof TooLarge && (error as TooLarge).limit === 300);
      // 200 characters of Markdown: under the limit as text, over it as ADF's JSON on Cloud.
      const marked = Array.from({ length: 20 }, (_, index) => `**b${index}**`).join(" ").padEnd(200, ".");
      if (cloud) await assert.rejects(write.comment!(ref("DEMO-3"), marked), TooLarge);
      else await write.comment!(ref("DEMO-3"), marked);
      assert.equal(fake.comments["DEMO-3"]?.length, cloud ? 1 : 2);
    });

    test("closing a merged Item: the done transition, then the comment with the merged property", async () => {
      const { fake, host, write, ref } = writable(deployment);
      await write.closeWork!(ref("DEMO-3"), "Merged on main as 2222222.", { sha: "2".repeat(40), target: "main" });
      const item = await host.work.getWork(ref("DEMO-3"));
      assert.equal(item?.state, "done");
      assert.equal(item?.merged?.sha, "2".repeat(40));
      assert.equal(item?.merged?.reopened, undefined);
      const id = fake.comments["DEMO-3"]![0]!.id;
      assert.equal((fake.commentProperties[id]?.scopesoup as { kind: string }).kind, "merged");
      // Reopened on Jira after the merge: the marker no longer counts.
      fake.issues.get("DEMO-3")!.fields.status = { name: "To Do", statusCategory: { key: "new" } };
      assert.ok((await host.work.getWork(ref("DEMO-3")))?.merged?.reopened);
    });
  });
}
