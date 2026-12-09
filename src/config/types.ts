// The project configuration. Loaded from `scopesoup.config.json`; see docs/RULES.md for the core rules and the levels.
// Every rule and every number carries the reason it was set, in the words of whoever set it.

import type { SessionRole } from "../model/types.ts";
import type { PersonReviews } from "../core/personReview.ts";

export const ROLES: readonly SessionRole[] = ["triage", "implement", "review"];

export interface NumberSetting {
  value: number;
  /** Why, in the words of whoever set it; "" when the file gives none (the settings page asks for none). */
  reason: string;
}

export interface Settings {
  /** Most sessions at once, of every role: 1 favours efficiency, more favours speed. */
  maxParallelSessions: NumberSetting;
  tickSeconds: NumberSetting;
  /** No stream event for this long is a stall. */
  stallTimeoutMinutes: NumberSetting;
  /** Hard limit on one session, whatever it is doing. */
  sessionTimeoutMinutes: NumberSetting;
  /** No new triage starts while this many things wait for a person (asks, drafts, decisions to look at). */
  waitingCapTriage: NumberSetting;
  /** No new work (a first implement step) starts while this many things wait for a person. */
  waitingCapWork: NumberSetting;
  /** The share of what Scope Soup uses (by expected use, over a week) that re-triages of To do Items it chooses on its own may take (#217). */
  retriageShare: NumberSetting;
  /** Slider 1 to 5 over the failed attempts of one step and the review-and-fix rounds before the item goes to a person; see persistence.ts. */
  persistence: NumberSetting;
  retryBackoffCapSeconds: NumberSetting;
  /** The most the check command may run at merging before it is stopped and counts as failed. */
  checkTimeoutMinutes: NumberSetting;
  /** The merge queue's smallest batch: at least this many ready changes are tried together once the queue has the outcomes to size by (level 4). */
  queueMinBatch: NumberSetting;
  /** The merge queue's largest batch: a chain is never longer than this. */
  queueMaxBatch: NumberSetting;
  /** f: what a red check costs in addition, as a share of a full check, until the queue's own reruns have measured it. */
  queueRerunCost: NumberSetting;
  /** How many outcomes (merged changes and culprits) the queue needs before it sizes batches by the model instead of the plain rule. */
  queueMinOutcomes: NumberSetting;
}

export type SettingName = keyof Settings;

/** What `claude --effort` accepts (`claude --help`, "--effort <level>"). Higher effort uses more of the usage windows. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** The agent CLIs a role can run on (`src/orchestrator/providers/`). */
export const PROVIDER_NAMES = ["claude", "copilot"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

/** Triage's size of an Item: the implementor's effort (decision 105). */
export const TASK_SIZES = ["small", "medium", "large"] as const;
export type TaskSize = (typeof TASK_SIZES)[number];

export interface RoleConfig {
  /** The agent CLI the role's sessions run on. Absent: "claude". */
  provider?: ProviderName;
  /** The model, in the words of the role's provider. */
  model: string;
  /**
   * Implement only: the model per triage size (decision 105). A size left out, or the whole map, takes `model`. With it, the
   * implementor steps up to the next stronger known model after two send-backs by review.
   */
  modelBySize?: Partial<Record<TaskSize, string>>;
  /** Copilot only: the Auto routing profile (`--auto-tier`) when the model is "fusion" or "auto". Absent there: "balance". */
  autoTier?: string;
  /** Claude only: the reasoning effort (`--effort`), one of `EFFORT_LEVELS`. Absent: the CLI's own default. */
  effort?: string;
  maxTurns: number;
  /** Permission rules passed as `--allowedTools`. */
  allowedTools: string[];
  permissionMode: string;
  /** MCP servers the role's sessions get, by name (`mcpServers`, docs/RUNNING.md). Their tools are added to `allowedTools` when the file is read. */
  mcpServers?: Record<string, McpServer>;
}

/** One MCP server of a role. Values never sit in the file: `env` names variables whose values come from the environment. */
export interface McpServer {
  command: string;
  args?: string[];
  env?: string[];
}

/** The `allowedTools` entry that allows every tool of an MCP server (Claude Code's own form, `mcp__<server>`). */
export const MCP_TOOL_PREFIX = "mcp__";
export function mcpToolEntry(server: string): string {
  return `${MCP_TOOL_PREFIX}${server}`;
}

export interface ClaudeConfig {
  /** The executable. Spawned directly, never through a shell (on Windows: an .exe, not a .cmd). */
  path: string;
  /** Arguments placed before Scope Soup's own, for running the CLI through `node <script>`. */
  prefixArgs: string[];
  /** Arguments placed after Scope Soup's own. */
  extraArgs: string[];
  /** How the prompt reaches the CLI. "stdin" has no length limit. */
  promptVia: "stdin" | "arg";
  /** Remove ANTHROPIC_API_KEY from the child's environment so sessions draw from the subscription. */
  dropApiKeyEnv: boolean;
}

export interface CopilotConfig {
  /** The executable. Spawned directly, never through a shell (on Windows: copilot.exe, not a .cmd). */
  path: string;
  /** Arguments placed before Scope Soup's own, for running the CLI through `node <script>`. */
  prefixArgs: string[];
  /** Arguments placed after Scope Soup's own. */
  extraArgs: string[];
  /** The plan's premium requests per month: Copilot reports no window, so this is its budget. Absent: Copilot sessions are not paced. */
  monthlyRequests?: number;
  /** The day of the month (1 to 28, UTC) the allowance resets. Absent: the 1st. */
  resetDay?: number;
}

/**
 * "worktree": git worktrees of `repoPath` under `workspacesDir`, reused across items like a pool (`slots.ts`).
 * "pool": full clones kept side by side (for a project that is a submodule of an outer repository).
 * A session gets a free clone and works in `<clone>/<projectSubdir>`, the project's own repository.
 */
export type WorkspacesConfig =
  | { kind: "worktree" }
  | {
    kind: "pool";
    /** Absolute. The clones, in the order they are handed out. */
    paths: string[];
    /** Relative to each clone, inside it. "." when the clone is the project's repository. */
    projectSubdir: string;
    /**
     * Gitignore patterns, relative to the project's repository, for build output that is not
     * ignored: kept when a session's leftovers are discarded as its clone is freed. Absent: none.
     */
    keep?: string[];
  };

/**
 * Where the project's items live. Tokens are never here: they stay in the environment.
 * Absent: the host comes from the SCOPESOUP_GITHUB_* and SCOPESOUP_META_* environment variables.
 */
export type HostConfig =
  | {
    kind: "github";
    /** "owner/name". */
    repo: string;
    /** Write issues, labels and comments, and at level 4 with mergeQueue.ci "github" the batches' pull requests (SCOPESOUP_WRITE=1). */
    write: boolean;
  }
  | {
    kind: "metaBranch";
    /** Absolute. The repository whose meta ref (`refs/scopesoup/meta`) holds the items: `repoPath`, or from the environment. */
    repoPath: string;
    /** Create and edit items, append to logs, fetch and push the meta ref. */
    write: boolean;
    /** With write: the person meta commits are made as. */
    authorName?: string;
    authorEmail?: string;
    /** With write: this machine's prefix of item ids (A gives A-12). */
    prefix?: string;
    /** The remote the meta ref is shared with (`remote`); null for none. */
    remote: string | null;
    fetchSeconds: number;
  }
  | JiraHostConfig;

/**
 * A Jira project, Cloud or Data Center, written to with `write`. The token is SCOPESOUP_JIRA_TOKEN:
 * Cloud an API token with the account's `email` (this machine's `jira.email`), Data Center a personal access token.
 */
export interface JiraHostConfig {
  kind: "jira";
  /** `https://example.atlassian.net`, or the Data Center base URL; no trailing slash. */
  site: string;
  /** The project key, `DEMO`. */
  project: string;
  deployment: "cloud" | "datacenter";
  /**
   * Which issues of the project are Items: a JQL fragment (no ORDER BY) ANDed with the project, as `component = "Board" AND labels = scopesoup`.
   * Issues outside it are not read, shown or touched, and a write to one is refused. Default: every issue of the project.
   */
  filter?: string;
  /** The component names new Items get. Default none. After creating an Item Scope Soup re-reads it and reports one that falls outside `filter`. */
  components?: string[];
  /** Write issues, comments, labels and properties (a level above Watch needs it). */
  write: boolean;
  /** Cloud: the account's email, from this machine's private file (`jira.email`). */
  email?: string;
  /** Jira priority name -> Scope Soup priority; replaces the defaults (Jira's default names) when given. */
  priorities?: Record<string, "blocker" | "critical" | "major" | "minor">;
  /** Resolutions that make a done issue abandoned; replaces the defaults when given. */
  abandonedResolutions?: string[];
  /** The issue link type read as "is blocked by". Default "Blocks". */
  blocksLink?: string;
  /** The issue type of a new Item. Default "Task". */
  issueType?: string;
  /** The issue type of a split's child. Default "Sub-task". */
  childIssueType?: string;
  /**
   * The transition (or the status it goes to) per target; defaults "Backlog", "To Do", "In Progress", "Done", "Won't Do". `backlog`
   * is also the status read as Backlog (decision 121): an issue in it waits for a person to move it to To do.
   */
  transitions?: Partial<Record<"backlog" | "todo" | "doing" | "done" | "abandoned", string>>;
  /** The resolution a transition's screen gets when it asks for one; defaults "Done", "Won't Do", "Duplicate". */
  resolutions?: Partial<Record<"done" | "abandoned" | "duplicate", string>>;
  /** The link type of Related. Default "Relates". */
  relatesLink?: string;
  /** The link type from a duplicate to its original. Default "Duplicate". */
  duplicateLink?: string;
  /** About the most a comment Scope Soup posts may hold, in characters, counted on the body as sent. Default 32000. */
  commentLimit?: number;
  /** People whose answers count besides the project's assignable users: account ids (Cloud) or user names (Data Center). */
  answerers?: string[];
}

/**
 * What checks a batch of the merge queue. "local" (the default): `checkCommand` in the queue's clone. "github": the
 * project's own CI on GitHub, on a pull request Scope Soup opens for the batch's commit (a GitHub host with writes on).
 */
export interface MergeQueueConfig {
  ci: "local" | "github";
  /** With ci "github": how long a check may stay pending before the batch's Items are parked for a person. Default 60. */
  ciTimeoutMinutes: number;
}

export const DEFAULT_CI_TIMEOUT_MINUTES = 60;

/** What checks the merge queue's batches: "local" unless the file says `mergeQueue.ci: "github"`. */
export function mergeQueueCi(config: Pick<ProjectConfig, "mergeQueue">): MergeQueueConfig["ci"] {
  return config.mergeQueue?.ci ?? "local";
}

/**
 * Images agents attach to their answers (`src/core/media.ts`). A project setting. Absent: `{ push: false, keepDaysAfterClose: null }`.
 */
export interface MediaConfig {
  /** Commit each Item's images to `refs/scopesoup/media/<id>` and push it to the remote. Off: they stay on this machine. */
  push: boolean;
  /** Delete a closed Item's images this many days after it closed; null keeps them. */
  keepDaysAfterClose: number | null;
}

/** The media setting in use: off and kept when the settings say nothing. */
export function mediaSettings(config: Pick<ProjectConfig, "media">): MediaConfig {
  return config.media ?? { push: false, keepDaysAfterClose: null };
}

/**
 * The review's project settings. What a reviewer's `should` findings on an approved change do (decision 95), and whether a person reviews
 * an approved change before the merge queue (level 4, decision 212). Absent: `fix`, and a person reviews only Items with the label.
 */
export interface ReviewConfig {
  /** "fix": back to the implementor once before the merge. "draft": the change merges and they become one Item draft. */
  shouldFindings: "fix" | "draft";
  /** Whether a person reviews an approved change before the merge queue: "never" (only Items with the label), "criteria" or "always". */
  personReviews: PersonReviews;
  /** With "criteria": path patterns (`pathMatches` in src/core/personReview.ts); a change that touches a match goes to a person. */
  personPaths: string[];
  /** With "criteria": a criterion in a person's words, judged by the agent reviewer. */
  personCriteria: string;
  /**
   * Focused reviewers (#463): each review of a revision runs one session per role, each with its own focus, and all must approve.
   * Absent or empty: one reviewer, as before roles existed.
   */
  roles?: ReviewRole[];
  /**
   * "serial" (default): a reviewer is shown the earlier sessions on the Item, the earlier reviewers of its own round among them.
   * "parallel": each reviewer sees only the Item and the diff. Either way an Item runs one review session at a time.
   */
  roleMode?: RoleMode;
}

/** One focused reviewer: its name, its focus as text or as a file in the repository (read from the main branch), and its model. */
export interface ReviewRole {
  name: string;
  prompt?: string;
  /** A path from the repository's root, read on the main branch the review compares with, never on the branch under review. */
  promptFile?: string;
  /** In place of `roles.review.model`. */
  model?: string;
}

export type RoleMode = "serial" | "parallel";
export const ROLE_MODES: readonly RoleMode[] = ["serial", "parallel"];

export const SHOULD_FINDINGS: readonly ReviewConfig["shouldFindings"][] = ["fix", "draft"];

/** The review setting in use: "fix" when the settings say nothing. */
export function reviewSettings(config: Pick<ProjectConfig, "review">): ReviewConfig {
  return config.review ?? { shouldFindings: "fix", personReviews: "never", personPaths: [], personCriteria: "" };
}

/** The review roles in use; none: one reviewer, as before roles existed. */
export function reviewRoles(config: Pick<ProjectConfig, "review">): readonly ReviewRole[] {
  return config.review?.roles ?? [];
}

/** Whether the review roles each see only the Item and the diff (`review.roleMode` "parallel"); one role alone is always serial. */
export function parallelReviewers(config: Pick<ProjectConfig, "review">): boolean {
  return reviewRoles(config).length > 1 && config.review?.roleMode === "parallel";
}

/** The label on Items an AI made or rewrote (#129; decision 97). A project setting. Absent: off. */
export interface LabelsConfig {
  /** The label's name, or false for none. */
  aiGenerated: string | false;
}

/** The name `labels.aiGenerated: true` stands for. */
export const AI_LABEL_DEFAULT = "ai-generated";

/** The label to put on an Item an AI made or rewrote: its name, or undefined when the project keeps none. */
export function aiLabelOf(config: Pick<ProjectConfig, "labels">): string | undefined {
  return config.labels?.aiGenerated || undefined;
}

/**
 * How long the prompt cache of the sessions Scope Soup starts stays warm after their last request (#338). A project setting, which
 * each provider passes on to its sessions as it can (`AgentProvider.cacheMinutes`). An implementor that stopped to ask holds its Item
 * for a quick answer until shortly before its cache would go cold (decision 139). On API-key billing a 1-hour cache write costs 2x the
 * input price, a 5-minute one 1.25x.
 */
export const PROMPT_CACHE_TTLS = ["5m", "1h"] as const;
export type PromptCacheTtl = (typeof PROMPT_CACHE_TTLS)[number];

/** The prompt cache lifetime in use: 1 hour when the settings say nothing. */
export function promptCacheTtl(config: Pick<ProjectConfig, "promptCacheTtl">): PromptCacheTtl {
  return config.promptCacheTtl ?? "1h";
}

/** Whether this machine pushes agents' images: `media.push`, in multiplayer only. */
export function mediaShared(config: Pick<ProjectConfig, "media" | "multiplayer">): boolean {
  return mediaSettings(config).push && config.multiplayer;
}

/** What needs a resource: a session of a role, or the merge queue's check. */
export type ResourceUser = SessionRole | "check";
export const RESOURCE_USERS: readonly ResourceUser[] = [...ROLES, "check"];

/**
 * A limited resource (a license seat, an emulator, a phone on USB, a test database). A session or check that needs one takes
 * a unit before it starts and gives it back when it ends; without a free unit it waits. `resources` in the private file are this
 * machine's own; `sharedResources` in the shared settings are held across machines on the project's remote, one lease per unit.
 */
export interface ResourceConfig {
  /** Letters, digits, "-" and "_": it names the unit's ref on the remote. */
  name: string;
  units: number;
  shared: boolean;
  neededBy: ResourceUser[];
  /** Environment variables for the session or check that holds a unit; `{{unit}}` in a value is the unit's number, from 1. */
  env: Record<string, string>;
}

export const LEVELS = [0, 1, 2, 3, 4] as const;
export type Level = (typeof LEVELS)[number];

/** The name of each level, as the board and the notices show it. */
export const LEVEL_NAMES: Readonly<Record<Level, string>> = { 0: "Watch", 1: "Triage", 2: "Implement", 3: "Review", 4: "Autopilot" };

/** "level 2 (Implement)", as notices and events say it. */
export function levelName(level: Level): string {
  return `level ${level} (${LEVEL_NAMES[level]})`;
}

export interface ProjectConfig {
  project: string;
  /** Absent: the host comes from the environment. */
  host?: HostConfig;
  /** Absolute. The clone Scope Soup makes worktrees from. */
  repoPath: string;
  mainBranch: string;
  /** The git remote the main branch is fetched from before a new item branch is made. */
  remote: string;
  /** Absolute. This machine's own clone of the project, which `{{ownClone}}` in setupCommand stands for. */
  ownClone?: string;
  /** Core rule 1: absolute paths marked as real. Sessions never run in or around them. */
  realPaths: string[];
  /**
   * How much Scope Soup does on its own, 0 to 4; each level includes the ones below (docs/RUNNING.md, "Levels").
   * 0 Watch: shows the work, starts nothing, merges nothing. 1 Triage: triage sessions only. 2 Implement.
   * 3 Review: every built change is reviewed. 4 Autopilot: Scope Soup merges reviewed changes.
   */
  level: Level;
  /** Windows: keep the machine from sleeping while sessions run or work waits. No effect elsewhere. */
  keepAwake: boolean;
  /**
   * Multiplayer (true, the default): the meta ref, the merge queue lease, shared resources' leases and (with `media.push`) the
   * images are shared on `remote` under `refs/scopesoup/*`. Singleplayer (false): nothing under `refs/scopesoup/*` is fetched or
   * pushed; they stay in this clone, and no lease is needed with one machine. Work branches and the main branch are pushed as ever.
   */
  multiplayer: boolean;
  /**
   * This machine's name where hosts show it: claims, log lines, the merge queue lease, session commits. Required, and
   * the only way to name the machine. Never the computer's host name, which a public repository would show to everyone.
   */
  machineName: string;
  /** Absolute. Worktrees for sessions live here. */
  workspacesDir: string;
  /** Where sessions work: git worktrees reused across items (the default), or a clone taken from a pool. */
  workspaces: WorkspacesConfig;
  /** Absolute. One raw stream file per session. */
  streamsDir: string;
  /** Absolute. Prompt templates and answer schemas. */
  promptsDir: string;
  /** Labels that mark an item as a bug; bugs go first. */
  bugLabels: string[];
  /**
   * The repository `remote` must point at before Scope Soup pushes the main branch. Required at level 4 (Autopilot), where Scope Soup merges
   * every reviewed change through the batching merge queue (`src/queue`): a batch is built into one chain, checked, and pushed to
   * the main branch, fast-forward only (one waiting change is a batch of one). Below level 4 Scope Soup merges nothing.
   */
  remoteUrl?: string;
  /** The program and its arguments, run without a shell in the item's repository at merging in the queue's own clone, on each chain (level 4). Without it nothing merges. */
  checkCommand?: string[];
  /**
   * Level 4: the check command for rerunning only the test files that failed, so a
   * flake is told from a real failure without running the whole suite again. The program and its
   * arguments, with exactly one argument that is `{files}`: it is replaced by one argument per failed
   * file, for example `["node", "--test", "{files}"]`. Without it the whole check is run again.
   */
  rerunFilesCommand?: string[];
  /**
   * The program and its arguments that set up a fresh clone (dependencies, generated files, ignored personal files copied
   * from the person's own clone), usually a setup script the onboarding skill wrote. Run without a shell in each workspace before
   * an implement or review session, and in the queue's clone before the check: once per folder, and again when the content of a
   * file in `setupWatch` (or the command, or a script it names) changes. Absent: nothing is set up.
   */
  setupCommand?: string[];
  /**
   * The files, relative to the project's repository, whose content decides when the setup runs again: lockfiles and what
   * code generation reads. `*` stands for any characters inside one part of a path (`requirements*.txt`). Absent: the files of
   * `DEFAULT_SETUP_WATCH` that are there.
   */
  setupWatch?: string[];
  /** What the merge queue waits for at level 4. Absent: the check command in the queue's clone, as `{ ci: "local" }`. */
  mergeQueue?: MergeQueueConfig;
  /** Agents' images: pushed or not, and kept how long. Absent: `mediaSettings`' default. */
  media?: MediaConfig;
  /** What a reviewer's `should` findings do. Absent: `reviewSettings`' default. */
  review?: ReviewConfig;
  /** The label on Items an AI made or rewrote. Absent: none (`aiLabelOf`). */
  labels?: LabelsConfig;
  /** The prompt cache lifetime of the sessions Scope Soup starts. Absent: `promptCacheTtl`'s default. */
  promptCacheTtl?: PromptCacheTtl;
  /** This machine's resources (`resources`) and the shared ones (`sharedResources`), in that order. Absent: none. */
  resources?: ResourceConfig[];
  claude: ClaudeConfig;
  /** The Copilot CLI, for roles whose provider is "copilot". Absent: `defaultCopilot()`. */
  copilot?: CopilotConfig;
  settings: Settings;
  roles: Record<SessionRole, RoleConfig>;
}
