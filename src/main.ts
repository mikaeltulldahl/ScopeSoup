// Starts Scope Soup: the store, the sync from the configured host, the board's server and, when a
// project configuration is present, the orchestrator. Everything here is wiring.
//
// Settings that belong to this installation (not to the project) come from the environment:
//   SCOPESOUP_DATA           directory for the database (default: "data" beside the config file found, else ./data; refused inside a git working tree)
//   SCOPESOUP_HOST           address to listen on (default 127.0.0.1)
//   SCOPESOUP_PORT           port (default 0: one the system picks, written to scopesoup.server.json in the data folder)
//   SCOPESOUP_APP_CHILD      "1" when the app runs it: a line "quit" on the input, or the input closing, stops it
//   SCOPESOUP_ALLOW_LAN      "1" to allow an address other than loopback; there is no login yet
//   SCOPESOUP_META_REPO      a git repository (path) whose meta ref holds the items (docs/META_BRANCH.md,
//                         "Items on a meta branch"); read straight from its object store; fetched and
//                         written only with SCOPESOUP_META_WRITE=1 ("Writing to the meta branch")
//   SCOPESOUP_META_WRITE     "1" to let Scope Soup create and edit items, append to their logs, and fetch and push the meta ref
//   SCOPESOUP_META_AUTHOR_NAME, SCOPESOUP_META_AUTHOR_EMAIL
//                         with SCOPESOUP_META_WRITE=1: the person meta commits are made as (required)
//   SCOPESOUP_META_PREFIX    with SCOPESOUP_META_WRITE=1: this machine's prefix of item ids (A gives A-12), one per
//                         machine; without it no item is created here
//   SCOPESOUP_META_REMOTE    the remote the meta ref is shared with (default origin; "none" for none)
//   SCOPESOUP_META_FETCH_SECONDS  how often a read fetches the meta ref first (default 60)
//   SCOPESOUP_MERGE_QUEUE=off     do not take the merge queue lease before merging (one machine only)
//   SCOPESOUP_GITHUB_REPO    "owner/name"; without it or SCOPESOUP_META_REPO nothing is synced
//   SCOPESOUP_GITHUB_TOKEN   a token that can read that repository
//   SCOPESOUP_WRITE          "1" to let Scope Soup write to GitHub: issues, labels and comments (docs/github-mapping.md), and at
//                         level 4 with mergeQueue.ci "github" the batches' branches and pull requests. Without it GitHub is
//                         only read. (The meta ref has SCOPESOUP_META_WRITE.) A push is made by git with this machine's own git
//                         credentials to the configured remote; the API calls use the token above.
//   SCOPESOUP_PIPELINES      comma-separated workflow names to keep run history for (estimates)
//   SCOPESOUP_POLL_SECONDS   how often to poll the host (default 20)
//   SCOPESOUP_UPDATE_CHECK   "off": do not ask GitHub for new Scope Soup releases (once a day otherwise)
//   SCOPESOUP_UPDATE_REPO    the repository whose releases are Scope Soup's (default mikaeltulldahl/scopesoup)
//   SCOPESOUP_UPDATE_TOKEN   a token that can read that repository's releases, when it is private
//   SCOPESOUP_UPDATE_API     the API's address (default https://api.github.com; the upgrade trial gives a local fake)
//   SCOPESOUP_CONFIG         this machine's private configuration (default ./scopesoup.config.json, else the config this machine
//                         knows for the git repository Scope Soup is started in, src/config/locate.ts); the project's shared
//                         settings are read from the meta ref refs/scopesoup/meta of the repository it names, fetched at
//                         start and every minute. Without the file the orchestrator stays off
//
// The project's host can instead be set in the shared settings (`host`). Then they win and
// the GITHUB_REPO, WRITE and META_* variables above are not read (src/hostSetup.ts). SCOPESOUP_MACHINE is never read: machineName names the machine.
// Tokens are read from the environment only.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startDataDir } from "./dataDir.ts";
import { quitOnInput, stopOnce } from "./stopOnce.ts";
import { claimDataDir, removeServerFile, writeServerFile } from "./serverFile.ts";
import { createMedia } from "./orchestrator/media.ts";
import { createConfigLoader } from "./config/loader.ts";
import { findConfig, installHome } from "./config/locate.ts";
import { metaSettings } from "./config/metaSettings.ts";
import { repositoryOf } from "./config/shared.ts";
import { takeTokens } from "./config/tokens.ts";
import { recommendations } from "./config/recommend.ts";
import { createReach } from "./hosts/reach.ts";
import { createHosts, describeHosts, hostSettings, ignoredVariables, machineSetup, metaBeside } from "./hostSetup.ts";
import { remoteBranches } from "./items/remoteBranch.ts";
import { jiraBoard } from "./items/jiraBackend.ts";
import type { JiraHost } from "./hosts/jira/index.ts";
import type { HostSettings } from "./hostSetup.ts";
import type { GitHubHost } from "./hosts/github/index.ts";
import { createMergeQueue } from "./orchestrator/mergeQueue.ts";
import { createResources, unitRef } from "./orchestrator/resources.ts";
import type { Resources } from "./orchestrator/resources.ts";
import type { MergeQueue } from "./orchestrator/mergeQueue.ts";
import { createMetaBranchHost, type MetaBranchHost } from "./hosts/metaBranch/index.ts";
import type { MetaPart } from "./config/edit.ts";
import { draftsOnly, isDraftRow, type DraftsHost } from "./orchestrator/drafts.ts";
import type { DraftsPort, MoveTarget } from "./server/drafts.ts";
import { describeMigration, migrateMetaFormat } from "./hosts/metaBranch/migrate.ts";
import { createHostActions, loggedLinkTypes, SCOPESOUP } from "./orchestrator/hostActions.ts";
import { createLoop } from "./orchestrator/loop.ts";
import type { Loop } from "./orchestrator/loop.ts";
import { createKeepAwake, shouldStayAwake } from "./orchestrator/keepAwake.ts";
import type { KeepAwake } from "./orchestrator/keepAwake.ts";
import { readOnlyActions } from "./orchestrator/ports.ts";
import { aiLabelOf } from "./config/types.ts";
import type { KeptLinkType, LabelChange, Ref, Session, WorkItem } from "./model/types.ts";
import { itemDiff } from "./orchestrator/diff.ts";
import { openInDiffTool } from "./orchestrator/diffTool.ts";
import { commitView, projectHistory } from "./orchestrator/history.ts";
import { loadSnapshot } from "./server/snapshot.ts";
import type { ShareState } from "./core/snapshot.ts";
import type { SharingReport } from "./hosts/metaBranch/writer.ts";
import { desktopNotify, answerWaitTickHook } from "./orchestrator/answerWait.ts";
import type { Git } from "./orchestrator/process.ts";
import { reachingGit, realProcesses } from "./orchestrator/process.ts";
import { createCheckRunner } from "./orchestrator/checkRunner.ts";
import { createSetupRunner } from "./orchestrator/setup.ts";
import { createQueueDriver, githubCiRefusal } from "./orchestrator/queueDriver.ts";
import { hostWrites } from "./orchestrator/remote.ts";
import { workLeft } from "./orchestrator/restructure.ts";
import { createRunner } from "./orchestrator/runner.ts";
import { allowancePlans } from "./orchestrator/allowance.ts";
import { allowanceReserve } from "./orchestrator/tick.ts";
import { HEARTBEAT_MS, HISTORY_EVERY_MS, openMachineStore } from "./orchestrator/machineStore.ts";
import { historyWithMachine, isLive, shareWithMachine } from "./orchestrator/pacing.ts";
import { watchLocalLogs } from "./orchestrator/localUse.ts";
import type { Runner } from "./orchestrator/runner.ts";
import type { AnswerWrite, Host, WorkPatch } from "./ports/host.ts";
import { createServer } from "./server/server.ts";
import type { PickRequestPort, ScopeSoupServer } from "./server/server.ts";
import { pickNeeds } from "./config/levels.ts";
import { programFound } from "./config/program.ts";
import { recordInManifest } from "./config/manifest.ts";
import { planFor } from "./offboard/cli.ts";
import { defaultOutFolder } from "./offboard/scan.ts";
import { githubPage, projectInfo } from "./server/project.ts";
import type { ProjectInfo } from "./server/project.ts";
import { gitRemoteUrl } from "./config/mergeQueue.ts";
import type { AssumptionHost } from "./server/server.ts";
import { createChat } from "./orchestrator/chat.ts";
import { mergeQueueOn, mergeQueueStopped, pauseRemembering, roleStopped, startAgain } from "./store/control.ts";
import { KEYS } from "./store/keys.ts";
import { lateShare, recordShare } from "./config/shareState.ts";
import { createBranchProtection } from "./server/branchProtection.ts";
import { createPublicCode } from "./server/publicCode.ts";
import { createVisibilityReader } from "./hosts/github/visibility.ts";
import { repositoryFromUrl } from "./server/project.ts";
import { NEWER_STORE, STORE_VERSION } from "./store/schema.ts";
import { openStore } from "./store/store.ts";
import type { Store } from "./store/store.ts";
import { createSync, keepCurrentHosts, type HostScope } from "./sync/index.ts";
import { answered, createSyncNow } from "./sync/syncNow.ts";
import { FETCH_WITHIN_MS } from "./ports/host.ts";
import { homeOf, markInUse, revertFailedStart, unmarkInUse } from "./upgrade/home.ts";
import { DEFAULT_REPO } from "./upgrade/releases.ts";
import { createUpgrader } from "./upgrade/upgrader.ts";
import type { Upgrader } from "./upgrade/upgrader.ts";
import { RESTART_EXIT_CODE, isCheckout, versionOf } from "./upgrade/version.ts";
import type { QueueDriver } from "./orchestrator/queueDriver.ts";
import { dropUnreadable } from "./orchestrator/jobs.ts";

// With Scope Soup's tokens, which what it starts (git, the diff tool, the check) does not inherit.
const env = takeTokens();
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const iso = (): string => new Date().toISOString();
/** This version, and the home it runs from (a release folder beside the pointer), or null for a checkout. */
const version = versionOf(root);
const checkout = isCheckout(root);
const home = checkout ? null : homeOf(root);
const launched = env.SCOPESOUP_LAUNCHER === "1";

async function main(): Promise<void> {
  // The configuration file is read first: its `host`, when present, wins over the environment.
  // --config is not taken here; SCOPESOUP_CONFIG, ./scopesoup.config.json, else the config this machine knows for the repository.
  const found = findConfig({ env, cwd: env.INIT_CWD ?? process.cwd() });
  if (!found.ok) console.log(found.error);
  const configFile = found.file;
  const data = startDataDir(env, found.ok ? configFile : null);
  if (!data.ok) throw new Error(data.error);
  const dataDir = data.dir;
  mkdirSync(dataDir, { recursive: true });
  // Two servers on one data folder would run two orchestrators on one store: the second refuses.
  // Not a failed start of a new version: the version pointer stays as it is.
  const claim = await claimDataDir(dataDir);
  if ("refused" in claim) {
    console.error(claim.refused);
    process.exitCode = 1;
    return;
  }
  // The machine's store (#384): the budgets, and every project's readings and running sessions, in Scope Soup's home (with
  // no home, a development checkout, in this project's data folder: then it is this project's alone).
  const machineStore = openMachineStore(installHome(env), dataDir, found.ok ? configFile : null);
  const storePath = join(dataDir, "scopesoup.sqlite");
  const store = openStore(storePath);
  // A newer database is read only: the server writes from its first tick, so it does not start on one.
  if (store.format.readOnly) {
    store.close();
    throw new Error(`${storePath} is version ${store.format.version} and this Scope Soup knows versions 0 to ${STORE_VERSION}: ${NEWER_STORE}. Nothing was changed.`);
  }
  // The version this project ran before this one, also when this one was started a few times already (a first start may fail).
  const ranBefore = store.eventsOfKinds(["scopesoup.started"], 200)
    .map((event) => (event.data as { version?: unknown } | undefined)?.version)
    .find((was): was is string => typeof was === "string" && was !== version) ?? null;
  store.appendEvent({ kind: "scopesoup.started", actor: "scopesoup", data: { pid: process.pid, version } }, iso());
  // The other projects on this machine count this one's running sessions only while its file is fresh: written every minute, whatever
  // the tick is waiting for (#384).
  setInterval(() => shareWithMachine(store, machineStore, iso()), HEARTBEAT_MS).unref();
  // Every agent session's tokens on this machine, for splitting the windows' rises.
  watchLocalLogs(env, () => new Set(store.list<Session>("session").flatMap((session) => (isLive(session) && session.agentSessionId ? [session.agentSessionId] : []))));
  // This version's folder stays while this runs, whatever another project's upgrade cleans up (#382).
  if (home) markInUse(home, basename(root));
  // Jobs an older Scope Soup stored go now, each with its event, before the board can make a job at the same Item (#211).
  store.tx(() => dropUnreadable(store, iso()));
  console.log(`Scope Soup ${version}${checkout ? " (development checkout)" : home ? ` from ${home}` : ""}.`);
  if (store.format.migratedFrom !== null) {
    const { migratedFrom: from, version: to, copy } = store.format;
    console.log(`${storePath} was migrated from version ${from} to version ${to}${copy ? `; the old database is kept as ${copy}` : ""}.`);
    store.appendEvent({ kind: "scopesoup.store_migrated", actor: "scopesoup", data: { from, to, copy } }, iso());
  }

  // The shared settings are on the meta ref: fetched before the first read (a new clone does not have it), then every minute.
  const shared = metaSettings({ now: iso });
  /** In memory, but for since when it is not shared (stored): the first round after a start sets it again within a minute. */
  let shareState: ShareState | undefined;
  // Read each time: singleplayer (nothing fetched or pushed) can be switched on the Settings page.
  const sharedWith = () => (existsSync(configFile) ? privateWhere(configFile) : null);
  /** One round with the remote, and what the board says of it. */
  const shareRound = async (): Promise<void> => {
    const repository = sharedWith();
    if (!repository?.machine) return;
    const report = await shared.fetch(repository.repoPath, repository.remote, repository.machine, repository.multiplayer);
    try {
      shareState = recordShare(store, report, iso(), repository.machine);
    } catch {
      // Only for the board; the next round sets it again.
    }
    if (report.problem) console.log(`Fetching the shared settings (refs/scopesoup/meta): ${report.problem}`);
  };
  const fetchShared = async (): Promise<void> => {
    await shareRound();
    // The picks other boards requested of this machine came with the fetch (#156).
    await server?.carryOutRequests().catch((error: unknown) => console.log(`Carrying out the picks requested of this machine: ${error instanceof Error ? error.message : String(error)}`));
  };
  /** Set below; the fetch carries out the picks requested of this machine once it is there. */
  let server: ScopeSoupServer | undefined;
  // A remote that hangs holds no start up (the board would not be there to say so): settings this clone read before are used after a
  // few seconds, as when the remote cannot be reached, and the fetch goes on. A clone without them has nothing to start on: it waits.
  const firstRound = fetchShared();
  await answered(firstRound, FETCH_WITHIN_MS, async () => {
    const repository = sharedWith();
    if (!repository?.machine) return firstRound;
    const report = lateShare(repository.remote, FETCH_WITHIN_MS, shareState, iso());
    if (!shared.read(repository.repoPath).ok) {
      console.log(`${report?.problem ?? repository.remote}. This clone has no shared settings yet, so Scope Soup waits for them.`);
      return firstRound;
    }
    if (report) shareState = recordShare(store, report, iso(), repository.machine);
    console.log(`${report?.problem ?? repository.remote}: starting with the shared settings as this clone has them.`);
    firstRound.catch((error: unknown) => console.log(`Fetching the shared settings: ${error instanceof Error ? error.message : String(error)}`));
  });
  const sharedTimer = setInterval(() => void fetchShared(), 60_000);
  sharedTimer.unref();
  const config = existsSync(configFile) ? createConfigLoader(configFile, undefined, { shared, sharedTtlMs: 2000 }) : null;
  const first = config?.load();
  if (first && !first.config) throw new Error(`${configFile}: ${first.error ?? "could not be read"}`);
  const hostSet = hostSettings(first?.config ?? null, env, (path) => resolve(path));
  // What this machine lacks for the project's host (a token, the Jira Cloud email): the board asks for it ("Set up this machine"),
  // and until it is there the host is not read and no agent starts (#127).
  const setup = machineSetup(first?.config ?? null, env);
  if (setup) {
    delete hostSet.github;
    delete hostSet.jira;
    delete hostSet.meta;
    console.log(`This machine is not set up for the project's ${setup.kind === "jira" ? "Jira" : setup.kind === "github" ? "GitHub" : "meta branch"} host: ${setup.missing.join(" and ")} missing. The board asks for it; no agent starts until it is there and Scope Soup is started again.`);
  }
  // One answer to "does the remote answer" for the meta branch and the project's own fetches and pushes: a tick waits for both.
  const reach = createReach();
  hostSet.reach = reach;
  const git = reachingGit(reach);
  // Singleplayer or multiplayer as the file says now: a switch on the Settings page holds from the next sharing round.
  const multiplayer = (): boolean => config?.load().config?.multiplayer ?? first?.config?.multiplayer ?? true;
  if (hostSet.shares) hostSet.shares = multiplayer;
  // The Jira filter and components as the shared settings have them now (Settings changes them, #141).
  if (hostSet.jira) hostSet.jiraLive = () => { const host = config?.load().config?.host; return host?.kind === "jira" ? host : undefined; };
  const ignored = ignoredVariables(hostSet, env);
  if (ignored.length > 0) console.log(`The configuration file has a host, so these are not read: ${ignored.join(", ")}.`);
  if (env.SCOPESOUP_MACHINE !== undefined) console.log("SCOPESOUP_MACHINE is no longer read: the configuration file's machineName names this machine.");
  // A GitHub or Jira project's meta branch beside its host: agents' drafts (#339), read into the store with only those, and
  // Scope Soup's records of the issues (#399).
  const beside = first?.config && !setup && !hostSet.meta && (hostSet.github || hostSet.jira) ? metaBeside(first.config, configFile, multiplayer, false, reach) : undefined;
  if (beside?.records) hostSet.records = beside.records;
  // What Scope Soup makes outside its config folder goes on the manifest, for offboarding.
  const configured = createHosts(hostSet, env, console.log, existsSync(configFile) ? (repo, name) => void recordInManifest(configFile, [{ kind: "label", repo, name }], "scopesoup") : undefined,
    (key, reason) => {
      console.log(`Jira: ${key} ${reason}`);
      store.appendEvent({ kind: "jira.created_outside_filter", subject: `jira:work:${key}`, actor: "scopesoup", data: { reason: `${key} ${reason}` } }, iso());
    },
    (repo, reason) => {
      console.log(`GitHub: ${reason}`);
      store.appendEvent({ kind: "github.push_rights_refused", actor: "scopesoup", data: { repo, reason } }, iso());
    });
  if (first?.config) {
    recordInManifest(configFile, [
      { kind: "folder", path: first.config.repoPath, what: "Scope Soup's clone of the project" },
      { kind: "folder", path: first.config.workspacesDir, what: "Scope Soup's worktrees and the merge queue's clone" },
      { kind: "folder", path: first.config.streamsDir, what: "the sessions' streams and saved leftovers" },
      { kind: "folder", path: dataDir, what: "the data folder (Scope Soup's database)" },
    ], "scopesoup");
  }
  // Agents' images: kept in the data folder, pushed to refs/scopesoup/media/<id> only when the project says so (`media.push`).
  const media = createMedia({ dataDir, store, config: () => config?.load().config ?? null, ...(existsSync(configFile) ? { configFile } : {}), now: iso, env });
  // A closed Item's images go `media.keepDaysAfterClose` days after it closed; looked at every hour.
  const mediaTimer = setInterval(() => void media.expire(store.list<WorkItem>("work")).catch(() => undefined), 60 * 60_000);
  mediaTimer.unref();
  const metaItems = configured.find((host): host is MetaBranchHost => "writer" in host && (host as MetaBranchHost).writer !== null && !!host.write?.createWork && !!host.write.editWork && !!host.write.appendLog);
  const draftsAt: MetaBranchHost | undefined = beside ?? metaItems;
  const drafts: DraftsHost | undefined = draftsAt?.write ? { host: draftsAt.info.id, write: draftsAt.write, read: (ref) => draftsAt.work.getWork(ref) } : undefined;
  // A draft as the meta branch has it now, for a person's decision: other machines' writes fetched first (a fetch that fails reads
  // what is here).
  const draftNow = async (ref: Ref): Promise<WorkItem | null> => {
    await draftsAt?.writer?.share().catch(() => undefined);
    return (await draftsAt?.work.getWork(ref)) ?? null;
  };
  // The store holds only the project's host as the settings now have it (#415): what an earlier host left is dropped here, on every
  // machine at its start, and each host's Items are read again from it when it returns. Not while this machine lacks what the host needs: then
  // no host is read, and the settings say nothing about which Items are the project's.
  if (configured.length > 0 || beside) {
    const readHosts = new Map<string, HostScope>(configured.map((host) => [host.info.id, "all" as const]));
    if (beside) readHosts.set(beside.info.id, "drafts");
    // Another repository or Jira project on the same host is read afresh as well (#617). GitHub's names do not tell cases apart.
    const places = new Map([
      ...(hostSet.github ? [["github", hostSet.github.repo.toLowerCase()] as const] : []),
      ...(hostSet.jira ? [["jira", `${hostSet.jira.site} ${hostSet.jira.project}`] as const] : []),
    ]);
    const left = keepCurrentHosts(store, readHosts, isDraftRow, iso(), places);
    if (left.rows > 0) console.log(`Dropped ${left.rows} Items and other rows of ${left.hosts.length > 0 ? left.hosts.join(", ") : "the meta branch's non-drafts"} from the board's cache: they are not the project's, as the settings have it now. Nothing was changed there.`);
  }
  const sync = createSync({
    store,
    hosts: beside ? [...configured, draftsOnly(beside)] : configured,
    // The drafts beside GitHub or Jira: an Item there the store still has that is no draft any more leaves at start, not at the next full pass.
    ...(beside ? { fullFirst: [beside.info.id] } : {}),
    intervalMs: Number(env.SCOPESOUP_POLL_SECONDS ?? 20) * 1000,
    pipelines: (env.SCOPESOUP_PIPELINES ?? "").split(",").map((name) => name.trim()).filter(Boolean),
  });

  // The orchestrator needs a project configuration.
  let loop: Loop | null = null;
  let runner: Runner | null = null;
  let keepAwake: KeepAwake | null = null;
  // Set below: the orchestrator's writable host, which a restructuring accepted on the board may make new Items on.
  let restructureHost: Host | undefined;
  // Set below: where an accepted triage rewrite replaces the issue's description (GitHub with writes on and the right remote).
  let description: { host: string; replace(item: Ref, text: string, madeFrom?: (body: string) => boolean): Promise<boolean> } | undefined;
  // Set below: where the board's edits of a GitHub Item are written through (GitHub with writes on and the right remote).
  let hostEdit: { host: string; edit(item: Ref, patch: WorkPatch, madeFrom?: (body: string) => boolean): Promise<boolean>; links?: readonly ("related" | "duplicateOf")[]; logsLinks?: readonly KeptLinkType[]; scope?(item: Ref, scope: { size: string; paths: string[]; person: string }): Promise<boolean> } | undefined;
  // Set below: where the answers are answer comments (GitHub with writes on and the right remote).
  let questions: { host: string; answer(item: Ref, to: string | null, answer: AnswerWrite): Promise<{ open: number } | null>; answerMany?(item: Ref, answers: { to: string | null; answer: AnswerWrite }[]): Promise<{ open: number } | null>; checkRewrite?(item: Ref, rewrite: string): Promise<void> } | undefined;
  // Set below: where a triage rewrite's label changes are written at Accept (GitHub with writes on and the right remote).
  let labels: { host: string; change(item: Ref, change: LabelChange): Promise<{ added: string[]; removed: string[] } | null> } | undefined;
  // Set below: where a person accepts and overturns the decisions implementors took themselves (the writable host).
  let assumptions: AssumptionHost[] | undefined;
  // Set below: the merge queue lease, which the meta branch's migration takes too.
  let mergeQueue: MergeQueue | undefined;
  // Set below: the limited resources.
  let resources: Resources | undefined;
  // Set below: the merge queue, which Get latest waits for.
  let queue: QueueDriver | undefined;
  // Set below: why nothing is written to the project's host, for the board's status line; absent while writes are on.
  let readOnly: string | undefined;
  // Set below: where an approved draft goes on a GitHub or Jira project (its writable host), and how its link is written there.
  let draftsMoveTo: DraftsPort["moveTo"];
  if (config && first?.config && !setup) {
    for (const notice of first.notices ?? []) console.log(`Notice: ${notice}`);
    for (const advice of recommendations(first.config)) console.log(`Advice: ${advice}`);
    const current = () => {
      const state = config.load();
      if (!state.config) throw new Error("no project configuration");
      return state.config;
    };
    // The limited resources; a shared one is held on the project's remote, one lease per unit, named by this machine.
    const units = createResources({
      store, config: current, now: iso,
      lease: (resource, unit) => createMergeQueue({ git, repo: current().repoPath, remote: current().remote, machine: current().machineName, ref: unitRef(resource, unit), doing: `holds ${resource} unit ${unit}`, alone: () => !multiplayer() }),
    });
    // What an earlier run held goes back: its sessions did not survive it.
    resources = units;
    await units.recover();
    // A session's item commands (the triage's search) read this project's configuration, wherever the session runs.
    // Whether another machine may push an Item's work is the host actions' claims, made below (#271).
    let shared = (): boolean => false;
    runner = createRunner({ store, git, config: current, env: { ...env, SCOPESOUP_CONFIG: configFile }, onFinished: () => loop?.refresh(), stopped: (role) => roleStopped(store, role), resources: units, media, sharedWork: () => shared() });
    // Without a host that may be written to, finished work stays on its local branch and the board says why (hostWrites).
    // Writing items (meta branch) is not that; a host that keeps items' logs itself (meta branch) gets the check and merging lines.
    const writes = await hostWrites(configured, hostSet.github?.repo, git, first.config.repoPath, first.config.remote);
    const writable = "host" in writes ? writes.host : undefined;
    if ("off" in writes) readOnly = writes.off;
    restructureHost = writable?.write?.createWork ? writable : undefined;
    const actions = writable ? createHostActions({ host: writable, git, config: current, store }) : readOnlyActions;
    shared = () => actions.claims === true;
    console.log("host" in writes ? `Writes to ${writes.host.info.id} are on.` : writes.off);
    if (writable && actions.replaceDescription) description = { host: writable.info.id, replace: actions.replaceDescription };
    if (writable && actions.editItem) {
      const logged = loggedLinkTypes(writable.write);
      hostEdit = { host: writable.info.id, edit: actions.editItem, ...(writable.write?.keepsLinks ? { links: writable.write.keepsLinks } : {}), ...(logged.length > 0 ? { logsLinks: logged } : {}), ...(actions.writeScope ? { scope: actions.writeScope } : {}) };
    }
    if (writable && actions.changeLabels) labels = { host: writable.info.id, change: actions.changeLabels };
    const editLinks = actions.editItem;
    if (beside && writable && writable.info.id !== beside.info.id) {
      const labelMade = existsSync(configFile) ? (repo: string, name: string) => void recordInManifest(configFile, [{ kind: "label", repo, name }], "scopesoup") : undefined;
      draftsMoveTo = { kind: hostSet.github ? "github" : "jira", open: () => draftMoveTarget(hostSet, env, labelMade), ...(editLinks ? { link: (item: Ref, source: Ref) => editLinks(item, { links: { related: { add: [source], remove: [] } } }) } : {}) };
    }
    const settleAssumptions = actions.settleAssumptions;
    if (writable && settleAssumptions) {
      assumptions = [{
        host: writable.info.id,
        async settle(item, picks, by) {
          const outcomes = await settleAssumptions(item, picks, by);
          if (!outcomes) throw new Error(`${item.id} is not an item of ${writable.info.id}.`);
          return outcomes;
        },
      }];
    }
    if (writable && actions.answerQuestion) questions = { host: writable.info.id, answer: actions.answerQuestion, ...(actions.answerQuestions ? { answerMany: actions.answerQuestions } : {}), ...(actions.checkRewrite ? { checkRewrite: actions.checkRewrite } : {}), ...(actions.keepAnswers ? { keep: actions.keepAnswers } : {}) };
    // The machine is kept from sleeping while sessions run or work waits (the project can switch it off; src/hosts/platform.ts says how).
    const awake = createKeepAwake({
      log: (line) => console.log(line),
      onChange: (holding) => store.appendEvent({ kind: "orchestrator.keep_awake", actor: "orchestrator", data: { holding, reason: holding ? "Keeping the machine awake: sessions run or work is waiting." : "Not keeping the machine awake: there is nothing to do." } }, iso()),
      onProblem: (reason) => store.appendEvent({ kind: "orchestrator.keep_awake_failed", actor: "orchestrator", data: { reason: `Could not keep the machine awake: ${reason}` } }, iso()),
    });
    keepAwake = awake;
    const answerWaitHook = answerWaitTickHook(store, desktopNotify(), () => loadSnapshot(store, new Date().toISOString(), claimantOf(writable?.info.machine)));
    // Several machines share the main branch: only the one that holds the merge queue lease merges. SCOPESOUP_MERGE_QUEUE=off leaves it out.
    const machine = writable?.info.machine;
    mergeQueue = machine && env.SCOPESOUP_MERGE_QUEUE !== "off" ? createMergeQueue({ git, repo: first.config.repoPath, remote: first.config.remote, machine, alone: () => !multiplayer() }) : undefined;
    if (mergeQueue) console.log(multiplayer() ? `Merging waits for the merge queue lease on ${first.config.remote} (this machine: ${machine}).` : "Singleplayer: the merge queue lease is a local ref, never pushed.");
    // The batches go to remoteUrl and their pull requests to the GitHub host: refused at start when they are not one repository.
    const ciRefused = githubCiRefusal(first.config, hostSet.github?.repo) ?? undefined;
    if (ciRefused) console.log(`Merging waits for no CI: ${ciRefused}.`);
    loop = createLoop({
      store, runner, config, actions, now: iso, machine: machineStore, wakeTick: () => loop?.refresh(), ...(drafts ? { drafts } : {}), resources: units, ...(mergeQueue ? { mergeQueue } : {}),
      // Merging through the merge queue (level 4): its own clone, the check command, Start/Pause merge queue.
      // With mergeQueue.ci "github" the project's CI on the writable GitHub host (remote checked above) checks each batch.
      queue: queue = createQueueDriver({ store, config: current, git, runCheck: createCheckRunner(realProcesses), runSetup: createSetupRunner(realProcesses, process.env, () => config.load().config ?? undefined), now: iso, paused: () => !mergeQueueOn(store) || (config.load().config?.level ?? 4) < 4, stopped: () => mergeQueueStopped(store), resources: units, ...(writable?.queueCi && !ciRefused ? { ci: writable.queueCi } : {}), ...(ciRefused ? { ciRefused } : {}) }),
      onTick: (report) => {
        const state = config.load().config;
        awake.set(shouldStayAwake({ enabled: state?.keepAwake ?? false, level: state?.level ?? 0, paused: report.paused === true, running: report.running, queued: report.queued, waitingForTime: report.wakeAt !== undefined }));
        // Idle because everything ready waits for an answer: one desktop notification per stretch (the board's idle line is the fallback).
        void answerWaitHook(report);
      },
    });
  }

  // Start, Pause and Stop must act now, not at the next tick.
  store.onEvent((event) => {
    if (event.kind.startsWith("control.") || event.kind === "person.answered") loop?.refresh();
  });

  const staticDir = join(root, "web", "dist");
  // The Items an Item blocks are asked of GitHub when its page opens, with writes on or off.
  const blockingHost = configured.find((host): host is GitHubHost => "blocking" in host);
  // The host items are created and edited on from the board, with a log of their own (meta branch with SCOPESOUP_META_WRITE=1).
  // GitHub Items are edited through `hostEdit` instead.
  const itemHost = configured.find((host) => host.write?.createWork && host.write.editWork && host.write.appendLog);
  // Jira Items with writes on: the Item page's Claim, Hand back and Release act there for the board's person, through this token.
  const jiraHost = configured.find((host): host is JiraHost => "people" in host && !!host.write?.recordHandback && !!host.write.setAssignees);
  // A person's chat with an Item's sessions, through the runner (so the tick sees it as the Item's session).
  const chat = runner && config ? createChat({ store, runner, config: () => {
    const state = config.load();
    if (!state.config) throw new Error("no project configuration");
    return state.config;
  }, now: iso, machine: machineStore, ...(resources ? { resources } : {}) }) : undefined;
  // Which project the board belongs to. The remote's URL is read once per clone and remote (git, local only).
  const remoteUrls = new Map<string, string>();
  const remoteUrlOf = (repoPath: string, remote: string): string => {
    const key = `${remote} ${repoPath}`;
    if (!remoteUrls.has(key)) {
      let url = "";
      try {
        url = gitRemoteUrl(repoPath, remote);
      } catch {
        // No such remote, or not a clone: the board shows the remote's name.
      }
      remoteUrls.set(key, url);
    }
    return remoteUrls.get(key) ?? "";
  };
  const project = (): ProjectInfo | null => {
    const loaded = config?.load().config;
    if (loaded) return projectInfo(loaded, configFile, remoteUrlOf);
    // Board only: the host's repository names the project; there are no folders to open.
    const repo = hostSet.github?.repo;
    if (repo) return { name: repo.split("/").pop() ?? repo, repository: repo, github: githubPage(repo), remote: repo, folders: {} };
    return null;
  };
  // The other projects' Usage tabs split the account's history by project (#384): this one's sessions and readings, now and then.
  const projectName = (): string => {
    try {
      return project()?.name ?? basename(dirname(resolve(dataDir)));
    } catch {
      return basename(dirname(resolve(dataDir)));
    }
  };
  const writeHistory = () => historyWithMachine(store, machineStore, iso(), projectName());
  writeHistory();
  setInterval(writeHistory, HISTORY_EVERY_MS).unref();
  // The update check, Get latest and Go back. The launcher owns the restart: Scope Soup exits with RESTART_EXIT_CODE.
  let restartAfterStop: (() => void) | null = null;
  const updateOff = env.SCOPESOUP_UPDATE_CHECK === "off";
  const upgrader: Upgrader = createUpgrader({
    root, version, home, checkout, ranBefore, now: () => new Date(),
    releases: updateOff ? null : { fetch, repo: env.SCOPESOUP_UPDATE_REPO || DEFAULT_REPO, token: env.SCOPESOUP_UPDATE_TOKEN || undefined, ...(env.SCOPESOUP_UPDATE_API ? { api: env.SCOPESOUP_UPDATE_API } : {}) },
    checkOff: "The update check is off (SCOPESOUP_UPDATE_CHECK=off).",
    busy: () => {
      const sessions = runner?.running() ?? 0;
      const batches = queue?.state().batches.filter((batch) => batch.status !== "done").length ?? 0;
      const parts = [sessions > 0 ? `${sessions} session${sessions === 1 ? "" : "s"}` : "", batches > 0 ? `${batches} queue batch${batches === 1 ? "" : "es"}` : ""].filter(Boolean);
      return parts.length > 0 ? `${parts.join(" and ")} still running` : null;
    },
    pause: () => pauseRemembering(store, iso(), "upgrade", "scopesoup"),
    resume: (what) => startAgain(store, what, iso(), "upgrade", "scopesoup"),
    backup: (dir) => {
      const copies: string[] = [];
      const db = join(dir, "scopesoup.sqlite");
      store.backupTo(db);
      copies.push(db);
      if (existsSync(configFile)) {
        const copy = join(dir, basename(configFile));
        copyFileSync(configFile, copy);
        copies.push(copy);
      }
      return copies;
    },
    restart: launched ? () => restartAfterStop?.() : null,
    record: (kind, data) => void store.appendEvent({ kind, actor: "scopesoup", data }, iso()),
    loadCheck: () => store.getValue(KEYS.updateCheck),
    saveCheck: (value) => store.setValue(KEYS.updateCheck, value),
    loadResume: () => store.getValue(KEYS.upgradeResume),
    saveResume: (value) => store.setValue(KEYS.upgradeResume, value),
    loadNote: () => store.getValue(KEYS.upgradeNote),
    saveNote: (value) => store.setValue(KEYS.upgradeNote, value),
  });

  // One warning on the board when the GitHub remote's main branch has no protection; nothing when it cannot be told.
  const githubRepo = hostSet.github?.repo;
  const branchProtection = blockingHost && githubRepo
    ? createBranchProtection({
      port: blockingHost.repository, repo: githubRepo, now: Date.now,
      branch: () => config?.load().config?.mainBranch ?? "main",
      loadDismissed: () => store.getValue(KEYS.branchProtectionDismissed),
      saveDismissed: (value) => store.setValue(KEYS.branchProtectionDismissed, value),
    })
    : undefined;

  // The warning for a private tracker beside a public code repository (#410): read at start without holding anything up, then
  // every ten minutes (the reader keeps what it read for an hour, a failed read for ten minutes), and said in the console once per wording.
  const publicCode = createPublicCode({
    tracker: () => {
      const host = config?.load().config?.host;
      return host?.kind === "github" ? { kind: "github", repo: host.repo } : host?.kind === "jira" ? { kind: "jira", site: host.site, project: host.project } : null;
    },
    code: () => {
      const loaded = config?.load().config;
      if (!loaded) return null;
      const found = repositoryFromUrl(loaded.remoteUrl ?? remoteUrlOf(loaded.repoPath, loaded.remote));
      return found?.github ? found.name : null;
    },
    mode: () => (multiplayer() ? "multiplayer" : "singleplayer"),
    readVisibility: createVisibilityReader({ token: env.SCOPESOUP_GITHUB_TOKEN }),
    loadPutAway: () => store.getValue(KEYS.publicCodePutAway),
    savePutAway: (value) => store.setValue(KEYS.publicCodePutAway, value),
    now: Date.now,
  });
  let saidPublicCode = "";
  const sayPublicCode = (): void => {
    publicCode.read().then((notice) => {
      if (notice && notice.text !== saidPublicCode) console.log(`Warning: ${notice.text}`);
      saidPublicCode = notice?.text ?? "";
    }, () => undefined);
  };
  if (!setup) {
    sayPublicCode();
    setInterval(sayPublicCode, 10 * 60_000).unref();
  }

  server = createServer({
    machineStore,
    ...(readOnly ? { readOnly } : {}),
    publicCode,
    // This machine lacks what the project's host needs: the board asks for it ("Set up this machine").
    ...(setup ? { machineSetup: setup } : {}),
    upgrade: upgrader,
    connect: { env },
    media,
    // Replay (#454): only when all Items are on the meta branch.
    ...(configured.length === 1 && "history" in configured[0]! ? { replay: (configured[0] as MetaBranchHost).history } : {}),
    ...(branchProtection ? { branchProtection } : {}),
    store,
    project,
    ...(chat ? { chat } : {}),
    ...(existsSync(staticDir) ? { staticDir } : {}),
    ...(env.SCOPESOUP_HOST ? { host: env.SCOPESOUP_HOST } : {}),
    // A port the system picks unless SCOPESOUP_PORT names one: a project runs beside the app (4310) and beside other projects.
    port: env.SCOPESOUP_PORT ? Number(env.SCOPESOUP_PORT) : 0,
    allowLan: env.SCOPESOUP_ALLOW_LAN === "1",
    ...(itemHost?.write ? { items: { host: itemHost.info.id, write: itemHost.write, ...(itemHost.work ? { work: itemHost.work } : {}) } } : {}),
    ...(itemHost?.info.machine ? { machine: itemHost.info.machine } : {}),
    ...(first?.config ? { requests: pickRequests(shared, configFile, first.config.machineName) } : {}),
    votes: (id: string) => configured.find((host) => host.info.id === id)?.votes,
    ...(draftsAt?.records ? { records: draftsAt.records } : {}),
    ...(jiraHost ? { jiraItems: jiraBoard(jiraHost, { now: () => new Date() }) } : {}),
    ...(draftsAt?.write
      ? { drafts: { host: draftsAt.info.id, write: draftsAt.write, read: draftNow, ...(draftsAt.info.machine ? { machine: draftsAt.info.machine } : {}), ...(draftsMoveTo ? { moveTo: draftsMoveTo } : beside ? { approveOff: `Approve moves a draft to ${hostSet.github ? "GitHub" : "Jira"}, and ${readOnly ?? "writes there are off"}: deny it, or file it there by hand.` } : {}) } }
      : {}),
    ...(description ? { description } : {}),
    ...(hostEdit ? { hostEdit } : {}),
    ...(questions ? { questions } : {}),
    ...(labels ? { labels } : {}),
    ...(assumptions ? { assumptions } : {}),
    ...(blockingHost ? { blocking: { host: blockingHost.info.id, list: (item: Ref) => blockingHost.blocking(item) } } : {}),
    // Board-only mode has no configuration, and no Settings to change.
    ...(config
      ? {
          aiLabel: () => { const loaded = config.load().config; return loaded ? aiLabelOf(loaded) : undefined; },
          shareState: () => shareState,
          planning: () => {
            const loaded = config.load().config;
            return loaded
              ? {
                  bugLabels: loaded.bugLabels,
                  plannedSessions: loaded.settings.maxParallelSessions.value,
                  budget: machineStore.budgets(),
                  allowances: allowancePlans(loaded, allowanceReserve(machineStore.budgets())),
                  level: loaded.level,
                  // Looked up only for a pick: it searches PATH for each role's program.
                  pickNeeds: () => pickNeeds(loaded, programFound),
                  ...(loaded.resources ? { resources: loaded.resources } : {}),
                }
              : { bugLabels: ["bug"] };
          },
        }
      : {}),
    ...(config
      ? {
          diff: (ref: Ref) =>
            itemDiff(
              {
                store,
                config: () => {
                  const state = config.load();
                  if (!state.config) throw new Error("no project configuration");
                  return state.config;
                },
                git,
                now: () => new Date(),
              },
              ref,
            ),
          openDiff: (ref: Ref, file?: string) =>
            openInDiffTool(
              {
                store,
                config: () => {
                  const state = config.load();
                  if (!state.config) throw new Error("no project configuration");
                  return state.config;
                },
                git,
                now: () => new Date(),
              },
              ref,
              file,
            ),
        }
      : {}),
    ...(config
      ? (() => {
          const deps = {
            config: () => {
              const state = config.load();
              if (!state.config) throw new Error("no project configuration");
              return state.config;
            },
            git,
            now: () => new Date(),
          };
          return {
            history: (limit: number) => projectHistory({ ...deps, works: () => loadSnapshot(store, new Date().toISOString(), claimantOf(itemHost?.info.machine)).works }, limit),
            commit: (sha: string) => commitView(deps, sha),
          };
        })()
      : {}),
    // A person's hand-back is read from the project's remote, into the repository Scope Soup works from.
    ...(config
      ? {
          branches: remoteBranches(git, () => {
            const loaded = config.load().config;
            if (!loaded) throw new Error("no project configuration");
            return { repo: loaded.repoPath, remote: loaded.remote, mainBranch: loaded.mainBranch };
          }),
        }
      : {}),
    // A project setting saved on the Settings page is one commit on the meta ref, in effect at once (src/config/metaSettings.ts).
    ...(config
      ? {
          configFile,
          onConfigChanged: () => loop?.refresh(),
          sharedSettings: shared,
          recordShare: (report: SharingReport, machine: string) => {
            shareState = recordShare(store, report, iso(), machine);
          },
          settingsLog: () => {
            const loaded = config.load().config;
            return loaded ? shared.log(loaded.repoPath) : [];
          },
          // "Move back to the meta branch" (#134): the meta branch of this clone, written with this machine's part, for the move only.
          metaBranch: (part: MetaPart) => {
            const loaded = config.load().config;
            if (!loaded) throw new Error("no project configuration");
            const host = createMetaBranchHost({
              repoDir: loaded.repoPath, allowWrites: true, person: { name: part.authorName, email: part.authorEmail }, machine: loaded.machineName,
              remote: loaded.remote, shares: multiplayer, idPrefix: part.prefix,
            });
            const writer = host.writer;
            if (!writer || !host.write?.editWork) throw new Error("the meta branch cannot be written here");
            const edit = host.write.editWork;
            return { createItems: (batch, options) => writer.createItems(batch, options), listWork: async () => (await host.work.listWork()).items, editWork: (ref, patch) => edit(ref, patch), stop: () => host.stop() };
          },
          // The Settings page's "Stop using Scope Soup": the offboarding plan, read only.
          offboard: async () => {
            const { setup, plan } = await planFor(configFile, { dataDir, env });
            return { now: iso(), available: true as const, plan, configFolder: setup.configFolder, outFolder: defaultOutFolder(setup.configFolder) };
          },
        }
      : {}),
    ...(runner ? { workLeft: (item: Ref) => workLeft(store, runner!, item) } : {}),
    // Each item's restructuring goes to its own host: the orchestrator's writable one (GitHub with writes on and the right remote), and the
    // host items are written on here (meta branch), when both are configured. GitHub keeps an item's verification in its text.
    restructure: [restructureHost, itemHost]
      .filter((host, index, all): host is Host => host?.write?.createWork !== undefined && all.findIndex((other) => other?.info.id === host.info.id) === index)
      .map((host) => ({ host: host.info.id, write: host.write!, ...(host.info.machine ?? host.info.claimMachine ? { machine: (host.info.machine ?? host.info.claimMachine)! } : {}), ...(host.work ? { read: (ref: Ref) => host.work!.getWork(ref) } : {}), ...(host.info.id === "github" ? { verificationInBody: true, issueNumbers: true } : {}) })),
    syncNow: async () => {
      await sync.refreshNow();
      loop?.refresh();
    },
    onRefresh: () => {
      void syncNow();
      loop?.refresh();
    },
  });

  // The button Sync now: the meta ref is fetched whatever the polls' clock says (Items, records, settings), then the hosts are read (#594).
  const syncNow = createSyncNow({
    fetch: shareRound,
    late: (ms) => {
      const repository = sharedWith();
      const report = repository?.machine ? lateShare(repository.remote, ms, shareState, iso()) : null;
      if (report) shareState = recordShare(store, report, iso(), repository!.machine!);
    },
    refresh: () => sync.refreshNow(),
  });

  const where = await server.start();
  upgrader.start();
  if (configured.length > 0) sync.start();
  const stopMigration = startMetaMigration(configured, mergeQueue, hostSet.meta, store, multiplayer, git);
  loop?.start();
  // The orchestrator came up paused: start again what Get latest or Go back paused, as it was before.
  upgrader.restore();
  console.log(`Scope Soup is listening on ${where.url}`);
  writeServerFile(dataDir, where.url);
  console.log(describeHosts(hostSet));
  console.log(loop ? `Orchestrator on, configuration ${configFile}.` : `Orchestrator off: no ${configFile}.`);
  if (!existsSync(staticDir)) console.log("The web app is not built (pnpm web:build): only the API is served.");

  // One stop, whichever way in: each waits for the one under way (src/stopOnce.ts).
  const stopper = stopOnce(async (signal: string): Promise<void> => {
    console.log(`${signal}: stopping.`);
    sync.stop();
    upgrader.stop();
    stopMigration();
    clearInterval(sharedTimer);
    clearInterval(mediaTimer);
    await shared.stop();
    await Promise.all([...configured, ...(beside ? [beside] : [])].map((host) => host.stop?.()));
    await loop?.stop();
    runner?.stopAll("Scope Soup is stopping.");
    await keepAwake?.stop();
    await server.stop();
    store.appendEvent({ kind: "scopesoup.stopped", actor: "scopesoup", data: { signal } }, iso());
    store.close();
    removeServerFile(dataDir);
    claim.release();
    if (home) unmarkInUse(home);
  });
  /** An upgrade asks the launcher to start the new version; any other stop ends here. */
  const exitCodeFor = (reason: string): number => (reason === "upgrade" ? RESTART_EXIT_CODE : 0);
  restartAfterStop = () => void stopper.stop("upgrade").then(() => process.exit(exitCodeFor(stopper.reason() ?? "upgrade")));
  process.on("SIGINT", () => void stopper.stop("SIGINT"));
  process.on("SIGTERM", () => void stopper.stop("SIGTERM"));
  // Run by the app (src/app/supervisor.ts): a line "quit" on the input, or the input closing (the app is gone), stops it as Ctrl-C does.
  if (env.SCOPESOUP_APP_CHILD === "1") quitOnInput(process.stdin, stopper, (code) => process.exit(code), exitCodeFor);
}

/**
 * The project's GitHub or Jira host as one Approve of a draft moves it there (#339): new instances, as a Connect makes them, so
 * the move's full listing leaves the sync's host (its cursor and caches) alone. On Jira with a filter an earlier Approve's issue is
 * looked for without it, and a new issue outside it stops the move before the draft is closed.
 */
function draftMoveTarget(hostSet: HostSettings, env: Record<string, string | undefined>, onLabel?: (repo: string, name: string) => void): MoveTarget {
  const outside = new Map<string, string>();
  const base: HostSettings = { from: hostSet.from, ...(hostSet.machine ? { machine: hostSet.machine } : {}), ...(hostSet.records ? { records: hostSet.records } : {}) };
  const jira = hostSet.jira ? (hostSet.jiraLive?.() ?? hostSet.jira) : undefined;
  const to = createHosts({ ...base, ...(hostSet.github ? { github: hostSet.github } : {}), ...(jira ? { jira } : {}) }, env, () => undefined, onLabel, (key, reason) => outside.set(key, reason))[0]!;
  const unfiltered = jira?.filter ? (({ filter: _filter, ...rest }) => rest)(jira) : undefined;
  const find = unfiltered ? createHosts({ ...base, jira: unfiltered }, env, () => undefined)[0]!.work : undefined;
  return {
    to,
    ...(find ? { find } : {}),
    outside: async (made) => outside.get(made.id) ?? (find && (await to.work!.getWork(made)) === null ? `falls outside host.filter (${String(jira!.filter)}): Scope Soup would not read, show or touch it.` : undefined),
  };
}

/**
 * The picks' requests on the meta ref (#156), where this machine's private file says the repository is; the shared
 * settings' writer writes and pushes them (singleplayer: kept here, where the only machine reads them).
 */
function pickRequests(shared: ReturnType<typeof metaSettings>, configFile: string, machine: string): PickRequestPort {
  return {
    machine,
    list: () => {
      const repository = privateWhere(configFile);
      return repository ? shared.requests(repository.repoPath) : [];
    },
    write: async (line) => {
      const repository = privateWhere(configFile);
      if (!repository?.machine) return { ok: false, error: "this machine's private configuration names no repository or machine" };
      const done = await shared.writeRequest({ repoPath: repository.repoPath, remote: repository.remote, machine: repository.machine, multiplayer: repository.multiplayer }, line);
      return done.ok ? { ok: true } : done;
    },
  };
}

/** Where this machine's private file says the repository is; null when the file cannot be read (the loader says why). */
function privateWhere(file: string): ReturnType<typeof repositoryOf> | null {
  try {
    return repositoryOf(JSON.parse(readFileSync(file, "utf8")) as unknown, dirname(file));
  } catch {
    return null;
  }
}

/**
 * A meta branch of an older format is migrated, in one commit, by the machine that holds the merge queue lease. Tried
 * at start and every two minutes while it waits (for the lease, or for the remote); once the branch is this Scope Soup's
 * format, or a newer one (read only here), it stops. Each new outcome is printed and written as `scopesoup.meta_format`.
 * The lease is merging's (`merge queue`, on the project's remote); without one (SCOPESOUP_MERGE_QUEUE=off: one machine only, or a
 * meta branch with no remote) the migration needs none. Returns a function that stops the retries.
 */
function startMetaMigration(hosts: Host[], mergeQueue: MergeQueue | undefined, meta: HostSettings["meta"], store: Store, multiplayer: () => boolean, git: Git): () => void {
  const host = hosts.find((one): one is MetaBranchHost => "writer" in one && (one as MetaBranchHost).writer !== null) as MetaBranchHost | undefined;
  const writer = host?.writer;
  const machine = host?.info.machine;
  if (!writer || !machine) return () => undefined;
  // No merging lease here (say, its remote is not the configured one): the lease is taken on the meta branch's own remote.
  const lease = env.SCOPESOUP_MERGE_QUEUE === "off" ? null : (mergeQueue ?? (meta?.remote ? createMergeQueue({ git, repo: meta.repoPath, remote: meta.remote, machine, alone: () => !multiplayer() }) : null));
  let said = "";
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const attempt = async (): Promise<void> => {
    let again = true;
    try {
      const result = await migrateMetaFormat({ writer, lease, machine, now: iso });
      again = result.state === "waiting" || result.state === "lease" || result.state === "empty";
      const line = describeMigration(result);
      if (line && line !== said) {
        said = line;
        console.log(line);
        store.appendEvent({ kind: "scopesoup.meta_format", actor: "scopesoup", data: { state: result.state, reason: line } }, iso());
      }
    } catch (error) {
      const line = `The meta branch's format could not be checked: ${error instanceof Error ? error.message : String(error)}. It is tried again.`;
      if (line !== said) console.log((said = line));
    }
    if (again && !stopped) {
      timer = setTimeout(() => void attempt(), 120_000);
      timer.unref();
    }
  };
  void attempt();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  // A version just switched to that cannot start (it cannot read the project's data) gives the pointer back to the
  // version before it, and the launcher starts that one.
  if (home) {
    const back = revertFailedStart(home, basename(root), iso());
    if (back) {
      console.error(`Scope Soup ${version} could not start, so the pointer names ${back} again${launched ? ": starting it." : ". Start Scope Soup again."}`);
      if (launched) process.exitCode = RESTART_EXIT_CODE;
    }
  }
});

/** This machine's claimant, as its agents' claims name it, for the board's snapshot. */
function claimantOf(machine: string | undefined): string | undefined {
  return machine ? `${SCOPESOUP.who}@${machine}` : undefined;
}
