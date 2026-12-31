import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { githubWorld, jiraWorld } from "../hosts/threadWorld.ts";
import type { Host, WorkPatch } from "../ports/host.ts";
import { AlreadyAnswered } from "../ports/host.ts";
import { openStore } from "../store/store.ts";
import { createHostActions } from "./hostActions.ts";
import type { Git } from "./process.ts";

const T0 = "2026-01-01T00:00:00Z";
const item: WorkItem = { ref: { host: "github", kind: "work", id: "7" }, title: "Cache tide data", state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: T0 };

function world(level = 0) {
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone", level }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const git: { args: string[]; cwd: string }[] = [];
  const fakeGit: Git = async (args, cwd) => {
    git.push({ args, cwd });
    return { code: 0, stdout: "", stderr: "" };
  };
  const comments: { subject: Ref; markdown: string }[] = [];
  const host: Host = {
    info: { id: "github", capabilities: new Set(["write"]), whoami: async () => ({ id: "me", name: "me" }) },
    write: {
      async comment(subject, markdown) {
        comments.push({ subject, markdown });
      },
    },
  };
  const store = openStore(":memory:");
  const actions = createHostActions({ host, git: fakeGit, config: () => result.config, store });
  return { actions, git, comments, store };
}

test("a merged item is closed with a comment naming the commit and the batch; without writes it is left to a person", async () => {
  const w = world();
  const closed: { work: Ref; comment: string }[] = [];
  const host: Host = {
    info: { id: "github", capabilities: new Set(["write"]), whoami: async () => ({ id: "me", name: "me" }) },
    write: { async closeWork(work, comment) { closed.push({ work, comment }); } },
  };
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store: w.store });
  assert.equal(await actions.closeMerged!(item.ref, { sha: "180c44b1111", target: "main", batch: 1 }), "closed");
  assert.equal(closed.length, 1);
  assert.match(closed[0]!.comment, /^Merged on main as 180c44b in batch 1\./);
  assert.equal(await actions.closeMerged!({ host: "local", kind: "work", id: "1" }, { sha: "abc", target: "main" }), "not-needed");
  assert.equal(closed.length, 1);
  const readOnly = createHostActions({ host: { info: host.info }, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store: w.store });
  assert.equal(await readOnly.closeMerged!(item.ref, { sha: "abc", target: "main" }), "by-hand");
});

test("on the meta branch a merged item is marked done by Scope Soup itself", async () => {
  const w = world();
  const patches: { work: Ref; state?: string }[] = [];
  const host: Host = {
    info: { id: "local", capabilities: new Set(["write"]), whoami: async () => ({ id: "me", name: "me" }) },
    write: { async appendLog() { return { shared: "local" } as never; }, async editWork(work, patch) { patches.push({ work, ...(patch.state ? { state: patch.state } : {}) }); return {} as never; } },
  };
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store: w.store });
  assert.equal(actions.closesItself, true);
  const local: Ref = { host: "local", kind: "work", id: "1" };
  assert.equal(await actions.closeMerged!(local, { sha: "abc", target: "main" }), "closed");
  assert.deepEqual(patches, [{ work: local, state: "done" }]);
});

test("items of another host are left alone", async () => {
  const w = world();
  const local: Ref = { host: "local", kind: "work", id: "1" };
  await w.actions.answerTurn(local, "decision", "Which?");
  await w.actions.release(local, "x");
  assert.deepEqual([w.git.length, w.comments.length], [0, 0]);
});

test("a question for a person is written on the item, and its text is made inert", async () => {
  const w = world(3);
  await w.actions.answerTurn(item.ref, "decision", "Keep the old name or the new one?");
  await w.actions.answerTurn(item.ref, "handover", "Resolves #8, ask @bob");
  assert.deepEqual(w.comments.map((comment) => comment.subject.id), ["7", "7"]);
  assert.match(w.comments[0]!.markdown, /^\*\*A decision is needed\*\*\n\nKeep the old name or the new one\?\n\nAnswer on Scope Soup's board/);
  assert.match(w.comments[1]!.markdown, /^\*\*Waiting for you to merge it\*\*/);
  assert.doesNotMatch(w.comments[1]!.markdown, /Resolves|@b/);
});

test("Scope Soup's blockers are a blocked line in the item's log where Scope Soup keeps it, never the header; a host without a log does not keep one (#298)", async () => {
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const ref = (id: string): Ref => ({ host: "metaBranch", kind: "work", id });
  const edits: unknown[] = [];
  const lines: string[] = [];
  const current: WorkItem = { ...item, ref: ref("A-2"), blockedBy: [ref("A-1")] };
  const meta: Host = {
    info: { id: "metaBranch", capabilities: new Set(["write"]), machine: "laptop-a", whoami: async () => ({ id: "me", name: "me" }) },
    work: { getWork: async () => current } as unknown as Host["work"],
    write: {
      async editWork(work, patch) { edits.push(patch); return { work, shared: "shared", conflict: false }; },
      async appendLog(work, line) { lines.push(`${line.kind} ${JSON.stringify(line.fields)}`); return { work, shared: "shared", conflict: false }; },
    },
  };
  const store = openStore(":memory:");
  const actions = createHostActions({ host: meta, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  assert.equal(actions.addBlockers, undefined);
  assert.deepEqual(actions.keepsLog, { writer: "scopesoup@laptop-a" });
  await actions.appendLog(ref("A-2"), "blocked", { on: ["A-1", "A-3"], after: 0 });
  await actions.appendLog(ref("A-2"), "blocked", { on: [], after: 1 });
  assert.deepEqual(edits, []);
  assert.deepEqual(lines, ['blocked {"on":["A-1","A-3"],"after":0}', 'blocked {"on":[],"after":1}']);
  await actions.readBack!(ref("A-2"));
  assert.equal(store.get<WorkItem>(ref("A-2"))?.ref.id, "A-2");
  assert.equal(world().actions.keepsLog, undefined);
});

test("an accepted rewrite replaces the GitHub issue's body, made inert; another host's item and a host without the write are left alone", async () => {
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const bodies: { work: Ref; body: string }[] = [];
  const host: Host = {
    info: { id: "github", capabilities: new Set(["write"]), whoami: async () => ({ id: "me", name: "me" }) },
    write: { async editWork(work, patch) { bodies.push({ work, body: patch.body ?? "" }); return { work, shared: "shared", conflict: false }; } },
  };
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store: openStore(":memory:") });
  assert.equal(await actions.replaceDescription!(item.ref, "Fixes #3. Ask @robin."), true);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]!.work.id, "7");
  assert.doesNotMatch(bodies[0]!.body, /Fixes #3|@robin/);
  assert.equal(bodies[0]!.body.replaceAll("\u200b", ""), "Fixes #3. Ask @robin.");
  assert.equal(await actions.replaceDescription!({ host: "metaBranch", kind: "work", id: "A-1" }, "Text."), false);
  assert.equal(bodies.length, 1);
  assert.equal(world().actions.replaceDescription, undefined);
});

test("the board's edit of a GitHub Item makes the new description and verification inert, and leaves the rest as given", async () => {
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const patches: WorkPatch[] = [];
  const host: Host = {
    info: { id: "github", capabilities: new Set(["write"]), whoami: async () => ({ id: "me", name: "me" }) },
    write: { async editWork(work, patch) { patches.push(patch); return { work, shared: "shared", conflict: false }; } },
  };
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store: openStore(":memory:") });
  assert.equal(await actions.editItem!(item.ref, { title: "Tides", body: "Fixes #3.", verification: "Ask @robin.", priority: "minor" }), true);
  assert.equal(patches[0]!.title, "Tides");
  assert.equal(patches[0]!.priority, "minor");
  assert.doesNotMatch(`${patches[0]!.body} ${patches[0]!.verification}`, /Fixes #3|@robin/);
  assert.equal(await actions.editItem!(item.ref, { verification: null }), true);
  assert.deepEqual(patches[1], { verification: null });
  assert.equal(await actions.editItem!({ host: "metaBranch", kind: "work", id: "A-1" }, { title: "X" }), false);
  assert.equal(patches.length, 2);
  assert.equal(world().actions.editItem, undefined);
});

test("on the meta branch the labels a triage may propose are every label the host's items have; none where writes are off", async () => {
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const store = openStore(":memory:");
  const meta = (id: string, labels: string[]): WorkItem => ({ ...item, ref: { host: "metaBranch", kind: "work", id }, labels });
  store.put(meta("A-1", ["question", "bug"]), "sync", T0);
  store.put(meta("A-2", ["Bug", "harbour"]), "sync", T0);
  const ok = async () => ({ work: item.ref, shared: "local" as const, conflict: false });
  const host: Host = { info: { id: "metaBranch", capabilities: new Set(["write"]), whoami: async () => ({ id: "me", name: "me" }) }, write: { editWork: ok, appendLog: ok } };
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  assert.deepEqual(await actions.repoLabels!({ host: "metaBranch", kind: "work", id: "A-1" }), [{ name: "bug" }, { name: "harbour" }, { name: "question" }]);
  assert.equal(await actions.repoLabels!(item.ref), null);
  assert.equal(createHostActions({ host: { info: host.info }, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store }).repoLabels, undefined);
});


// The answer is several requests: the comment, a read that it counts, the label off. One that is on the host counts, whatever failed.
for (const [name, make] of [["GitHub", githubWorld], ["Jira Cloud", () => jiraWorld("cloud")], ["Jira Data Center", () => jiraWorld("datacenter")]] as const) {
  test(`an answer that reached ${name} counts though a later request failed or its reply was lost (#588)`, async () => {
    const config = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
    if (!config.ok) assert.fail(config.errors.join("\n"));
    for (const how of ["label stays", "label's reply lost", "post's reply lost", "not posted", "read-back fails too", "not posted, an old answer in the store, read-back fails", "answered on the host first"] as const) {
      const w = make();
      const store = openStore(":memory:");
      const actions = createHostActions({ host: w.machine("laptop-a").host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config.config, store });
      const asked = await actions.askQuestions!(w.ref, [{ question: "Round up or down?", options: ["up", "down"], parked: "needs-decision", step: "implement" }]);
      const to = asked!.ids[0]!;
      if (how === "label stays") w.fails("label off", 500);
      if (how === "label's reply lost") w.fails("label off", 502, "applied");
      if (how === "post's reply lost") w.fails("post", 502, "applied");
      if (how === "not posted") w.fails("post", 500);
      if (how === "not posted, an old answer in the store, read-back fails") {
        w.fails("post", 500);
        w.before("post", async () => w.fails("read issue", 500));
        const old = store.get<WorkItem>(w.ref)!;
        store.put({ ...old, answers: [{ subject: w.ref, answer: "up", by: "Ada", at: T0, to }] }, "sync", T0);
        await assert.rejects(() => actions.answerQuestion!(w.ref, to, { answer: "up", by: "Ada" }), `${how}: only a read of the host says that it is there`);
        store.close();
        continue;
      }
      if (how === "read-back fails too") {
        w.fails("label off", 500);
        w.before("label off", async () => w.fails("read issue", 500));
      }
      if (how === "answered on the host first") await w.says("robin", "A1: down");
      const send = () => actions.answerQuestion!(w.ref, to, { answer: "up", by: "Ada" });
      const known = () => (store.get<WorkItem>(w.ref)?.answers ?? []).map((each) => each.answer);
      const failures = () => store.eventsAfter(0, 1000).filter((event) => event.kind === "orchestrator.host_write_failed").length;
      if (how === "not posted") {
        await assert.rejects(send, how);
        assert.deepEqual(known(), [], how);
        assert.deepEqual(await send(), { open: 0 }, `${how}: sent again, it goes through`);
        assert.deepEqual(known(), ["up"], how);
      } else if (how === "read-back fails too") {
        await assert.rejects(send, `${how}: not known to be there, so not said to be`);
        assert.deepEqual(known(), [], how);
        await assert.rejects(send, AlreadyAnswered, how);
        assert.deepEqual(known(), ["up"], `${how}: a second try finds it`);
      } else if (how === "post's reply lost" && name !== "GitHub") {
        // Jira's mark of an answer is a second request, never sent: the comment is a plain one, so the refusal is true. Sent again, it counts.
        await assert.rejects(send, how);
        assert.deepEqual(known(), [], how);
        assert.deepEqual(await send(), { open: 0 }, how);
        assert.deepEqual(known(), ["up"], how);
      } else if (how === "answered on the host first") {
        await assert.rejects(send, AlreadyAnswered, how);
        assert.deepEqual(known(), ["down"], `${how}: the refusal brings the answer that stands`);
      } else {
        assert.deepEqual(await send(), { open: 0 }, how);
        assert.deepEqual(known(), ["up"], how);
        assert.equal(failures(), 1, `${how}: what failed is an event`);
      }
      store.close();
    }
  });
}
