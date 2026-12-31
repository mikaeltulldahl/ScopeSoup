// Claims across machines: two laptops, two meta branch hosts, one bare remote. The claim lines are the
// real ones (hostActions), shared by the writer and read back by the fold. All data is synthetic.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { ProjectConfig } from "../config/types.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import type { MetaBranchHost } from "../hosts/metaBranch/adapter.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/adapter.ts";
import { gitIn } from "../hosts/metaBranch/git.ts";
import type { TestClone, TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { MetaBranchConfig } from "../hosts/metaBranch/adapter.ts";
import { createReach } from "../hosts/reach.ts";
import { counted, silentRemote } from "../hosts/silentRemote.ts";
import { WriteLater } from "../ports/host.ts";
import { createHostActions } from "./hostActions.ts";
import type { Actions } from "./ports.ts";
import { readyItems } from "./candidates.ts";
import { openStore } from "../store/store.ts";

const REF = "refs/scopesoup/meta";
const cleanups: (() => void)[] = [];
after(() => cleanups.reverse().forEach((cleanup) => cleanup()));

interface Laptop {
  host: MetaBranchHost;
  actions: Actions;
  clock: { ms: number };
  clone: TestClone;
}

function origin(): TestRepo {
  const repo = createTestRepo();
  cleanups.push(() => repo.cleanup());
  repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  repo.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  return repo;
}

function laptop(remote: TestRepo, machine: string, prefix: string, start = "2026-11-18T09:00:00Z", tickMs = 1000, beforePush?: () => Promise<unknown>, network?: Pick<MetaBranchConfig, "reach" | "networkTimeoutMs" | "fetchIntervalMs">): Laptop {
  const clone = cloneTestRepo(remote);
  cleanups.push(() => clone.cleanup());
  const clock = { ms: Date.parse(start) };
  // Fetching is done on every read, so that a laptop sees what the other one wrote.
  const host = createMetaBranchHost({
    repoDir: clone.dir, ref: REF, allowWrites: true, person: { name: machine, email: `${machine}@example.invalid` }, machine, idPrefix: prefix,
    now: () => new Date((clock.ms += tickMs)).toISOString(), fetchIntervalMs: 0, ...network,
    ...(beforePush ? { network: async (args, input, env) => (args.includes("push") && (await beforePush()), gitIn(clone.dir)(args, input, env)) } : {}),
  });
  cleanups.push(() => void host.stop?.());
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => ({}) as ProjectConfig, store: openStore(":memory:") });
  return { host, actions, clock, clone };
}

const ref = (id: string): Ref => ({ host: "metaBranch", kind: "work", id });
const at = (l: Laptop): string => new Date(l.clock.ms).toISOString();
const untilFrom = (l: Laptop, minutes: number): string => new Date(l.clock.ms + minutes * 60_000).toISOString();

async function listed(l: Laptop): Promise<WorkItem[]> {
  return (await (l.host.work as NonNullable<MetaBranchHost["work"]>).listWork()).items;
}

describe("claims", { concurrency: 4 }, () => {
test("two laptops claim the same item: one wins, and the picker of the other skips it", async () => {
  const remote = origin();
  const a = laptop(remote, "laptop-a", "A");
  const b = laptop(remote, "laptop-b", "B");
  await (a.host.write?.createWork?.({ title: "Shared work", state: "todo", lane: "todo" }) as Promise<unknown>);
  await (a.host.write?.createWork?.({ title: "Other work", state: "todo", lane: "todo" }) as Promise<unknown>);
  assert.equal(a.actions.claimant, "scopesoup@laptop-a");
  await listed(b); // B syncs before it picks, as the sync loop does

  assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 60), at(a)), { won: true });
  // B has not looked yet when it claims; it learns by sharing and reading back that A was first.
  const lost = await b.actions.claim(ref("A-1"), untilFrom(b, 60), at(b));
  assert.equal(lost.won, false);
  assert.match((lost as { why: string }).why, /held by scopesoup on laptop-a/);

  // B's picker skips A-1 and takes A-2.
  const itemsB = await listed(b);
  const readiness = readyItems(itemsB, [], {}, at(b));
  assert.deepEqual(readiness.ready.map((item) => item.ref.id), ["A-2"]);
  assert.deepEqual(readiness.held.map((entry) => `${entry.item.ref.id}: ${entry.reason}`), ["A-1: held by scopesoup on laptop-a"]);
  assert.deepEqual(await b.actions.claim(ref("A-2"), untilFrom(b, 60), at(b)), { won: true });

  // A sees both claims after its next read.
  const itemsA = await listed(a);
  assert.deepEqual(itemsA.map((item) => `${item.ref.id}:${item.holder?.actor.id}`).sort(), ["A-1:scopesoup@laptop-a", "A-2:scopesoup@laptop-b"]);
});

test("a claim expires without a renewing line, and renewal keeps it", async () => {
  const remote = origin();
  const a = laptop(remote, "laptop-a", "A");
  const b = laptop(remote, "laptop-b", "B");
  await (a.host.write?.createWork?.({ title: "Long work", state: "todo", lane: "todo" }) as Promise<unknown>);
  await listed(b);
  await a.actions.claim(ref("A-1"), untilFrom(a, 30), at(a));

  // 20 minutes on: A renews, so B's claim 25 minutes after the first still does not take it.
  a.clock.ms += 20 * 60_000;
  assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 30), at(a)), { won: true });
  b.clock.ms = a.clock.ms + 5 * 60_000;
  assert.equal((await b.actions.claim(ref("A-1"), untilFrom(b, 30), at(b))).won, false);

  // No renewal from A for longer than the claim lasts: B takes it.
  b.clock.ms = a.clock.ms + 40 * 60_000;
  assert.deepEqual(await b.actions.claim(ref("A-1"), untilFrom(b, 30), at(b)), { won: true });
  assert.equal((await listed(b))[0]?.holder?.actor.id, "scopesoup@laptop-b");
  // Once it has expired and nobody took it, the picker offers it again.
  const idle = readyItems(await listed(b), [], {}, new Date(b.clock.ms + 60 * 60_000).toISOString());
  assert.deepEqual(idle.ready.map((item) => item.ref.id), ["A-1"]);
});

test("a claim again in the second of its release is won: the identical line is written again a second later (#243)", async () => {
  const remote = origin();
  // The clock stands still: the claim, its release and the claim again are written in one second, as in one tick.
  const a = laptop(remote, "laptop-a", "A", "2026-11-18T09:00:00Z", 0);
  await (a.host.write?.createWork?.({ title: "Work", state: "todo", lane: "todo" }) as Promise<unknown>);
  const until = untilFrom(a, 120);
  assert.deepEqual(await a.actions.claim(ref("A-1"), until, at(a)), { won: true });
  await a.actions.release(ref("A-1"), "the job was dropped");
  assert.equal((await listed(a))[0]?.holder, undefined);
  // The same line again would be dropped by the fold as a copy of the first: the claim must still hold the Item.
  assert.deepEqual(await a.actions.claim(ref("A-1"), until, at(a)), { won: true });
  assert.equal((await listed(a))[0]?.holder?.actor.id, "scopesoup@laptop-a");
});

test("a claim that cannot be shared is not won, and a renewal that cannot is not lost: both say to try again", async () => {
  const remote = origin();
  const a = laptop(remote, "laptop-a", "A");
  await (a.host.write?.createWork?.({ title: "Work", state: "todo", lane: "todo" }) as Promise<unknown>);
  // The remote goes away: the claim is written here but cannot be shared.
  a.clone.git(["remote", "set-url", "origin", `${remote.dir}-gone`]);
  const waits = (error: Error): boolean => error instanceof WriteLater && /could not be shared/.test(error.message);
  await assert.rejects(a.actions.claim(ref("A-1"), untilFrom(a, 60), at(a)), waits);
  a.clone.git(["remote", "set-url", "origin", remote.dir]);
  assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 60), at(a)), { won: true });
  a.clone.git(["remote", "set-url", "origin", `${remote.dir}-gone`]);
  a.clock.ms += 40 * 60_000;
  await assert.rejects(a.actions.claim(ref("A-1"), untilFrom(a, 60), at(a)), waits);
});

test("while the remote hangs, the first try of a renewal waits for it and those after it, first claims too, fail at once until the pause is over (#589)", async () => {
  const remote = origin();
  const silent = await silentRemote();
  cleanups.push(silent.close);
  let ms = 0;
  // Short only while the remote hangs: a git that must succeed has the time a loaded machine takes.
  let limit = 60_000;
  const { reach, commands, questions } = counted(createReach({ now: () => ms, answerMs: 900, pauseMs: 120_000 }));
  const a = laptop(remote, "laptop-a", "A", undefined, undefined, undefined, { reach, networkTimeoutMs: () => limit });
  for (const title of ["First", "Second"]) await (a.host.write?.createWork?.({ title, state: "todo", lane: "todo" }) as Promise<unknown>);
  assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 120), at(a)), { won: true });
  const tip = a.clone.git(["rev-parse", REF]);
  a.clone.git(["remote", "set-url", "origin", silent.url]);
  limit = 1000;
  const before = commands();
  a.clock.ms += 61 * 60_000;
  const attempt = (id: string, says: RegExp): Promise<void> => assert.rejects(a.actions.claim(ref(id), untilFrom(a, 120), at(a)), (error: Error) => error instanceof WriteLater && says.test(error.message));
  await attempt("A-1", /did not (finish|answer)/);
  await attempt("A-2", /origin did not answer/);
  assert.deepEqual([commands() - before, questions.length], [1, 1], "a fetch and the question");
  assert.deepEqual(await Promise.all(questions), [false]);
  ms = 119_999;
  for (const id of ["A-1", "A-2"]) await attempt(id, /origin did not answer/);
  assert.deepEqual([commands() - before, questions.length], [1, 1]);
  ms = 120_000;
  for (const id of ["A-1", "A-2"]) await attempt(id, /origin did not answer/);
  assert.deepEqual([commands() - before, questions.length], [1, 2], "only the question, which no claim waits for");
  assert.deepEqual(await Promise.all(questions), [false, false]);
  assert.equal(a.clone.git(["rev-parse", REF]), tip, "nothing waits for a later push");
  a.clone.git(["remote", "set-url", "origin", remote.dir]);
  limit = 60_000;
  ms = 240_000;
  for (const id of ["A-1", "A-2"]) assert.deepEqual(await a.actions.claim(ref(id), untilFrom(a, 120), at(a)), { won: true });
});

test("a claim whose every push lost to the machine that has the Item names it, and does not take the Item when it could go later (#565)", async () => {
  const remote = origin();
  const a = laptop(remote, "laptop-a", "A");
  let writes = 0;
  // One line of laptop-a before each push of laptop-b, whose clock is ten minutes behind; its claim before the last, after which laptop-b gives up.
  const b = laptop(remote, "laptop-b", "B", "2026-11-18T08:50:00Z", 1000, async () => {
    if (++writes === 5) assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 60), at(a)), { won: true });
    else await a.host.write!.appendLog!(ref("A-1"), { kind: "comment", by: { who: "Mira", agent: false }, fields: { text: `Note ${writes}` } });
  });
  await (a.host.write?.createWork?.({ title: "Work", state: "todo", lane: "todo" }) as Promise<unknown>);
  await listed(b);
  assert.deepEqual(await b.actions.claim(ref("A-1"), untilFrom(b, 60), at(b)), { won: false, why: "held by scopesoup on laptop-a" });
  assert.equal(writes, 5);
  await b.host.writer!.share();
  for (const each of [b, a]) assert.equal((await listed(each))[0]?.holder?.actor.id, "scopesoup@laptop-a");
});

// `ago`: how long before the second claim its machine last fetched, by its own clock.
for (const [behind, ago] of [[40, 20], [40, 70], [0, 20], [-40, 20]] as const) {
  test(`two machines claim one Item 10 s apart, the second with its clock ${behind} s behind and its last fetch ${ago} s ago: only the first wins (#674)`, async () => {
    const remote = origin();
    const start = Date.parse("2026-11-18T09:00:00Z");
    const minute = { fetchIntervalMs: 60_000 };
    const a = laptop(remote, "laptop-a", "A", "2026-11-18T09:00:00Z", 0, undefined, minute);
    const b = laptop(remote, "laptop-b", "B", "2026-11-18T09:00:00Z", 0, undefined, minute);
    await (a.host.write?.createWork?.({ title: "Work", state: "todo", lane: "todo" }) as Promise<unknown>);
    const now = start + 10 * 60_000;
    b.clock.ms = now - (behind + ago) * 1000;
    assert.deepEqual((await listed(b)).map((item) => item.holder), [undefined]);
    a.clock.ms = now - 10_000;
    assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 120), at(a)), { won: true });
    b.clock.ms = now - behind * 1000;
    assert.deepEqual(await b.actions.claim(ref("A-1"), untilFrom(b, 120), at(b)), { won: false, why: "held by scopesoup on laptop-a" });
    for (const each of [a, b]) {
      each.clock.ms += 61_000;
      assert.equal((await listed(each))[0]?.holder?.actor.id, "scopesoup@laptop-a");
    }
    // The renewal of the claim that stands is won, and so is a claim once it was let go.
    assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 120), at(a)), { won: true });
    await a.actions.release(ref("A-1"), "done");
    b.clock.ms = Math.max(b.clock.ms, a.clock.ms) + 1000;
    assert.deepEqual(await b.actions.claim(ref("A-1"), untilFrom(b, 120), at(b)), { won: true });
  });
}

test("only a first claim asks the remote before it is written: a renewal of one that stands is one push (#674)", async () => {
  const { reach, commands } = counted(createReach());
  const a = laptop(origin(), "laptop-a", "A", undefined, 0, undefined, { reach, fetchIntervalMs: 60_000 });
  await (a.host.write?.createWork?.({ title: "Work", state: "todo", lane: "todo" }) as Promise<unknown>);
  const asked = async (): Promise<number> => {
    const before = commands();
    a.clock.ms += 1000;
    assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 120), at(a)), { won: true });
    return commands() - before;
  };
  assert.deepEqual([await asked(), await asked()], [2, 1]);
});

for (const taker of ["another machine", "a person"] as const) {
  test(`a claim of ${taker} that comes between the look and the push counts as first, whatever the clocks say (#674)`, async () => {
    const remote = origin();
    const a = laptop(remote, "laptop-a", "A");
    let pushes = 0;
    const b = laptop(remote, "laptop-b", "B", "2026-11-18T08:50:00Z", 1000, async () => {
      if (pushes++ > 0) return;
      if (taker === "another machine") assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 60), at(a)), { won: true });
      else await a.host.write!.appendLog!(ref("A-1"), { kind: "claimed", by: { who: "Mira", agent: false }, fields: { until: untilFrom(a, 60) } });
    });
    await (a.host.write?.createWork?.({ title: "Work", state: "todo", lane: "todo" }) as Promise<unknown>);
    await listed(b);
    const lost = await b.actions.claim(ref("A-1"), untilFrom(b, 60), at(b));
    assert.equal(lost.won, false);
    assert.equal(pushes, 1, "not pushed again");
    await b.host.writer!.share();
    const holders = [(await listed(a))[0]?.holder?.actor.id, (await listed(b))[0]?.holder?.actor.id];
    assert.equal(holders[0], holders[1]);
    assert.doesNotMatch(holders[0]!, /laptop-b/);
  });
}

test("a renewal made offline does not take the Item back from the machine that claimed it once the shared claim had run out (#565)", async () => {
  const remote = origin();
  const a = laptop(remote, "laptop-a", "A");
  const b = laptop(remote, "laptop-b", "B");
  await (a.host.write?.createWork?.({ title: "Work", state: "todo", lane: "todo" }) as Promise<unknown>);
  assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 120), at(a)), { won: true });
  const tip = a.clone.git(["rev-parse", REF]);
  a.clone.git(["remote", "set-url", "origin", `${remote.dir}-gone`]);
  a.clock.ms += 61 * 60_000;
  for (let i = 0; i < 2; i++) await assert.rejects(a.actions.claim(ref("A-1"), untilFrom(a, 120), at(a)), WriteLater);
  assert.equal(a.clone.git(["rev-parse", REF]), tip, "nothing waits for a later push");
  b.clock.ms = a.clock.ms + 64 * 60_000;
  assert.deepEqual(await b.actions.claim(ref("A-1"), untilFrom(b, 120), at(b)), { won: true });
  // Laptop-a is back: it shares what waited, and learns who has the Item.
  a.clone.git(["remote", "set-url", "origin", remote.dir]);
  a.clock.ms = b.clock.ms;
  assert.deepEqual(await a.actions.claim(ref("A-1"), untilFrom(a, 120), at(a)), { won: false, why: "held by scopesoup on laptop-b" });
  assert.equal((await listed(b))[0]?.holder?.actor.id, "scopesoup@laptop-b");
});

test("a shared meta branch with writes on is claimed on by itself, with no rule in any file; one with no remote is not", () => {
  const remote = origin();
  const a = laptop(remote, "laptop-a", "A");
  assert.equal(a.host.info.shared, true);
  assert.equal(a.actions.claims, true);
  const clone = cloneTestRepo(remote);
  cleanups.push(() => clone.cleanup());
  const local = createMetaBranchHost({ repoDir: clone.dir, ref: REF, allowWrites: true, person: { name: "laptop-c", email: "laptop-c@example.invalid" }, machine: "laptop-c", idPrefix: "C", remote: null });
  cleanups.push(() => void local.stop?.());
  const actions = createHostActions({ host: local, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => ({}) as ProjectConfig, store: openStore(":memory:") });
  assert.equal(local.info.shared, undefined);
  assert.equal(actions.claims, undefined);
  const readOnly = createMetaBranchHost({ repoDir: clone.dir, ref: REF });
  assert.equal(createHostActions({ host: readOnly, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => ({}) as ProjectConfig, store: openStore(":memory:") }).claims, undefined);
});
});
