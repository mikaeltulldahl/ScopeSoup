import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogRecord, WorkItem } from "../model/types.ts";
import { holdDetails } from "./holdings.ts";
import { buildItemPage, hostLinkWords } from "./item-page.ts";
import type { Snapshot } from "./snapshot.ts";

const NOW = new Date("2026-11-19T12:00:00.000Z");
const FAR = "2036-11-19T09:00:00.000Z";

const claim: LogRecord = { at: "2026-11-19T09:00:00.000Z", by: { who: "robin", machine: "laptop-a", agent: false }, kind: "claimed", fields: { until: FAR, from: "claude-code" } };

function held(): WorkItem {
  return {
    ref: { host: "metaBranch", kind: "work", id: "A-5" }, title: "Item A-5", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0,
    updatedAt: "2026-11-19T09:00:00.000Z", holder: { actor: { id: "robin@laptop-a", name: "robin on laptop-a" }, until: FAR }, log: [claim],
  };
}

test("a person's hold from a session says so, and is quiet after a day", () => {
  assert.deepEqual(holdDetails(held(), NOW), { since: "2026-11-19T09:00:00.000Z", from: "claude-code", quiet: false });
  assert.deepEqual(holdDetails(held(), new Date("2026-11-21T12:00:00.000Z")), { since: "2026-11-19T09:00:00.000Z", from: "claude-code", quiet: true });
  assert.equal(holdDetails({ ...held(), holder: undefined }, NOW), undefined);
});

test("a hold given by another person is held since it was given (#370)", () => {
  const given: LogRecord = { at: "2026-11-19T10:00:00.000Z", by: { who: "ines", machine: "laptop-b", agent: false }, kind: "claimed", fields: { until: FAR, for: "mira" } };
  const item: WorkItem = { ...held(), holder: { actor: { id: "mira", name: "mira" }, until: FAR }, log: [claim, given] };
  assert.deepEqual(holdDetails(item, NOW), { since: "2026-11-19T10:00:00.000Z", quiet: false });
});

test("the item page carries the same details for 'held by'", () => {
  const snapshot = { works: [held()], changes: [], runs: [], batches: [], sessions: [], runners: [], answers: [], settings: {}, now: NOW.toISOString() } as unknown as Snapshot;
  const page = buildItemPage(snapshot, "metaBranch:work:A-5", new Date("2026-11-21T12:00:00.000Z"));
  assert.deepEqual([page?.item.holder?.actor.name, page?.item.holder?.from, page?.item.holder?.quiet], ["robin on laptop-a", "claude-code", true]);
});

test("the item page names the holder as the card does, and links nowhere for the meta branch", () => {
  const snapshot = { works: [held()], changes: [], runs: [], batches: [], sessions: [], runners: [], answers: [], settings: {}, now: NOW.toISOString() } as unknown as Snapshot;
  const page = buildItemPage(snapshot, "metaBranch:work:A-5", NOW);
  assert.equal(page?.heldBy, "robin");
  assert.equal(page?.item.openWords, undefined);
});

test("the link to the item names its host", () => {
  assert.equal(hostLinkWords({ host: "github", kind: "work", id: "7", url: "https://github.com/sam/tidepool/issues/7" }), "Open on GitHub");
  assert.equal(hostLinkWords({ host: "jira", kind: "work", id: "DEMO-7", url: "https://example.atlassian.net/browse/DEMO-7" }), "Open in Jira");
  assert.equal(hostLinkWords({ host: "demo", kind: "work", id: "7", url: "https://forge.example/tidepool/issues/7" }), "Open on forge.example");
  assert.equal(hostLinkWords({ host: "metaBranch", kind: "work", id: "A-7" }), undefined);
});
