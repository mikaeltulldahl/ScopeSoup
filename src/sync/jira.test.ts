import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSnapshot } from "../server/snapshot.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "./sync.ts";
import { createJiraHost } from "../hosts/jira/adapter.ts";
import { FAKE_SITE, fakeJira } from "../hosts/jira/fakeJira.ts";
import { writable } from "../hosts/jira/testHost.ts";
import { syncHost } from "./syncHost.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { AskGone } from "../ports/host.ts";
import { REWRITES_A_POLL } from "../hosts/rewriteLooks.ts";
import { CLOUD_EMAIL, CLOUD_ROBIN, cloudIssues, TOKEN } from "../hosts/jira/fixtures.ts";

test("a Jira project's Items reach the board's snapshot through the sync, and a later change comes in from the cursor", async () => {
  const fake = fakeJira({ deployment: "cloud", token: TOKEN, email: CLOUD_EMAIL, user: CLOUD_ROBIN, issues: cloudIssues() });
  const host = createJiraHost({ site: FAKE_SITE, project: "DEMO", deployment: "cloud", token: TOKEN, email: CLOUD_EMAIL, fetchImpl: fake.fetch });
  const store = openStore(":memory:");
  let clock = Date.parse("2026-11-20T12:00:00Z");
  const sync = createSync({ store, hosts: [host], intervalMs: 1000, now: () => new Date((clock += 1000)), setTimer: () => () => {} });
  await sync.refreshNow();
  const works = () => new Map(loadSnapshot(store, new Date().toISOString()).works.map((item) => [item.ref.id, item]));
  assert.deepEqual([...works().keys()].sort(), ["DEMO-1", "DEMO-2", "DEMO-3", "DEMO-5"]);
  assert.equal(works().get("DEMO-2")?.blockedBy[0]?.id, "DEMO-3");

  // DEMO-3 is closed on Jira: the next listing (from the cursor) brings it as done.
  const three = fake.issues.get("DEMO-3");
  assert.ok(three);
  three.fields.status = { name: "Done", statusCategory: { key: "done", name: "Done" } };
  three.fields.updated = "2026-11-20T11:30:00.000+0000";
  await sync.refreshNow();
  assert.equal(works().get("DEMO-3")?.state, "done");
});

test("Jira: a waiting rewrite with no question, whose comment is deleted, leaves the store at the next poll (#543)", async () => {
  for (const deployment of ["cloud", "datacenter"] as const) {
    const jira = writable(deployment);
    const store = openStore(":memory:");
    const sync = async (): Promise<void> => {
      assert.deepEqual(await syncHost(store, jira.host, { full: false, pipelines: [], recentLimit: 5, batchLimit: 5 }, () => new Date(jira.clock.ms).toISOString()), []);
    };
    const { work } = await jira.write.createWork!({ title: "Tide table", body: "Show the tides.", verification: "", lane: "todo" });
    const posted = (await jira.write.postRewrite!(work, { round: 1, text: "Show the tides in metres.", original: "Show the tides." }))!;
    const waiting = () => store.get<WorkItem>(work)?.hostRecord?.rewrite?.id;
    await sync();
    assert.equal(waiting(), posted.id);
    // Another issue changes much later, so the next listing starts after this one's last change.
    jira.clock.ms += 60 * 60_000;
    await jira.write.createWork!({ title: "Harbour list", body: "", verification: "", lane: "todo" });
    await sync();
    jira.clock.ms += 60 * 60_000;
    jira.fake.comments[work.id] = jira.fake.comments[work.id]!.filter((each) => each.id !== posted.id);
    await sync();
    assert.equal(waiting(), undefined, deployment);
  }
});

/** A board of Items that each wait on a rewrite with no question, last changed well before the listings' cursor. */
async function waitingRewrites(deployment: "cloud" | "datacenter", count: number) {
  const jira = writable(deployment);
  const store = openStore(":memory:");
  /** One poll, and the requests it made. */
  const poll = async (): Promise<string[]> => {
    const from = jira.fake.calls.length;
    assert.deepEqual(await syncHost(store, jira.host, { full: false, pipelines: [], recentLimit: 5, batchLimit: 5 }, () => new Date(jira.clock.ms).toISOString()), []);
    return jira.fake.calls.slice(from).map((call) => call.path);
  };
  /** Another issue changes much later, so the listings no longer bring the ones before. */
  const later = async (): Promise<void> => {
    jira.clock.ms += 60 * 60_000;
    await jira.write.createWork!({ title: "Harbour list", body: "", verification: "", lane: "todo" });
    await poll();
  };
  const waiting: { work: Ref; rewrite: string }[] = [];
  for (let n = 0; n < count; n++) {
    const { work } = await jira.write.createWork!({ title: `Tide table ${n}`, body: "Show the tides.", verification: "", lane: "todo" });
    const posted = await jira.write.postRewrite!(work, { round: 1, text: "Show the tides in metres.", original: "Show the tides." });
    waiting.push({ work, rewrite: posted!.id });
  }
  await poll();
  await later();
  const remove = (at: number): void => {
    const { work, rewrite } = waiting[at]!;
    jira.fake.comments[work.id] = jira.fake.comments[work.id]!.filter((each) => each.id !== rewrite);
  };
  const shown = (at: number): string | undefined => store.get<WorkItem>(waiting[at]!.work)?.hostRecord?.rewrite?.id;
  return { jira, poll, later, waiting, remove, shown };
}

test("Jira: a quiet poll makes as many requests with 30 waiting rewrites as with two, and none for closed Items; each has its turn (#543)", async () => {
  for (const [deployment, requests] of [["cloud", 6], ["datacenter", 10]] as const) {
    const two = await waitingRewrites(deployment, 2);
    const many = await waitingRewrites(deployment, 30);
    assert.equal((await two.poll()).length, requests, deployment);
    for (let n = 0; n < 3; n++) assert.equal((await many.poll()).length, requests, deployment);
    for (const at of [0, 17, 29]) many.remove(at);
    for (let n = 0; n < 30 / REWRITES_A_POLL; n++) await many.poll();
    assert.deepEqual([0, 1, 17, 29].map(many.shown), [undefined, many.waiting[1]!.rewrite, undefined, undefined], deployment);
    for (const { work } of two.waiting) await two.jira.write.closeWork!(work, "Not needed.");
    await two.later();
    assert.equal((await two.poll()).length, 2, deployment);
  }
});

test("Jira: an answer refused because the rewrite's comment is gone has the next poll read that issue, whoever's turn it is (#543)", async () => {
  for (const deployment of ["cloud", "datacenter"] as const) {
    const { jira, poll, waiting, remove, shown } = await waitingRewrites(deployment, 30);
    const { work, rewrite } = waiting[20]!;
    remove(20);
    await poll();
    assert.equal(shown(20), rewrite);
    await assert.rejects(jira.write.checkRewrite!(work, rewrite), AskGone);
    await poll();
    assert.equal(shown(20), undefined, deployment);
  }
});

test("Jira: a deleted rewrite that a read outside the polls saw first, or that the poll after a refusal still read, leaves the board (#543)", async () => {
  for (const deployment of ["cloud", "datacenter"] as const) {
    const { jira, poll, waiting, remove, shown } = await waitingRewrites(deployment, 30);
    // Read, and the result not stored: however often, only the polls use up the looks.
    remove(20);
    for (let n = 0; n < 5; n++) await jira.host.work.getWork(waiting[20]!.work);
    await poll();
    assert.equal(shown(20), undefined, deployment);
    // Refused, then a poll that reads a copy from before the deletion.
    const { work, rewrite } = waiting[25]!;
    const before = jira.fake.comments[work.id]!;
    remove(25);
    const after = jira.fake.comments[work.id]!;
    await assert.rejects(jira.write.checkRewrite!(work, rewrite), AskGone);
    jira.fake.comments[work.id] = before;
    await poll();
    assert.equal(shown(25), rewrite);
    jira.fake.comments[work.id] = after;
    await poll();
    assert.equal(shown(25), undefined, deployment);
  }
});

/** Two Items with an open question each, the second Item asked last. A full pass took them in, and a later poll found nothing new. */
async function twoAsked(deployment: "cloud" | "datacenter") {
  const jira = writable(deployment);
  const store = openStore(":memory:");
  const sync = (full = false) => syncHost(store, jira.host, { full, pipelines: [], recentLimit: 5, batchLimit: 5 }, () => new Date(jira.clock.ms).toISOString());
  const asked = [];
  for (const title of ["Tide table", "Harbour list"]) {
    const { work } = await jira.write.createWork!({ title, body: "", verification: "", lane: "todo" });
    await jira.write.askQuestions!(work, [{ question: "Metric?", options: [{ label: "Yes", description: "Metres." }, { label: "No", description: "Feet." }], parked: "needs-decision", step: "triage" }]);
    asked.push(work);
  }
  assert.deepEqual(await sync(true), []);
  jira.clock.ms += 60 * 60_000;
  await jira.write.createWork!({ title: "Buoy list", body: "", verification: "", lane: "todo" });
  assert.deepEqual(await sync(), []);
  const [first, second] = asked as [typeof asked[number], typeof asked[number]];
  return { jira, store, sync, first, second, there: (id: string) => store.get<WorkItem>({ host: "jira", kind: "work", id }) !== null };
}

test("Jira: an issue deleted there leaves the board though the poll that saw it failed on another issue", async () => {
  for (const deployment of ["cloud", "datacenter"] as const) {
    // Failing at the other issue itself, and at its comments, which are read after every issue.
    for (const at of [(id: string) => new RegExp(`/issue/${id}(?!/|\\d)`), (id: string) => new RegExp(`/issue/${id}/comment`)]) {
      const { jira, sync, first, second, there } = await twoAsked(deployment);
      jira.fake.issues.delete(first.id);
      jira.fake.fail(at(second.id), 403, 1);
      assert.equal((await sync()).length, 1);
      assert.equal(there(first.id), true);
      assert.deepEqual(await sync(), []);
      assert.equal(there(first.id), false, deployment);
      assert.equal(there(second.id), true);
    }
  }
});

test("Jira: a deleted issue with a waiting rewrite leaves the board though the poll that saw it failed on another issue (#543)", async () => {
  for (const deployment of ["cloud", "datacenter"] as const) {
    const jira = writable(deployment);
    const store = openStore(":memory:");
    const sync = () => syncHost(store, jira.host, { full: false, pipelines: [], recentLimit: 5, batchLimit: 5 }, () => new Date(jira.clock.ms).toISOString());
    const there = (work: Ref) => store.get<WorkItem>(work) !== null;
    const waiting: Ref[] = [];
    for (const title of ["Tide table", "Harbour list"]) {
      const { work } = await jira.write.createWork!({ title, body: "Show the tides.", verification: "", lane: "todo" });
      await jira.write.postRewrite!(work, { round: 1, text: "Show the tides in metres.", original: "Show the tides." });
      waiting.push(work);
    }
    assert.deepEqual(await sync(), []);
    jira.clock.ms += 60 * 60_000;
    await jira.write.createWork!({ title: "Buoy list", body: "", verification: "", lane: "todo" });
    assert.deepEqual(await sync(), []);
    const [first, second] = waiting as [Ref, Ref];
    jira.fake.issues.delete(first.id);
    jira.fake.fail(new RegExp(`/issue/${second.id}/comment`), 403, 1);
    assert.equal((await sync()).length, 1);
    assert.equal(there(first), true);
    assert.deepEqual(await sync(), []);
    assert.deepEqual([there(first), there(second)], [false, true], deployment);
  }
});

test("Jira: an issue that was gone and is there again is on the board again", async () => {
  const { jira, sync, first, there } = await twoAsked("cloud");
  const issue = jira.fake.issues.get(first.id)!;
  jira.fake.issues.delete(first.id);
  assert.deepEqual(await sync(), []);
  assert.equal(there(first.id), false);
  jira.fake.issues.set(first.id, issue);
  assert.deepEqual(await sync(true), []);
  for (let n = 0; n < 2; n++) assert.deepEqual(await sync(), []);
  assert.equal(there(first.id), true);
});

test("Jira: an issue that is back without a change there is on the board at the next poll once its record changes", async () => {
  for (const deployment of ["cloud", "datacenter"] as const) {
    const { jira, sync, first, there } = await twoAsked(deployment);
    const issue = jira.fake.issues.get(first.id)!;
    jira.fake.issues.delete(first.id);
    assert.deepEqual(await sync(), []);
    assert.equal(there(first.id), false);
    // A person's permission to see it was taken away and given back, say.
    jira.fake.issues.set(first.id, issue);
    await jira.write.claim!(first, { until: new Date(jira.clock.ms + 60 * 60_000).toISOString() });
    for (let n = 0; n < 2; n++) {
      assert.deepEqual(await sync(), []);
      assert.equal(there(first.id), true, deployment);
    }
  }
});

test("Jira: an issue that is back as done stays on the board through a full pass", async () => {
  for (const deployment of ["cloud", "datacenter"] as const) {
    const { jira, sync, first, there } = await twoAsked(deployment);
    const issue = jira.fake.issues.get(first.id)!;
    jira.fake.issues.delete(first.id);
    assert.deepEqual(await sync(), []);
    jira.fake.issues.set(first.id, issue);
    await jira.write.closeWork!(first, "Not needed.");
    assert.deepEqual(await sync(true), []);
    assert.equal(there(first.id), true, deployment);
  }
});
