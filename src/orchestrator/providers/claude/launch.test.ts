// A session's environment: the prompt cache lifetime the project's setting names, nothing that overrides it, and no API key (#338).

import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../../../config/validate.ts";
import { copilotProvider } from "../copilot/index.ts";
import { claudeProvider } from "./index.ts";

function config(extra: Record<string, unknown> = {}) {
  const result = validateConfig({ project: "synthetic", machineName: "laptop-a", repoPath: "repo", ...extra }, "C:\\synthetic");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
}

test("a session runs with CLAUDE_CODE_PROMPT_CACHE_TTL set to the setting: 1h by default, 5m when chosen; its hold is sized by it", () => {
  for (const [given, value, minutes] of [[undefined, "1h", 60], ["1h", "1h", 60], ["5m", "5m", 5]] as const) {
    const c = config(given ? { promptCacheTtl: given } : {});
    for (const resume of [undefined, "agent-s1"]) {
      const launch = claudeProvider.launch({ config: c, role: "implement", prompt: "Go.", partial: false, env: { PATH: "/bin", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_PROMPT_CACHE_TTL: "other", FORCE_PROMPT_CACHING_5M: "1" }, ...(resume ? { resume } : {}) });
      assert.equal(launch.env.CLAUDE_CODE_PROMPT_CACHE_TTL, value, `${given} ${resume}`);
      assert.equal(launch.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(launch.env.FORCE_PROMPT_CACHING_5M, undefined);
      assert.equal(launch.env.PATH, "/bin");
    }
    assert.equal(claudeProvider.cacheMinutes(c), minutes);
    // Copilot has no setting for it: about 5 minutes, whatever the project chose.
    assert.equal(copilotProvider.cacheMinutes(c), 5);
  }
});

test("promptCacheTtl takes only 5m or 1h", () => {
  for (const bad of ["60m", "1 h", 60, true]) {
    const result = validateConfig({ project: "synthetic", machineName: "laptop-a", repoPath: "repo", promptCacheTtl: bad }, "C:\\synthetic");
    assert.equal(result.ok, false, String(bad));
    assert.match(result.ok ? "" : result.errors.join("\n"), /promptCacheTtl must be one of "5m", "1h"/);
  }
});
