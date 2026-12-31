// Only a revision the reviewer approved goes to the merge queue, whatever asked for its hand-over (#591): played by hand on whole
// machines (`multi.ts`), with the real tick and server, a person's answers and picks going through the server.

import { RemoteUnread } from "../orchestrator/worktree.ts";
import { KEYS } from "../store/keys.ts";
import { parkedOf } from "../orchestrator/jobs.ts";
import { APPROVE, MOVE_ANSWERS } from "../core/personReview.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MultiWorld } from "./multi.ts";
import type { Machine } from "./multi.ts";

const ID = "A-1";
const BRANCH = `scopesoup/${ID}`;
const READY = { ready: true, size: "small", paths: ["src/a.ts"] };
const BUILT = { done: true, summary: "Built." };
const APPROVED = { verdict: "approve", findings: [] };
const CHANGES = { verdict: "changes", findings: [{ severity: "must", text: "Fix it." }] };

interface Play {
  world: MultiWorld;
  a: Machine;
  b: Machine;
  /** The machine fetches and ticks, a few seconds later. */
  look(m: Machine): Promise<void>;
  /** Ends the machine's session on the Item, with a commit first when it `commits`, and the machine looks twice. */
  end(m: Machine, output: unknown, commits?: boolean): Promise<void>;
  /** A commit on the Item's branch in the machine's clone. */
  commit(m: Machine): void;
  level(to: number): Promise<void>;
  /** The question the Item waits on is answered on the machine's board. */
  answer(m: Machine, answer: string): Promise<void>;
  move(m: Machine, to: string): Promise<void>;
  roles(m: Machine): string[];
  /** The revision in the machine's merge queue. */
  queued(m: Machine): string | undefined;
  head(m: Machine): string | undefined;
}

/** Two machines at `level`, both up, with one Item in To do that laptop-a takes. */
async function play(level: number, personReviews = false): Promise<Play> {
  const world = new MultiWorld(1, { machines: 2, items: 1, level, slots: 1, steps: 0, profile: "calm", long: false, ...(personReviews ? { personReviews } : {}) });
  for (const m of world.machines) m.skew = 0;
  await world.init(1);
  const [a, b] = world.machines as [Machine, Machine];
  const key = a.world.key(ID);
  const p: Play = {
    world, a, b,
    async look(m) {
      world.setClock(world.ms + 5_000);
      await world.fetch(m);
      await m.world.apply({ kind: "tick" });
      assert.equal(m.world.tickError, null);
    },
    async end(m, output, commits = false) {
      if (commits) p.commit(m);
      m.world.runner.end(m.world.liveFor(ID)!, "succeeded", output);
      await p.look(m);
      await p.look(m);
    },
    commit(m) {
      const { git } = m.world;
      git.branches.set(BRANCH, git.commit([git.branches.get(BRANCH) ?? git.main], ["src/a.ts"], "work", "agent"));
    },
    async level(to) {
      for (const m of world.machines) await m.world.apply({ kind: "level", to });
    },
    async answer(m, answer) {
      const said = await m.world.request("POST", "/api/answer", { ref: key, answer }, ID);
      assert.equal(said.status, 200, JSON.stringify(said));
    },
    async move(m, to) {
      const said = await m.world.request("POST", "/api/item/move", { ref: key, to }, ID);
      assert.equal(said.status, 200, JSON.stringify(said));
    },
    roles: (m) => m.world.runner.requests.map((each) => each.role),
    queued: (m) => m.world.queue.waiting.get(key)?.sha,
    head: (m) => m.world.git.branches.get(BRANCH),
  };
  await p.look(a);
  return p;
}

/** Level 2, and the implementor committed and did not merge: escalated, with no reviewer in between. */
async function escalated(): Promise<Play> {
  const p = await play(2);
  await p.end(p.a, READY);
  await p.end(p.a, BUILT, true);
  const parked = p.a.world.jobs()[p.a.world.key(ID)]!.at;
  assert.equal(parked.kind === "parked" && parked.parked.retry, "hand-over", JSON.stringify(parked));
  assert.deepEqual(p.roles(p.a), ["triage", "implement"]);
  return p;
}

/** The Item is reviewed next on `m`, nothing of it is in a merge queue before that, and the approved revision goes there. */
async function reviewedFirst(p: Play, m: Machine): Promise<void> {
  await p.look(m);
  await p.look(m);
  for (const each of p.world.machines) assert.equal(p.queued(each), undefined, `an unreviewed change is in ${each.name}'s merge queue`);
  assert.equal(p.roles(m).at(-1), "review");
  await p.end(m, APPROVED);
  assert.ok(p.head(m));
  assert.equal(p.queued(m), p.head(m));
}

describe("a change no reviewer has seen, escalated at level 2, and the level raised to 4 (#591)", () => {
  for (const between of ["nothing", "a restart", "the store lost"] as const) {
    it(`any answer to the escalation has it reviewed first, with ${between} before the answer`, async () => {
      const p = await escalated();
      await p.level(4);
      if (between === "a restart") await p.a.world.apply({ kind: "restart" });
      if (between === "the store lost") await p.a.world.apply({ kind: "lose-store" });
      await p.a.world.apply({ kind: "switch", to: "resume" });
      await p.answer(p.a, "Why so?");
      await reviewedFirst(p, p.a);
    });
  }

  it("the merge queue's pause does not hold back the review", async () => {
    const p = await escalated();
    await p.level(4);
    await p.a.world.request("POST", "/api/merge-queue/pause", {});
    await p.answer(p.a, "Go on.");
    await p.look(p.a);
    await p.look(p.a);
    assert.equal(p.roles(p.a).at(-1), "review");
  });

  for (const lost of [false, true]) {
    it(`In review picked on one machine is a review on the machine that carries on${lost ? ", which has no job" : ""}`, async () => {
      const p = await escalated();
      await p.level(4);
      await p.look(p.b);
      await p.b.world.request("POST", "/api/review/pause", {});
      await p.move(p.b, "in-review");
      if (lost) {
        await p.a.world.apply({ kind: "lose-store" });
        await p.a.world.apply({ kind: "switch", to: "resume" });
      }
      await p.a.world.request("POST", "/api/merge-queue/pause", {});
      await p.look(p.a);
      const job = p.a.world.jobs()[p.a.world.key(ID)];
      assert.equal(job?.at.kind, "review", "it does not wait for the merge queue");
      await p.a.world.request("POST", "/api/merge-queue/start", {});
      await reviewedFirst(p, p.a);
    });
  }

  it("a person's own merge is theirs: the Item is done, with no review", async () => {
    const p = await escalated();
    await p.level(4);
    await p.a.world.apply({ kind: "person-merge", item: ID });
    await p.look(p.a);
    await p.look(p.a);
    assert.equal(p.a.world.items()[0]?.state, "done");
    assert.deepEqual(p.roles(p.a), ["triage", "implement"]);
  });
});

it("a change whose reviewer asked for changes, finished at level 2 with nothing new, is reviewed again at level 4 (#591)", async () => {
  const p = await play(3);
  await p.end(p.a, READY);
  await p.end(p.a, BUILT, true);
  await p.end(p.a, CHANGES);
  assert.equal(p.roles(p.a).at(-1), "implement");
  await p.level(2);
  await p.end(p.a, BUILT);
  await p.level(4);
  await p.answer(p.a, "Why so?");
  await reviewedFirst(p, p.a);
});

/** Level 4, and the reviewer is at work on the implementor's change, which has no commit when it did `nothing`. */
async function reviewing(nothing = false): Promise<Play> {
  const p = await play(4);
  await p.end(p.a, READY);
  await p.end(p.a, BUILT, !nothing);
  assert.equal(p.roles(p.a).at(-1), "review");
  return p;
}

it("a commit made while the reviewer works is reviewed before it is queued (#612)", async () => {
  const p = await reviewing();
  await p.end(p.a, APPROVED, true);
  assert.deepEqual(p.roles(p.a), ["triage", "implement", "review", "review"]);
  await reviewedFirst(p, p.a);
});

for (const nothing of [false, true]) {
  it(`with the store lost after it too${nothing ? ", when the review was to check that nothing is left" : ""}: a Merge queue pick queues no unreviewed commit (#612)`, async () => {
    const p = await reviewing(nothing);
    p.commit(p.a);
    p.a.world.runner.end(p.a.world.liveFor(ID)!, "succeeded", APPROVED);
    await p.look(p.a);
    await p.a.world.apply({ kind: "lose-store" });
    await p.a.world.apply({ kind: "switch", to: "resume" });
    await p.a.world.request("POST", "/api/review/pause", {});
    await p.look(p.a);
    // Refused, or carried out as a review.
    await p.a.world.request("POST", "/api/item/move", { ref: p.a.world.key(ID), to: "merge-queue" }, ID);
    await p.look(p.a);
    assert.equal(p.queued(p.a), undefined);
    await p.a.world.apply({ kind: "switch", to: "resume" });
    await reviewedFirst(p, p.a);
  });
}

it("a commit another machine pushes while the reviewer works is reviewed too (#612)", async () => {
  const p = await reviewing();
  const { git } = p.a.world;
  const read = p.head(p.a)!;
  git.remoteBranches.set(BRANCH, git.commit([read], ["src/b.ts"], "elsewhere", "person"));
  await p.end(p.a, APPROVED);
  assert.deepEqual(p.roles(p.a), ["triage", "implement", "review", "review"]);
  assert.equal(p.queued(p.a), undefined);
  assert.equal(p.head(p.a), git.remoteBranches.get(BRANCH));
  await reviewedFirst(p, p.a);
});

/** Level 4: the reviewer approved the change, and the pushed branch has commits that could not be merged in when the review started. */
async function apart(): Promise<Play> {
  const p = await play(4);
  await p.end(p.a, READY);
  const { git } = p.a.world;
  p.commit(p.a);
  git.remoteBranches.set(BRANCH, git.commit([git.main], ["src/b.ts"], "elsewhere", "person"));
  git.conflicting.add(BRANCH);
  await p.end(p.a, BUILT);
  await p.end(p.a, APPROVED);
  assert.deepEqual(p.roles(p.a), ["triage", "implement", "review"], "the same revision is not reviewed again and again (#612)");
  assert.equal(p.queued(p.a), undefined);
  const { at } = p.a.world.jobs()[p.a.world.key(ID)]!;
  assert.match(at.kind === "parked" ? at.parked.reason : "", /has commits that this branch lacks.*so the merge would leave them out/);
  return p;
}

it("pushed commits that could not be merged in are not left out of the merge without a word: an answer has them merged in and reviewed (#619)", async () => {
  const p = await apart();
  const { git } = p.a.world;
  // The conflicting push does not hold the answer back: the implementor merges them in.
  await p.answer(p.a, "Keep both.");
  await p.look(p.a);
  await p.look(p.a);
  assert.deepEqual(p.roles(p.a), ["triage", "implement", "review", "implement"]);
  assert.match(p.a.world.runner.requests.at(-1)?.message ?? "", /Merge the remote's branch into this one/);
  git.branches.set(BRANCH, git.commit([p.head(p.a)!, git.remoteBranches.get(BRANCH)!], [], "both", "agent"));
  await p.end(p.a, BUILT);
  await reviewedFirst(p, p.a);
  assert.equal(git.contains(git.remoteBranches.get(BRANCH)!, p.head(p.a)!), true);
});

for (const on of ["a", "b"] as const) {
  it(`a person may leave them out: a Merge queue pick on laptop-${on} queues the approved revision (#619)`, async () => {
    const p = await apart();
    const approved = p.head(p.a);
    if (on === "a") await p.move(p.a, "merge-queue");
    else {
      // The Item's page there sends the pick as the question's answer.
      await p.look(p.b);
      await p.answer(p.b, MOVE_ANSWERS["merge-queue"]);
    }
    for (let n = 0; n < 3; n++) await p.look(p.a);
    assert.deepEqual(p.roles(p.a), ["triage", "implement", "review"]);
    assert.equal(p.queued(p.a), approved);
  });
}

for (const paused of [false, true]) {
  for (const conflicts of [false, true]) {
    it(`commits pushed ${paused ? "after a person's Approve, while the merge queue is paused" : "while the change waits for a person's review"}, are reviewed or asked about${conflicts ? ", also when they conflict" : ""} (#619)`, async () => {
      const p = await play(4, true);
      await p.end(p.a, READY);
      await p.end(p.a, BUILT, true);
      await p.end(p.a, APPROVED);
      const { git } = p.a.world;
      const job = () => p.a.world.jobs()[p.a.world.key(ID)]!;
      assert.equal(parkedOf(job())?.as, "needs-review");
      const push = (): void => {
        if (conflicts) git.conflicting.add(BRANCH);
        git.remoteBranches.set(BRANCH, git.commit([conflicts ? git.main : p.head(p.a)!], ["src/b.ts"], "elsewhere", "person"));
      };
      if (paused) p.a.world.store.setValue(KEYS.mergeQueue, "paused");
      else push();
      await p.answer(p.a, APPROVE);
      await p.look(p.a);
      if (paused) {
        push();
        p.a.world.store.setValue(KEYS.mergeQueue, "started");
      }
      for (let n = 0; n < 3; n++) await p.look(p.a);
      assert.equal(p.queued(p.a), undefined);
      assert.deepEqual(p.roles(p.a), ["triage", "implement", "review", "review"]);
      if (!conflicts) return;
      await p.end(p.a, APPROVED);
      assert.equal(p.queued(p.a), undefined);
      assert.match(parkedOf(job())?.reason ?? "", /has commits that this branch lacks/);
    });
  }
}

for (const from of ["a person's Approve", "the review"]) {
  it(`a remote that cannot be read at the hand-over after ${from}: it waits, and commits pushed meanwhile are reviewed once it can (#619)`, async () => {
    const personal = from !== "the review";
    const p = await play(4, personal);
    await p.end(p.a, READY);
    await p.end(p.a, BUILT, true);
    const { git, runner } = p.a.world;
    const { pushedHead } = runner;
    const push = (): void => void git.remoteBranches.set(BRANCH, git.commit([p.head(p.a)!], ["src/b.ts"], "elsewhere", "person"));
    const unread = async (): Promise<never> => {
      throw new RemoteUnread("the remote could not be read");
    };
    if (personal) {
      await p.end(p.a, APPROVED);
      push();
      runner.pushedHead = unread;
      await p.answer(p.a, APPROVE);
    } else {
      push();
      runner.pushedHead = unread;
      await p.end(p.a, APPROVED);
    }
    let said = 0;
    p.a.world.store.onEvent((event) => void (event.kind === "orchestrator.remote_wait" && said++));
    for (let n = 0; n < 4; n++) await p.look(p.a);
    assert.equal(p.queued(p.a), undefined);
    assert.equal(p.a.world.jobs()[p.a.world.key(ID)]!.at.kind, "hand-over");
    assert.equal(p.a.world.jobs()[p.a.world.key(ID)]!.remoteUnread?.why, "the remote could not be read", "the card says why");
    assert.ok(said <= 1, "not said again at every tick");
    runner.pushedHead = pushedHead!;
    for (let n = 0; n < 3; n++) await p.look(p.a);
    assert.equal(p.queued(p.a), undefined);
    assert.deepEqual(p.roles(p.a), ["triage", "implement", "review", "review"]);
  });
}
