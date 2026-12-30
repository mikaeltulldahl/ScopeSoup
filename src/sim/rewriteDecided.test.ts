// A person's decision on a triage's rewrite, with a poll and a tick inside the request after each of its writes to the host in turn (#525,
// #539): the decision is taken as it is without that tick, on the meta branch and on GitHub. The random runs (`meanwhile.property.test.ts`)
// reach these windows seldom, and on GitHub not at all.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { askOf, loadJobs, parkedOf, takeRewrite } from "../orchestrator/jobs.ts";
import type { PageJson } from "./world.ts";
import { SimWorld } from "./world.ts";

const asked = (question: string) => ({ question, options: [{ label: "yes", text: "go ahead" }, { label: "no", text: "leave it" }], recommendation: "yes" });
const REWRITE = "Rewritten by its own triage.";
const EDITED = "Written by a person.";

interface Decision { action: "accept" | "edit" | "reject"; answers: string[]; next: "triage" | "implement"; body?: string }
const DECISIONS: Record<string, Decision> = {
  "Accept, no question": { action: "accept", answers: [], next: "implement", body: REWRITE },
  "Accept, two questions": { action: "accept", answers: ["yes", "yes"], next: "implement", body: REWRITE },
  "Edit, no question": { action: "edit", answers: [], next: "implement", body: EDITED },
  "Edit, two questions": { action: "edit", answers: ["yes", "yes"], next: "implement", body: EDITED },
  "Reject, no question": { action: "reject", answers: [], next: "implement" },
  "Reject, two questions": { action: "reject", answers: ["yes", "yes"], next: "implement" },
  "another answer than recommended": { action: "accept", answers: ["yes", "no"], next: "triage" },
};

/** A world whose first Item is parked on a rewrite with `questions` questions. */
async function parked(on: "metaBranch" | "github", questions: number): Promise<{ world: SimWorld; id: string; page: PageJson }> {
  const world = new SimWorld({ items: 1, level: 3, slots: 1, ...(on === "github" ? { on } : {}) });
  await world.init(1);
  const id = world.items()[0]!.ref.id;
  for (let i = 0; i < 3 && !world.liveFor(id); i++) await world.apply({ kind: "tick" });
  world.runner.end(world.liveFor(id)!, "succeeded", { ready: true, size: "small", paths: ["src/a.ts"], rewrite: REWRITE, questions: Array.from({ length: questions }, (_, i) => asked(`Is part ${i + 1} wanted?`)) });
  for (let i = 0; i < 3 && !askOf(world.jobs()[world.key(id)]); i++) await world.apply({ kind: "tick" });
  await world.sync();
  const page = (await world.page(id))!;
  assert.equal(page.parked?.ask?.is, "rewrite");
  return { world, id, page };
}

const decide = (world: SimWorld, id: string, page: PageJson, { action, answers }: Decision) =>
  world.request("POST", "/api/rewrite", { ref: world.key(id), parkedAt: page.parked!.at, answers, action, ...(action === "edit" ? { text: EDITED } : {}) }, id);

describe("a tick inside a person's decision on a rewrite (#525)", () => {
  for (const on of ["metaBranch", "github"] as const) for (const [name, decision] of Object.entries(DECISIONS)) {
    test(`${on}: ${name}`, async () => {
      let inside = 0;
      for (let after = 0; ; after++) {
        const { world, id, page } = await parked(on, decision.answers.length);
        let got: { status: number; json: unknown } | undefined;
        const was = await world.tickInside(after, async () => void (got = await decide(world, id, page, decision)));
        assert.equal(got!.status, 200, `after ${after} writes: ${JSON.stringify(got!.json)}`);
        for (let i = 0; i < 4 && !world.liveFor(id); i++) {
          await world.apply({ kind: "clock", ms: 1000 });
          await world.sync();
          await world.apply({ kind: "tick" });
        }
        const live = world.liveFor(id);
        assert.equal(live && world.runner.live.get(live)!.session.role, decision.next, `after ${after} writes`);
        if (decision.body !== undefined) assert.equal((await world.readHost()).get(world.key(id))!.body?.trim(), decision.body);
        if (!was) break;
        inside++;
      }
      assert.ok(inside > 0, "the tick ran inside the request");
    });
  }

  test("a second press while the first is being written is refused, and writes nothing", async () => {
    const { world, id, page } = await parked("metaBranch", 0);
    const key = world.key(id);
    const [first, second] = await Promise.all([decide(world, id, page, DECISIONS["Accept, no question"]!), decide(world, id, page, DECISIONS["Reject, no question"]!)]);
    assert.equal(first.status, 200);
    assert.deepEqual([second.status, (second.json as { error: { code: string } }).error.code], [409, "DECIDING"]);
    assert.equal((await world.readHost()).get(key)!.log!.filter((line) => line.kind === "answer").length, 1);
  });

  test("a decision the host did not take leaves the rewrite waiting, to be decided again", async () => {
    const { world, id, page } = await parked("metaBranch", 0);
    const key = world.key(id);
    await world.apply({ kind: "host-down", steps: 1 });
    assert.equal((await decide(world, id, page, DECISIONS["Accept, no question"]!)).status, 502);
    await world.apply({ kind: "tick" });
    assert.ok(parkedOf(world.jobs()[key]));
    assert.equal((await decide(world, id, page, DECISIONS["Accept, no question"]!)).status, 200);
  });

  test("another board's answer is followed as before, once no request here decides", async () => {
    const { world, id } = await parked("metaBranch", 0);
    const key = world.key(id);
    const job = loadJobs(world.store)[key]!;
    const line = { kind: "answer", by: { who: "Lee", machine: "laptop-b", agent: false }, fields: { answer: "Accepted the triage's rewrite.", toSet: `${job.parks}@${parkedOf(job)!.at}` } };
    await world.host.write!.appendLog!(world.ref(id), line);
    await world.sync();
    await world.apply({ kind: "tick" });
    assert.equal(parkedOf(world.jobs()[key]), undefined);
    assert.equal(takeRewrite(world.store, world.ref(id), "Ada", world.now()), false);
  });
});
