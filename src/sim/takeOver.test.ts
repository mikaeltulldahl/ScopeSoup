// Two whole machines of the multiplayer profile (`multi.ts`) played by hand: what a machine without the job does with an Item another
// machine asked about and is off (#437). The machine that asked sleeps through the rest, or comes back late.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { metaHost } from "./metaHost.ts";
import { MultiWorld } from "./multi.ts";
import type { Machine } from "./multi.ts";
import { parkedOf } from "../orchestrator/jobs.ts";
import { workLines } from "../orchestrator/recover.ts";
import { TOO_LARGE } from "../orchestrator/scope.ts";
import { WRAP_UP } from "../orchestrator/tick.ts";
import type { WorkItem } from "../model/types.ts";

const ID = "A-1";
const READY = { ready: true, size: "small", paths: ["src/a.ts"] };
const LARGE = { ...READY, size: "large" };

interface Play {
  world: MultiWorld;
  a: Machine;
  b: Machine;
  /** The machine fetches and ticks, a few seconds later. */
  look(m: Machine): Promise<void>;
  /** Ends the machine's session on the Item, and the machine looks. */
  end(m: Machine, output: unknown, status?: "succeeded" | "failed"): Promise<void>;
  /** The Item as the remote has it. */
  item(): Promise<WorkItem>;
  roles(m: Machine): string[];
}

/** Two machines and one Item in To do. `seenBefore`: laptop-b read the new Item before laptop-a took it, and was off until now. */
async function play(seenBefore: boolean, level = 3): Promise<Play> {
  const world = new MultiWorld(1, { machines: 2, items: 1, level, slots: 1, steps: 0, profile: "calm", long: false });
  for (const m of world.machines) m.skew = 0;
  await world.init(1);
  const [a, b] = world.machines as [Machine, Machine];
  const p: Play = {
    world, a, b,
    async look(m) {
      world.setClock(world.ms + 5_000);
      await world.fetch(m);
      await m.world.apply({ kind: "tick" });
      assert.equal(m.world.tickError, null);
    },
    async end(m, output, status = "succeeded") {
      m.world.runner.end(m.world.liveFor(ID)!, status, output);
      await p.look(m);
    },
    item: async () => (await metaHost({ remote: world.remote, machine: "observer", idPrefix: "O", now: () => new Date(world.ms).toISOString() }).work!.getWork(b.world.ref(ID)))!,
    roles: (m) => m.world.runner.requests.map((each) => each.role),
  };
  if (seenBefore) {
    // Paused on laptop-b: it reads the Item and starts nothing.
    await b.world.apply({ kind: "switch", to: "pause" });
    await p.look(b);
    await b.world.apply({ kind: "switch", to: "resume" });
    assert.deepEqual(p.roles(b), []);
  }
  await p.look(a);
  return p;
}

describe("an Item another machine asked about, while that machine is off (#437)", () => {
  for (const seenBefore of [false, true]) {
    const when = seenBefore ? "that read the Item before" : "that never read the Item before";

    it(`too large: a smaller size on the board of a machine without the job ${when} ends the question and the implement step is next`, async () => {
      const p = await play(seenBefore);
      await p.end(p.a, LARGE);
      assert.deepEqual((await p.item()).openQuestions?.map((each) => each.question), [TOO_LARGE]);
      await p.world.fetch(p.b);
      assert.equal(p.b.world.jobs()[p.b.world.key(ID)], undefined);
      const set = await p.b.world.request("POST", "/api/item/scope", { ref: p.b.world.key(ID), size: "small" }, ID);
      assert.equal(set.status, 200);
      assert.deepEqual((await p.item()).openQuestions ?? [], [], "nobody is asked any more");
      await p.look(p.b);
      await p.look(p.b);
      assert.deepEqual(p.roles(p.b), ["implement"]);
      // laptop-a is back: it leaves the Item to laptop-b.
      await p.look(p.a);
      await p.look(p.a);
      assert.deepEqual(p.roles(p.a), ["triage"]);
      assert.deepEqual((await p.item()).openQuestions ?? [], []);
    });

    it(`an answered escalation of the implement step goes on at implement on a machine ${when}, on the pushed branch`, async () => {
      const p = await play(seenBefore);
      await p.end(p.a, READY);
      await p.look(p.a);
      assert.deepEqual(p.roles(p.a), ["triage", "implement"]);
      const branch = `scopesoup/${ID}`;
      const { git } = p.a.world;
      const work = git.commit([git.branches.get(branch)!], ["src/a.ts"], "half of it", "agent");
      git.branches.set(branch, work);
      for (let n = 0; n < 8 && !(await p.item()).openQuestions?.length; n++) {
        if (p.a.world.liveFor(ID)) await p.end(p.a, undefined, "failed");
        else {
          p.world.setClock(p.world.ms + 10 * 60_000);
          await p.look(p.a);
        }
      }
      assert.match((await p.item()).openQuestions?.[0]?.question ?? "", /^The implement step failed/);
      await p.look(p.a);
      // Answered on laptop-b's board before its tick made a job of the wait.
      await p.world.fetch(p.b);
      assert.equal(p.b.world.jobs()[p.b.world.key(ID)], undefined);
      const given = await p.b.world.request("POST", "/api/answer", { ref: p.b.world.key(ID), answer: "The disk was full. Go on." }, ID);
      assert.equal(given.status, 200, JSON.stringify(given.json));
      await p.look(p.b);
      await p.look(p.b);
      assert.deepEqual(p.roles(p.b), ["implement"]);
      assert.equal(p.b.world.git.contains(work, p.b.world.git.branches.get(branch)!), true, "it starts on laptop-a's work");
      await p.look(p.a);
      await p.look(p.a);
      assert.equal(p.a.world.liveFor(ID), undefined, "laptop-a leaves it to laptop-b");
      assert.deepEqual((await p.item()).openQuestions ?? [], []);
    });
  }

  // Found by M16 on seed 31 (150 steps): the job was dropped and the Item started as new in the same tick, before its log was read again.
  it("a machine whose own job on the Item is out of date reads the log before it starts anything: an answered question goes on at implement", async () => {
    const p = await play(false);
    const { a, b } = p;
    await p.end(a, READY);
    await p.look(a);
    a.world.runner.end(a.world.liveFor(ID)!, "failed");
    // laptop-a tries again later, and is off from here. laptop-b takes the Item once the claim ran out, and asks.
    await p.look(a);
    p.world.setClock(p.world.ms + 121 * 60_000);
    await p.look(b);
    await p.look(b);
    await p.end(b, { done: false, summary: "Could not finish." });
    assert.deepEqual(p.roles(b), ["implement"]);
    // Answered on laptop-a's board, which still has its old job; laptop-b is off now.
    await p.world.fetch(a);
    const before = p.roles(a).length;
    assert.equal((await a.world.request("POST", "/api/answer", { ref: a.world.key(ID), answer: "Go on." }, ID)).status, 200);
    for (let n = 0; n < 3; n++) await p.look(a);
    assert.deepEqual(p.roles(a).slice(before), ["implement"]);
  });

  it("too large: the machine that asked, back first after a smaller size on another board, goes on with implement, not triage", async () => {
    const p = await play(false);
    await p.end(p.a, LARGE);
    await p.world.fetch(p.b);
    assert.equal((await p.b.world.request("POST", "/api/item/scope", { ref: p.b.world.key(ID), size: "small" }, ID)).status, 200);
    await p.look(p.a);
    await p.look(p.a);
    assert.deepEqual(p.roles(p.a), ["triage", "implement"]);
    await p.look(p.b);
    await p.look(p.b);
    assert.deepEqual(p.roles(p.b), [], "laptop-b leaves it to laptop-a");
  });

  it("too large: a size whose answer never reached the log is ended by the machine that can go on, once, and not by a paused one", async () => {
    const p = await play(false);
    await p.end(p.a, LARGE);
    const { b } = p;
    await b.world.host.write!.appendLog!(b.world.ref(ID), { kind: "scope", by: { who: "Ada", agent: false }, fields: { size: "medium", paths: [] } });
    const ends = async (): Promise<number> => ((await p.item()).log ?? []).filter((line) => line.kind === "answer").length;
    await b.world.apply({ kind: "switch", to: "pause" });
    await p.look(b);
    await p.look(b);
    assert.deepEqual([await ends(), (await p.item()).holder], [0, undefined], "paused, it takes nothing from a machine that could go on");
    await b.world.apply({ kind: "switch", to: "resume" });
    for (let n = 0; n < 4; n++) await p.look(b);
    assert.deepEqual([await ends(), p.roles(b)], [1, ["implement"]]);
    assert.deepEqual((await p.item()).openQuestions ?? [], []);
    await p.look(p.a);
    await p.look(p.a);
    assert.deepEqual(p.roles(p.a), ["triage"]);
  });

  it("work only on the machine that asked: another waits for its claim to run out, says what it goes on without, and the work is merged in later", async () => {
    const p = await play(false);
    await p.end(p.a, READY);
    await p.look(p.a);
    const branch = `scopesoup/${ID}`;
    const { git } = p.a.world;
    const work = git.commit([git.branches.get(branch)!], ["src/a.ts"], "half of it", "agent");
    git.branches.set(branch, work);
    // It asks, holds the Item for a quick answer (its work is not pushed), and is off from here.
    await p.end(p.a, { done: false, summary: "Half done.", decision: { question: "Metres or feet?", options: ["Metres", "Feet"], recommendation: "Metres" } });
    assert.equal(git.remoteBranches.get(branch), undefined);
    await p.world.fetch(p.b);
    assert.equal((await p.b.world.request("POST", "/api/answer", { ref: p.b.world.key(ID), answer: "Metres" }, ID)).status, 200);
    await p.look(p.b);
    await p.look(p.b);
    assert.deepEqual(p.roles(p.b), [], "laptop-a holds it: its work is only there");
    p.world.setClock(p.world.ms + 121 * 60_000);
    await p.look(p.b);
    await p.look(p.b);
    assert.deepEqual(p.roles(p.b), ["implement"]);
    const said = p.b.world.store.eventsAfter(0, 10_000).filter((each) => each.kind === "orchestrator.recovered").map((each) => String((each.data as { reason: string }).reason));
    assert.match(said.at(-1) ?? "", /the implement step is next, from what is pushed: the claim of .*laptop-a ran out, and work it has not pushed is merged into the branch once that machine is back/);
    // laptop-a is back: its implementor wraps up what it had, and that goes to the pushed branch. It starts nothing more.
    await p.look(p.a);
    assert.equal(p.a.world.runner.requests.at(-1)?.message, WRAP_UP);
    await p.end(p.a, { done: false, summary: "Half done: the other half is left." });
    const ran = p.roles(p.a).length;
    await p.look(p.a);
    await p.look(p.a);
    assert.deepEqual([p.roles(p.a).length, p.a.world.liveFor(ID), p.a.world.jobs()[p.a.world.key(ID)]], [ran, undefined, undefined]);
    assert.deepEqual((await p.item()).openQuestions ?? [], []);
    const pushed = git.remoteBranches.get(branch);
    assert.ok(pushed && git.contains(work, pushed) === true, "laptop-a's work is on the remote");
  });
});

describe("a machine whose claim ran out while another took the Item over (#437)", () => {
  const branch = `scopesoup/${ID}`;

  // Seed 81 (A2), and seed 225 (A2, H6) with no session running: it asked a person to check which machine holds the Item.
  for (const runs of [true, false]) {
    it(`asks nobody: it leaves the Item to the other machine, ${runs ? "its session stopped and its work pushed" : "its next step not started"}`, async () => {
      const p = await play(false);
      const { a, b } = p;
      let work: string | undefined;
      if (!runs) await a.world.apply({ kind: "switch", to: "pause" });
      await p.end(a, READY);
      await p.look(a);
      if (runs) {
        const { git } = a.world;
        work = git.commit([git.branches.get(branch)!], ["src/a.ts"], "half of it", "agent");
        git.branches.set(branch, work);
      }
      assert.deepEqual(p.roles(a), runs ? ["triage", "implement"] : ["triage"]);
      p.world.setClock(p.world.ms + 121 * 60_000);
      await p.look(b);
      await p.look(b);
      assert.deepEqual(p.roles(b), ["implement"]);
      // Without a fetch: the renewal finds that the claim is gone. The session's claim is read at the fetch.
      if (runs) await p.world.fetch(a);
      await a.world.apply({ kind: "tick" });
      await a.world.apply({ kind: "tick" });
      assert.deepEqual([a.world.tickError, a.world.liveFor(ID), a.world.jobs()[a.world.key(ID)]], [null, undefined, undefined]);
      assert.equal(a.world.store.eventsAfter(0, 10_000).some((each) => each.kind === "orchestrator.escalated"), false);
      if (work) {
        const pushed = a.world.git.remoteBranches.get(branch);
        assert.ok(pushed && a.world.git.contains(work, pushed) === true, "its work is on the remote");
      }
      assert.ok(b.world.liveFor(ID), "the other machine's session goes on");
    });
  }

  // Seed 64 (M9): the late wrap-up read as the first machine going on with the Item.
  it("writes its wrap-up late: the machine that took over keeps its job, and goes on from its own work", async () => {
    const p = await play(false);
    const { a, b } = p;
    await p.end(a, READY);
    await p.look(a);
    await p.end(a, { done: false, summary: "Half done.", decision: { question: "Metres or feet?", options: ["Metres", "Feet"], recommendation: "Metres" } });
    p.world.setClock(p.world.ms + 121 * 60_000);
    await p.look(b);
    assert.equal((await b.world.request("POST", "/api/answer", { ref: b.world.key(ID), answer: "Metres" }, ID)).status, 200);
    await p.look(b);
    await p.look(b);
    assert.deepEqual(p.roles(b), ["implement"]);
    // laptop-b waits for its reviewer when laptop-a's wrap-up comes.
    const { git } = b.world;
    git.branches.set(branch, git.commit([git.branches.get(branch)!], ["src/a.ts"], "all of it", "agent"));
    await b.world.apply({ kind: "switch", to: "pause" });
    await p.end(b, { done: true, summary: "Did it." });
    await p.look(a);
    assert.equal(a.world.runner.requests.at(-1)?.message, WRAP_UP);
    await p.end(a, { done: false, summary: "Half done: the other half is left." });
    assert.ok(((await p.item()).log ?? []).some((line) => line.fields.wrapUp === true && line.by.machine === a.name));
    await p.look(b);
    await p.look(b);
    assert.equal(b.world.store.eventsAfter(0, 10_000).some((each) => each.kind === "orchestrator.job_dropped"), false, "laptop-b keeps its job");
    await b.world.apply({ kind: "switch", to: "resume" });
    await p.look(b);
    assert.deepEqual(p.roles(b), ["implement", "review"]);
  });
});

// Seed 133: the wait laptop-b rebuilt from the log stood at triage, so it did not see the person's Triage move, tried the hand-over of a
// branch it does not have, and asked again after each answer.
it("a failed hand-over answered after a person's Triage move: a machine without the branch starts the triage, and asks nothing again (#437)", async () => {
  const p = await play(false, 2);
  const { a, b } = p;
  await p.end(a, READY);
  await p.look(a);
  const branch = `scopesoup/${ID}`;
  const { git } = a.world;
  git.branches.set(branch, git.commit([git.branches.get(branch)!], ["src/a.ts"], "all of it", "agent"));
  await p.end(a, { done: true, summary: "Did it." });
  await p.look(a);
  assert.match((await p.item()).openQuestions?.[0]?.question ?? "", /^The implementor said the work is done, but /);
  // A Triage move on laptop-b's board, which has not read the question; then the question is answered, and laptop-a is off.
  await b.world.host.write!.appendLog!(b.world.ref(ID), { kind: "edited", by: { who: "Ada", agent: false }, fields: { changed: ["work"], restart: "triage", via: "Triage again", after: workLines((await p.item()).log ?? []) } });
  await p.look(b);
  await p.look(b);
  await p.world.fetch(a);
  assert.equal((await a.world.request("POST", "/api/answer", { ref: a.world.key(ID), answer: "Go on." }, ID)).status, 200);
  for (let n = 0; n < 4; n++) await p.look(b);
  assert.equal(((await p.item()).log ?? []).filter((line) => line.kind === "question").length, 1, "nothing is asked again");
  assert.deepEqual(p.roles(b), ["triage"]);
});

for (const [there, level] of [["no branch", 4], ["a branch still at main", 4], ["no branch", 2]] as const) {
  it(`In review picked at level ${level} on a machine with ${there} for finished work another machine pushed: that revision is reviewed, with no implementor before it (#593)`, async () => {
    const p = await play(false, 2);
    const { a, b } = p;
    await p.end(a, READY);
    await p.look(a);
    const branch = `scopesoup/${ID}`;
    const { git } = a.world;
    const built = git.commit([git.branches.get(branch)!], ["src/a.ts"], "all of it", "agent");
    git.branches.set(branch, built);
    await p.end(a, { done: true, summary: "Did it." });
    await p.look(a);
    assert.match((await p.item()).openQuestions?.[0]?.question ?? "", /^The implementor said the work is done, but /);
    if (there === "a branch still at main") b.world.git.branches.set(branch, git.main);
    for (const m of [a, b]) await m.world.apply({ kind: "level", to: level });
    await p.look(b);
    assert.equal((await b.world.request("POST", "/api/item/move", { ref: b.world.key(ID), to: "in-review" }, ID)).status, 200);
    await p.look(b);
    await p.look(b);
    assert.deepEqual(p.roles(b), ["review"]);
    assert.equal(b.world.git.branches.get(branch), built);
  });
}

it("pushed work of an Item closed and opened again, on a machine with no branch: it is brought here and reviewed, and nobody is asked to free a branch (#618)", async () => {
  const p = await play(false, 4);
  const { a, b } = p;
  await p.end(a, READY);
  await p.look(a);
  const branch = `scopesoup/${ID}`;
  const { git } = a.world;
  const built = git.commit([git.branches.get(branch)!], ["src/a.ts"], "all of it", "agent");
  git.branches.set(branch, built);
  await a.world.apply({ kind: "switch", to: "pause" });
  await p.end(a, { done: true, summary: "Built." });
  const log = (state: string) => b.world.host.write!.appendLog!(b.world.ref(ID), { kind: "edited", by: { who: "Ada", agent: false }, fields: { changed: ["state"], state } });
  await log("done");
  await p.look(a);
  git.remoteBranches.set(branch, built);
  await log("todo");
  p.world.setClock(p.world.ms + 5_000);
  // laptop-a had the first of its reviewers judge the same revision since: the review is next.
  await a.world.host.write!.appendLog!(a.world.ref(ID), { kind: "session", by: { who: "scopesoup", agent: true }, fields: { role: "review", outcome: "succeeded", summary: "The first review approves.", sessionId: "s9", next: "review" } });
  // laptop-a is off, and its claim runs out.
  p.world.setClock(p.world.ms + 3 * 3600_000);
  for (let n = 0; n < 3; n++) await p.look(b);
  assert.equal(b.world.jobs()[b.world.key(ID)]?.at.kind, "review");
  assert.deepEqual(p.roles(b), ["review"]);
  assert.equal(b.world.git.branches.get(branch), built);
  assert.deepEqual((await p.item()).openQuestions ?? [], []);
});

it("In review picked for pushed work whose branch here is stuck at main, checked out: a person is told, and an answer once it is free has it reviewed (#618)", async () => {
  const p = await play(false, 2);
  const { a, b } = p;
  await p.end(a, READY);
  await p.look(a);
  const branch = `scopesoup/${ID}`;
  const { git } = a.world;
  const built = git.commit([git.branches.get(branch)!], ["src/a.ts"], "all of it", "agent");
  git.branches.set(branch, built);
  await p.end(a, { done: true, summary: "Did it." });
  await p.look(a);
  b.world.git.branches.set(branch, git.main);
  // A person's own checkout, which Scope Soup does not free.
  const { worktrees } = b.world.git;
  worktrees.set("persons", { workspace: "persons", branch, dirty: [], untracked: [], detached: false, item: "" });
  worktrees.delete = (name) => name !== "persons" && Map.prototype.delete.call(worktrees, name);
  for (const m of [a, b]) await m.world.apply({ kind: "level", to: 4 });
  await p.look(b);
  assert.equal((await b.world.request("POST", "/api/item/move", { ref: b.world.key(ID), to: "in-review" }, ID)).status, 200);
  for (let n = 0; n < 3; n++) await p.look(b);
  assert.deepEqual(p.roles(b), []);
  const parked = b.world.jobs()[b.world.key(ID)]!.at;
  assert.match(parked.kind === "parked" ? parked.parked.reason : "", /its work \(revision \w{7}\) is on origin, but the branch on this machine has none of it/);
  // Answered while it is still held: asked again, and nothing is implemented again.
  assert.equal((await b.world.request("POST", "/api/answer", { ref: b.world.key(ID), answer: "Is it?" }, ID)).status, 200);
  for (let n = 0; n < 3; n++) await p.look(b);
  assert.deepEqual(p.roles(b), []);
  assert.equal(b.world.jobs()[b.world.key(ID)]!.at.kind, "parked");
  Map.prototype.delete.call(worktrees, "persons");
  assert.equal((await b.world.request("POST", "/api/answer", { ref: b.world.key(ID), answer: "It is free now." }, ID)).status, 200);
  for (let n = 0; n < 3; n++) await p.look(b);
  assert.deepEqual(p.roles(b), ["review"]);
  assert.equal(b.world.git.branches.get(branch), built);
});

describe("approved or finished work goes on as on the machine that did it (#437)", () => {
  const branch = `scopesoup/${ID}`;
  const commit = (m: Machine, subject: string): string => {
    const { git } = m.world;
    const sha = git.commit([git.branches.get(branch)!], ["src/a.ts"], subject, "agent");
    git.branches.set(branch, sha);
    return sha;
  };
  const answer = async (p: Play, m: Machine, said: string): Promise<void> => {
    await p.world.fetch(m);
    const given = await m.world.request("POST", "/api/answer", { ref: m.world.key(ID), answer: said }, ID);
    assert.equal(given.status, 200, JSON.stringify(given.json));
  };
  /** laptop-a built it, and its reviewer approved. */
  const approved = async (level: number): Promise<Play> => {
    const p = await play(false, level);
    const { a } = p;
    await p.end(a, READY);
    await p.look(a);
    commit(a, "all of it");
    await p.end(a, { done: true, summary: "Did it." });
    await p.look(a);
    assert.deepEqual(p.roles(a), ["triage", "implement", "review"]);
    a.world.git.push(branch);
    await p.end(a, { verdict: "approve", findings: [] });
    return p;
  };

  for (const how of ["asks", "asks and wraps up", "asks, and the wait is read while open", "is off before it starts"] as const) {
    it(`level 3, the implementor that merges approved work ${how}: the other machine's merges it, with no second review`, async () => {
      const p = await approved(3);
      const { a, b } = p;
      if (how === "is off before it starts") p.world.setClock(p.world.ms + 121 * 60_000);
      else {
        await p.look(a);
        assert.equal(p.roles(a).at(-1), "implement");
        await p.end(a, { done: false, summary: "Main is frozen.", decision: { question: "Merge now or wait?", options: ["Now", "Wait"], recommendation: "Now" } });
        if (how === "asks and wraps up") {
          p.world.setClock(p.world.ms + 61 * 60_000);
          await p.look(a);
          await p.end(a, { done: false, summary: "Not merged yet." });
          await p.look(a);
        }
        p.world.setClock(p.world.ms + 121 * 60_000);
        if (how === "asks, and the wait is read while open") await p.look(b);
        await answer(p, b, "Now");
      }
      await p.look(b);
      await p.look(b);
      assert.deepEqual(p.roles(b), ["implement"]);
      assert.match(b.world.runner.requests[0]!.message ?? "", /a reviewer approved it\. Merge it now/);
      b.world.git.mergeToMain(b.world.git.branches.get(branch)!, "session told", b.world.key(ID));
      await p.end(b, { done: true, summary: "Merged." });
      await p.look(b);
      assert.deepEqual([p.roles(b), (await p.item()).state], [["implement"], "done"]);
    });
  }

  it("level 2, a failed hand-over answered before the other machine made a job of the wait: it looks again and its implementor merges, with no triage", async () => {
    const p = await play(false, 2);
    const { a, b } = p;
    await p.end(a, READY);
    await p.look(a);
    commit(a, "all of it");
    await p.end(a, { done: true, summary: "Did it." });
    await p.look(a);
    assert.match((await p.item()).openQuestions?.[0]?.question ?? "", /^The implementor said the work is done, but /);
    await answer(p, b, "Merge it now.");
    for (let n = 0; n < 3; n++) await p.look(b);
    assert.deepEqual(p.roles(b), ["implement"]);
    assert.match(b.world.runner.requests[0]!.message ?? "", /A person answered your question about merging/);
    assert.equal(((await p.item()).log ?? []).filter((line) => line.kind === "question").length, 1);
  });

  it("a revision that only the machine that is off has: the event says what the step waits for, not that it starts", async () => {
    const p = await play(false);
    const { a, b } = p;
    await p.end(a, READY);
    await p.look(a);
    const sha = commit(a, "all of it");
    await p.end(a, { done: true, summary: "Did it." });
    await p.look(a);
    await p.end(a, { verdict: "changes", findings: [{ severity: "must", text: "Wrong unit." }] });
    await p.look(a);
    await p.end(a, { done: false, summary: "Which?", decision: { question: "Metres or feet?", options: ["Metres", "Feet"], recommendation: "Metres" } });
    await answer(p, b, "Metres");
    p.world.setClock(p.world.ms + 121 * 60_000);
    await p.look(b);
    await p.look(b);
    const said = (kind: string): string[] => b.world.store.eventsAfter(0, 10_000).filter((each) => each.kind === kind).map((each) => String((each.data as { reason: string }).reason));
    assert.equal(said("orchestrator.work_elsewhere").length, 1);
    assert.deepEqual(p.roles(b), []);
    assert.match(said("orchestrator.recovered").at(-1) ?? "", new RegExp(`the implement step is next, once revision ${sha.slice(0, 7)} is here or on the remote: the claim of .*laptop-a ran out`));
  });

  // The close judges every head, here and pushed, against main and what merged (`keptDone`).
  it("level 4, a late wrap-up pushes a commit onto the branch of a queued change: the merge keeps the branch with it, and says so", async () => {
    const p = await play(false, 4);
    const { a, b } = p;
    await p.end(a, READY);
    await p.look(a);
    const late = commit(a, "half of it");
    await p.end(a, { done: false, summary: "Half done.", decision: { question: "Metres or feet?", options: ["Metres", "Feet"], recommendation: "Metres" } });
    await answer(p, b, "Metres");
    p.world.setClock(p.world.ms + 121 * 60_000);
    await p.look(b);
    await p.look(b);
    commit(b, "all of it");
    await p.end(b, { done: true, summary: "Did it." });
    await p.look(b);
    await p.end(b, { verdict: "approve", findings: [] });
    await p.look(b);
    assert.equal(b.world.queue.waiting.size, 1, "queued");
    await p.look(a);
    assert.equal(a.world.runner.requests.at(-1)?.message, WRAP_UP);
    await p.end(a, { done: false, summary: "Half done: the other half is left." });
    await p.look(a);
    await b.world.apply({ kind: "queue", item: ID, merge: true });
    for (let n = 0; n < 3; n++) await p.look(b);
    assert.equal((await p.item()).state, "done");
    for (const m of [a, b]) {
      p.world.setClock(p.world.ms + 31 * 60_000);
      await p.look(m);
    }
    const pushed = b.world.git.remoteBranches.get(branch);
    assert.ok(pushed && b.world.git.contains(late, pushed) === true, "the late commit is on the remote's branch");
    const kept = b.world.store.eventsAfter(0, 10_000).filter((each) => each.kind === "orchestrator.branch_kept");
    assert.match(String((kept[0]?.data as { reason?: string } | undefined)?.reason), /A-1 is done, and scopesoup\/A-1 is kept: it holds work that is not on main/);
  });
});

describe("a question asked offline by a machine that had lost the Item", () => {
  const asks = (question: string) => ({
    ready: false, notReadyReason: "It is not clear.", size: "small", paths: ["src/a.ts"], blockers: [], questions: [{ question, options: ["Yes", "No"], recommendation: "Yes" }],
  });

  it("is withdrawn when the machine that went on waits for a person itself, and both wait for that one's (#628)", async () => {
    const p = await play(false);
    const open = async () => (await p.item()).openQuestions?.map((each) => each.question);
    p.a.link.down = 1000;
    await p.end(p.a, asks("Metres or feet?"));
    assert.equal(await open(), undefined, "only in laptop-a's clone");
    // Its claim runs out: laptop-b takes the Item over, asks, and lets it go to wait.
    p.world.setClock(p.world.ms + 3 * 60 * 60_000);
    await p.look(p.b);
    await p.end(p.b, asks("How big?"));
    assert.deepEqual(await open(), ["How big?"]);
    assert.equal((await p.item()).holder, undefined);
    p.a.link.down = 0;
    for (let n = 0; n < 3; n++) for (const m of [p.a, p.b]) await p.look(m);
    assert.deepEqual(await open(), ["How big?"]);
    assert.ok((await p.item()).log?.some((line) => line.kind === "question" && line.fields.question === "Metres or feet?"), "it had reached the log");
    for (const m of [p.a, p.b]) assert.match(parkedOf(m.world.jobs()[m.world.key(ID)])?.reason ?? "", /^How big\?/);
    assert.deepEqual([p.roles(p.a), p.roles(p.b)], [["triage"], ["triage"]]);
  });
});
