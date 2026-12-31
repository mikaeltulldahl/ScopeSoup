import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildBoard } from "../core/board.ts";
import { unsharedWords } from "../core/status.ts";
import { snapshot } from "../core/testing.ts";
import type { ShareState } from "../core/snapshot.ts";
import type { SharingReport } from "../hosts/metaBranch/writer.ts";
import { openStore } from "../store/store.ts";
import { lateShare, recordShare, UNSHARED_KEY } from "./shareState.ts";

const report = (state: SharingReport["state"], waiting = 0, problem?: string): SharingReport => ({
  at: "x", state, pushes: 0, refusedPushes: 0, replayed: 0, waiting, conflicts: [], renamed: [], locks: [], ...(problem ? { problem } : {}),
});
const T0 = "2026-12-03T09:00:00.000Z";
const later = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const notice = (share: ShareState | undefined, at: string) => buildBoard({ ...snapshot({}), ...(share ? { share } : {}) }, new Date(at)).unshared;
const events = (store: ReturnType<typeof openStore>) => store.eventsOfKinds(["share.failing", "share.recovered"], 100).reverse();

test("sharing state: since is the first failed round, kept by later failures with the newest error; a good round clears it", () => {
  const store = openStore(":memory:");
  assert.deepEqual(recordShare(store, report("shared"), T0, "laptop-a"), { machine: "laptop-a", lastOkAt: T0 });
  assert.deepEqual(recordShare(store, report("pending", 2, "no route to host"), later(1), "laptop-a"), { machine: "laptop-a", failed: { since: later(1), reason: "no route to host", waiting: 2 } });
  assert.deepEqual(recordShare(store, report("pending", 3, "the token was refused"), later(2), "laptop-a"), { machine: "laptop-a", failed: { since: later(1), reason: "the token was refused", waiting: 3 } });
  assert.deepEqual(recordShare(store, report("shared"), later(3), "laptop-a"), { machine: "laptop-a", lastOkAt: later(3) });
  const kinds = events(store);
  assert.deepEqual(kinds.map((each) => [each.kind, each.actor]), [["share.failing", "orchestrator"], ["share.recovered", "orchestrator"]], "an event when it starts and when it ends, not each round");
});

test("turning sharing off (local) clears the value, with its event, and gives no state", () => {
  const store = openStore(":memory:");
  recordShare(store, report("pending", 1, "no route to host"), T0, "laptop-a");
  assert.equal(store.getValue(UNSHARED_KEY), T0);
  assert.equal(recordShare(store, report("local"), later(1), "laptop-a"), undefined);
  assert.equal(store.getValue(UNSHARED_KEY), "");
  assert.deepEqual(events(store).map((each) => each.kind), ["share.failing", "share.recovered"]);
});

test("the notice shows 30 minutes after the first failed round, not before, names the machine, the time and the error, and goes on a good share (#347)", () => {
  const store = openStore(":memory:");
  recordShare(store, report("shared"), T0, "laptop-a");
  let share = recordShare(store, report("pending", 0, "Permission denied (publickey)"), later(1), "laptop-a");
  assert.equal(notice(share, later(30)), undefined, "not before 30 minutes");
  share = recordShare(store, report("pending", 2, "remote: Repository not found."), later(31), "laptop-a");
  const shown = notice(share, later(31));
  assert.deepEqual(shown, { machine: "laptop-a", since: later(1), error: "remote: Repository not found.", waiting: 2 });
  assert.equal(
    unsharedWords(shown!, "09:01 (30 min ago)"),
    "laptop-a cannot reach the remote since 09:01 (30 min ago). Last error: remote: Repository not found. 2 writes wait; other machines do not see them until it does.",
  );
  assert.equal(unsharedWords({ machine: "laptop-a", error: "no route to host", waiting: 0 }, "09:00 (30 min ago)"), "laptop-a cannot reach the remote since 09:00 (30 min ago). Last error: no route to host.", "a period after an error that has none; nothing about writes when none wait");
  assert.match(unsharedWords({ machine: "laptop-a", error: "x", waiting: 1 }, "t"), /1 write waits; other machines do not see it until it does\.$/);
  share = recordShare(store, report("shared"), later(32), "laptop-a");
  assert.equal(notice(share, later(32)), undefined);
  assert.equal(store.getValue(UNSHARED_KEY), "");
});

test("a good share, then a round 10 h later fails: no notice yet (a laptop waking before its network is up) (#347)", () => {
  const store = openStore(":memory:");
  recordShare(store, report("shared"), T0, "laptop-a");
  const share = recordShare(store, report("pending", 1, "Could not resolve host"), later(600), "laptop-a");
  assert.equal(notice(share, later(600)), undefined);
  assert.equal(notice(share, later(630))?.since, later(600));
});

test("a good share in between starts the 30 minutes again (#347)", () => {
  const store = openStore(":memory:");
  recordShare(store, report("pending", 1, "no route to host"), T0, "laptop-a");
  recordShare(store, report("shared"), later(20), "laptop-a");
  const share = recordShare(store, report("pending", 1, "no route to host"), later(21), "laptop-a");
  assert.equal(notice(share, later(50)), undefined, "29 minutes since the failure after the good share");
  assert.equal(notice(share, later(51))?.since, later(21));
});

test("since survives a restart: a new store handle on the same file (#347)", () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-share-"));
  try {
    const file = join(dir, "scopesoup.sqlite");
    const first = openStore(file);
    recordShare(first, report("shared"), T0, "laptop-a");
    recordShare(first, report("pending", 1, "no route to host"), later(5), "laptop-a");
    first.close();
    const second = openStore(file);
    const share = recordShare(second, report("pending", 1, "no route to host"), later(40), "laptop-a");
    assert.equal(share?.failed?.since, later(5));
    assert.equal(notice(share, later(40))?.since, later(5));
    assert.deepEqual(events(second).map((each) => each.kind), ["share.failing"], "no second event for the same failing");
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a round that does not come back is not shared, unless another went well while it waited (#594)", () => {
  const failed: ShareState = { machine: "laptop-a", failed: { since: T0, reason: "no route to host", waiting: 2 } };
  const said = { state: "pending", problem: "origin has not answered for 10 seconds" };
  assert.deepEqual(lateShare("origin", 10_000, undefined, later(5)), { ...said, waiting: 0 });
  assert.deepEqual(lateShare("origin", 10_000, failed, later(5)), { ...said, waiting: 2 });
  assert.deepEqual(lateShare("origin", 10_000, { machine: "laptop-a", lastOkAt: later(4) }, later(5)), { ...said, waiting: 0 });
  // The loop's round ended 2 seconds ago, and this one, asked for before that, waited behind it.
  const ago = new Date(Date.parse(later(5)) - 2000).toISOString();
  assert.equal(lateShare("origin", 10_000, { machine: "laptop-a", lastOkAt: ago }, later(5)), null);
});
