// What other people and machines change that no issue listing shows (#413, decision 180): relationships changed on GitHub, and records from
// another machine. Each on two machines' stores, polled every 20 seconds. All names are synthetic.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import type { FakeIssues } from "../hosts/github/fakeIssues.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { CiPort, Host } from "../ports/host.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "./sync.ts";

const POLL_MS = 20_000;
const R = "/repos/harbour/tides/issues";
const work = (id: string): Ref => ({ host: "github", kind: "work", id });

function world(numbers = [1, 2, 3, 4, 5], prepare: (fake: FakeIssues) => void = () => {}) {
  const fake = fakeIssues("harbour/tides", numbers, [{ repo: "harbour/charts", number: 2, id: 7702 }]);
  // The listing with `since` includes its own time, so only the last issue, which no test changes, comes again.
  for (const issue of fake.issues.values()) issue.updated_at = new Date(Date.parse("2026-11-22T08:00:00Z") + issue.number * 1000).toISOString().replace(".000Z", "Z");
  prepare(fake);
  let clock = Date.parse(fake.clock) + 60_000;
  /** Scope Soup started on a machine, with the store it had if any. Only the Items: the fake has no pull requests or CI. */
  const start = async (name: string, store: Store = openStore(":memory:")) => {
    const { info, work: port } = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, conventions: true, login: "scopesoup-bot", records: fake.records.machine(name), now: () => clock });
    const sync = createSync({ store, hosts: [{ info, work: port }], intervalMs: POLL_MS, fullEvery: 0, now: () => new Date(clock) });
    await sync.refreshNow();
    return { store, sync };
  };
  return {
    fake, start,
    /** A person's call on GitHub, as `gh` makes it. */
    async person(method: string, path: string, body?: unknown): Promise<void> {
      const answer = await fake.fetch(`${ISSUES_API}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      assert.ok(answer.status < 300, `${method} ${path}: ${answer.status}`);
    },
    /** The polls of a minute. */
    async minute(...machines: Awaited<ReturnType<typeof start>>[]): Promise<void> {
      for (let poll = 0; poll < 3; poll++) {
        clock += POLL_MS;
        for (const machine of machines) await machine.sync.refreshNow();
      }
    },
  };
}

/** `id: parent, open blockers, open children / all` of the issues named. */
const shown = (store: Store, ...ids: string[]): string[] => ids.map((id) => {
  const item = store.get<WorkItem>(work(id))!;
  return `${id}: ${item.parent?.id ?? "-"}, ${item.blockedBy.map((each) => each.id).sort().join(" ") || "-"}, ${item.openChildren}/${item.children ?? 0}`;
});

const under = (child: string, parent: string) => (fake: FakeIssues): void => void (fake.issues.get(child)!.parent_issue_url = `${ISSUES_API}${R}/${parent}`);
const blocked = (id: string, ...by: number[]) => (fake: FakeIssues): void => void fake.blockedBy.set(id, new Set(by));
const close = (id: string) => (fake: FakeIssues): void => void Object.assign(fake.issues.get(id)!, { state: "closed", state_reason: "completed" });

interface Case {
  name: string;
  before?: ((fake: FakeIssues) => void)[];
  calls: [method: string, path: string, body?: unknown][];
  was: string[];
  then: string[];
}
const cases: Case[] = [
  { name: "a parent added", calls: [["POST", `${R}/1/sub_issues`, { sub_issue_id: 9002 }]], was: ["1: -, -, 0/0", "2: -, -, 0/0"], then: ["1: -, -, 1/1", "2: 1, -, 0/0"] },
  { name: "a parent changed", before: [under("2", "1")], calls: [["POST", `${R}/3/sub_issues`, { sub_issue_id: 9002, replace_parent: true }]], was: ["1: -, -, 1/1", "2: 1, -, 0/0", "3: -, -, 0/0"], then: ["1: -, -, 0/0", "2: 3, -, 0/0", "3: -, -, 1/1"] },
  { name: "a parent removed", before: [under("2", "1")], calls: [["DELETE", `${R}/1/sub_issue`, { sub_issue_id: 9002 }]], was: ["1: -, -, 1/1", "2: 1, -, 0/0"], then: ["1: -, -, 0/0", "2: -, -, 0/0"] },
  { name: "a blocker added", calls: [["POST", `${R}/1/dependencies/blocked_by`, { issue_id: 9002 }]], was: ["1: -, -, 0/0"], then: ["1: -, 2, 0/0"] },
  { name: "a blocker removed", before: [blocked("1", 9002, 9003)], calls: [["DELETE", `${R}/1/dependencies/blocked_by/9002`]], was: ["1: -, 2 3, 0/0"], then: ["1: -, 3, 0/0"] },
  {
    name: "a blocker swapped for another, so the count stays", before: [blocked("1", 9002)],
    calls: [["DELETE", `${R}/1/dependencies/blocked_by/9002`], ["POST", `${R}/1/dependencies/blocked_by`, { issue_id: 9003 }]], was: ["1: -, 2, 0/0"], then: ["1: -, 3, 0/0"],
  },
  { name: "a blocker closed", before: [blocked("1", 9002)], calls: [["PATCH", `${R}/2`, { state: "closed" }]], was: ["1: -, 2, 0/0"], then: ["1: -, -, 0/0"] },
  { name: "a blocker reopened", before: [blocked("1", 9002), close("2")], calls: [["PATCH", `${R}/2`, { state: "open" }]], was: ["1: -, -, 0/0"], then: ["1: -, 2, 0/0"] },
  { name: "a child closed", before: [under("2", "1")], calls: [["PATCH", `${R}/2`, { state: "closed" }]], was: ["1: -, -, 1/1"], then: ["1: -, -, 0/1"] },
  { name: "a child reopened", before: [under("2", "1"), close("2")], calls: [["PATCH", `${R}/2`, { state: "open" }]], was: ["1: -, -, 0/1"], then: ["1: -, -, 1/1"] },
];

describe("a relationship changed on GitHub reaches every board within a minute", { concurrency: 4 }, () => {
  for (const { name, before = [], calls, was, then } of cases) {
    test(name, async () => {
      const w = world(undefined, (fake) => before.forEach((each) => each(fake)));
      const a = await w.start("laptop-a");
      const b = await w.start("laptop-b");
      const ids = was.map((line) => line.split(":")[0]!);
      for (const { store } of [a, b]) assert.deepEqual(shown(store, ...ids), was);
      const times = () => ids.map((id) => w.fake.issues.get(id)!.updated_at);
      const updated = times();
      for (const call of calls) await w.person(...call);
      // GitHub moves no time for it: the listing with `since` does not have these issues.
      assert.deepEqual(times(), updated);
      await w.minute(a, b);
      for (const { store } of [a, b]) assert.deepEqual(shown(store, ...ids), then);
    });
  }

  test("a closed child taken from its parent, though neither is listed", async () => {
    const w = world(undefined, under("2", "1"));
    const a = await w.start("laptop-a");
    await w.person("PATCH", `${R}/2`, { state: "closed" });
    await w.minute(a);
    assert.deepEqual([a.store.get<WorkItem>(work("2"))!.state, ...shown(a.store, "1", "2")], ["done", "1: -, -, 0/1", "2: 1, -, 0/0"]);
    await w.person("DELETE", `${R}/1/sub_issue`, { sub_issue_id: 9002 });
    await w.minute(a);
    assert.deepEqual(shown(a.store, "1", "2"), ["1: -, -, 0/0", "2: -, -, 0/0"]);
  });

  test("a change while Scope Soup was stopped is there after the first poll", async () => {
    const w = world(undefined, (fake) => { under("2", "1")(fake); blocked("3", 9004)(fake); });
    const a = await w.start("laptop-a");
    await w.person("DELETE", `${R}/1/sub_issue`, { sub_issue_id: 9002 });
    await w.person("DELETE", `${R}/3/dependencies/blocked_by/9004`);
    const again = await w.start("laptop-a", a.store);
    assert.deepEqual(shown(again.store, "1", "2", "3"), ["1: -, -, 0/0", "2: -, -, 0/0", "3: -, -, 0/0"]);
  });

  test("a parent kept in the records is not GitHub's, so nothing is read again for it", async () => {
    const w = world();
    const a = await w.start("laptop-a");
    await w.fake.records.machine("laptop-b").append([{ item: work("2"), kind: "links", by: { who: "scopesoup", agent: true }, fields: { parent: "1" } }]);
    await w.minute(a);
    assert.deepEqual(shown(a.store, "1", "2"), ["1: -, -, 0/0", "2: 1, -, 0/0"]);
    w.fake.clear();
    await w.minute(a);
    assert.deepEqual(w.fake.calls.filter((call) => /issues\/\d/.test(call)), []);
  });

  test("300 open issues: three GraphQL requests a minute, and nothing else while nothing changes", async () => {
    const w = world(Array.from({ length: 300 }, (_, index) => index + 1), (fake) => { under("299", "150")(fake); blocked("300", 9001)(fake); });
    const a = await w.start("laptop-a");
    await w.minute(a);
    w.fake.clear();
    const free = w.fake.notModified;
    for (let each = 0; each < 5; each++) await w.minute(a);
    assert.equal(w.fake.calls.filter((call) => call === "POST /graphql").length, 15);
    assert.equal(w.fake.calls.length - 15, w.fake.notModified - free, "every REST request is a free 304");
    await w.person("DELETE", `${R}/150/sub_issue`, { sub_issue_id: 9299 });
    await w.minute(a);
    assert.deepEqual(shown(a.store, "150", "299", "300"), ["150: -, -, 0/0", "299: -, -, 0/0", "300: -, 1, 0/0"]);
  });
});

describe("a record from another machine is applied at the next poll, also while another part of the host keeps failing", () => {
  let tried = 0;
  const failing = { activeRuns: () => { tried++; return Promise.reject(new Error("500: Bad gateway")); } } as unknown as CiPort;
  const hosts: Record<string, () => { host: Host; other: Host; item: Ref }> = {
    GitHub() {
      const fake = fakeIssues("harbour/tides", [1, 2]);
      const make = (name: string): Host => createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, login: "scopesoup-bot", records: fake.records.machine(name) });
      const { info, work: port } = make("laptop-a");
      return { host: { info, work: port! }, other: make("laptop-b"), item: work("1") };
    },
    Jira() {
      const w = writable("cloud");
      return { host: w.host, other: w.another("laptop-b"), item: w.ref("DEMO-1") };
    },
  };
  for (const [name, make] of Object.entries(hosts)) {
    test(name, async () => {
      const { host, other, item } = make();
      const store = openStore(":memory:");
      let next: { run: () => void; ms: number } | undefined;
      const sync = createSync({ store, hosts: [{ ...host, ci: failing }], intervalMs: POLL_MS, useWatch: false, setTimer: (run, ms) => { next = { run, ms }; return () => {}; } });
      /** The next poll of the timer, and how long it waited for it. */
      const poll = async (): Promise<number> => {
        const { run, ms } = next!;
        next = undefined;
        run();
        while (!next) await new Promise((done) => setImmediate(done));
        return ms;
      };
      sync.start();
      while (!next) await new Promise((done) => setImmediate(done));
      for (let each = 0; each < 5; each++) await poll();
      // The failing part is asked at every poll (decision 180) but written once, not at every poll (#416).
      assert.ok(tried >= 5);
      assert.equal(store.eventsOfKinds(["sync.failed"], 10).length, 1);
      await other.votes!.setVotes([{ item, vote: 2.5 }], "Ada");
      assert.equal(await poll(), POLL_MS);
      assert.equal(store.get<WorkItem>(item)!.vote, 2.5);
      sync.stop();
    });
  }
});
