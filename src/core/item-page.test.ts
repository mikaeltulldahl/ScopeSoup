import assert from "node:assert/strict";
import { test } from "node:test";
import { buildItemPage } from "./item-page.ts";
import { at, change, ref, snapshot, T0, verdict, work } from "./testing.ts";

test("the store's job says merged before the record is read back: the row says merged and is green, with no row for the merge's own commit", () => {
  const scopesoup = { who: "scopesoup", machine: "laptop-a", agent: true };
  const item = work(7, {
    hostRecord: {
      rewriteRounds: 0, rewriteQuestions: [],
      log: [
        { at: at(-3), by: scopesoup, kind: "revision", fields: { sha: "0123456789abcdef" } },
        { at: at(-2), by: scopesoup, kind: "check", fields: { sha: "0123456789abcdef", verdict: "pass", batch: 2 } },
      ],
    },
  });
  const snap = snapshot({
    works: [item],
    changes: [change(10, [7], { state: "merged", verdicts: [verdict("review", "pass")] })],
    jobs: [{ subject: ref("work", 7), stage: "queue", step: "review", phase: { at: "merged", sha: "0123456789abcdef", closeOwed: false } }],
    parked: [{ subject: ref("work", 7), as: "queued", reason: "Merged on main as 0123456 in batch 2.", at: at(-1) }],
  });
  const page = buildItemPage(snap, item.ref, new Date(T0))!;
  assert.deepEqual(page.rounds.map((row) => [row.step, row.tone]), [["check", "good"], ["merged", "good"]]);
});

test("a job closed because nothing was left has no merge: no merged row, and the commits row stays", () => {
  const item = work(7, { hostRecord: { rewriteRounds: 0, rewriteQuestions: [], log: [{ at: at(-3), by: { who: "scopesoup", agent: true }, kind: "revision", fields: { sha: "0123456789abcdef" } }] } });
  const snap = snapshot({ works: [item], jobs: [{ subject: ref("work", 7), stage: "review", step: "review", phase: { at: "merged", sha: "", closeOwed: false } }] });
  const rows = buildItemPage(snap, item.ref, new Date(T0))!.rounds;
  assert.deepEqual(rows.map((row) => row.step), ["commits"]);
});
