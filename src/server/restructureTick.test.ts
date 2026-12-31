// The orchestrator's tick while a person's decision on a restructuring is on its way (#418), in the simulator's world: the request
// writes the answer to the Item's log, and only then settles the job.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { RestructureOp } from "../model/restructure.ts";
import type { WorkItem } from "../model/types.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { loadJobs, parkedOf, saveJobs } from "../orchestrator/jobs.ts";
import { restructuringOf } from "../orchestrator/restructure.ts";
import { SimWorld } from "../sim/world.ts";
import { HOLD_MS } from "./restructureHold.ts";

const ID = "abc12345";
const REASON = "It reads better so.";
const OPS: RestructureOp[] = [{ op: "link", item: "A-1", type: "related", to: "A-2" }, { op: "close", item: "A-2" }];

/** Two Items, the first parked on a restructuring whose first operation is done. */
async function parked(): Promise<{ world: SimWorld; job: () => Job | undefined; tick: () => Promise<void>; log: (kind: string, fields: Record<string, unknown>, agent?: boolean) => Promise<void> }> {
  const world = new SimWorld({ items: 2, level: 3, slots: 1, restructures: true });
  await world.init(2);
  const ref = world.ref("A-1");
  const log = async (kind: string, fields: Record<string, unknown>, agent = false): Promise<void> => {
    await world.host.write!.appendLog!(ref, { kind, by: { who: agent ? "scopesoup" : "Ada", agent }, fields });
    await world.sync();
  };
  const proposal = { id: ID, reason: REASON, ops: OPS };
  await log("question", { question: REASON, parked: "needs-decision", proposal }, true);
  saveJobs(world.store, {
    [world.key("A-1")]: {
      item: ref, workspace: "w", branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: world.now(),
      at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: REASON, at: world.now() }, ask: { is: "restructuring", proposal: { ...proposal, done: [{ op: 0 }] } } },
    },
  });
  const tick = async (): Promise<void> => {
    await world.sync();
    await world.apply({ kind: "tick" });
    assert.equal(world.tickError, null);
  };
  return { world, job: () => loadJobs(world.store)[world.key("A-1")], tick, log };
}

test("a tick between the answer line of Stop here and the end of its request leaves the job to the request, which parks it as not ready", async () => {
  const { world, job, tick } = await parked();
  const write = world.host.write!;
  const append = write.appendLog!;
  let ticked = 0;
  write.appendLog = async (work, line, options) => {
    const done = await append(work, line, options);
    if (line.kind === "answer") {
      ticked++;
      await tick();
      assert.equal(restructuringOf(job())?.id, ID);
    }
    return done;
  };
  const shown = (await world.page("A-1"))!.proposal!;
  const stopped = await world.request("POST", "/api/proposal", { ref: world.key("A-1"), id: shown.id, action: "stop" }, "A-1");
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(ticked, 1);
  await tick();
  assert.equal(parkedOf(job())?.as, "not-ready");
  assert.match(parkedOf(job())!.reason, /stopped the restructuring with 1 of 2 operations done/);
});

test("after a crash right after the answer line, the job is let go once the hold ran out", async () => {
  const { world, job, tick, log } = await parked();
  const asked = world.items().find((each) => each.ref.id === "A-1")!.openQuestions![0]!;
  await log("restructuring", { id: ID, until: new Date(world.ms + HOLD_MS).toISOString(), take: "one" });
  await log("answer", { answer: "Stopped the proposed restructuring.", question: REASON, proposal: "accepted", to: asked.at });
  await tick();
  assert.equal(restructuringOf(job())?.id, ID);
  world.ms += HOLD_MS + 1000;
  await tick();
  assert.equal(restructuringOf(job()), undefined);
  assert.ok(world.store.eventsAfter(0, 100_000).some((each) => each.kind === "orchestrator.job_released" && /^Ada decided on the restructuring of A-1/.test(String((each.data as { reason?: string }).reason))));
});

test("a list that closes its own Item, accepted where there is no job on it: wherever the connection breaks, it is over or the page offers it again (#390)", async () => {
  const ops: RestructureOp[] = [{ op: "create", item: "new-1", title: "Instead", description: "Do it.", verification: "" }, { op: "close", item: "A-1" }];
  for (const how of ["before", "lost"] as const) {
    for (let after = 0; ; after++) {
      const what = `write ${after + 1} broke (${how})`;
      const world = new SimWorld({ items: 1, level: 3, slots: 1, restructures: true });
      await world.init(1);
      await world.host.write!.appendLog!(world.ref("A-1"), { kind: "question", by: { who: "scopesoup", agent: true }, fields: { question: REASON, parked: "needs-decision", proposal: { id: ID, reason: REASON, ops } } });
      await world.sync();
      const accept = async (): Promise<{ status: number; json: unknown }> => world.request("POST", "/api/proposal", { ref: world.key("A-1"), id: (await world.page("A-1"))!.proposal!.id, action: "accept" }, "A-1");
      world.remote.cut = { after, how };
      const first = await accept();
      const broke = world.remote.cut === null;
      world.remote.cut = null;
      await world.sync();
      if (first.status !== 200) {
        // The close landed and its answer was lost: this machine sees that at its next fetch, so the page no longer offers the list. The person
        // was told so.
        const over = how === "lost" && /It may be done already: reload/.test(JSON.stringify(first.json)) && world.store.get<WorkItem>(world.ref("A-1"))?.state === "abandoned";
        if (!over) {
          assert.ok((await world.page("A-1"))?.proposal, `${what}: ${JSON.stringify(first.json)}, and the page offers nothing`);
          assert.equal((await accept()).status, 200, what);
        }
      }
      assert.equal(world.store.get<WorkItem>(world.ref("A-1"))?.state, "abandoned", what);
      assert.equal(world.items().length, 2, what);
      if (!broke) break;
    }
  }
});
