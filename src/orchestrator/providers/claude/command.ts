// The `claude -p` command line for one session: start, resume, command limits and the answer's schema.

import type { McpServer, ProjectConfig } from "../../../config/types.ts";
import type { SessionRole } from "../../../model/types.ts";

export interface BuiltCommand {
  command: string;
  args: string[];
  /** Written to the child's stdin when the prompt does not travel as an argument. */
  stdin?: string;
}

/**
 * What a `git push` has when it forces (`-uf`: git takes short flags together), or deletes a branch on the remote. Two stars after the
 * colon: a rule that ends with `:*` is read as a prefix, so it would refuse other pushes.
 */
const FORCED_OR_DELETING = [" --force*", " -f*", " -uf*", " +*", " --mirror*", " --delete*", " -d*", " :**", " --prune*"];
/** What a `git commit` has when it skips the hooks: `-n` alone, or with `-a` and `-m` in one word. `--no-verify` is refused on any command. */
const HOOKS_SKIPPED = [" -n*", " -an*"];

/** `git <subcommand>` with one of `marks` anywhere after it, also with options before the subcommand (`git -C <folder> push`). */
function gitRules(subcommand: string, marks: readonly string[]): string[] {
  return marks.flatMap((mark) => [`Bash(git ${subcommand}*${mark})`, `Bash(git -* ${subcommand}*${mark})`]);
}

/**
 * Disallowed for every session, whatever its allowedTools say: a force push, a deleted remote branch and a skipped hook are never a
 * session's call. From level 4 (Autopilot) Scope Soup merges, so a session does not push at all. Triage and review only read, so git
 * writes no file for them. A `*` matches any text, anywhere in a rule. The rules stop mistakes in the ordinary spellings; they are no
 * wall (`docs/RULES.md`).
 */
export function disallowedTools(level: number, role: SessionRole): string[] {
  return [
    ...gitRules("push", FORCED_OR_DELETING),
    ...gitRules("commit", HOOKS_SKIPPED), "Bash(*--no-verify*)", "Bash(git -*core.hooks*=*)",
    ...(level >= 4 ? ["Bash(git push*)", "Bash(git -* push)", "Bash(git -* push *)"] : []),
    ...(role === "implement" ? [] : ["Bash(git * --output=*)", "Bash(git * --output *)"]),
  ];
}

/**
 * `--mcp-config`'s JSON for a role's servers, or null for none. `env` carries `${NAME}`: Claude Code reads the value from the
 * environment when it starts the server, so no value is in the command line or any file.
 */
export function mcpConfigJson(servers: Record<string, McpServer> | undefined): string | null {
  const entries = Object.entries(servers ?? {});
  if (entries.length === 0) return null;
  const mcpServers: Record<string, unknown> = {};
  for (const [name, server] of entries) {
    mcpServers[name] = {
      type: "stdio",
      command: server.command,
      args: server.args ?? [],
      ...(server.env ? { env: Object.fromEntries(server.env.map((variable) => [variable, `\${${variable}}`])) } : {}),
    };
  }
  return JSON.stringify({ mcpServers });
}

/** The `claude -p` command line for one session. `partial`: the reply streams as it is written (a chat turn). */
export function buildCommand(config: ProjectConfig, spec: { role: SessionRole; schema?: string }, prompt: string, resume?: string, partial = false): BuiltCommand {
  const role = config.roles[spec.role];
  const viaArg = config.claude.promptVia === "arg";
  const args = [...config.claude.prefixArgs, "-p"];
  if (viaArg) args.push(prompt);
  args.push("--output-format", "stream-json", "--verbose");
  if (partial) args.push("--include-partial-messages");
  args.push("--model", role.model, "--max-turns", String(role.maxTurns), "--permission-mode", role.permissionMode);
  if (role.effort) args.push("--effort", role.effort);
  if (role.allowedTools.length > 0) args.push("--allowedTools", role.allowedTools.join(","));
  args.push("--disallowedTools", disallowedTools(config.level, spec.role).join(","));
  const mcp = mcpConfigJson(role.mcpServers);
  if (mcp) args.push("--mcp-config", mcp);
  if (spec.schema) args.push("--json-schema", spec.schema);
  if (resume) args.push("--resume", resume);
  args.push(...config.claude.extraArgs);
  return viaArg ? { command: config.claude.path, args } : { command: config.claude.path, args, stdin: prompt };
}
