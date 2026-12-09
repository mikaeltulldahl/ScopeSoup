// The Claude Code provider: `claude -p` with stream-json output. The only place that knows the `claude` CLI, its flags and its
// event format (a test checks it, `providers/boundary.test.ts`). Its fake for tests is `fake-claude.ts`.

import { promptCacheTtl } from "../../../config/types.ts";
import type { AgentProvider } from "../../agent.ts";
import { buildCommand } from "./command.ts";
import { allowedCommandsText, allowedProgramIn } from "./commands.ts";
import { localLogIn, logsFolder } from "./localLog.ts";
import { replyIn, tokensIn, toolCallsIn } from "./readers.ts";
import { createStreamParser } from "./stream.ts";

export const claudeProvider: AgentProvider = {
  name: "claude",
  label: "claude",
  program: (config) => config.claude.path,
  advice: {
    shim: "Set claude.path in the project configuration to the real claude.exe (for the native install: %USERPROFILE%\\.local\\bin\\claude.exe).",
    missing: "Install it, or set claude.path in the project configuration to the full path of the .exe.",
  },
  models: ["haiku", "sonnet", "opus"],
  keyEnv: ["ANTHROPIC_API_KEY"],
  cacheMinutes: (config) => (promptCacheTtl(config) === "1h" ? 60 : 5),

  launch(request) {
    const built = buildCommand(request.config, { role: request.role, ...(request.schema ? { schema: request.schema } : {}) }, request.prompt, request.resume, request.partial);
    const env = { ...request.env };
    // Sessions draw from the subscription, not from an API key that happens to be set.
    if (request.config.claude.dropApiKeyEnv) delete env.ANTHROPIC_API_KEY;
    // It would override the lifetime below for every session.
    delete env.FORCE_PROMPT_CACHING_5M;
    // The cache lifetime the setting names, so the hold for a quick answer knows it (#338): "5m" or "1h", the only values the variable
    // takes (Claude Code 2.1.242 or newer). An explicit value also keeps 1 hour when a subscription draws on usage credits.
    env.CLAUDE_CODE_PROMPT_CACHE_TTL = promptCacheTtl(request.config);
    return { ...built, env };
  },
  reader: (now, root) => createStreamParser(now, root),

  // `--permission-mode dontAsk` with `--allowedTools`: a command not on the list is refused by the CLI.
  commandLimit: "allowlist",
  commandsText: allowedCommandsText,
  refusedProgram: allowedProgramIn,

  // No `readUsage`: `rate_limit_event` lines in the stream carry the usage windows.
  localLog: (env) => localLogIn(logsFolder(env)),

  replyIn,
  toolCallsIn,
  tokensIn,
};
