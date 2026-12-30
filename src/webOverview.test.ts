// The overview (web/src/Overview.tsx). Node cannot run the JSX, so this reads its source.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../web/src/Overview.tsx", import.meta.url), "utf8");

test("the empty board says a Claude Code session files Items only with the optional CLAUDE.md section (#536)", () => {
  assert.match(source, /With the Scope Soup section in the project's CLAUDE\.md, a Claude Code session there can file/);
  assert.doesNotMatch(source, /plan-mode session/i);
});
