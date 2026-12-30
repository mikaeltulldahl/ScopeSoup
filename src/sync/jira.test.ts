import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSnapshot } from "../server/snapshot.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "./sync.ts";
import { createJiraHost } from "../hosts/jira/adapter.ts";
import { FAKE_SITE, fakeJira } from "../hosts/jira/fakeJira.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { WorkItem } from "../model/types.ts";
import { syncHost } from "./syncHost.ts";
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
