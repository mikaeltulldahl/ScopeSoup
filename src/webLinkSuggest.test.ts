// The link form's suggestions (web/src/linkSuggest.ts): by id and by the words of the title, never the Item itself.

import assert from "node:assert/strict";
import { test } from "node:test";
import { idOfKey, linkSuggestions } from "../web/src/linkSuggest.ts";

const row = (id: string, title: string) => ({ key: `metaBranch:work:${id}`, label: id, title });
const rows = [row("L-14", "Tide heights in metres"), row("L-4", "Document the length table"), row("L-5", "Length of the harbour table"), row("L-6", "Charts")];

test("a link's suggestions match the id and the words of the title, case-insensitive, an exact id first", () => {
  assert.deepEqual(linkSuggestions(rows, "4", "").map((each) => each.label), ["L-4", "L-14"]);
  assert.deepEqual(linkSuggestions(rows, "l-4", "").map((each) => each.label), ["L-4"]);
  assert.deepEqual(linkSuggestions(rows, "TABLE length", "").map((each) => each.label), ["L-4", "L-5"]);
  assert.deepEqual(linkSuggestions(rows, "  ", ""), []);
  assert.equal(idOfKey("github:work:342"), "342");
});

test("a link's suggestions never offer the Item itself", () => {
  assert.deepEqual(linkSuggestions(rows, "table", "metaBranch:work:L-4").map((each) => each.label), ["L-5"]);
});
