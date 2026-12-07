// The item commands on a Jira host, Cloud and Data Center, against the fake Jira: Robin works with her own token, and Scope
// Soup's server host (another token) reads what she did. All names and texts are synthetic.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { HostSettings } from "../hostSetup.ts";
import type { JiraHost } from "../hosts/jira/index.ts";
import type { JiraUser } from "../hosts/jira/rest.ts";
import { COMMENT_PROPERTY } from "../hosts/jira/conventions.ts";
import type { Writable } from "../hosts/jira/testHost.ts";
import { writable } from "../hosts/jira/testHost.ts";
import { personOf } from "../core/turns.ts";
import { findHandbacks } from "../orchestrator/handback.ts";
import type { CliDeps } from "./cli.ts";
import { runItemCli } from "./cli.ts";
import { execFileSyncRetrying } from "../hosts/spawnRetry.ts";
import { fixedBranches } from "./remoteBranch.ts";
import type { Backend } from "./service.ts";
import { assignItem, claimItem, createItem, handBackItem, listItems, Refused, releaseItem } from "./service.ts";

const cleanups: (() => void)[] = [];
after(() => {
  for (const cleanup of cleanups) cleanup();
});

const SHA = "b".repeat(40);
const UNTIL = "2026-11-21T11:00:00.000Z";

/** Robin's commands straight on her host, as `item` builds them on Jira. */
async function robinBackend(w: Writable): Promise<{ host: JiraHost; backend: Backend }> {
  const host = w.robin();
  const me = await host.info.whoami();
  const backend: Backend = {
    kind: "jira", host: host.info.id, who: me.id, name: me.name, work: host.work, write: host.write!, now: () => new Date(w.clock.ms), mainBranch: "main",
    branches: fixedBranches(() => ({ state: "ready", sha: SHA, ahead: 1 })),
    agentClaim: host.agentClaim!,
  };
  return { host, backend };
}

/** An agent's claim from the machine `desk`, as the records get it, whoever is assigned. */
const deskClaims = async (w: Writable, id: string): Promise<void> => void (await w.records.machine("desk").append([{ item: w.ref(id), kind: "claimed", by: { who: "scopesoup", agent: true }, fields: { until: UNTIL } }]));

/** A hand-back comment written straight into the fake, as `author`, with its property. */
function forgeHandback(w: Writable, deployment: "cloud" | "datacenter", id: string, author: JiraUser, fields: { sha?: string; branch?: string } = {}): void {
  (w.fake.comments["DEMO-5"] ??= []).push({ id, author, created: new Date(w.clock.ms += 1000).toISOString().replace("Z", "+0000"), body: deployment === "cloud" ? { version: 1, type: "doc", content: [] } : "Handed back" });
  w.fake.commentProperties[id] = { [COMMENT_PROPERTY]: { v: 1, kind: "handback", sha: fields.sha ?? SHA, branch: fields.branch ?? "scopesoup/DEMO-5" } };
}

/** A configuration file whose host is the fake Jira of `w`, and the command line with Robin's host in place of the real one. */
function cli(w: Writable, deployment: "cloud" | "datacenter", over: Partial<CliDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "scopesoup-jira-items-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "scopesoup.config.json");
  const site = deployment === "cloud" ? "https://example.atlassian.net" : "https://jira.example.test";
  // The project's shared settings, with the Jira host, on its meta ref; this machine's own file names the email on Cloud.
  const repo = join(root, "project");
  execFileSyncRetrying("git", ["init", "--quiet", "-b", "main", repo], { windowsHide: true });
  const put = (args: string[], input: string): string => execFileSyncRetrying("git", args, { cwd: repo, input, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }).toString("utf8").trim();
  const shared = put(["hash-object", "-w", "--stdin"], JSON.stringify({ project: "demo", host: { kind: "jira", site, project: "DEMO", deployment, write: true } }) + "\n");
  const format = put(["hash-object", "-w", "--stdin"], "1\n");
  const folder = put(["mktree"], `100644 blob ${shared}\tsettings.json\n`);
  const tree = put(["mktree"], `100644 blob ${format}\tformat\n040000 tree ${folder}\tsettings\n`);
  put(["update-ref", "refs/scopesoup/meta", put(["-c", "user.name=Robin", "-c", "user.email=robin@example.invalid", "commit-tree", tree, "-m", "Settings"], "")], "");
  writeFileSync(file, JSON.stringify({ machineName: "robins-laptop", repoPath: repo, ...(deployment === "cloud" ? { jira: { email: "robin.person@example.test" } } : {}) }));
  const out: string[] = [];
  const err: string[] = [];
  const settings: HostSettings[] = [];
  const deps: CliDeps = {
    env: { SCOPESOUP_CONFIG: file }, cwd: repo, home: null, out: (line) => out.push(line), err: (line) => err.push(line),
    makeHosts: (given) => (settings.push(given), [w.robin()]), now: () => new Date(w.clock.ms), remoteUrlOf: () => "", ...over,
  };
  return { out, err, settings, run: (...argv: string[]) => runItemCli(argv, deps) };
}

for (const deployment of ["cloud", "datacenter"] as const) {
  describe(`item commands on Jira ${deployment}`, { concurrency: 4 }, () => {
    test("new, claim, list and release from the command line: the assignee is Robin's hold", async () => {
      const w = writable(deployment);
      const c = cli(w, deployment);
      assert.equal(await c.run("new", "--title", "Sort the tide table", "--body", "Fixes the order, ask @robin.", "--priority", "critical", "--label", "data", "--claim"), 0, c.err.join("\n"));
      assert.equal(c.settings[0]?.records?.machine, "robins-laptop");
      assert.match(c.out.at(-1)!, /^Filed DEMO-7: Sort the tide table\. Note: Robin Example holds it; Scope Soup will not start it$/);
      const created = w.fake.issues.get("DEMO-7")!;
      assert.equal(created.fields.assignee?.displayName, "Robin Example");
      assert.equal(created.fields.priority?.name, "High");
      assert.deepEqual(created.fields.labels, ["data"]);
      // The text went out inert: the closing keyword and the mention are broken by a zero-width space.
      const description = JSON.stringify(created.fields.description);
      assert.ok(description.includes("F​ixes") || description.includes("F\\u200bixes"), description);
      assert.ok(!description.includes("@robin"), description);

      assert.equal(await c.run("list", "--mine"), 0, c.err.join("\n"));
      assert.match(c.out.at(-1)!, /^DEMO-7\s+todo\s+critical\s+held by Robin Example \(you\)\s+Sort the tide table$/);
      assert.equal(await c.run("claim", "demo-5"), 0, c.err.join("\n"));
      assert.match(c.out.at(-1)!, /^Robin Example holds DEMO-5 "Colour the cards" \(assigned on Jira\)\. Scope Soup will not start it\.$/);
      assert.equal(await c.run("claim", "DEMO-5"), 0);
      assert.match(c.out.at(-1)!, /is already yours/);
      assert.equal(await c.run("release", "DEMO-5", "--note", "Not today."), 0, c.err.join("\n"));
      assert.equal(w.fake.issues.get("DEMO-5")!.fields.assignee, null);
      assert.match(JSON.stringify(w.fake.comments["DEMO-5"]?.at(-1)?.body), /Released by Robin Example: Not today\./);
      assert.equal(await c.run("list", "--free"), 0);
      assert.ok(c.out.some((line) => /^DEMO-5\s+todo\s+minor\s+free\s+Colour the cards$/.test(line)), c.out.join("\n"));

      assert.equal(await c.run("claim", "DEMO-5", "--as", "Kim"), 1);
      assert.match(c.err.at(-1)!, /On Jira the item is held by the token's account, Robin Example; --as Kim cannot hold it\./);
      assert.equal(await c.run("claim", "five"), 1);
      assert.match(c.err.at(-1)!, /"five" is not a Jira issue key/);
    });

    test("Robin gives an issue to Jonas, then to Mira: the assignee changes and a comment says who gave it to whom (#370)", async () => {
      const jonas: JiraUser = deployment === "cloud" ? { accountId: "000000:jonas-0003", displayName: "Jonas Example" } : { name: "jonas", key: "JIRAUSER10003", displayName: "Jonas Example" };
      const mira: JiraUser = deployment === "cloud" ? { accountId: "000000:mira-0004", displayName: "Mira Example" } : { name: "mira", key: "JIRAUSER10004", displayName: "Mira Example" };
      const id = (user: JiraUser): string => (deployment === "cloud" ? user.accountId! : user.name!);
      const w = writable(deployment, { people: [jonas, mira] });
      const { backend } = await robinBackend(w);
      assert.match((await assignItem(backend, "DEMO-5", { id: id(jonas), name: "Jonas Example" })).message, /Robin Example gave DEMO-5 "Colour the cards" to Jonas Example\. Scope Soup will not start it\./);
      assert.equal(w.fake.issues.get("DEMO-5")!.fields.assignee?.displayName, "Jonas Example");
      assert.match(JSON.stringify(w.fake.comments["DEMO-5"]?.at(-1)?.body), /Assigned to Jonas Example by Robin Example\./);
      assert.deepEqual((await listItems(backend, {})).filter((row) => row.id === "DEMO-5").map((row) => [row.holder, row.mine]), [["Jonas Example", false]]);
      await assignItem(backend, "DEMO-5", { id: id(mira), name: "Mira Example" });
      assert.equal(w.fake.issues.get("DEMO-5")!.fields.assignee?.displayName, "Mira Example");
      assert.match(JSON.stringify(w.fake.comments["DEMO-5"]?.at(-1)?.body), /Assigned to Mira Example by Robin Example, in place of Jonas Example\./);
      await releaseItem(backend, "DEMO-5");
      assert.equal(w.fake.issues.get("DEMO-5")!.fields.assignee, null);
      // From the command line, by the name people read: Jira says who that is.
      const c = cli(w, deployment);
      assert.equal(await c.run("assign", "DEMO-5", "--to", "Jonas Example"), 0, c.err.join("\n"));
      assert.equal(w.fake.issues.get("DEMO-5")!.fields.assignee?.displayName, "Jonas Example");
      assert.equal(await c.run("assign", "DEMO-5", "--to", "Nobody Known"), 1);
      assert.match(c.err.at(-1)!, /"Nobody Known" is not a person Jira can assign items to/);
      assert.equal(await c.run("assign", "DEMO-5"), 1);
      assert.match(c.err.at(-1)!, /Name who gets it/);
      // Robin gives it to himself, by the name people read.
      assert.equal(await c.run("assign", "DEMO-5", "--to", "Robin Example"), 0, c.err.join("\n"));
      assert.equal(w.fake.issues.get("DEMO-5")!.fields.assignee?.displayName, "Robin Example");
      await releaseItem(backend, "DEMO-5");
      // An agent's claim refuses it, as it refuses a claim.
      assert.deepEqual(await w.write.claim!(w.ref("DEMO-3"), { until: UNTIL }), { won: true });
      await assert.rejects(assignItem(backend, "DEMO-3", { id: id(jonas) }), (error) => error instanceof Refused && /an agent that is working on it/.test(error.message));
    });

    test("an agent's claim, written by the server's token, refuses Robin's claim and release", async () => {
      const w = writable(deployment);
      assert.deepEqual(await w.write.claim!(w.ref("DEMO-5"), { until: UNTIL }), { won: true });
      const { backend } = await robinBackend(w);
      await assert.rejects(claimItem(backend, "DEMO-5"), (error) => error instanceof Refused && /held by scopesoup on laptop-a, an agent that is working on it/.test(error.message));
      await assert.rejects(releaseItem(backend, "DEMO-5"), (error) => error instanceof Refused && /an agent that is working on it/.test(error.message));
      assert.equal(w.fake.issues.get("DEMO-5")!.fields.assignee, null);
      assert.deepEqual((await listItems(backend, {})).filter((row) => row.id === "DEMO-5").map((row) => [row.holder, row.holderKind]), [["scopesoup on laptop-a", "agent"]]);
      // And the server's own claim sees Robin's assignee first: the agent does not take an issue she holds.
      await claimItem(backend, "DEMO-3");
      assert.equal((await w.write.claim!(w.ref("DEMO-3"), { until: UNTIL })).won, false);
    });

    test("an agent's claim that lands just before Robin's assignee shows stands: she is unassigned again", async () => {
      const w = writable(deployment);
      const robin = w.robin();
      const setAssignees: NonNullable<typeof robin.write>["setAssignees"] = async (ref, add, remove) => {
        if (add.length > 0) await deskClaims(w, "DEMO-5");
        return robin.write!.setAssignees!(ref, add, remove);
      };
      const c = cli(w, deployment, { makeHosts: () => [{ ...robin, write: { ...robin.write, setAssignees } }] });
      assert.equal(await c.run("claim", "DEMO-5"), 1);
      assert.match(c.err.at(-1)!, /DEMO-5 "Colour the cards" was taken by scopesoup on desk first, an agent that is working on it\. It is not yours\./);
      assert.equal(w.fake.issues.get("DEMO-5")!.fields.assignee, null);
    });

    test("while the agents' claims cannot be fetched Robin takes nothing and gives nothing away, and the assignee is as before", async () => {
      const jonas: JiraUser = deployment === "cloud" ? { accountId: "000000:jonas-0003", displayName: "Jonas Example" } : { name: "jonas", key: "JIRAUSER10003", displayName: "Jonas Example" };
      const w = writable(deployment, { people: [jonas] });
      const { backend } = await robinBackend(w);
      const offline: Backend = { ...backend, agentClaim: () => Promise.reject(new Error("the agents' claims on DEMO-5 could not be fetched (no route)")) };
      const assignee = () => w.fake.issues.get("DEMO-5")!.fields.assignee;
      await assert.rejects(claimItem(offline, "DEMO-5"), (error) => error instanceof Refused && /cannot be taken now: an agent on another machine may be working on it, and .*no route.*It is not yours/.test(error.message));
      assert.equal(assignee(), null);
      await claimItem(backend, "DEMO-5");
      const hers = assignee();
      await assert.rejects(assignItem(offline, "DEMO-5", { id: (jonas.accountId ?? jonas.name)! }), /cannot be taken now/);
      assert.deepEqual(assignee(), hers);
      // The assignee cannot be put back either: the refusal says who is still assigned, and why.
      const id = (jonas.accountId ?? jonas.name)!;
      const stuck: Backend = { ...offline, write: { ...backend.write, setAssignees: async (ref, add, remove) => { if (remove.length > 0) throw new Error("Jira 503"); return backend.write.setAssignees!(ref, add, remove); } } };
      await assert.rejects(assignItem(stuck, "DEMO-5", { id }), (error) => error instanceof Refused && error.message.includes("cannot be taken now") && error.message.includes(`${id} is still assigned on Jira`) && error.message.includes("Jira 503"));
      // Letting go needs no claim of anyone's.
      assert.match((await releaseItem(offline, "DEMO-5")).message, /released/);
      assert.equal(assignee(), null);
    });

    test("hand back: a comment names the branch and its tip, Robin is unassigned, and the server adopts it", async () => {
      const w = writable(deployment);
      const { backend } = await robinBackend(w);
      await assert.rejects(handBackItem(backend, "DEMO-5"), (error) => error instanceof Refused && /not held by anyone/.test(error.message));
      await claimItem(backend, "DEMO-5");
      const done = await handBackItem(backend, "DEMO-5", { note: "Fixes the colours, ask @kim." });
      assert.match(done.message, /^Handed back DEMO-5 "Colour the cards" on scopesoup\/DEMO-5 \(bbbbbbbbb\), with a comment on Jira, and unassigned\./);
      assert.equal(w.fake.issues.get("DEMO-5")!.fields.assignee, null);
      const comment = w.fake.comments["DEMO-5"]!.at(-1)!;
      assert.equal(comment.author?.displayName, "Robin Example");
      const property = w.fake.commentProperties[comment.id]![COMMENT_PROPERTY] as Record<string, unknown>;
      assert.deepEqual({ ...property, note: undefined }, { v: 1, kind: "handback", sha: SHA, branch: "scopesoup/DEMO-5", note: undefined });
      assert.ok(!String(property.note).includes("@kim") && !String(property.note).includes("Fixes"));

      // Scope Soup's server host, with its own token, reads the hand-back: Robin was the assignee when she posted it (changelog).
      const item = (await w.host.work.getWork(w.ref("DEMO-5")))!;
      assert.equal(item.handedBack?.id, comment.id);
      assert.equal(item.handedBack?.sha, SHA);
      assert.equal(item.handedBack?.branch, "scopesoup/DEMO-5");
      assert.equal(item.handedBack?.by.name, "Robin Example");
      const found = findHandbacks([item], []);
      assert.deepEqual(found.map((each) => [each.key, each.branch, each.sha, each.by, each.comment]), [[`jira:work:DEMO-5@comment:${comment.id}`, "scopesoup/DEMO-5", SHA, "Robin Example", comment.id]]);
      assert.equal(personOf({ item })?.name, "Robin Example");
      assert.deepEqual((await listItems(backend, {})).filter((row) => row.id === "DEMO-5").map((row) => [row.free, row.inReview]), [[false, true]]);

      // A revision of Scope Soup's that names no hand-back does not supersede it, whatever its time; the one that adopts it does.
      await w.write.logLine!(w.ref("DEMO-5"), { kind: "revision", fields: { sha: "c".repeat(40), branch: "scopesoup/DEMO-5" } });
      assert.equal((await w.host.work.getWork(w.ref("DEMO-5")))!.handedBack?.id, comment.id);
      await w.write.logLine!(w.ref("DEMO-5"), { kind: "revision", fields: { sha: SHA, branch: "scopesoup/DEMO-5", handback: comment.id } });
      assert.equal((await w.host.work.getWork(w.ref("DEMO-5")))!.handedBack, undefined);
      // A later hand-back (a higher comment id) counts again.
      await claimItem(backend, "DEMO-5");
      await handBackItem(backend, "DEMO-5");
      assert.equal((await w.host.work.getWork(w.ref("DEMO-5")))!.handedBack?.id, w.fake.comments["DEMO-5"]!.at(-1)!.id);
    });

    test("forged hand-backs do not count: another branch, not the assignee then, an app, or anyone outside answerers", async () => {
      const w = writable(deployment);
      const { backend } = await robinBackend(w);
      // Robin's own command refuses to record another Item's branch: it does not read back as a hand-back.
      await claimItem(backend, "DEMO-5");
      await assert.rejects(w.robin().write!.recordHandback!(w.ref("DEMO-5"), { sha: SHA, branch: "scopesoup/DEMO-3" }), /does not show as one/);
      assert.equal((await w.host.work.getWork(w.ref("DEMO-5")))!.handedBack, undefined);
      // Nor does a bad sha.
      forgeHandback(w, deployment, "39000", w.person, { sha: "not-a-sha" });
      assert.equal((await w.host.work.getWork(w.ref("DEMO-5")))!.handedBack, undefined);
      await releaseItem(backend, "DEMO-5");

      // Robin, no longer the assignee, and a stranger, never one: neither counts.
      forgeHandback(w, deployment, "39001", w.person);
      const stranger: JiraUser = deployment === "cloud" ? { accountId: "000000:stranger-0009", displayName: "Stranger" } : { name: "stranger", displayName: "Stranger" };
      forgeHandback(w, deployment, "39002", stranger);
      assert.equal((await w.host.work.getWork(w.ref("DEMO-5")))!.handedBack, undefined);
      // Named in `answerers`, Robin's counts; an app's never does, named or not.
      const app: JiraUser = deployment === "cloud" ? { accountId: "000000:app-0010", displayName: "Some App", accountType: "app" } : { name: "someapp", displayName: "Some App", accountType: "app" };
      const robinId = deployment === "cloud" ? w.person.accountId! : w.person.name!;
      const named = w.another("laptop-b", { answerers: [robinId, deployment === "cloud" ? app.accountId! : app.name!] });
      assert.equal((await named.work.getWork(w.ref("DEMO-5")))!.handedBack?.id, "39001");
      forgeHandback(w, deployment, "39003", app);
      assert.equal((await named.work.getWork(w.ref("DEMO-5")))!.handedBack?.id, "39001");
      // An answerer's hand-back of another Item's branch does not count either.
      forgeHandback(w, deployment, "39004", w.person, { branch: "scopesoup/DEMO-3" });
      assert.equal((await named.work.getWork(w.ref("DEMO-5")))!.handedBack?.id, "39001");
    });

    test("releasing a person's hold beside an agent's claim says the agent holds a claim, not that an agent may pick it up", async () => {
      const w = writable(deployment);
      const { backend } = await robinBackend(w);
      await claimItem(backend, "DEMO-5");
      await deskClaims(w, "DEMO-5");
      const released = await releaseItem(backend, "DEMO-5");
      assert.match(released.message, /released DEMO-5 "Colour the cards" \(unassigned\)\. scopesoup on desk, an agent, holds a claim on it\.$/);
      // The agent's claim itself is not released.
      await assert.rejects(releaseItem(backend, "DEMO-5"), (error) => error instanceof Refused && /held by scopesoup on desk, an agent that is working on it/.test(error.message));
    });

    test("new without writes, and new and claim with nothing to write on, are refused", async () => {
      const w = writable(deployment);
      const { backend } = await robinBackend(w);
      const readOnly: Backend = { ...backend, write: {} };
      await assert.rejects(createItem(readOnly, { title: "A" }), (error) => error instanceof Refused && /read-only here/.test(error.message));
      await assert.rejects(claimItem(readOnly, "DEMO-5"), (error) => error instanceof Refused && /read-only here/.test(error.message));
      await assert.rejects(createItem(backend, { title: " " }), (error) => error instanceof Refused && /Give the item a title/.test(error.message));
    });
  });
}
