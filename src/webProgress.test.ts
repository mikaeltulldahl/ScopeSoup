// The progress label (web/src/Progress.tsx) never shows an estimate of zero ("~0:00"): clockSpan floors, so an estimate under a second is
// shown as one second, as the server's words do. Node cannot run the JSX, so this reads the source.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../web/src/Progress.tsx", import.meta.url), "utf8");

test("the estimate in the label is at least one second", () => {
  assert.match(source, /~\$\{clockSpan\(Math\.max\(progress\.estimateMs, 1000\)\)\}/);
  assert.doesNotMatch(source, /~\$\{clockSpan\(progress\.estimateMs\)\}/);
});
