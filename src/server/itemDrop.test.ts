// GET /api/item/drop (#372): what the board's drag reads of an Item, the same answers as the Item page's State menu inputs.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { T0, work } from "../core/testing.ts";
import type { DropView, ItemPage } from "../core/views.ts";
import { atStep, saveJobs } from "../orchestrator/jobs.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { refKey } from "../model/types.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";
import { droppedBand, dropVerdict } from "../../web/src/drag.ts";
import { currentState, stateOptions } from "../../web/src/stateMenu.ts";
import { THEMES } from "../../web/src/theme.ts";

const item = work(7, { title: "Tidy the dock" });
const key = refKey(item.ref);
const triage = { ready: true, size: "small" as const, paths: ["src/a.ts"], hidesDecision: false };
const job = (fields: Partial<Job> = {}): Job => ({ item: item.ref, workspace: "w7", branch: "scopesoup/7", failures: 0, fixRounds: 0, startedAt: T0, triage, at: atStep("implement"), ...fields });

let store: Store;
let server: ScopeSoupServer;
let base: string;
before(async () => {
  store = openStore(":memory:");
  store.put(item, "sync", T0);
  server = createServer({ store, now: () => new Date(T0), port: 0, heartbeatMs: 20, configFile: "scopesoup.config.json", planning: () => ({ bugLabels: [], level: 3 }) });
  base = (await server.start()).url;
});
after(async () => {
  await server.stop();
  store.close();
});

test("the drop view says what the page's State menu says, with the label and stamp planning a drop needs", async () => {
  saveJobs(store, { [key]: job({ head: "abc" }) });
  const asked = await fetch(`${base}/api/item/drop?ref=${key}`);
  assert.equal(asked.status, 200);
  const drop = (await asked.json()) as DropView;
  const page = (await (await fetch(`${base}/api/item?ref=${key}`)).json()) as ItemPage;
  assert.equal(drop.item.stamp, page.item.stamp);
  assert.equal(drop.item.label, page.item.label);
  // The band it would be in after a move (#372), by what the move's steps do. Its work under way dropped (To do's steps from In
  // progress): with no triage of its own on the log, below To do's divider (32 + not triaged 4 + not In progress 2 + not a blocker 1).
  // Its job kept: triaged (2 + 1). Whether it can start is not a band.
  assert.equal(drop.lane, "in-progress");
  assert.deepEqual(drop.bands.drop, { todo: 39, backlog: 7 });
  assert.deepEqual(drop.bands.both, drop.bands.drop);
  assert.deepEqual(drop.bands.keep, { todo: 3, backlog: 3 });
  const steps = stateOptions(drop, THEMES.default.words).find((option) => option.key === "todo")!.steps;
  assert.equal(droppedBand(drop.bands, "todo", steps), 39, "the State menu's To do steps drop its work");
  assert.deepEqual([drop.lane, drop.canEdit, drop.moves, drop.hold], [page.lane, page.canEdit, page.moves, page.hold]);
  // Every lane's verdict from the small view is the one from the whole page.
  const theme = THEMES.default.words;
  for (const lane of ["backlog", "todo", "blocked", "in-progress", "in-review", "done", "merge"]) {
    assert.deepEqual(dropVerdict(stateOptions(drop, theme), currentState(drop), lane), dropVerdict(stateOptions(page, theme), currentState(page), lane), lane);
  }
  // It carries none of the page's weight.
  assert.equal("body" in drop.item, false);
  assert.equal((drop as unknown as Record<string, unknown>).media, undefined);
});

test("the drop view's bands: a person's hold or an agent's claim is not a band; To do has one order (#372)", async () => {
  const person = work(8, { title: "Oil the hinges", holder: { actor: { id: "ines", name: "ines" } } });
  const agent = work(9, { title: "Coil the ropes", backlog: true, holder: { actor: { id: "scopesoup", name: "scopesoup", bot: true } } });
  store.put(person, "sync", T0);
  store.put(agent, "sync", T0);
  const bandsOf = async (ref: string) => ((await (await fetch(`${base}/api/item/drop?ref=${ref}`)).json()) as DropView).bands;
  // Held by a person, kept or released, and an agent's claim on a Backlog card, kept or dropped with its work: the same band in To
  // do, below the divider.
  const held = await bandsOf(refKey(person.ref));
  assert.equal(droppedBand(held, "todo", [{ kind: "lane", lane: "todo" }]), 32 + 7);
  assert.equal(droppedBand(held, "todo", [{ kind: "release" }, { kind: "lane", lane: "todo" }]), 32 + 7);
  const claimed = await bandsOf(refKey(agent.ref));
  assert.equal(droppedBand(claimed, "todo", [{ kind: "lane", lane: "todo" }]), 32 + 7);
  assert.equal(droppedBand(claimed, "todo", [{ kind: "move", to: "todo" }]), 32 + 7);
});

test("the drop view refuses a missing ref or an unknown Item", async () => {
  assert.equal((await fetch(`${base}/api/item/drop`)).status, 400);
  assert.equal((await fetch(`${base}/api/item/drop?ref=fake:work:999`)).status, 404);
});
