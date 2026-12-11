// The status line (web/src/StatusLine.tsx). Node cannot run the JSX, so this reads its source.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../web/src/StatusLine.tsx", import.meta.url), "utf8");

test("the status line tells no reset that has passed, hides runners when none is known, and names the usage the account's", () => {
  assert.match(source, /\{!window\.reset && <span class="muted num">resets \{clockTime\(window\.resetsAt, now\)\}<\/span>\}/);
  assert.doesNotMatch(source, /`reset \$\{/);
  assert.match(source, /\{runners\.total > 0 && <div class="status-group">/);
  assert.doesNotMatch(source, />none known</);
  assert.match(source, />Account usage</);
});
