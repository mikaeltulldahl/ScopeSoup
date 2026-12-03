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
import { recordShare, UNSHARED_KEY } from "./shareState.ts";

const report = (state: SharingReport["state"], waiting = 0, problem?: string): SharingReport => ({
  at: "x", state, pushes: 0, refusedPushes: 0, replayed: 0, waiting, conflicts: [], renamed: [], locks: [], ...(problem ? { problem } : {}),
});
const T0 = "2026-12-03T09:00:00.000Z";
const later = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const notice = (share: ShareState | undefined, at: string) => buildBoard({ ...snapshot({}), ...(share ? { share } : {}) }, new Date(at)).unshared;
const events = (store: ReturnType<typeof openStore>) => store.eventsOfKinds(["share.failing", "share.recovered"], 100).map((each) => each.kind).reverse();

test("sharing state: a failure keeps since when it is not shared and the waiting count, a good round clears it, singleplayer has none", () => {
  const store = openStore(":memory:");
  const ok = recordShare(store, undefined, report("shared"), T0, "laptop-a");
  assert.deepEqual(ok, { machine: "laptop-a", lastOkAt: T0 });
  const bad = recordShare(store, ok, report("pending", 2, "no route to host"), later(1), "laptop-a");
  assert.deepEqual(bad, { machine: "laptop-a", failed: { since: T0, reason: "no route to host", waiting: 2 } });
  const worse = recordShare(store, bad, report("pending", 3, "the token was refused"), later(2), "laptop-a");
  assert.deepEqual(worse, { machine: "laptop-a", failed: { since: T0, reason: "the token was refused", waiting: 3 } }, "a later failure keeps since, with the newest error");
  assert.deepEqual(recordShare(store, worse, report("shared"), later(3), "laptop-a"), { machine: "laptop-a", lastOkAt: later(3) });
  assert.equal(recordShare(store, undefined, report("local"), later(4), "laptop-a"), undefined);
  assert.deepEqual(events(store), ["share.failing", "share.recovered"], "an event when it starts and when it ends, not each round");
});

test("the notice shows after 30 minutes without a good share, not before, names the machine, the time and the error, and goes on a good share (#347)", () => {
  const store = openStore(":memory:");
  let share = recordShare(store, undefined, report("shared"), T0, "laptop-a");
  share = recordShare(store, share, report("pending", 1, "Permission denied (publickey)"), later(1), "laptop-a");
  assert.equal(notice(share, later(29)), undefined, "not before 30 minutes");
  share = recordShare(store, share, report("pending", 1, "remote: Repository not found."), later(30), "laptop-a");
  const shown = notice(share, later(30));
  assert.deepEqual(shown, { machine: "laptop-a", since: T0, error: "remote: Repository not found." });
  assert.equal(
    unsharedWords(shown!, "09:00 (30 min ago)"),
    "laptop-a has not shared its state with the remote since 09:00 (30 min ago). Last error: remote: Repository not found. Other machines do not see its progress until it does.",
  );
  assert.match(unsharedWords({ machine: "laptop-a", error: "no route to host" }, "09:00 (30 min ago)"), /Last error: no route to host\. Other/, "a period after an error that has none");
  share = recordShare(store, share, report("shared"), later(31), "laptop-a");
  assert.equal(notice(share, later(31)), undefined);
  assert.equal(store.getValue(UNSHARED_KEY), "");
});

test("a good share in between starts the 30 minutes again (#347)", () => {
  const store = openStore(":memory:");
  let share = recordShare(store, undefined, report("pending", 1, "no route to host"), T0, "laptop-a");
  share = recordShare(store, share, report("shared"), later(20), "laptop-a");
  share = recordShare(store, share, report("pending", 1, "no route to host"), later(21), "laptop-a");
  assert.equal(notice(share, later(45)), undefined, "25 minutes since the good share");
  assert.equal(notice(share, later(50))?.since, later(20));
});

test("since when it is not shared survives a restart: a new store handle on the same file (#347)", () => {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-share-"));
  try {
    const file = join(dir, "scopesoup.sqlite");
    const first = openStore(file);
    const ok = recordShare(first, undefined, report("shared"), T0, "laptop-a");
    recordShare(first, ok, report("pending", 1, "no route to host"), later(5), "laptop-a");
    first.close();
    const second = openStore(file);
    // After the restart nothing is in memory: the first round fails again.
    const share = recordShare(second, undefined, report("pending", 1, "no route to host"), later(40), "laptop-a");
    assert.equal(share?.failed?.since, T0);
    assert.equal(notice(share, later(40))?.since, T0);
    assert.deepEqual(events(second), ["share.failing"], "no second event for the same failing");
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
