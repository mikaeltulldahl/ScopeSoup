// What a move keeps of an Item's priority and labels, in every direction (decision 189): meta branch to GitHub and to Jira, and each back.
// Fakes only; names and texts are synthetic.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createClient } from "../hosts/github/client.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { createGitHubHost } from "../hosts/github/index.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { WorkItem } from "../model/types.ts";
import { fakeMeta } from "./fakeMeta.ts";
import { readIssues } from "./githubImport.ts";
import { githubOldHost, fromGitHub, fromJira, jiraOldHost, moveBack } from "./moveToMeta.ts";
import { keepBackLines, keepLines, keptBack, keptOf } from "./moveKeeps.ts";
import { moveItems, moveLines } from "./moveToHost.ts";
import { keepPreview } from "../server/connect.ts";

const AT = "2026-11-25T10:00:00.000Z";
const m = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: { host: "metaBranch", kind: "work", id }, title: `Item ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT, ...over });
const from = { appendLog: async () => ({ shared: "local" as const }), editWork: async () => ({}) } as never;
const names = (labels: unknown[]): string[] => labels.map((label) => (typeof label === "string" ? label : (label as { name: string }).name)).sort();
const githubHost = (fake: ReturnType<typeof fakeIssues>) => createGitHubHost({ token: "ghp-synthetic", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a") });
const tagged = (id: string) => m(id, { labels: ["bug", "needs review", "scopesoup:needs-decision", "priority:odd", "scopesoup-needs-decision"], priority: "major", backlog: true });

describe("what a move to a host keeps, in words", () => {
  test("labels: Scope Soup's own are never copied; GitHub drops what it would read as a priority and what is too long; Jira turns a space into a dash", () => {
    const long = "x".repeat(51);
    const github = keptOf("github", { labels: ["bug", "BUG", "scopesoup:todo", "priority:major", long], priority: "minor" });
    assert.deepEqual([github.labels, github.priority], [["bug"], "minor"]);
    assert.equal(github.notes.length, 3);
    assert.match(github.notes.join("|"), /label scopesoup:todo is Scope Soup's own bookkeeping/);
    assert.match(github.notes.join("|"), /label priority:major would be read as the priority on GitHub/);
    assert.match(github.notes.join("|"), /longer than the 50 characters/);
    const jira = keptOf("jira", { labels: ["needs review", "needs-review", "scopesoup-needs-decision", "ui"] });
    assert.deepEqual(jira.labels, ["needs-review", "ui"]);
    assert.deepEqual(jira.notes, ["label scopesoup-needs-decision is Scope Soup's own bookkeeping, so it is not copied", 'label "needs review" becomes "needs-review" (Jira labels hold no spaces)'].sort((a, b) => jira.notes.indexOf(a) - jira.notes.indexOf(b)));
  });

  test("the preview names the labels that are new, what goes along, and each Item's losses", () => {
    const lines = keepLines("github", [tagged("A-1"), m("A-2", { labels: ["bug"] })], { labels: ["bug", "Bug"] });
    assert.match(lines[0]!, /^Priority and labels go along: the priority as the label priority:<name>/);
    assert.match(lines[1]!, /^New labels on the repository \(made when the first issue gets them\): needs review, priority:major\.$/);
    assert.match(lines[2]!, /^Not kept as they were: A-1: label scopesoup:needs-decision is Scope Soup's own/);
    const jira = keepLines("jira", [tagged("A-1")], { priorities: { minor: "Low" }, labels: [] });
    assert.match(jira.join("\n"), /New labels on Jira \(a label exists by being used\): bug, needs-review, priority:odd\./);
    assert.match(jira.join("\n"), /A-1: priority major is not kept: this Jira has no priority that host\.priorities maps to it/);
    assert.deepEqual(keepLines("github", [m("A-3")]), [], "nothing to say when there is nothing");
  });

  test("moving back: priority labels and Scope Soup's own are not labels; an unknown priority name is said", () => {
    const github = keptBack("github", { id: "#1", labels: ["charts", "priority:minor", "priority:critical", "priority:soon", "scopesoup:todo", "a,b"] });
    assert.deepEqual([github.labels, github.priority], [["charts", "a b"], "critical"]);
    assert.equal(github.notes.length, 4);
    const jira = keptBack("jira", { id: "DEMO-1", labels: ["scopesoup-needs-decision", "ui"], unmappedPriority: "Urgent" });
    assert.deepEqual([jira.labels, jira.priority], [["ui"], undefined]);
    assert.match(keepBackLines("jira", [{ id: "DEMO-1", labels: ["ui"], unmappedPriority: "Urgent" }]).join(""), /DEMO-1: priority "Urgent" is not one of Scope Soup's/);
    assert.deepEqual(keepBackLines("github", [{ id: "#2", labels: [] }]), []);
  });
});

describe("meta branch to GitHub", () => {
  test("priority is its label, labels are labels; Scope Soup's own and the unreadable ones are said; found again after an interruption, nothing is doubled", async () => {
    const fake = fakeIssues("harbour/tides", []);
    const to = githubHost(fake);
    fake.labels.add("bug");
    // The first run stops once the issue is made, before anything else.
    const first = await moveItems({ kind: "github", items: [tagged("A-1")], from, to, by: "mira", created: async () => { throw new Error("stop here"); } });
    assert.ok(first.failed);
    const id = [...fake.issues.keys()][0]!;
    assert.deepEqual(names(fake.issues.get(id)!.labels), ["bug", "needs review", "priority:major"]);
    const second = await moveItems({ kind: "github", items: [tagged("A-1")], from, to, by: "mira", known: new Map([["A-1", `#${id}`]]) });
    assert.equal(second.failed, undefined, JSON.stringify(second.failed));
    assert.equal(fake.issues.size, 1, "not made twice");
    assert.deepEqual(names(fake.issues.get(id)!.labels), ["bug", "needs review", "priority:major"], "not doubled, not lost");
    assert.equal(second.rows[0]!.skipped?.length, 3, "what is not kept is said on the run that finishes it too");
    assert.match(moveLines(second)[0]!, /left out: label scopesoup:needs-decision is Scope Soup's own bookkeeping/);
    // The label GitHub did not have is made with Scope Soup's look for a priority, a plain one for the Item's own.
    assert.ok(fake.labels.has("priority:major") && fake.labels.has("needs review"));
    // A fresh move in one run says what it kept.
    const third = await moveItems({ kind: "github", items: [m("A-2", { labels: ["bug"], priority: "blocker", backlog: true })], from, to, by: "mira" });
    assert.equal(third.rows[0]!.kept, "priority blocker, labels bug");
    assert.deepEqual(names(fake.issues.get(third.rows[0]!.to!.slice(1))!.labels), ["bug", "priority:blocker"]);
    const back = await to.work!.getWork({ host: "github", kind: "work", id: third.rows[0]!.to!.slice(1) });
    assert.equal(back!.priority, "blocker", "GitHub reads it back as its own");
  });

  test("the preview reads the repository's labels, and says which are new", async () => {
    const fake = fakeIssues("harbour/tides", []);
    fake.labels.add("bug");
    const lines = await keepPreview("github", { host: { kind: "github", repo: "harbour/tides", write: true } }, { env: { SCOPESOUP_GITHUB_TOKEN: "ghp-synthetic" }, fetchImpl: fake.fetch, githubApi: ISSUES_API }, undefined, [m("A-1", { labels: ["bug", "ui"], priority: "major" })]);
    assert.match(lines.join("\n"), /New labels on the repository \(made when the first issue gets them\): ui, priority:major\./);
  });
});

describe("meta branch to Jira", () => {
  test("priority by the site's name, labels without spaces; the rerun finds the issue and doubles nothing", async () => {
    const { fake, host } = writable("cloud");
    const before = fake.issues.size;
    const first = await moveItems({ kind: "jira", items: [tagged("A-1")], from, to: host, by: "mira", created: async () => { throw new Error("stop here"); } });
    assert.ok(first.failed);
    const key = [...fake.issues.keys()].slice(before)[0]!;
    assert.deepEqual([fake.issues.get(key)!.fields.priority?.name, [...fake.issues.get(key)!.fields.labels ?? []].sort()], ["Medium", ["bug", "needs-review", "priority:odd"]]);
    const second = await moveItems({ kind: "jira", items: [tagged("A-1")], from, to: host, by: "mira", known: new Map([["A-1", key]]) });
    assert.equal(second.failed, undefined, JSON.stringify(second.failed));
    assert.equal(fake.issues.size, before + 1);
    assert.deepEqual([...fake.issues.get(key)!.fields.labels ?? []].sort(), ["bug", "needs-review", "priority:odd"]);
    assert.match(moveLines(second)[0]!, /label "needs review" becomes "needs-review" \(Jira labels hold no spaces\)/);
    const read = await host.work.getWork({ host: "jira", kind: "work", id: key });
    assert.equal(read!.priority, "major", "Jira reads it back as its own");
  });

  test("a scheme without the name: the move goes on, the Item has no priority there, and the preview and the report say so", async () => {
    const { fake, host } = writable("cloud", { fake: { priorities: ["High", "Medium", "Low"] } });
    const item = m("A-1", { priority: "blocker", labels: ["ui"] });
    const report = await moveItems({ kind: "jira", items: [item], from, to: host, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    const made = fake.issues.get(report.rows[0]!.to!)!;
    assert.deepEqual([made.fields.priority?.name, made.fields.labels], ["Medium", ["ui"]]);
    assert.match(report.rows[0]!.skipped!.join(" "), /priority blocker is not kept: this Jira has no priority that host.priorities maps to it/);
    assert.equal(report.rows[0]!.kept, "labels ui");
  });

  test("when the site's priorities cannot be read, a name Jira refuses is left off once and said, not a failure", async () => {
    const { fake, host } = writable("cloud", { fake: { priorities: ["High", "Medium", "Low"] } });
    fake.fail(/\/priority$/, 500, 20, "GET");
    const report = await moveItems({ kind: "jira", items: [m("A-1", { priority: "blocker" })], from, to: host, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    assert.match(report.rows[0]!.skipped!.join(" "), /priority blocker \(Jira refused the priority Highest/);
    assert.equal(fake.issues.get(report.rows[0]!.to!)!.fields.priority?.name, "Medium");
  });

  test("the preview names the labels Jira has not got, and the priority it cannot hold", async () => {
    const { fake, host } = writable("cloud", { fake: { priorities: ["High", "Medium", "Low"] } });
    fake.issues.get([...fake.issues.keys()][0]!)!.fields.labels = ["known"];
    const holds = await host.write!.holds!();
    assert.deepEqual(holds.priorities, { critical: "High", major: "Medium", minor: "Low" });
    const lines = keepLines("jira", [m("A-1", { labels: ["known", "fresh one"], priority: "blocker" })], holds);
    assert.match(lines.join("\n"), /New labels on Jira \(a label exists by being used\): fresh-one\./);
    assert.match(lines.join("\n"), /A-1: label "fresh one" becomes "fresh-one".*priority blocker is not kept/);
  });
});

describe("back to the meta branch", () => {
  test("from GitHub: the priority label is the priority, labels stay, Scope Soup's own do not come; a rerun makes nothing twice", async () => {
    const fake = fakeIssues("harbour/tides", [1]);
    Object.assign(fake.issues.get("1")!, { labels: [{ name: "charts" }, { name: "priority:critical" }, { name: "priority:major" }, { name: "scopesoup:todo" }, { name: "a,b" }] });
    const client = createClient({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch });
    const read = async () => fromGitHub(await readIssues(client, "none", 1000), "harbour/tides");
    const meta = fakeMeta("P");
    const options = { kind: "github" as const, source: "github:harbour/tides", to: meta, from: githubOldHost(client), close: false, by: "Ada" };
    const report = await moveBack({ ...options, items: await read() });
    assert.equal(report.failed, undefined);
    assert.deepEqual([meta.items.get("P-1")!.input.labels, meta.items.get("P-1")!.input.priority], [["charts", "a b"], "critical"]);
    await moveBack({ ...options, items: await read() });
    assert.equal(meta.items.size, 1);
  });

  test("from Jira: the priority by the scheme's names, labels stay, Scope Soup's own do not come, an unknown name is not a priority", async () => {
    const { fake, host } = writable("cloud");
    fake.issues.get("DEMO-1")!.fields.priority = { name: "High" };
    fake.issues.get("DEMO-1")!.fields.labels = ["ui", "scopesoup-needs-decision"];
    fake.issues.get("DEMO-3")!.fields.priority = { name: "Urgent" };
    const works = [(await host.work.getWork({ host: "jira", kind: "work", id: "DEMO-1" }))!, (await host.work.getWork({ host: "jira", kind: "work", id: "DEMO-3" }))!];
    assert.equal(works[1]!.unmappedPriority, "Urgent");
    const items = fromJira(works, new Map(), "https://jira.example.test");
    const meta = fakeMeta("P");
    const report = await moveBack({ kind: "jira", source: items[0]!.source, items, to: meta, from: jiraOldHost(host as never), close: false, by: "Ada" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    assert.deepEqual([meta.items.get("P-1")!.input.labels, meta.items.get("P-1")!.input.priority], [["ui"], "critical"]);
    assert.equal(meta.items.get("P-2")!.input.priority, undefined);
  });
});

describe("two steps: GitHub, the meta branch, Jira", () => {
  test("only what the last host cannot hold is lost", async () => {
    const fake = fakeIssues("harbour/tides", [1]);
    Object.assign(fake.issues.get("1")!, { labels: [{ name: "charts" }, { name: "needs review" }, { name: "priority:minor" }] });
    const client = createClient({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch });
    const meta = fakeMeta("P");
    await moveBack({ kind: "github", source: "github:harbour/tides", items: fromGitHub(await readIssues(client, "none", 1000), "harbour/tides"), to: meta, from: githubOldHost(client), close: false, by: "Ada" });
    const input = meta.items.get("P-1")!.input;
    assert.deepEqual([input.labels, input.priority], [["charts", "needs review"], "minor"]);
    const { fake: jira, host } = writable("cloud");
    const report = await moveItems({ kind: "jira", items: [m("P-1", { labels: input.labels ?? [], ...(input.priority ? { priority: input.priority } : {}) })], from, to: host, by: "mira" });
    assert.equal(report.failed, undefined);
    const made = jira.issues.get(report.rows[0]!.to!)!;
    assert.deepEqual([made.fields.priority?.name, [...(made.fields.labels ?? [])].sort()], ["Low", ["charts", "needs-review"]]);
    assert.equal(report.rows[0]!.skipped?.length, 1, "only the space is named");
  });
});
