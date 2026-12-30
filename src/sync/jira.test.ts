import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSnapshot } from "../server/snapshot.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "./sync.ts";
import { createJiraHost } from "../hosts/jira/adapter.ts";
import { FAKE_SITE, fakeJira } from "../hosts/jira/fakeJira.ts";
import { writable } from "../hosts/jira/testHost.ts";
import { syncHost } from "./syncHost.ts";
import type { WorkItem } from "../model/types.ts";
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

test("Jira: a waiting rewrite with no question costs a read of its issue every five minutes, not every poll, and none once the Item is closed (#543)", async () => {
  for (const deployment of ["cloud", "datacenter"] as const) {
    const jira = writable(deployment);
    const store = openStore(":memory:");
    /** The reads of the issue itself that one poll made. */
    const poll = async (id: string): Promise<number> => {
      const from = jira.fake.calls.length;
      assert.deepEqual(await syncHost(store, jira.host, { full: false, pipelines: [], recentLimit: 5, batchLimit: 5 }, () => new Date(jira.clock.ms).toISOString()), []);
      return jira.fake.calls.slice(from).filter((call) => call.path.includes(`/issue/${id}`)).length;
    };
    const { work } = await jira.write.createWork!({ title: "Tide table", body: "Show the tides.", verification: "", lane: "todo" });
    await jira.write.postRewrite!(work, { round: 1, text: "Show the tides in metres.", original: "Show the tides." });
    await poll(work.id);
    // Another issue changes later, so the listings no longer bring this one.
    jira.clock.ms += 60 * 60_000;
    await jira.write.createWork!({ title: "Harbour list", body: "", verification: "", lane: "todo" });
    await poll(work.id);
    assert.equal(await poll(work.id), 0, deployment);
    jira.clock.ms += 6 * 60_000;
    assert.ok((await poll(work.id)) > 0, deployment);
    assert.equal(await poll(work.id), 0, deployment);
    await jira.write.closeWork!(work, "Not needed.");
    await poll(work.id);
    jira.clock.ms += 60 * 60_000;
    await jira.write.createWork!({ title: "Buoy list", body: "", verification: "", lane: "todo" });
    await poll(work.id);
    jira.clock.ms += 6 * 60_000;
    assert.equal(await poll(work.id), 0, deployment);
  }
});
