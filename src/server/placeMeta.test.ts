// A drop at a place on a real meta branch (#372): when only the neighbours' votes change (the dropped card's own stays), the drop
// is still logged on the dropped card and shared at once, and the neighbours get no line. All names and texts are synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoardView, ItemPage } from "../core/views.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import { createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createServer } from "./server.ts";

test("a drop that only nudges the card below is logged on the dropped card and shows at once (meta branch)", async () => {
  const repo = createTestRepo();
  repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  let tick = 0;
  const clock = (): string => new Date(Date.parse("2026-11-18T09:00:00Z") + 60_000 * tick++).toISOString();
  const host = createMetaBranchHost({ repoDir: repo.dir, allowWrites: true, remote: null, person: { name: "Test Person", email: "test.person@example.invalid" }, machine: "laptop-a", idPrefix: "A", now: clock });
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 600_000, useWatch: false });
  const server = createServer({ store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => sync.refreshNow() });
  const base = (await server.start()).url;
  const headers = { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" };
  const post = async (path: string, body: unknown) => {
    const response = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const todo = async () => ((await (await fetch(`${base}/api/board`, { headers })).json()) as BoardView).lanes.find((lane) => lane.lane === "todo")!.cards.map((card) => card.key);
  const history = async (ref: string) => ((await (await fetch(`${base}/api/item?ref=${ref}`, { headers })).json()) as ItemPage).history.map((line) => line.text);
  try {
    const refs: string[] = [];
    for (const title of ["Paint the fence", "Rake the leaves", "Sweep the path", "Wash the windows"]) refs.push(String((await post("/api/items", { title, todo: true })).body.ref));
    // Age gives 0.25 a place: these votes give the four one score, so age orders them 1, 2, 3, 4.
    for (const [index, vote] of [-0.75, -0.5, -0.25].entries()) await host.write!.editWork!({ host: "metaBranch", kind: "work", id: refs[index]!.split(":")[2]! }, { vote });
    await sync.refreshNow();
    assert.deepEqual(await todo(), refs);
    const lines = [await history(refs[2]!), await history(refs[3]!)];
    // 4 above 3: lowering 3 a cent is the shorter run (raising would move 1 and 2), and 4's own vote stays.
    const placed = await post("/api/item/place", { ref: refs[3], before: refs[2], lane: "todo" });
    assert.equal(placed.status, 200, JSON.stringify(placed.body));
    assert.equal(placed.body.vote, 0);
    // Shared at once: the board shows the new order without waiting for the next poll.
    assert.deepEqual(await todo(), [refs[0], refs[1], refs[3], refs[2]]);
    assert.deepEqual(await history(refs[3]!), [...lines[1]!, "Changed place."], "the dropped card logs the drop");
    assert.deepEqual(await history(refs[2]!), lines[0], "the nudged card gets no line");
  } finally {
    await server.stop();
    await host.stop();
    store.close();
    repo.cleanup();
  }
});
