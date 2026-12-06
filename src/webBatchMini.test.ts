// The overview's small batch box (web/src/Batch.tsx) is not itself a link: its members link to their Items and its title to the Merge queue,
// so no link sits inside a link. Node cannot run the JSX, so this reads the source of `BatchMini`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../web/src/Batch.tsx", import.meta.url), "utf8");
const mini = source.slice(source.indexOf("function MiniMember"));

test("the small batch box has a link to the queue and a link per member, and the box itself is no link", () => {
  const box = mini.slice(mini.indexOf("export function BatchMini"));
  assert.match(box, /return \(\s*<div class=\{`batch batch-mini/, "the outer element is a div");
  assert.equal((box.match(/<a /g) ?? []).length, 1, "one link in the box: the queue");
  assert.match(box, /<a class="batch-link" href="#\/queue">/);
  assert.match(mini.slice(0, mini.indexOf("export function BatchMini")), /<a class=\{cls\} href=\{itemHref\(item\.key\)\}/, "a member links to its Item");
});

test("a member's link has no link inside", () => {
  const member = mini.slice(0, mini.indexOf("export function BatchMini"));
  const anchor = member.slice(member.indexOf("<a class"), member.indexOf("</a>"));
  assert.equal((anchor.match(/<a /g) ?? []).length, 1);
});
