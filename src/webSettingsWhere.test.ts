// Where the Settings page (web/src/Settings.tsx) sends a person for a setting it has no field for. Node cannot run the JSX, so this
// reads its source.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { combineFiles, SHARED_KEYS } from "./config/shared.ts";

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const source = read("../web/src/Settings.tsx");

test("for a role's MCP servers and allowed commands the page names the shared settings, which take them, and not the file that refuses them (#600)", () => {
  assert.ok(SHARED_KEYS.includes("roles"));
  assert.match(combineFiles({ roles: { implement: { mcpServers: {} } } }, {}).errors.join(" "), /roles is a project setting/);
  const paragraph = (key: string): string => source.split("\n").find((line) => line.includes(`<p class="muted">`) && line.includes(`roles.&lt;role&gt;.${key}`)) ?? assert.fail(key);
  for (const key of ["mcpServers", "allowedTools"]) {
    assert.match(paragraph(key), /project's shared settings/);
    assert.doesNotMatch(paragraph(key), /configuration file|the file/);
  }
  // The section it names is there.
  const section = /docs\/RUNNING\.md, "([^"]+)"/.exec(paragraph("mcpServers"))?.[1];
  assert.ok(section && read("../docs/RUNNING.md").split(/\r?\n/).includes(`### ${section}`), section);
});
