// The version panel (web/src/Version.tsx). Node cannot run the JSX, so this reads its source.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../web/src/Version.tsx", import.meta.url), "utf8");
const actions = source.slice(source.indexOf("version-actions"), source.indexOf("{asking && ("));

test("Check now stays beside Upgrade: a still newer release may be out (#656)", () => {
  // Upgrade is there or not; Check now is not its alternative. Not during a switch: a slow check would hold up Cancel.
  assert.match(actions, /\{view\.available && latest && \(\s*<button type="button" class="primary"/);
  assert.match(actions, /\n        <button type="button" disabled=\{busy \|\| active \|\| view\.checking \|\| view\.checkOff !== null\} onClick=\{\(\) => act\("check"\)\}>/);
});

test("the dialogs of Upgrade and Go back say that what runs now starts again by itself (#656)", () => {
  assert.doesNotMatch(source, /comes back paused/);
  assert.equal(source.match(/What was running before the pause starts again by itself/g)?.length, 2);
});
