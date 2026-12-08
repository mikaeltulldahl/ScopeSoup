// The text a restructuring moves, and which of it an edited list leaves in no Item (#438). Names and texts are synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { RestructureOp } from "../model/restructure.ts";
import { lostText } from "./movedText.ts";

const NOW: Record<string, string> = { "A-2": "Keep this.\n\nMoved text.\n  Second moved line.", "A-1": "Old text." };
const now = (item: string): string | undefined => NOW[item];
const take: RestructureOp = { op: "edit", item: "A-2", seen: "", description: "Keep this." };
const put: RestructureOp = { op: "edit", item: "A-1", seen: "", description: "Old text.\n\nMoved text.\nSecond moved line." };
const proposed = [take, put];

test("a list that is not edited loses nothing; leaving out the operation that gets the text loses it, line by line", () => {
  assert.deepEqual(lostText(proposed, proposed, now), []);
  assert.deepEqual(lostText(proposed, [take], now), [{ item: "A-2", text: "Moved text." }, { item: "A-2", text: "Second moved line." }]);
});

test("leaving out both operations, or only the one that takes the text, loses nothing", () => {
  assert.deepEqual(lostText(proposed, [], now), []);
  assert.deepEqual(lostText(proposed, [put], now), []);
  assert.deepEqual(lostText(proposed, [{ ...take, description: undefined, title: "New title" } as RestructureOp, put], now), []);
});

test("text copied by hand into another operation is not lost, whether it makes an Item or edits one; a changed text of the getter still counts", () => {
  const made: RestructureOp = { op: "create", item: "new-1", title: "T", description: "Moved text.\nSecond moved line.", verification: "" };
  assert.deepEqual(lostText(proposed, [take, made], now), []);
  assert.deepEqual(lostText(proposed, [take, { ...put, description: "Moved text.\nSecond moved line." }], now), []);
  assert.deepEqual(lostText(proposed, [take, { ...put, description: "Moved text." }], now), [{ item: "A-2", text: "Second moved line." }]);
  assert.deepEqual(lostText(proposed, [take, { ...put, description: "Other." }], now).map((each) => each.text), ["Moved text.", "Second moved line."]);
});

test("a line the list does not move (it is reworded, or only dropped) is not named", () => {
  const reword: RestructureOp[] = [{ ...take, description: "Keep this.\nReworded." }, { ...put, description: "Old text.\nSomething else." }];
  assert.deepEqual(lostText(reword, [reword[0]!], now), []);
  const drop: RestructureOp[] = [take];
  assert.deepEqual(lostText(drop, drop, now), []);
});
