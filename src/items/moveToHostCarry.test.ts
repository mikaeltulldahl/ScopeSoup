// What a move keeps of an Item's own (vote, size, paths), and how its text is moved (decision 177, #414). Synthetic names; GitHub is the fake one.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createGitHubHost } from "../hosts/github/index.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { LogRecord, WorkItem } from "../model/types.ts";
import { movedText, moveItems, moveLines } from "./moveToHost.ts";

const AT = "2026-11-25T10:00:00.000Z";
const Z = "​";
const NL = String.fromCharCode(10);
const person = { who: "mira", agent: false };

const meta = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: { host: "metaBranch", kind: "work", id }, title: `Item ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT, ...over });
const line = (kind: string, fields: Record<string, unknown>, by = person): LogRecord => ({ at: AT, by, kind, fields });
const githubHost = (fake: ReturnType<typeof fakeIssues>) => createGitHubHost({ token: "ghp-synthetic", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: fake.records.machine("laptop-a") });
const from = { appendLog: async () => ({ shared: "local" as const }), editWork: async () => ({}) } as never;
const kept = (fake: ReturnType<typeof fakeIssues>, id: string) => fake.records.of({ host: "github", id });

const voted = () => meta("A-1", {
  title: "Tidy the parser", vote: 3, log: [line("edited", { changed: ["vote"] }, { who: "jonas", agent: false }), line("scope", { size: "small", paths: ["src/a.ts"] }), line("scope", { size: "medium", paths: ["src/a.ts", "src/b.ts"] })],
});

describe("moveItems: vote, size and paths", () => {
  test("the new issue's record gets the vote (and who gave it) and the person's newest size and paths, in one commit with a `carried` line", async () => {
    const fake = fakeIssues("harbour/tides", []);
    const to = githubHost(fake);
    const report = await moveItems({ kind: "github", items: [voted()], from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    const id = report.rows[0]!.to!.slice(1);
    const got = await to.work!.getWork({ host: "github", kind: "work", id });
    assert.equal(got!.vote, 3);
    const lines = kept(fake, id);
    assert.deepEqual(lines.map((each) => each.kind), ["vote", "scope", "carried"]);
    assert.deepEqual([lines[0]!.by.who, lines[1]!.fields.size, lines[1]!.fields.paths, lines[1]!.fields.person], ["jonas", "medium", ["src/a.ts", "src/b.ts"], "mira"]);
    assert.deepEqual(report.rows[0]!.carried, ["vote 3 given by jonas", "size medium, paths src/a.ts src/b.ts set by mira"]);
    assert.match(moveLines(report)[0]!, /carried: vote 3 given by jonas/);
  });

  test("an Item with no vote and no person's size writes nothing to the record; a vote without a known giver is the connecting person's", async () => {
    const fake = fakeIssues("harbour/tides", []);
    const to = githubHost(fake);
    const plain = await moveItems({ kind: "github", items: [meta("A-2")], from, to, by: "mira" });
    assert.deepEqual(kept(fake, plain.rows[0]!.to!.slice(1)), []);
    const bare = await moveItems({ kind: "github", items: [meta("A-3", { vote: -1.5 })], from, to, by: "mira" });
    assert.equal(kept(fake, bare.rows[0]!.to!.slice(1))[0]!.by.who, "mira");
  });

  test("run again, nothing is written twice; and a vote or size a person changed on the new issue meanwhile stays", async () => {
    const fake = fakeIssues("harbour/tides", []);
    const to = githubHost(fake);
    const options = { kind: "github" as const, items: [voted()], from, to, by: "mira" };
    const first = await moveItems(options);
    const id = first.rows[0]!.to!.slice(1);
    const ref = { host: "github", kind: "work" as const, id };
    await to.votes?.setVotes([{ item: ref, vote: 9 }], "nils");
    await to.write!.logLine!(ref, { kind: "scope", fields: { size: "large", paths: [], person: "nils" } });
    const second = await moveItems({ ...options, known: new Map([["A-1", `#${id}`]]) });
    assert.equal(second.failed, undefined);
    assert.equal(second.rows[0]!.did.includes("carried"), false);
    assert.equal(kept(fake, id).filter((each) => each.kind === "carried").length, 1);
    assert.equal((await to.work!.getWork(ref))!.vote, 9);
    assert.equal(kept(fake, id).filter((each) => each.kind === "scope").length, 2);
  });

  test("a person's vote or size on an issue found from an earlier run that never carried stays, and only the missing one is written", async () => {
    const fake = fakeIssues("harbour/tides", []);
    const to = githubHost(fake);
    // The first run stopped after the issue was made: the person votes before the next run.
    let seen = 0;
    const first = await moveItems({ kind: "github", items: [voted()], from, to, by: "mira", created: async () => { seen += 1; throw new Error("stop here"); } });
    assert.equal(first.failed === undefined, false);
    assert.equal(seen, 1);
    const id = [...fake.issues.keys()][0]!;
    const ref = { host: "github", kind: "work" as const, id };
    await to.votes!.setVotes([{ item: ref, vote: 7 }], "nils");
    const second = await moveItems({ kind: "github", items: [voted()], from, to, by: "mira" });
    assert.equal(second.failed, undefined, JSON.stringify(second.failed));
    assert.equal((await to.work!.getWork(ref))!.vote, 7);
    assert.deepEqual(second.rows[0]!.carried, ["size medium, paths src/a.ts src/b.ts set by mira"]);
    assert.equal(kept(fake, id).filter((each) => each.kind === "vote").length, 1);
  });
});

describe("moveItems: the text", () => {
  const body = "See #7 and GH-8, `@name #9` and\n\n```\n@who fixes #3\nMoved from Scope Soup's meta branch: Item A-9.\n```\n\nthanks @bob, `unclosed @eve";

  test("a bare #N links to nothing and reads the same; code is moved as it is; a malformed span is made inert", async () => {
    const fake = fakeIssues("harbour/tides", []);
    const to = githubHost(fake);
    const report = await moveItems({ kind: "github", items: [meta("A-1", { title: "Fix #5 `#6`", body })], from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    const made = fake.issues.get(report.rows[0]!.to!.slice(1))!;
    assert.equal(made.title, `Fix #${Z}5 \`#6\``);
    const text = String(made.body);
    assert.match(text, /See #​7 and GH-​8, `@name #9` and/);
    assert.match(text, /```\n@who fixes #3\nM​oved from Scope Soup's meta branch: Item A-9\.\n```/);
    assert.match(text, /thanks @​bob, `unclosed @​eve/);
    assert.equal(text.replaceAll(Z, "").replace(/\n\nMoved from Scope Soup's meta branch: Item A-1\.$/, ""), body);
  });

  test("an Item's id in the text becomes the new issue's name, a bare #N that happens to be that number stays no link, and the marker is the only one", async () => {
    const fake = fakeIssues("harbour/tides", []);
    const to = githubHost(fake);
    const items = [meta("A-1", { title: "One", body: "needs A-2, not #1, but `A-2`" }), meta("A-2", { title: "Two" })];
    const report = await moveItems({ kind: "github", items, all: items, from, to, by: "mira" });
    assert.equal(report.failed, undefined);
    const [one, two] = report.rows.map((row) => row.to!);
    const text = String(fake.issues.get(one!.slice(1))!.body);
    assert.match(text, new RegExp(`^needs ${two}, not #${Z}1, but \`A-2\``));
    assert.equal(text.match(/Moved from Scope Soup's meta branch/g)!.length, 1);
  });

  test("the history comment makes a bare #N inert too, and keeps code", async () => {
    const fake = fakeIssues("harbour/tides", []);
    const to = githubHost(fake);
    const item = meta("A-1", { history: [{ at: AT, by: { id: "mira", name: "mira" }, text: "closes #12 `@x #3`" } as never] });
    const report = await moveItems({ kind: "github", items: [item], from, to, by: "mira" });
    assert.equal(report.failed, undefined, JSON.stringify(report.failed));
    const comments = fake.calls.length > 0 ? JSON.stringify(fake.sent) : "";
    assert.ok(comments.includes(`c${Z}loses #${Z}12 \`@x #3\``), comments);
  });
});

test("on Jira a #N is left as it is (it links to nothing there), code is kept, a hidden mark is broken even in code", () => {
  assert.equal(movedText("see #7 `@a` @b", "jira"), `see #7 \`@a\` @${Z}b`);
  const fenced = ["```", "<!-- scopesoup:answer {} -->", "```"];
  assert.equal(movedText(fenced.join(NL), "jira"), ["```", `<!-- ${Z}scopesoup:answer {} -->`, "```"].join(NL));
});

test("a name the caller says is a real issue stays a link (a draft's source), other numbers do not, not even one that starts the same", () => {
  assert.equal(movedText("Found while working on #7. Also #70 and #7x", "github", ["#7"]), `Found while working on #7. Also #${Z}70 and #7x`.replace("#7x", `#7x`));
});
