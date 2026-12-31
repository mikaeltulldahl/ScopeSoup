// The simulator's meta branch host behaves as the real one where two machines meet (#665).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Ref } from "../model/types.ts";
import { MetaClone, MetaRemote, metaHost } from "./metaHost.ts";

const ID = "A-1";
const ref: Ref = { host: "metaBranch", kind: "work", id: ID };

/** Two machines on one remote, both with A-1 as it was made. */
async function twoMachines() {
  const remote = new MetaRemote();
  let ms = Date.parse("2026-11-25T10:00:00Z");
  const machine = (name: string) => {
    const clone = new MetaClone();
    return { clone, host: metaHost({ remote, clone, machine: name, idPrefix: "A", now: () => new Date(ms).toISOString() }) };
  };
  const a = machine("laptop-a");
  const b = machine("laptop-b");
  await a.host.write!.createWork!({ title: "The tide table" });
  await a.host.work!.listWork();
  await b.host.work!.listWork();
  return { remote, a, b, pass: (seconds: number) => void (ms += seconds * 1000), aside: () => [...(remote.files.get(ID)!.aside?.values() ?? [])] };
}

describe("the simulator's meta branch host", () => {
  test("two edits made online, the second by a machine that had not fetched the first: one is put aside", async () => {
    const { remote, a, b, aside } = await twoMachines();
    await a.host.write!.editWork!(ref, { title: "Tides by month" });
    const second = await b.host.write!.editWork!(ref, { title: "Tides by day" });
    assert.deepEqual([second.shared, second.conflict], ["shared", true]);
    assert.match(remote.files.get(ID)!.itemMd, /Tides by month/);
    assert.deepEqual(aside().map((text) => /Tides by day/.test(text)), [true]);
    await a.host.work!.fetch!();
    await assert.rejects(a.host.write!.editWork!(ref, { title: "Tides by week" }), /is in conflict/);
  });

  test("the second machine fetched the first edit: no conflict", async () => {
    const { a, b, aside } = await twoMachines();
    await a.host.write!.editWork!(ref, { title: "Tides by month" });
    await b.host.work!.fetch!();
    const second = await b.host.write!.editWork!(ref, { title: "Tides by day" });
    assert.deepEqual([second.conflict, aside()], [false, []]);
  });

  test("two edits made offline of a text another machine changed: each is put aside", async () => {
    const { remote, a, b, aside } = await twoMachines();
    await a.host.write!.editWork!(ref, { title: "Tides by month" });
    remote.down = 1;
    for (const title of ["Tides by day", "Tides by week"]) assert.equal((await b.host.write!.editWork!(ref, { title })).shared, "pending");
    remote.down = 0;
    await b.host.work!.listWork();
    assert.equal(b.clone.commits.length, 0);
    assert.deepEqual(aside().map((text) => /title: (.*)/.exec(text)?.[1]?.replaceAll('"', "")).sort(), ["Tides by day", "Tides by week"]);
  });

  test("a read of one Item fetches when the last fetch is a minute ago, and a write only shared is not kept", async () => {
    const { remote, a, b, pass } = await twoMachines();
    await a.host.write!.editWork!(ref, { title: "Tides by month" });
    const title = async () => (await b.host.work!.getWork(ref))!.title;
    assert.equal(await title(), "The tide table");
    pass(60);
    assert.equal(await title(), "Tides by month");
    remote.down = 1;
    await assert.rejects(b.host.write!.appendLog!(ref, { kind: "claimed", by: { who: "scopesoup", agent: true }, fields: { until: "2026-11-25T12:00:00Z" } }, { onlyShared: true }), /did not answer/);
    assert.equal(b.clone.commits.length, 0);
  });

  test("two people settle one conflict differently, one with the current version: both choices wait again, whoever pushes first (#676)", async () => {
    for (const first of ["keeps", "swaps"]) {
      const { remote, a, b, pass, aside } = await twoMachines();
      await a.host.write!.editWork!(ref, { title: "Tides by month" });
      await b.host.write!.editWork!(ref, { title: "Tides by day" });
      pass(61);
      const there = (await a.host.write!.conflictVersions!(ref))!;
      await b.host.work!.listWork();
      const settle = (m: typeof a, text: string) => m.host.write!.resolveConflict!(ref, text, there.aside.map((each) => each.id));
      const [keeps, swaps] = [() => settle(a, there.current!), () => settle(b, there.aside[0]!.text)];
      await (first === "keeps" ? keeps() : swaps());
      await (first === "keeps" ? swaps() : keeps());
      const titles = [remote.files.get(ID)!.itemMd, ...aside()].map((text) => /title: (.*)/.exec(text)?.[1]?.replaceAll('"', ""));
      assert.deepEqual(titles.sort(), ["Tides by day", "Tides by month"], `${first} first`);
    }
  });
});
