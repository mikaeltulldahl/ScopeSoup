// An agent's claims on GitHub: lines in Scope Soup's records, nothing on the issue. Several machines run the real adapter and host
// actions on one fake repository and one remote of the records. All names are synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { FakeIssues } from "../hosts/github/fakeIssues.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { WriteLater } from "../ports/host.ts";
import { openStore } from "../store/store.ts";
import { laneOf } from "../core/lanes.ts";
import { buildIndex } from "../core/snapshot.ts";
import { snapshot } from "../core/testing.ts";
import { markedInProgress } from "./score.ts";
import { createHostActions } from "./hostActions.ts";

const ONE: Ref = { host: "github", kind: "work", id: "1" };
const config = (() => {
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
})();

function instance(fake: FakeIssues, machine: string) {
  const records = fake.records.machine(machine);
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records, login: "scopesoup-bot", now: () => Date.parse(fake.clock) });
  const store = openStore(":memory:");
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config, store });
  return { host, store, actions, records };
}

/** The repository, with issue 1 in To do. */
function inTodo(): FakeIssues {
  const fake = fakeIssues("harbour/tides", [1]);
  fake.issues.get("1")!.labels.push({ name: "scopesoup:todo" });
  return fake;
}
const at = (fake: FakeIssues): string => fake.clock;
const inMinutes = (fake: FakeIssues, minutes: number): string => new Date(Date.parse(fake.clock) + minutes * 60_000).toISOString().replace(".000Z", "Z");
const writes = (fake: FakeIssues): string[] => fake.calls.filter((call) => !call.startsWith("GET"));
const claimedBy = (fake: FakeIssues): (string | undefined)[] => fake.records.of(ONE).filter((line) => line.kind === "claimed").map((line) => line.by.machine);

test("two machines claim at once: exactly one has the Item, both read the same, and nothing is written on GitHub", async () => {
  const fake = inTodo();
  const a = instance(fake, "laptop-a");
  const b = instance(fake, "laptop-b");
  assert.equal(a.actions.claimant, "scopesoup@laptop-a");
  assert.equal(a.actions.claims, true);
  const until = inMinutes(fake, 120);
  const [wonA, wonB] = await Promise.all([a.actions.claim(ONE, until, at(fake)), b.actions.claim(ONE, until, at(fake))]);
  assert.equal([wonA, wonB].filter((each) => each.won).length, 1, JSON.stringify([wonA, wonB]));
  const winner = wonA.won ? "laptop-a" : "laptop-b";
  assert.equal(claimedBy(fake)[0], winner, "the line the remote took first");
  assert.deepEqual(writes(fake), []);
  for (const each of [a, b]) {
    const item = (await each.host.work.listWork()).items[0]!;
    assert.deepEqual([item.state, item.labels], ["doing", ["scopesoup:todo"]]);
    assert.deepEqual(item.holder, { actor: { id: `scopesoup@${winner}`, name: `scopesoup on ${winner}`, bot: true }, until });
  }
});

test("an expired claim counts as no claim: the other machine can claim the Item then, and not before", async () => {
  const fake = inTodo();
  const a = instance(fake, "laptop-a");
  const b = instance(fake, "laptop-b");
  const until = inMinutes(fake, 30);
  assert.deepEqual(await a.actions.claim(ONE, until, at(fake)), { won: true });
  assert.deepEqual(await b.actions.claim(ONE, inMinutes(fake, 120), at(fake)), { won: false, why: "held by scopesoup on laptop-a" });
  assert.deepEqual(claimedBy(fake), ["laptop-a"], "nothing written over a live claim");
  // laptop-a stops (no renewal); its claim runs out.
  fake.clock = new Date(Date.parse(until) + 60_000).toISOString().replace(".000Z", "Z");
  const seen = (await b.host.work.listWork()).items[0]!;
  assert.deepEqual([seen.state, seen.holder], ["todo", undefined]);
  const later = inMinutes(fake, 120);
  assert.deepEqual(await b.actions.claim(ONE, later, at(fake)), { won: true });
  const item = (await a.host.work.listWork()).items[0]!;
  assert.deepEqual([item.state, item.holder?.actor.id, item.holder?.until], ["doing", "scopesoup@laptop-b", later]);
});

test("a renewal lasts longer, also after a store loss; a release gives the Item back", async () => {
  const fake = fakeIssues("harbour/tides", [1]);
  const a = instance(fake, "laptop-a");
  assert.deepEqual(await a.actions.claim(ONE, inMinutes(fake, 120), at(fake)), { won: true });
  const renewed = inMinutes(fake, 180);
  // The same machine with a new store.
  const after = instance(fake, "laptop-a");
  assert.equal((await after.host.work.listWork()).items[0]!.holder?.actor.id, after.actions.claimant);
  assert.deepEqual(await after.actions.claim(ONE, renewed, at(fake)), { won: true });
  assert.equal(after.store.get<{ holder?: { until?: string } }>(ONE)?.holder?.until, renewed, "the re-read went into the store");
  await after.actions.release(ONE, "blocked by #2");
  const item = (await a.host.work.listWork()).items[0]!;
  assert.deepEqual([item.state, item.holder], ["todo", undefined]);
  assert.deepEqual(writes(fake), []);
});

test("a release that was written and could not be read back shows in the store at once (#543)", async () => {
  const fake = inTodo();
  const a = instance(fake, "laptop-a");
  assert.deepEqual(await a.actions.claim(ONE, inMinutes(fake, 120), at(fake)), { won: true });
  const stored = () => a.store.get<WorkItem>(ONE)!;
  assert.deepEqual([stored().state, stored().holder?.actor.id], ["doing", a.actions.claimant]);
  fake.fail((call) => call.startsWith("GET"), 502);
  await a.actions.release(ONE, "blocked by #2");
  assert.deepEqual([stored().state, stored().holder, stored().doingByClaim], ["todo", undefined, undefined]);
  assert.deepEqual(stored(), (await a.host.work.listWork()).items[0], "as the next read has it");
});

test("a release behind a person's assignment that could not be read back leaves the person's hold (#543)", async () => {
  const fake = inTodo();
  const a = instance(fake, "laptop-a");
  assert.deepEqual(await a.actions.claim(ONE, inMinutes(fake, 120), at(fake)), { won: true });
  fake.issues.get("1")!.assignees!.push({ login: "robin" });
  a.store.put((await a.host.work.listWork()).items[0]!, "sync", at(fake));
  fake.fail((call) => call.startsWith("GET"), 502);
  await a.actions.release(ONE, "Robin has it");
  const stored = a.store.get<WorkItem>(ONE)!;
  assert.deepEqual([stored.state, stored.holder?.actor.id, stored.claimBehind], ["todo", "robin", undefined]);
});

test("Jira: a release that was written and could not be read back shows in the store at once, unless the issue is in progress there (#543)", async () => {
  const jira = writable("cloud");
  const store = openStore(":memory:");
  const actions = createHostActions({ host: jira.host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config, store });
  const { work } = await jira.write.createWork!({ title: "Tide table in metres", body: "", verification: "", lane: "todo" });
  const until = new Date(jira.clock.ms + 7_200_000).toISOString();
  const releaseUnread = async (): Promise<WorkItem> => {
    assert.deepEqual(await actions.claim(work, until, new Date(jira.clock.ms).toISOString()), { won: true });
    assert.deepEqual([store.get<WorkItem>(work)!.state, store.get<WorkItem>(work)!.holder?.actor.id], ["doing", actions.claimant]);
    jira.fake.fail(/./, 502, 20, "GET");
    await actions.release(work, "blocked");
    return store.get<WorkItem>(work)!;
  };
  const released = await releaseUnread();
  assert.deepEqual([released.state, released.holder], ["todo", undefined]);
  // In progress on Jira itself: whose work it is without the claim, only the next read says.
  for (let read = null; read === null; ) read = await jira.host.work.getWork(work).catch(() => null);
  await jira.write.editWork!(work, { state: "doing" });
  const kept = await releaseUnread();
  assert.deepEqual([kept.state, kept.holder?.actor.id], ["doing", actions.claimant]);
});

test("offline: a claim writes nothing and throws, and a renewal that cannot be shared throws too, so the session goes on", async () => {
  const fake = fakeIssues("harbour/tides", [1]);
  const a = instance(fake, "laptop-a");
  const b = instance(fake, "laptop-b");
  a.records.online = false;
  await assert.rejects(a.actions.claim(ONE, inMinutes(fake, 120), at(fake)), (error) => error instanceof WriteLater && /could not be shared with the other machines/.test(error.message));
  a.records.online = true;
  assert.deepEqual(await b.actions.claim(ONE, inMinutes(fake, 120), at(fake)), { won: true });
  assert.deepEqual(claimedBy(fake), ["laptop-b"]);
  b.records.online = false;
  await assert.rejects(b.actions.claim(ONE, inMinutes(fake, 180), at(fake)), WriteLater);
  // The claim it had still stands for everyone.
  assert.deepEqual(await a.actions.claim(ONE, inMinutes(fake, 120), at(fake)), { won: false, why: "held by scopesoup on laptop-b" });
});

test("the remote goes away between the look and the push: the claim holds nothing, also once its lines are pushed", async () => {
  const fake = fakeIssues("harbour/tides", [1]);
  const a = instance(fake, "laptop-a");
  const b = instance(fake, "laptop-b");
  const append = a.records.append;
  a.records.append = async (lines) => {
    a.records.online = false;
    return append(lines);
  };
  await assert.rejects(a.actions.claim(ONE, inMinutes(fake, 120), at(fake)), WriteLater);
  a.records.online = true;
  a.records.append = append;
  await a.host.work.listWork();
  assert.deepEqual(fake.records.of(ONE).map((line) => line.kind), ["claimed", "released"]);
  assert.deepEqual(await b.actions.claim(ONE, inMinutes(fake, 120), at(fake)), { won: true });
});

test("a person's hold is the assignee and has no expiry; Scope Soup does not claim over it, also when it comes while it claims", async () => {
  const fake = fakeIssues("harbour/tides", [1]);
  const a = instance(fake, "laptop-a");
  const assign = (): void => void (fake.issues.get("1")!.assignees = [{ login: "harbour-dev" }] as never);
  // Assigned just after the claim was written: the agent looks again, and lets go.
  const append = a.records.append;
  a.records.append = async (lines) => {
    if (lines[0]!.kind === "claimed") assign();
    return append(lines);
  };
  assert.deepEqual(await a.actions.claim(ONE, inMinutes(fake, 120), at(fake)), { won: false, why: "held by harbour-dev" });
  assert.deepEqual(fake.records.of(ONE).map((line) => line.kind), ["claimed", "released"]);
  const held = (await a.host.work.getWork(ONE))!;
  assert.deepEqual([held.state, held.holder?.actor.id, held.holder?.until, held.holder?.actor.bot], ["todo", "harbour-dev", undefined, undefined]);
  // A person's hold does not move the card (#379): it stays where it was (this issue has no To do label: Backlog), and no agent takes it as an In progress Item first.
  const index = buildIndex(snapshot({ works: [held] }));
  assert.equal(laneOf(index.snapshot.works[0]!, index), "backlog");
  assert.equal(markedInProgress(held), false);
  assert.deepEqual(await a.actions.claim(ONE, inMinutes(fake, 120), at(fake)), { won: false, why: "held by harbour-dev" });
  assert.equal(claimedBy(fake).length, 1);
});

test("without records or writes, the GitHub host makes no claims", () => {
  const fake = fakeIssues("harbour/tides", [1]);
  const without = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true });
  assert.equal(without.write?.claim, undefined);
  assert.equal(without.info.claimMachine, undefined);
  const readOnly = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, conventions: true, records: fake.records.machine("laptop-a") });
  assert.equal(readOnly.info.claimMachine, undefined);
  assert.ok(readOnly.votes, "votes are the project's, not GitHub's");
});
