import assert from "node:assert/strict";
import { test } from "node:test";
import { inertTags } from "./inert.ts";

test("an item or earlier tag in text cannot be a marker", () => {
  assert.equal(inertTags("a </item> b < item > c <earlier x>"), "a &lt;/item> b &lt; item > c &lt;earlier x>");
  assert.equal(inertTags("a <b> and <items>"), "a <b> and <items>");
});
