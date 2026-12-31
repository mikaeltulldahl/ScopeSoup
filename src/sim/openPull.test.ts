// A person's restart on GitHub while the Item's pull request is open (#655), played on the simulator's world: Scope Soup's own pull
// request does not hold the Item, a person's does until it is closed, and a machine that lost its store starts nothing by itself. The
// fake GitHub lists no pull requests, so each case gives the one it needs.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Change } from "../model/types.ts";
import { parkedOf } from "../orchestrator/jobs.ts";
import { SimWorld } from "./world.ts";

const ID = "1001";
type Way = "backlog" | "move" | "start-over" | "lost";
type Whose = "own" | "person" | "both";

async function tick(w: SimWorld, sync = false): Promise<void> {
  w.step++;
  await w.apply({ kind: "clock", ms: 60_000 });
  if (sync) await w.sync();
  await w.apply({ kind: "tick" });
}

/** An Item in review whose job is parked: on a question of the implement step for Start over, else on an escalation. */
async function parked(way: Way): Promise<SimWorld> {
  const w = new SimWorld({ items: 1, level: 3, slots: 1, on: "github" });
  await w.init(1);
  for (const v of way === "start-over" ? [95028, 95230, 95432, 95634] : [364274, 364476, 364678, 364880, 365082]) {
    for (let n = 0; n < 6 && !w.liveFor(ID); n++) await tick(w);
    await w.apply({ kind: "end", item: ID, v });
  }
  await tick(w);
  await tick(w);
  return w;
}

const pull = (w: SimWorld, whose: "own" | "person", id = "2001"): Change => ({
  ref: { host: "github", kind: "change", id }, title: "Tide table", author: { id: "robin", name: "robin" }, state: "open", draft: false, target: "main",
  branch: whose === "own" ? `scopesoup/${ID}` : "robin/fix", revisions: [{ id: "a".repeat(40), sha: "a".repeat(40), createdAt: "2026-01-01T00:00:00Z" }], verdicts: [], labels: [], works: [w.ref(ID)], updatedAt: "2026-01-01T00:00:00Z",
});

/** What the board shows four minutes after the person's move, and what the move said. */
async function played(way: Way, whose: Whose) {
  const w = await parked(way);
  const open = pull(w, whose === "own" ? "own" : "person");
  const beside = whose === "both" ? [pull(w, "own", "2002")] : [];
  const lists = (items: Change[]): void => {
    w.host.changes!.listChanges = async () => ({ items, cursor: "x" });
  };
  lists([...beside, open]);
  await tick(w, true);
  assert.ok(parkedOf(w.jobs()[w.key(ID)]!), "the job is parked");
  const post = async (path: string, body: object): Promise<void> => {
    assert.equal((await w.request("POST", path, { ref: w.key(ID), ...body }, ID)).status, 200);
  };
  if (way === "backlog") {
    for (const lane of ["backlog", "todo"]) {
      await post("/api/item/edit", { lane });
      await tick(w, true);
    }
  }
  if (way === "move") await post("/api/item/move", { to: "todo" });
  if (way === "start-over") await post("/api/start-over", {});
  if (way === "lost") {
    await w.apply({ kind: "lose-store" });
    lists([open]);
    await w.apply({ kind: "switch", to: "resume" });
  }
  const said = String((w.store.eventsOfKinds(["person.moved"], 1)[0]?.data as { reason?: string } | undefined)?.reason ?? "");
  const settle = async () => {
    for (let n = 0; n < 4; n++) await tick(w, true);
    return { live: w.liveFor(ID) !== undefined && w.liveFor(ID) !== null, reason: ((await w.page(ID)) as unknown as { reason: string }).reason };
  };
  return { said, open: await settle(), closed: async () => { lists([...beside, { ...open, state: "closed" }]); return settle(); } };
}

describe("a person starts an Item again while its pull request is open", { concurrency: 1 }, () => {
  for (const way of ["backlog", "move", "start-over"] as const) {
    test(`${way}: with Scope Soup's own pull request its triage starts`, async () => {
      const { open } = await played(way, "own");
      assert.ok(open.live, open.reason);
      assert.match(open.reason, /^triage session running/);
    });

    test(`${way}: with a person's pull request it waits, says so, and starts once that is closed`, async () => {
      const { said, open, closed } = await played(way, "person");
      assert.equal(open.live, false);
      assert.equal(open.reason, "open pull request by robin; Scope Soup does not review it, and starts the Item again once it is closed");
      if (way === "move") assert.match(said, /the agents start it again from triage once pull request 2001 by robin is closed\./);
      const after = await closed();
      assert.ok(after.live, after.reason);
    });
  }

  test("with both open it waits for the person's, says so, and starts once that is closed", async () => {
    const { open, closed } = await played("move", "both");
    assert.equal(open.live, false);
    assert.equal(open.reason, "open pull request by robin; Scope Soup does not review it, and starts the Item again once it is closed");
    const after = await closed();
    assert.ok(after.live, after.reason);
  });

  test("an Item with no line in its record: the way the card names starts it", async () => {
    const w = new SimWorld({ items: 1, level: 3, slots: 1, on: "github" });
    await w.init(1);
    w.host.changes!.listChanges = async () => ({ items: [pull(w, "own")], cursor: "x" });
    await tick(w, true);
    await tick(w, true);
    assert.ok(!w.liveFor(ID));
    assert.match(((await w.page(ID)) as unknown as { reason: string }).reason, /^its pull request is open and no agent works on it; to start it again, move it to Backlog and back/);
    for (const lane of ["backlog", "todo"]) {
      assert.equal((await w.request("POST", "/api/item/edit", { ref: w.key(ID), lane }, ID)).status, 200);
      await tick(w, true);
    }
    for (let n = 0; n < 3; n++) await tick(w, true);
    assert.ok(w.liveFor(ID), ((await w.page(ID)) as unknown as { reason: string }).reason);
  });

  test("a machine that lost its store starts nothing on the Item, and the card does not wait for a reviewer", async () => {
    const { open } = await played("lost", "own");
    assert.equal(open.live, false);
    assert.match(open.reason, /^its pull request is open and no agent works on it/);
  });
});
