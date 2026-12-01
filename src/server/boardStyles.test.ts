import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CSS = readFileSync(resolve(ROOT, "web", "src", "styles.css"), "utf8");

function rule(selector: string): string {
  const at = CSS.indexOf(`${selector} {`);
  assert.notEqual(at, -1, `no rule for ${selector}`);
  return CSS.slice(at, CSS.indexOf("}", at));
}

test("a card's plan number and its dot stay on one line, beside the first line of the title", () => {
  const num = rule(".card-head > .num");
  assert.match(num, /white-space:\s*nowrap/);
  assert.match(num, /flex:\s*none/);
  assert.match(rule(".card-head"), /align-items:\s*baseline/);
});

test("Triage now on a Backlog card is a button, not a pill like the labels (#321)", () => {
  assert.match(rule(".tag"), /border-radius:\s*999px/);
  const button = rule(".card-triage .triage-now");
  assert.match(button, /border-radius:\s*4px/);
  assert.match(button, /background:\s*var\(--accent-soft\)/);
  assert.match(button, /color:\s*var\(--accent\)/);
});

test("on a wide window the lanes sit in one row, however many the level shows (#314)", () => {
  const at = CSS.indexOf("@media (min-width: 1180px)");
  assert.notEqual(at, -1);
  const wide = CSS.slice(at, CSS.indexOf("\n}", at));
  assert.match(wide, /grid-auto-flow:\s*column/);
  assert.match(wide, /grid-auto-columns:\s*minmax\(0, 1fr\)/);
  assert.doesNotMatch(wide, /repeat\(\d+/);
});

test("a narrow lane's title row keeps its count whole and lets the switch wrap below the title (#314)", () => {
  assert.match(rule(".lane h2"), /flex-wrap:\s*wrap/);
  assert.match(rule(".lane-toggle .count"), /white-space:\s*nowrap/);
  assert.match(rule(".lane-toggle .count"), /flex:\s*none/);
});
