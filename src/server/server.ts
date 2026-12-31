// The HTTP server: the board's JSON API, the event stream, and the built web app.
//
// NO LOGIN YET. Anyone who can reach the port can read the board and pause or resume the
// tool. That is why the server refuses to bind to anything but loopback unless `allowLan`
// is set explicitly, and without it answers only requests whose Host header names loopback
// (src/server/local.ts). Put it behind a tunnel or a proxy that authenticates until the login
// exists.

import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { buildBoard } from "../core/board.ts";
import { pastStepView, pastSteps, withPastSessions } from "../core/replay.ts";
import { type HostConfig, mergeQueueCi, type ResourceConfig } from "../config/types.ts";
import type { OffboardView } from "../offboard/plan.ts";
import type { BranchProtection } from "./branchProtection.ts";
import type { PublicCode } from "./publicCode.ts";
import type { Upgrader } from "../upgrade/upgrader.ts";
import { readResourceState, resourcesView } from "../orchestrator/resources.ts";
import type { Self } from "../core/holdings.ts";
import { isSelfPerson } from "../core/holdings.ts";
import { isCrossSite, isLoopback, isLoopbackHost, sameOrigin } from "./local.ts";
import { knownPeople, peopleNames, PERSON_HEADER, readPersonHeader } from "./person.ts";
import { buildItemList, parseListQuery } from "../core/item-list.ts";
import { buildItemPage, busyWords, itemStamp } from "../core/item-page.ts";
import { buildIndex } from "../core/snapshot.ts";
import type { Snapshot } from "../core/snapshot.ts";
import type { ShareState } from "../core/snapshot.ts";
import type { SharingReport } from "../hosts/metaBranch/writer.ts";
import type { MetaHistory } from "../hosts/metaBranch/history.ts";
import { parseItem } from "../hosts/metaBranch/item.ts";
import { toStatusView } from "../core/status.ts";
import { PRIORITIES, isPriority } from "../model/priority.ts";
import type { CommitView, DiffView, DropView, HistoryView, ItemBranchState, ItemPage } from "../core/views.ts";
import type { Assumption, LabelChange, OpenQuestion, Priority, Ref, Parked, ParkedQuestion, RecordedAnswer, Session, UsageWindowKind, WorkItem, WorkState } from "../model/types.ts";
import { isLive } from "../core/lanes.ts";
import type { DoneOp, Restructuring, RestructureOp } from "../model/restructure.ts";
import { asOps, opsWords, opWords, proposedOf } from "../model/restructure.ts";
import { refKey } from "../model/types.ts";
import type { OpProblem, StructureNow } from "../core/restructure.ts";
import { checkOps, doneOps, editStands, hasWords, listKey, opRef, restructuringDecided, restructuringNow } from "../core/restructure.ts";
import type { KeptLinkType, LinkType } from "../model/types.ts";
import { KEPT_LINK_TYPES } from "../model/types.ts";
import { keptAs, LINK_WORDS, linksOf, PARENT_LINK_TYPES, PARENT_WORDS, parentLoops, refOf, ringOf, ringWords, waitsThrough } from "../core/links.ts";
import type { ParentLinkType } from "../core/links.ts";
import { dropLink, keepLink, readLinks } from "../store/links.ts";
import { applyChange, asLabelChange, changeText, isEmptyChange } from "../model/labels.ts";
import type { OpenDiffResult } from "../orchestrator/diffTool.ts";
import { orderBands, planOrder } from "../orchestrator/candidates.ts";
import { SCOPESOUP } from "../orchestrator/hostActions.ts";
import { explainOrder, voteForPlace, voteLimits } from "../orchestrator/score.ts";
import type { Records } from "../hosts/records.ts";
import { cleanVote } from "../model/vote.ts";
import { isSha } from "../orchestrator/history.ts";
import { readMergeQueueNote } from "../orchestrator/mergeQueueLease.ts";
import { letGoOwedClaim, readOwedPushes } from "../orchestrator/owedPushes.ts";
import { descriptionChanged } from "../core/rewriteBody.ts";
import { acceptedLinks, rewriteGiven, sameAnswerTo, REJECT_LINK, LINK_TYPES, naming, parkSet, adoptWritten, answerQuestion, awaitWritten, answerRefusal, rewriteRefusal, keepsRecommendations, loadJobs, questionsSettled, releaseJob, parkedRewrite, resumesStep, saveJobs, sameText, settleRewrite, takeRewrite, leaveRewrite, parkedOf, sessionIdOf, noteLinksWritten, startLinksWriting, stepAt, pick, pickedFor, rewritePosted } from "../orchestrator/jobs.ts";
import { restartedSince, workLines } from "../orchestrator/recover.ts";
import { readProposedRewrites, writeProposedRewrites } from "../orchestrator/aboutOthers.ts";
import { MOVE_ANSWERS as MOVE_WORDS } from "../core/personReview.ts";
import { applyMove, childPlan, isMove, MOVES, moveWhys, openDescendants, pickTarget, ROLE_WORDS, runningRole, takeBackTriage } from "./moves.ts";
import { personScope, readScope, scopeInUse, scopeProposal } from "../core/scope.ts";
import { freeingForSplit as freeing, heldForSplit } from "../orchestrator/cycle.ts";
import { asksForSplit, logOf } from "../orchestrator/scope.ts";
import { nextStep, release as releasePark } from "../orchestrator/jobs.ts";
import type { ChildPlan, Target } from "./moves.ts";
import { voteToPlace } from "./place.ts";
import { holdStands } from "../model/people.ts";
import type { PickRequest, RequestStep } from "../hosts/metaBranch/requests.ts";
import { aheadWhy, requestable, requestState } from "../hosts/metaBranch/requests.ts";
import { randomUUID } from "node:crypto";
import type { Move, MoveInput } from "./moves.ts";
import type { AnswerRefusal, ProposedLink, RewritePosted, RewriteRefusal, Rewrite, Job } from "../orchestrator/jobs.ts";
import { workBranch } from "../orchestrator/paths.ts";
import type { Media } from "../orchestrator/media.ts";
import type { Chat } from "../orchestrator/chat.ts";
import { requestQueueResume } from "../orchestrator/queueHealth.ts";
import type { RestructureHold } from "./restructureHold.ts";
import { heldElsewhere, holdRestructuring } from "./restructureHold.ts";
import { acceptRestructuring, endRestructuring, newWork, recordDone, restructuringOf, restructuringText, withoutMarkers } from "../orchestrator/restructure.ts";
import type { AnswerWrite, LinkDelta, LogLineInput, SharedWrite, VotePort, WorkPatch, WorkPort, WriteOutcome, WritePort } from "../ports/host.ts";
import { AlreadyAnswered, BodyChanged, FETCH_WITHIN_MS, WriteLater } from "../ports/host.ts";
import type { Backend } from "../items/service.ts";
import type { RemoteBranches } from "../items/remoteBranch.ts";
import type { Row } from "../items/service.ts";
import { assignItem, branchCommands, farUntil, handBackItem, holdsIt, itemDetails, itemRef as itemRefOn, listItems, Refused, releaseItem, claimItem, whyNotAssign, whyNotHandBack, whyNotRelease, whyNotClaim } from "../items/service.ts";
import type { JiraBoard } from "../items/jiraBackend.ts";
import { connectHost, editConfig, type EditOptions, type HostConnection, type MetaPart, metaPartOf, readConfigView, type SharedSaved } from "../config/edit.ts";
import { busyMachines, busyText, type ConnectDeps, connectionOf, filterPreview, HOST_NAME, hostFor, type HostKind, hostWhere, joinConnection, keepPreview, lookAtHost, metaPartProblems, type MoveSource, sourceOf, TOKEN_VARIABLE } from "./connect.ts";
import { jqlFragmentProblem } from "../config/validate.ts";
import { type MoveReport, moveItems, moveLines } from "../items/moveToHost.ts";
import { recordInManifest } from "../config/manifest.ts";
import { type HeldIssue, keepBackLines } from "../items/moveKeeps.ts";
import { type MetaTarget, moveBack, type MoveBackReport, moveBackLines } from "../items/moveToMeta.ts";
import type { MachineSetup } from "../hostSetup.ts";
import type { SettingsLogEntry, SharedSettings } from "../config/shared.ts";
import { activityView } from "./activity.ts";
import type { DraftsPort } from "./drafts.ts";
import { decideDraft } from "./drafts.ts";
import { draftAction, draftQuestion } from "../core/draftQuestion.ts";
import type { MergeQueueOptions } from "../config/mergeQueue.ts";
import { addAnswer, loadAnswers } from "../store/answers.ts";
import { applyControl, mergeQueueOn, pauseRemembering, startAgain } from "../store/control.ts";
import { countWithoutTriage, withoutTriageKeys } from "./triage.ts";
import type { ControlAction } from "../store/control.ts";
import { itemTextHash, optionTexts } from "../core/answerReuse.ts";
import type { Store } from "../store/store.ts";
import { allAnswered, loadSnapshot, pastSnapshot } from "./snapshot.ts";
import { budgetProblem, newestReading } from "../orchestrator/machineStore.ts";
import type { Budgets, MachineStore } from "../orchestrator/machineStore.ts";
import { inertText } from "../orchestrator/hostText.ts";
import { workingWhy } from "../orchestrator/aboutOthers.ts";
import type { AssumptionOutcome, AssumptionPick } from "../orchestrator/assumptions.ts";
import { keepOverturn } from "../orchestrator/overturns.ts";
import { createEventStreams } from "./sse.ts";
import { serveStatic } from "./static.ts";
import { sessionDetails } from "./sessionDetails.ts";
import { buildUsageView, parseSpan, sessionUses } from "./usage.ts";
import type { AllowancePlan } from "../orchestrator/allowance.ts";
import { isFolder, isFolderName, openFolder, projectView } from "./project.ts";
import type { FolderOpener, ProjectInfo } from "./project.ts";
import { plural } from "../model/plural.ts";
import { parkedForAnswer } from "../core/phase.ts";
import { earlierPark, linkAsked } from "../core/questions.ts";
import { phaseOf } from "../orchestrator/phase.ts";

/** The decision recorded for an Accept of a rewrite that proposes no new text (only questions): nothing is written to the description. */
/** One link change a person asked for or accepted (#368): add or remove the link `subject` `type` `other`; who made it, when it is added. */
interface LinkChange {
  op: "add" | "remove";
  subject: WorkItem;
  type: LinkType;
  other: WorkItem;
  made?: { by?: string; reason?: string };
}

/** Why a link change is not made: the status and code a request is answered with, and the words. */
interface LinkProblem {
  status: number;
  code: string;
  message: string;
}

/** An Item's links as kept: its header blockers, its own blockers (from its log, meta branch), and per other type the Items. */
interface LinksKept {
  header: Ref[];
  own: Ref[];
  lists: Record<KeptLinkType, Ref[]>;
}

/** One Item's links in a plan: as read (`was`) and as planned (`now`). */
interface LinkSlots {
  work: WorkItem;
  was: LinksKept;
  now: LinksKept;
}

/** A request's link changes, planned (`planLinks`): the Items they touch, who made each link added, and the changes refused. */
interface LinkPlan {
  slots: LinkSlots[];
  made: Map<string, { by?: string; reason?: string }>;
  refused: { change: LinkChange; problem: LinkProblem }[];
}

const sameRef = (a: Ref, b: Ref): boolean => refKey(a) === refKey(b);

/** Whether a plan changes any link: one that only adds links that are there, or removes ones that are not, writes nothing. */
function changesLinks(plan: LinkPlan): boolean {
  const links = (kept: LinksKept): string => JSON.stringify([kept.header, kept.own, ...KEPT_LINK_TYPES.map((type) => kept.lists[type])].map((list) => list.map(refKey).sort()));
  return plan.slots.some((slot) => links(slot.was) !== links(slot.now));
}

/** A parent link change a person asked for (#386): set `parent` as `child`'s parent, or take it away. */
interface ParentChange {
  op: "add" | "remove";
  child: WorkItem;
  parent: WorkItem;
}

/** One planned parent write: `child`'s parent from `was` to `parent` (null: none). */
interface ParentWrite {
  child: Ref;
  parent: Ref | null;
  was: Ref | null;
}

/** `work` with `parent` as its parent, or none. */
function withParent(work: WorkItem, parent: Ref | null): WorkItem {
  const { parent: _had, parentInLog: _inLog, ...rest } = work;
  return parent ? { ...rest, parent } : rest;
}

const ACCEPTED_NO_TEXT = "Accepted the triage's rewrite, which proposed no new text: the description stays as it stands.";

export interface ServerOptions {
  store: Store;
  /** The built web app (`web/dist`). Without it only the API is served. */
  staticDir?: string;
  /** The clock. Defaults to the system's. */
  now?: () => Date;
  /** Defaults to 127.0.0.1. */
  host?: string;
  /** Defaults to 4310. 0 picks a free port. */
  port?: number;
  /** Must be true to bind to an address other than loopback. There is no login. */
  allowLan?: boolean;
  /** Called by `POST /api/refresh`. Should only note that a sync is wanted and return. */
  onRefresh?: () => void;
  /** How often an idle event stream gets a comment line. Defaults to 15 s. */
  heartbeatMs?: number;
  /**
   * The host items are created and edited on (meta branch with writes on). Without it the board
   * cannot write items: `POST /api/items` and `POST /api/item/edit` are refused.
   */
  items?: { host: string; write: WritePort; /** With it a person can claim, hand back and release items here (the item commands, `src/items`). */ work?: WorkPort };
  /**
   * The Jira host the project's Items are on, with writes on: the Item page's Claim, Hand back and Release act there for the
   * board's picked person, through the server's token (`src/items/jiraBackend.ts`).
   */
  jiraItems?: JiraBoard;
  /** Where the votes on a host's Items are kept when they are not in the Items themselves (GitHub and Jira: the project's meta branch). */
  votes?: (host: string) => VotePort | undefined;
  /** Scope Soup's records of GitHub's and Jira's issues, for the hosts a Connect and a move back make. */
  records?: Records;
  /**
   * The draft Items agents proposed (#339): the meta branch they are on (the project's own, or one beside GitHub or Jira),
   * where Approve and Deny write, and where an approved one moves. Its drafts are edited on the Item page through it too.
   */
  drafts?: DraftsPort & { write: WritePort };
  /**
   * The machine this board runs on. With it, the board shows who holds what across machines. The person is not the
   * server's: each request names who is at the board (`X-ScopeSoup-Person`, from the board's picker).
   */
  machine?: string;
  /** The machine's store (#384): the budgets, saved here for every project, and the other projects' readings. */
  machineStore?: MachineStore;
  /** Brings the store up to date after a write, so the answer and the board show it. */
  syncNow?: () => Promise<void>;
  /** How long a link or a reopen waits to read what the other machines shared (#390). Default `FETCH_WITHIN_MS`. */
  fetchWithinMs?: number;
  /**
   * The picks' requests on the meta ref (#156, src/hosts/metaBranch/requests.ts): a pick for an Item whose work runs on
   * another machine is written here, and the requests for this machine are carried out by `carryOutRequests`. `machine` is this
   * machine's name, as its agents' claims name it. Absent without a configuration: such a pick is refused.
   */
  requests?: PickRequestPort;
  /**
   * The project's configuration file. The Settings page reads it and changes its safe fields
   * (src/config/edit.ts). Absent in board-only mode.
   */
  configFile?: string;
  /** The label for Items an AI made or rewrote (`labels.aiGenerated`), or undefined when the project keeps none. Read at each use. */
  aiLabel?: () => string | undefined;
  /** The orchestrator's labels, which order the backlog column. Defaults to bug label "bug". */
  /** How sharing the meta ref with the remote stands (kept in memory by main.ts); absent in singleplayer. */
  shareState?: () => ShareState | undefined;
  /** Takes the result of a share started here (Settings), as main.ts takes each round's, so a good one clears the notice at once. */
  recordShare?: (report: SharingReport, machine: string) => void;
  /** Why nothing is written to the project's host, decided once at start; the board's status line says it. Absent while writes are on. */
  readOnly?: string;
  planning?: () => { bugLabels: string[]; plannedSessions?: number; level?: number; resources?: ResourceConfig[]; budget?: Record<UsageWindowKind, number | null>; allowances?: AllowancePlan[]; pickNeeds?: () => { triage?: string; review?: string; implement?: string } };
  /** Reads the diff of an item's branch for `GET /api/diff`. Absent in board-only mode. */
  diff?: (ref: Ref) => Promise<DiffView>;
  /** Opens an Item's change, or one of its files, in the person's own diff tool for `POST /api/open-diff` (`src/orchestrator/diffTool.ts`). Absent in board-only mode. */
  openDiff?: (ref: Ref, file?: string) => Promise<OpenDiffResult>;
  /** The newest `limit` commits of the project for `GET /api/history`, and one commit for `GET /api/commit`. Absent in board-only mode. */
  history?: (limit: number) => Promise<HistoryView>;
  commit?: (sha: string) => Promise<CommitView>;
  /** Called after the configuration file was changed, so the orchestrator acts on it now. */
  onConfigChanged?: () => void;
  /** Whether a program can be started, for what each level needs (the agent CLI from level 1). Defaults to a PATH lookup; tests give a fake. */
  programFound?: (command: string) => boolean;
  /** Why a check command cannot be started; default: its program is looked up (`checkCommandProblem` in config/mergeQueue.ts). */
  checkCommandProblem?: (command: readonly string[], repoPath: string) => string | null;
  /** How level 4's proposals are read: the environment, platform and `git remote get-url`. Tests give a fake. */
  mergeQueue?: MergeQueueOptions;
  /**
   * The project's remote, where a person's hand-back reads the Item's branch (`src/items/remoteBranch.ts`). Without it
   * (board-only mode) Hand back cannot be pressed.
   */
  branches?: RemoteBranches;
  /** Where the shared settings are read from and saved to: the meta ref (`metaSettings`) by default. */
  sharedSettings?: SharedSettings;
  /** How Settings' connect dialogs read the token and look at GitHub or Jira (#127): `process.env` and `fetch` by default. Tests and the demo give fakes. */
  connect?: ConnectDeps;
  /**
   * The meta branch on this machine, written with this machine's meta part, for "Move back to the meta branch" (#134) while the
   * project's host is GitHub or Jira. `stop` ends its git processes after the move. Tests and the demo give a fake.
   */
  metaBranch?: (part: MetaPart) => MetaTarget & { stop?: () => Promise<void> };
  /** What this machine lacks for the project's host, found at start (`machineSetup`): the board asks "Set up this machine", and no agent runs. */
  machineSetup?: MachineSetup;
  /** The saves of the shared settings, newest first, for History (`GET /api/settings/log`). */
  settingsLog?: () => SettingsLogEntry[];
  /**
   * The hosts a proposed restructuring makes its new Items on, one per host Scope Soup may create items on (edits, links and closes go
   * where the board's own do); an item's restructuring goes to its own host. For an item of a host not listed, the host is read-only here: accepting
   * records it and a person carries it out by hand.
   */
  restructure?: RestructureHost[];
  /** The work an Item's branch and workspace hold on this machine, as a sentence, or null when there is none: such an Item is not closed by a restructuring. */
  workLeft?: (item: Ref) => Promise<string | null>;
  /**
   * Replaces an issue's description with the triage rewrite a person accepted or edited, on a host whose items cannot
   * be edited here otherwise (GitHub, with writes on). `replace` makes the text safe for the host (`hostActions`), throws when the
   * host refuses, and gives false for an item of another host.
   */
  description?: { host: string; replace(item: Ref, text: string, madeFrom?: (body: string) => boolean): Promise<boolean> };
  /**
   * The board's edits of an Item on a host whose items are issues (GitHub, with writes on): title, description,
   * verification, state and priority, written through (`hostActions`). Throws when the host refuses or did not apply it; then
   * the store is left as it was and `orchestrator.host_write_failed` says why.
   */
  /** `links`: the link types the host keeps besides the blockers (Jira's Related and Duplicate of, #368). */
  /** `links`: the link types the host keeps as links besides the blockers; `logsLinks`: those kept in Scope Soup's records (#368). */
  hostEdit?: {
    host: string; edit(item: Ref, patch: WorkPatch, madeFrom?: (body: string) => boolean): Promise<boolean>; links?: readonly ("related" | "duplicateOf")[]; logsLinks?: readonly KeptLinkType[];
    /** A person's size and paths in Scope Soup's records of the issue (#369). */
    scope?(item: Ref, scope: { size: string; paths: string[]; person: string }): Promise<boolean>;
  };
  /** The open Items an Item blocks, asked of its host (GitHub's `dependencies/blocking`) once when its page opens. */
  blocking?: { host: string; list(item: Ref): Promise<Ref[]> };
  /**
   * Where the answers are answer comments (GitHub with writes on): the answer is written through and read back into
   * the store, and nothing is kept in `person.answers`. Throws `AlreadyAnswered` for a second answer to a question.
   */
  questions?: {
    host: string;
    answer(item: Ref, to: string | null, answer: AnswerWrite): Promise<{ open: number } | null>;
    /** Several answers in one write (one comment); without it each is posted on its own. */
    answerMany?(item: Ref, answers: { to: string | null; answer: AnswerWrite }[]): Promise<{ open: number } | null>;
    /** Throws `BodyChanged` when the issue's body changed since the rewrite comment was written (Accept is then refused). */
    checkRewrite?(item: Ref, rewrite: string): Promise<void>;
    /** The work goes on from the answers on the item's host: its record keeps them, so a deleted answer comment opens nothing again (#472). */
    keep?(item: Ref): Promise<void>;
  };
  /**
   * Where a triage rewrite's label changes are written at Accept on a host whose items are issues (GitHub, with writes on):
   * one call per label, only the changes that still make sense, then a re-read (`hostActions`). Throws when the host refuses.
   */
  labels?: { host: string; change(item: Ref, change: LabelChange): Promise<{ added: string[]; removed: string[] } | null> };
  /** A person's chat with the Item's sessions (`src/orchestrator/chat.ts`). Absent in board-only mode. */
  chat?: Pick<Chat, "view" | "send">;
  /**
   * The hosts where a person accepts or overturns decisions an implementor took itself (`hostActions`), the picks of one Send
   * together: Overturn gives the answer to the running work while the change has not merged ("work"), or makes a new Item with
   * it; then all verdicts are one write. Throws when the host refuses.
   */
  assumptions?: AssumptionHost[];
  /**
   * Which project this board belongs to (header, tab title) and the folders `POST /api/open-folder` may open. Read on each
   * request, so a changed configuration shows at once.
   */
  project?: () => ProjectInfo | null;
  /** Opens a folder in the file manager; default `openFolder` (Explorer, Finder, xdg-open). Tests give a fake. */
  openFolder?: FolderOpener;
  /** The offboarding plan for "Stop using Scope Soup" on the Settings page. Reads only; never removes anything. */
  offboard?: () => Promise<OffboardView>;
  /** Scope Soup's version, the update check, Get latest and Go back (`src/upgrade/upgrader.ts`). */
  upgrade?: Pick<Upgrader, "view" | "check" | "getLatest" | "goBack" | "cancel" | "dismissNote">;
  /**
   * Agents' images (`src/orchestrator/media.ts`): listed on the Item page, served at `/media/<item>/<name>`, deleted from the page.
   * Absent: the page shows none.
   */
  media?: Pick<Media, "list" | "read" | "remove" | "pushing">;
  /** The Items as they were, for Replay (#454): with Items on the meta branch only. Absent: no replay. */
  replay?: MetaHistory;
  /** The board's warning about an unprotected main branch on the GitHub remote (`branchProtection.ts`). Absent: no GitHub host, so none. */
  branchProtection?: BranchProtection;
  /** The board's warning about a private tracker beside a public code repository (`publicCode.ts`, #410). Absent: none. */
  publicCode?: PublicCode;
}

/**
 * One host's Accept and Overturn of the decisions implementors took themselves: the picks of one Send, written together
 * (`Actions.settleAssumptions`). Throws `AlreadyAnswered`, before anything is written, when one is settled already.
 */
export interface AssumptionHost {
  host: string;
  settle(item: Ref, picks: AssumptionPick[], by: string): Promise<AssumptionOutcome[]>;
}

/** One of the answers: its text, and the question it names (`to`: a log question; `index`: one of the parked state's several). */
interface AnswerEntry {
  text: string;
  to?: string;
  index?: number;
}

/** How many of the newest person moves are looked through for a parent's Triage press that took its children along. */
const MAX_SCANNED_MOVES = 2000;

/** The answer a person's move writes to the questions the Item's log still holds open (`MOVE_ANSWERS` of core). */
const MOVE_ANSWERS: Record<Move, string> = MOVE_WORDS;

/** One entry of `POST /api/answer(s)` read, or why it cannot be. */
function answerEntry(given: { answer?: unknown; to?: unknown; question?: unknown }): AnswerEntry | string {
  const { answer, to, question } = given;
  if (typeof answer !== "string" || answer.trim() === "") return "Each answer is text that is not empty.";
  if (to !== undefined && (typeof to !== "string" || (Number.isNaN(Date.parse(to)) && !/^\d+$/.test(to)))) return "to must be the `at` (or the host's id) of an open question.";
  if (question !== undefined && !(typeof question === "number" && Number.isInteger(question) && question >= 0)) return "question must be the index of an open question (0, 1, ...).";
  return { text: answer.trim(), ...(typeof to === "string" ? { to } : {}), ...(typeof question === "number" ? { index: question } : {}) };
}

/** A question as an answer names it: its text and options, and its answer so far (one of the park's several). */
type AskedQuestion = Pick<ParkedQuestion, "question" | "options" | "answer">;

/** One of the questions a park numbers (`question` in `POST /api/answer(s)`): its question comment (GitHub, Jira), or its text (meta branch). */
interface AnswerSlot {
  id?: string;
  decision?: AskedQuestion;
  /** One of the parked rewrite's questions, not of the park's own. */
  ofRewrite?: true;
}

/** One answer as `answerAll` worked it out before anything is written. */
interface ResolvedAnswer {
  text: string;
  /** Its place among the questions the park numbers, else -1. */
  index: number;
  /** One of the park's several questions, or of the parked rewrite's (meta branch). */
  target?: AskedQuestion;
  ofRewrite?: true;
  /** The open question it answers, in the item's log or on its host. */
  asked?: OpenQuestion;
  /** The question comment it answers (GitHub, Jira). */
  to?: string;
  /** The question's text as the store records it. */
  question?: string;
}

/** What a write of answers took: the first `taken` of them, the rest with the `problem` that stopped them. */
interface AnswersWritten {
  taken: number;
  shared?: WriteOutcome["shared"];
  problem?: string;
}

/**
 * Where an Item's answers are written before they are settled (#444): its log on the meta branch, or answer comments on GitHub or Jira.
 * The only part of an answer that differs by host. A write that took none is refused with the reply to send, and nothing is recorded.
 */
interface AnswerSink {
  /** "host": the host keeps the answers and the write reads them back into the store; "log": this store records them too. */
  on: "log" | "host";
  write(answers: readonly ResolvedAnswer[], basis: (each: ResolvedAnswer) => Pick<RecordedAnswer, "textHash" | "options">): Promise<AnswersWritten | { refused: { status: number; code: string; message: string } }>;
}

/** A person's decision on the triage rewrite an Item is parked on, as `rewriteRequest` worked it out before anything is written. */
interface RewriteDecision {
  item: WorkItem;
  rewrite: Rewrite;
  /** One per question of the rewrite, in order. */
  answers: string[];
  /** The answers given by index before (meta branch): recorded already, so not again. */
  given: readonly (string | undefined)[];
  action: "accept" | "edit" | "reject";
  /** Every answer kept the recommendation: the rewrite is settled as `action`, else the triage runs again. */
  keeps: boolean;
  /** The description to write, if any. */
  newText: string | undefined;
  /** Whether `newText` may replace a description: Accept is for the text the rewrite was made from, Edit for the one the page showed. */
  madeFrom?: (body: string) => boolean;
  labelChange: LabelChange | undefined;
  /** The park's reason, which its line in the item's log asks, and its set. */
  parkReason: string;
  set: string;
}

/** What a write of a rewrite decision did. */
interface RewriteWritten {
  /** The description was written by this request: the next step waits until the store reads it back. */
  described: boolean;
  /** Anything of the Item was written (the description, or labels in the same edit). */
  wrote: boolean;
  /** The decision as this store records it, where it records the answers (not on GitHub or Jira). */
  decision?: string;
  labels?: { added: string[]; removed: string[] };
  /** Why the description or the labels could not be written, where that does not stop the decision. */
  replaceProblem?: string;
  labelProblem?: string;
  /** In the item's log (meta branch). */
  logged?: true;
}

/**
 * Where a decision on a triage rewrite is written before it is settled (#444): answer comments on GitHub or Jira, else the Item itself
 * (its log and description on the meta branch). The only part of the decision that differs by host, the order of its writes included.
 * A write that is refused leaves the rewrite waiting, with the reply to send.
 */
interface RewriteSink {
  /** "host": the host keeps the answers; "log": the item's log has them too; "store": only this store. */
  on: "host" | "log" | "store";
  write(): Promise<RewriteWritten | { refused: { status: number; code: string; message: string } }>;
}

/** The decision on a rewrite in words, as an answer records it: how the description went (`describedHere`: it is the new text), and the labels. */
function rewriteDecisionWords(decision: RewriteDecision, describedHere: boolean, replaceProblem: string | undefined, labels: { added: string[]; removed: string[] } | undefined, labelsFailed: string): string {
  const { action, newText } = decision;
  const said = newText === undefined
    ? action === "accept" ? ACCEPTED_NO_TEXT : "Rejected the triage's rewrite: work from the description as it stands."
    : describedHere
      ? `${action === "edit" ? "Edited and accepted" : "Accepted"} the triage's rewrite: the description above is the new text.`
      : replaceProblem !== undefined
        ? `${action === "edit" ? "Edited and accepted" : "Accepted"} the triage's rewrite, but Scope Soup could not write it to the issue (${replaceProblem}). Use this description instead of the one written above:\n${newText}`
        : `${action === "edit" ? "Edited and accepted" : "Accepted"} the triage's rewrite. Use this description instead of the one written above (the item is edited on its host, not here):\n${newText}`;
  const labelsSaid = labels && (labels.added.length > 0 || labels.removed.length > 0) ? ` Labels: ${changeText({ add: labels.added, remove: labels.removed })}.` : "";
  return `${said}${labelsSaid}${labelsFailed}`;
}

/** The answers a rewrite decision records: one per question not answered by index before, and the decision when there is one. */
function rewriteAnswers(decision: RewriteDecision, said: string | undefined): Pick<RecordedAnswer, "question" | "answer" | "textHash" | "options">[] {
  const { rewrite, answers, given, item } = decision;
  return [
    ...rewrite.questions.flatMap((question, index) => (given[index] !== undefined ? [] : [{ question: question.question, answer: answers[index]!, textHash: itemTextHash(item), ...(question.options.length > 0 ? { options: optionTexts(question.options) } : {}) }])),
    ...(said !== undefined ? [{ question: `Triage rewrite, round ${rewrite.round}`, answer: said }] : []),
  ];
}

/** Thrown inside the store transaction that records answers, so a refused one rolls back the others. */
class AnswerRefused extends Error {
  refused: AnswerRefusal;
  index: number;
  constructor(refused: AnswerRefusal, index: number) {
    super(refused);
    this.refused = refused;
    this.index = index;
  }
}

/** What is sent back, once the restructuring is let go. */
type Reply = (response: ServerResponse) => void;

/** One decision of a person on a proposed restructuring, while it is made. */
interface ListDecision {
  subject: Ref;
  /** The list as the page showed it. */
  shown: Restructuring;
  action: "accept" | "edit" | "reject" | "stop";
  /** With "edit": the person's own list, as sent. */
  ops: unknown;
  asked: OpenQuestion | undefined;
  /** The question comment to answer (GitHub, Jira). */
  onHost: string | undefined;
  hold?: RestructureHold;
  /** What is known to be done, for the machine that goes on. */
  done: DoneOp[];
  /** The decision is written: nobody goes on. */
  over: boolean;
}

/** A host a proposed restructuring makes its new Items on. `verificationInBody`: it has no verification field (GitHub), so it goes into the text. */
export interface RestructureHost {
  host: string;
  write: WritePort;
  /** Reads an item from the host as it is now: an existing Item's text just before it is edited, and after. */
  read?: (ref: Ref) => Promise<WorkItem | null>;
  verificationInBody?: boolean;
  /** Its items are numbered issues (GitHub): a new Item's marker line names the Item `#N`, which the host links. */
  issueNumbers?: boolean;
  /** This machine, as its lines in the Items' logs and records name it: it takes a restructuring there before it decides on it (#418). */
  machine?: string;
}

/** What the Settings page says after a shared setting was saved. */
/** Whether the job is parked on the parked state of that time (the one a page read). */
function sameParked(job: Job | undefined, parkedAt: string): boolean {
  const parked = parkedOf(job);
  return !!parked && Date.parse(parked.at) === Date.parse(parkedAt);
}

/** How long the page shows what it found of an Item's work before it looks again. */
const WORK_LEFT_MS = 60_000;

export function sharedSavedText(saved: SharedSaved, by: string): string {
  const as = `${saved.commit ? ` as ${saved.commit.slice(0, 7)}` : ""} by ${by}, and in effect now`;
  if (saved.sharing.state === "local") return `Saved${as}. ${saved.multiplayer ? "The repository has no remote, so it stays on this machine." : "Singleplayer: it stays in this clone."}`;
  const at = `Saved for every machine${as}; the other machines take it at their next fetch.`;
  if (saved.sharing.state === "pending") return `${at} It is not on the remote yet, and goes with the next push: ${saved.sharing.problem ?? "the remote kept moving"}`;
  return at;
}

/** Where the picks' requests are read and written (#156). */
export interface PickRequestPort {
  machine: string;
  /** Every request on the meta ref as this machine has it, oldest first. */
  list(): PickRequest[];
  /** Writes one line (a request, or this machine's answer) and pushes it. */
  write(line: { kind: string; by: { who: string; agent: boolean }; fields: Record<string, unknown> }): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface ScopeSoupServer {
  /** Starts listening. Resolves with where. */
  start(): Promise<{ host: string; port: number; url: string }>;
  /**
   * Carries out the picks requested for this machine (#156), each through the same code as a pick on this board, and
   * writes what it did or why it refused. Called after each fetch of the meta ref. Returns how many it answered.
   */
  carryOutRequests(): Promise<number>;
  /** Ends the event streams and stops listening. */
  stop(): Promise<void>;
  /** Serves one request without listening, as `start` would: for the lifecycle simulator (`src/sim`). */
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

export const DEFAULT_PORT = 4310;

/** The store's list of the pick requests this machine took to carry out (#156). */
const HANDLED_KEY = "pickRequests.taken";
/** The answers of those picks that could not be pushed to the meta ref yet. */
const UNANSWERED_KEY = "pickRequests.unanswered";

const STATES: WorkState[] = ["todo", "doing", "waiting", "done", "abandoned"];

/**
 * A card's band as its lane is drawn (#372): To do draws the Items below its divider (not triaged yet) after all the others, then
 * each part in planned order, so their bands come after every band above it (`orderBands` has fewer than 32).
 */
const drawnBand = (lane: string, planned: number, belowDivider: boolean): number => (lane === "todo" && belowDivider ? 32 : 0) + planned;
/** A GitHub Item: `waiting` is not mapped there. */
const HOST_STATES: WorkState[] = STATES.filter((state) => state !== "waiting");

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(text);
}

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
  sendJson(response, status, { error: { code, message } });
}

function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("The body is too large."));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/** The page saves a budget as `settings.budgetFiveHour` or `settings.budgetSevenDay`: the window and its value (null: no cap), or undefined when none is given. */
function budgetsIn(change: Record<string, unknown>): Partial<Budgets> | undefined {
  const settings = change.settings as Record<string, { value?: unknown } | undefined> | undefined;
  if (typeof settings !== "object" || settings === null) return undefined;
  const out: Partial<Budgets> = {};
  for (const [name, kind] of BUDGET_SETTINGS) if (settings[name] !== undefined) out[kind] = settings[name]?.value as Budgets[typeof kind];
  return Object.keys(out).length > 0 ? out : undefined;
}

const BUDGET_SETTINGS = [["budgetFiveHour", "five_hour"], ["budgetSevenDay", "seven_day"]] as const;

/** The change without the budgets (and without `settings` when nothing else was in it). */
function withoutBudgets(change: Record<string, unknown>): Record<string, unknown> {
  const settings = { ...(change.settings as Record<string, unknown>) };
  for (const [name] of BUDGET_SETTINGS) delete settings[name];
  const { settings: _settings, ...rest } = change;
  return Object.keys(settings).length > 0 ? { ...rest, settings } : rest;
}

export function createServer(options: ServerOptions): ScopeSoupServer {
  const configOptions = { programFound: options.programFound, checkCommandProblem: options.checkCommandProblem, mergeQueue: options.mergeQueue, shared: options.sharedSettings };
  const { store } = options;
  const now = options.now ?? (() => new Date());
  /** The time the board is read at: the server's clock, which the simulator sets. */
  const snapshotNow = (): string => now().toISOString();
  // This machine's claimant, as its agents' claims name it (`SCOPESOUP`): the board does not take its own claims for another machine's.
  const ownClaimant = options.machine ? `${SCOPESOUP.who}@${options.machine}` : undefined;
  /** The snapshot, with the newest usage reading of any project on this machine: the windows are the account's (#384). */
  const snapshotHere = (): Snapshot => {
    const snapshot = loadSnapshot(store, snapshotNow(), ownClaimant);
    const newest = newestReading([snapshot.usage, newestReading((options.machineStore?.others() ?? []).map((share) => share.reading), now().getTime())]);
    if (newest) snapshot.usage = newest;
    return snapshot;
  };
  /** For the Item page and list: the snapshot with the project's level, and the Items not triaged yet (from level 1, with a configuration). */
  const triageView = (): { snapshot: ReturnType<typeof loadSnapshot>; notTriaged?: Set<string> } => {
    const snapshot = snapshotHere();
    const level = options.planning?.().level;
    if (level !== undefined) snapshot.level = level;
    return { snapshot, ...(options.configFile !== undefined && (level ?? 0) >= 1 ? { notTriaged: withoutTriageKeys(snapshot.works, loadJobs(store)) } : {}) };
  };
  /** The board, with To do and Backlog in the orchestrator's planned order. */
  const boardNow = () => {
    const snapshot = snapshotHere();
    const at = now();
    const plan = options.planning?.() ?? { bugLabels: ["bug"] };
    const share = options.shareState?.();
    if (share) snapshot.share = share;
    if (options.readOnly) snapshot.readOnly = options.readOnly;
    if (plan.plannedSessions !== undefined) snapshot.plannedSessions = plan.plannedSessions;
    if (plan.level !== undefined) snapshot.level = plan.level;
    const jobs = loadJobs(store);
    const order = planOrder(snapshot.works, jobs, plan.bugLabels);
    // From level 1 To do has a divider above the Items not triaged yet.
    const divided = options.configFile !== undefined && (plan.level ?? 0) >= 1;
    const notTriaged = divided ? withoutTriageKeys(snapshot.works, jobs) : undefined;
    const board = buildBoard(snapshot, at, order.map((item) => refKey(item.ref)), self(), notTriaged);
    // The limited resources, who holds their units and what waits for one.
    const resources = plan.resources && plan.resources.length > 0 ? resourcesView(plan.resources, readResourceState(store)) : undefined;
    // Each numbered To do card says why it is where it is.
    const todo = board.lanes.find((lane) => lane.lane === "todo");
    if (todo) {
      const byKey = new Map(snapshot.works.map((item) => [refKey(item.ref), item]));
      const numbered = todo.cards.filter((card) => card.position !== undefined);
      const context = { all: snapshot.works, jobs, bugLabels: plan.bugLabels };
      const why = explainOrder(numbered.flatMap((card) => byKey.get(card.key) ?? []), context);
      const limits = voteLimits(numbered.flatMap((card) => byKey.get(card.key) ?? []), context);
      todo.cards = todo.cards.map((card) => {
        if (!why.has(card.key)) return card;
        const off = limits.get(card.key);
        return { ...card, why: why.get(card.key)!, ...(off && (off.up || off.down) ? { voteOff: off } : {}) };
      });
    }
    // The band of the order each card of To do and Backlog is in, as the lane is drawn: a drop places it only among the cards of its
    // band (#372). To do draws the Items not triaged yet below its divider first, then the planned order (`buildBoard`).
    const bands = orderBands(snapshot.works, jobs, plan.bugLabels);
    for (const lane of board.lanes) {
      if (lane.lane !== "todo" && lane.lane !== "backlog") continue;
      lane.cards = lane.cards.map((card) => (bands.has(card.key) ? { ...card, band: drawnBand(lane.lane, bands.get(card.key)!, notTriaged?.has(card.key) ?? false) } : card));
    }
    // On a project that several machines share: which machine merges now.
    const mergeQueue = options.machine ? readMergeQueueNote((key) => store.getValue(key)) : null;
    return { ...board, ...(mergeQueue ? { queue: { ...board.queue, mergeQueue } } : {}), ...(resources ? { resources } : {}) };
  };
  /**
   * `{ ref, direction: "up" | "down" }`: sets the Item's vote so it moves exactly one place in To do (`voteForPlace`),
   * computed from the order now. The answer is the Item's new vote, in points.
   */
  async function vote(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    if (typeof body.ref !== "string" || (body.direction !== "up" && body.direction !== "down")) return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id", "direction": "up" or "down" }.');
    const current = workByKey(body.ref);
    if (!current || current.state === "done" || current.state === "abandoned") return sendError(response, 404, "ITEM_NOT_FOUND", `No open item ${body.ref}.`);
    const unordered = orderOff(current);
    if (unordered) return sendError(response, 409, "REFUSED", unordered);
    const snapshot = snapshotHere();
    const byKey = new Map(snapshot.works.map((work) => [refKey(work.ref), work]));
    const todo = boardNow().lanes.find((lane) => lane.lane === "todo")?.cards.filter((card) => card.position !== undefined).sort((a, b) => a.position! - b.position!) ?? [];
    const move = voteForPlace(todo.flatMap((card) => byKey.get(card.key) ?? []), body.ref, body.direction, { all: snapshot.works, jobs: loadJobs(store), bugLabels: (options.planning?.() ?? { bugLabels: ["bug"] }).bugLabels });
    if (!move.ok) return sendError(response, 409, "VOTE_OFF", move.reason);
    return saveVote(response, current, move.vote);
  }

  /**
   * Keeps the votes one press or drop sets: the Item's own, and those of Items the drop nudged (`voteToPlace`'s `nudges`, farthest first).
   * On GitHub and Jira they are lines in Scope Soup's records, in one commit. On the meta branch each is a header field, written in that
   * order, so a failure or a read in between shows no other card moved; only the Item itself gets a log line (a line on a nudged one
   * would change the stamp a pick on it checks).
   */
  async function saveVote(response: ServerResponse, current: WorkItem, next: number, note?: string, nudged: { item: WorkItem; vote: number }[] = []): Promise<void> {
    const said = note ? { note } : {};
    const vote = cleanVote(next);
    const nudges = nudged.map((each) => ({ item: each.item, vote: cleanVote(each.vote) })).filter((each) => each.vote !== cleanVote(each.item.vote));
    const same = vote === cleanVote(current.vote);
    // A drop where the Item is in the order anyway (one dragged to another lane, say) keeps its vote: nothing to write or log (#312).
    if (same && nudges.length === 0) return sendJson(response, 200, { ref: refKey(current.ref), vote, ...said });
    const write = metaOf(current.ref)?.write;
    const votes = options.votes?.(current.ref.host);
    if (!votes && !write?.editWork) return sendError(response, 403, "READ_ONLY", `The vote of ${current.ref.id} cannot be kept here: ${current.ref.host === "metaBranch" ? "its host is read-only" : "without a project configuration there is no meta branch to keep it on"}.`);
    try {
      if (votes) {
        const changed = [...nudges, ...(same ? [] : [{ item: current, vote }])];
        const who = picked() ?? "board";
        const done = await votes.setVotes(changed.map((each) => ({ item: each.item.ref, vote: each.vote })), who);
        const at = now().toISOString();
        store.tx(() => {
          for (const each of changed) {
            const { vote: had, ...work } = store.get<WorkItem>(each.item.ref) ?? each.item;
            store.put({ ...work, ...(each.vote !== 0 ? { vote: each.vote } : {}) }, who, at);
            store.appendEvent({ kind: "item.voted", subject: refKey(work.ref), actor: who, data: { from: had ?? 0, to: each.vote } }, at);
          }
        });
        return sendJson(response, 200, { ref: refKey(current.ref), vote, shared: done.shared, ...said });
      }
      for (const each of nudges) await write!.editWork!(each.item.ref, { vote: each.vote });
      const done = same ? { work: current.ref, shared: undefined, conflict: undefined } : await write!.editWork!(current.ref, { vote });
      // Its own vote the same: the drop moved others around it, so the line says the place changed.
      const logged = write!.appendLog ? await write!.appendLog(done.work, { kind: "edited", by: by(), fields: { changed: [same ? "place" : "vote"] } }) : done;
      await options.syncNow?.();
      return sendJson(response, 200, { ref: refKey(logged.work), vote, shared: logged.shared, conflict: logged.conflict, ...said });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (votes) store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(current.ref), actor: picked() ?? "board", data: { reason: `Could not keep the vote on ${current.ref.id}: ${reason}` } }, now().toISOString());
      return sendError(response, 400, "WRITE_REFUSED", reason);
    }
  }

  /**
   * The band of the planned order (`orderBands`) an Item would be in after a move to To do and to Backlog (#372), as the move's steps
   * leave it (`DropPick`): its job (and an agent's claim with it) goes only when they drop its work under way; a person's hold, which
   * goes when they release it, is not a band. The board's drag picks the one its steps make and offers places only among the cards of that band.
   */
  const droppedBands = (snapshot: ReturnType<typeof loadSnapshot>, item: WorkItem | undefined): DropView["bands"] => {
    const none = { keep: {}, release: {}, drop: {}, both: {} };
    if (!item) return none;
    const plan = options.planning?.() ?? { bugLabels: ["bug"] };
    const key = refKey(item.ref);
    const all = loadJobs(store);
    const { [key]: _job, ...unjobbed } = all;
    const divided = options.configFile !== undefined && (plan.level ?? 0) >= 1;
    const after = (release: boolean, drop: boolean): { todo?: number; backlog?: number } => {
      const jobs = drop ? unjobbed : all;
      const { backlog: _backlog, holder, ...rest } = item;
      const keeps = holder !== undefined && (holder.actor.bot ? !drop : !release);
      const left: WorkItem = { ...rest, ...(keeps ? { holder } : {}), state: "todo" };
      const bandIn = (moved: WorkItem): number | undefined => orderBands(snapshot.works.map((work) => (refKey(work.ref) === key ? moved : work)), jobs, plan.bugLabels).get(key);
      const planned = bandIn(left);
      // Below To do's divider when the board draws one and it has no triage.
      const below = divided && withoutTriageKeys([left], jobs).has(key);
      return { todo: planned === undefined ? undefined : drawnBand("todo", planned, below), backlog: bandIn({ ...left, backlog: true }) };
    };
    return { keep: after(false, false), release: after(true, false), drop: after(false, true), both: after(true, true) };
  };

  /**
   * A drop on the board at a place in To do or Backlog (#222): `{ ref, before }` puts the Item right above the Item `before` (a ref
   * key), or last for null, by setting its vote (`voteToPlace`), computed from the order now. In To do the order is its numbered
   * cards. The answer is the new vote, and a `note` when the Item stays at the edge of its group instead.
   */
  async function place(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    if (typeof body.ref !== "string" || (body.before !== null && typeof body.before !== "string")) return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id", "before": "host:work:id" or null, "lane"?: "todo" or "backlog" }.');
    const snapshot = snapshotHere();
    const current = snapshot.works.find((work) => refKey(work.ref) === body.ref);
    if (!current || current.state === "done" || current.state === "abandoned") return sendError(response, 404, "ITEM_NOT_FOUND", `No open item ${body.ref}.`);
    const unordered = orderOff(current);
    if (unordered) return sendError(response, 409, "REFUSED", unordered);
    // The lane it is in; one just moved there may not show in it yet, so the drop names it too.
    const lanes = boardNow().lanes.filter((each) => each.lane === "todo" || each.lane === "backlog");
    const lane = lanes.find((each) => each.cards.some((card) => card.key === body.ref)) ?? lanes.find((each) => each.lane === body.lane);
    if (!lane) return sendError(response, 409, "NO_ORDER", `${current.ref.id} is not in To do or Backlog: only they have an order to place it in.`);
    // A vote moves an Item only within its band of the planned order (`orderBands`): it is placed among the cards of its band,
    // parents and held Items included; a `before` outside the band (the first card of the next one) means last in it. One just moved
    // in that the board does not show there yet: its move's steps are done, so its band as it is now.
    const band = lane.cards.find((card) => card.key === body.ref)?.band ?? droppedBands(snapshot, current).keep[lane.lane as "todo" | "backlog"];
    const byKey = new Map(snapshot.works.map((work) => [refKey(work.ref), work]));
    const cards = lane.cards.filter((card) => card.band === band || card.key === body.ref);
    const move = voteToPlace(cards.flatMap((card) => byKey.get(card.key) ?? []), current, body.before as string | null, { all: snapshot.works, jobs: loadJobs(store), bugLabels: (options.planning?.() ?? { bugLabels: ["bug"] }).bugLabels });
    if (!move.ok) return sendError(response, 409, "PLACE_OFF", move.reason);
    return saveVote(response, current, move.vote, move.note, (move.nudges ?? []).map((nudge) => ({ item: byKey.get(nudge.key)!, vote: nudge.vote })));
  }

  /** Where an item's decisions are accepted and overturned, if anywhere. */
  const assumptionHost = (subject: Ref): AssumptionHost | undefined => (options.assumptions ?? []).find((each) => each.host === subject.host);
  const host = options.host ?? "127.0.0.1";
  if (!isLoopback(host) && options.allowLan !== true) {
    throw new Error(`Refusing to listen on ${host}: the board has no login yet. Use 127.0.0.1, or set allowLan to accept that anyone on the network can use it.`);
  }
  const streams = createEventStreams(store, options.heartbeatMs ?? 15_000);
  const items = options.items;
  // Who is at the board, per request: the person the board's picker names. Set around each request in `handle`.
  const requestPerson = new AsyncLocalStorage<string | undefined>();
  const picked = (): string | undefined => requestPerson.getStore();
  /** The picked person as a log writer. Only called on paths that refuse a request without one (`NEEDS_PERSON`). */
  const by = (): { who: string; agent: false } => ({ who: picked() ?? "", agent: false });
  /** The machine and the picked person, for "Your turn" and whose holds are this board's. */
  const self = (): Self | undefined => {
    const person = picked();
    return options.machine || person ? { ...(options.machine ? { machine: options.machine } : {}), ...(person ? { person } : {}) } : undefined;
  };
  let server: Server | null = null;

  /** The switches (store/control.ts); `via` names the endpoint, so the old aliases show in the events. */
  const control = (action: ControlAction, via: string) => applyControl(store, action, now().toISOString(), via, picked() ?? "board");

  /**
   * A person answers on an item: `{ ref, answer, to?, question? }`. The answer is kept and given to every later
   * session on the item. If the orchestrator had put the item down with a question, it is picked up again. When it
   * parked on several questions (`ParkedAsk`), `question` is the index of the one answered, and the item is picked
   * up only with the answer to the last open one.
   */
  async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody<unknown>(request, response, async (from) => JSON.parse(await readBody(from, 64 * 1024)));
    if (body === undefined) return;
    const { ref, answer: text, to, question: given, parkedAt } = (body ?? {}) as { ref?: unknown; answer?: unknown; to?: unknown; question?: unknown; parkedAt?: unknown };
    if (typeof ref !== "string" || typeof text !== "string" || text.trim() === "") {
      return sendError(response, 400, "ANSWER_MISSING", 'Give { "ref": "host:work:id", "answer": "...", "to"?: "the question at", "question"?: 0, "parkedAt"?: "the parked state at" }.');
    }
    const entry = answerEntry({ answer: text, to, question: given });
    if (typeof entry === "string") return sendError(response, 400, "BAD_FIELD", entry);
    if (parkedAt !== undefined && (typeof parkedAt !== "string" || Number.isNaN(Date.parse(parkedAt)))) return sendError(response, 400, "BAD_FIELD", "parkedAt must be the `at` of the parked state the answer was given on.");
    if (given !== undefined && parkedAt === undefined) return sendError(response, 400, "PARKED_MISSING", 'An answer to one of several questions names the parked state it was read from: give "parkedAt".');
    return answerAll(response, ref, [entry], typeof parkedAt === "string" ? parkedAt : undefined);
  }

  /**
   * The answers to several of an item's open questions, sent together from the board: `{ ref, parkedAt?, answers:
   * [{ answer, to?, question? }] }`, each entry as one `POST /api/answer`. They are recorded together or not at all: one write on
   * the host (GitHub: one comment with `A1:` and `A2:` lines; the meta branch: one commit), and the item is picked up once, after
   * all of them, when no question it waits on is left open. Questions not in the list stay open.
   */
  async function answers(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref, parkedAt } = body;
    const given = Array.isArray(body.answers) ? (body.answers as unknown[]) : null;
    const usable = (each: unknown): each is Record<string, unknown> => typeof each === "object" && each !== null && typeof (each as { answer?: unknown }).answer === "string" && (each as { answer: string }).answer.trim() !== "";
    if (typeof ref !== "string" || given === null || given.length === 0 || !given.every(usable)) {
      return sendError(response, 400, "ANSWER_MISSING", 'Give { "ref": "host:work:id", "parkedAt"?: "the parked state at", "answers": [{ "answer": "...", "to"?: "the question at", "question"?: 0 }] }.');
    }
    const entries: AnswerEntry[] = [];
    for (const each of given as Record<string, unknown>[]) {
      const entry = answerEntry(each);
      if (typeof entry === "string") return sendError(response, 400, "BAD_FIELD", entry);
      entries.push(entry);
    }
    if (parkedAt !== undefined && (typeof parkedAt !== "string" || Number.isNaN(Date.parse(parkedAt)))) return sendError(response, 400, "BAD_FIELD", "parkedAt must be the `at` of the parked state the answer were given on.");
    if (entries.some((each) => each.index !== undefined) && parkedAt === undefined) return sendError(response, 400, "PARKED_MISSING", 'An answer to one of several questions names the parked state it was read from: give "parkedAt".');
    return answerAll(response, ref, entries, typeof parkedAt === "string" ? parkedAt : undefined);
  }

  /**
   * The answers, recorded together. Each names its question as `POST /api/answer` does: `index` into the questions the park numbers (its
   * several; on GitHub and Jira each is a question comment, a single one too; on a parked rewrite, the rewrite's in the order asked,
   * #459), `to` a question open in the item's log or on its host (its `at`, or the host's id), or neither: the question the parked state
   * waits on, else the newest open one. Two answers to one question are refused.
   *
   * One path on every host (#444): the answers are checked, then written (`answerSink`: the Item's log on the meta branch, answer
   * comments on GitHub or Jira, nothing where this store is their only record), then settled. The write comes first everywhere: an
   * answer the host does not take is not recorded, so a job is never released while its question stays open there (#230). What
   * this store would refuse is refused before the write; what the log took is recorded (#238).
   */
  async function answerAll(response: ServerResponse, ref: string, entries: AnswerEntry[], parkedAt: string | undefined): Promise<void> {
    const snapshot = snapshotHere();
    const item = snapshot.works.find((work) => refKey(work.ref) === ref);
    if (!item) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    const subject: Ref = item.ref;
    // A draft's one question, Approve or Deny (#339): the answer is the decision, nothing else is recorded.
    if (item.draft) return answerDraft(response, item, entries);
    const parked = (snapshot.parked ?? []).find((each) => refKey(each.subject) === ref);
    // Its Approve or Deny sent after the draft was decided elsewhere (a page read before), naming no question: not another Item's answer.
    // A person's review of its change asks Approve too, and takes it (#462).
    if (item.proposedBy && parked?.as !== "needs-review" && entries.some((each) => each.to === undefined && each.index === undefined && draftAction(each.text) !== undefined)) return sendError(response, 409, "NOT_A_DRAFT", `${item.ref.id} is not a draft any more: reload it.`);
    const job = loadJobs(store)[ref];
    const sink = answerSink(item, parked, job);
    // Where the host keeps the answers (GitHub, Jira), they are read back from it; elsewhere this store records them.
    const onHost = sink?.on === "host";

    // 1. Check: which question each answer names, and what refuses it, before anything is written.
    // Naming a question (`to`) answers that one, whoever asked it; one that is not open is refused below.
    if (parked?.ask?.is === "answered-elsewhere" && entries.some((each) => each.to === undefined)) return sendError(response, 409, "ALREADY_ANSWERED", parked.reason);
    const open = item.openQuestions ?? [];
    // The park's own questions, numbered: on GitHub and Jira its question comments; on the meta branch its several (one question is not numbered).
    const ofPark: AnswerSlot[] = onHost ? (parkedOf(job)?.questions ?? []).map((id) => ({ id })) : parked?.ask?.is === "questions" ? parked.ask.list.map((decision) => ({ decision })) : [];
    // On a parked rewrite, its questions: they are answered with the rewrite, or one by one by their index (#459).
    const ofRewrite: AnswerSlot[] = onHost ? (rewritePosted(job)?.questions ?? []).map((id) => ({ id, ofRewrite: true as const })) : (parkedRewrite(job)?.questions ?? []).map((decision) => ({ decision, ofRewrite: true as const }));
    const numbered = ofPark.length > 0 ? ofPark : ofRewrite;
    const decision = parked?.ask?.is === "question" ? parked.ask.decision : undefined;
    // The newest open question, unless it is an earlier park's while this park's question is not read back yet (a lost read-back after an
    // answer, #268): then the answer names this park's set instead.
    const newestOpen = open[open.length - 1];
    const newest = newestOpen && !(parkedOf(job) && earlierPark(newestOpen, job!.parks)) ? newestOpen : undefined;
    const resolved: ResolvedAnswer[] = [];
    for (const { text, to, index: given } of entries) {
      let index = -1;
      let asked: OpenQuestion | undefined;
      if (given !== undefined) {
        // A stale page, a re-triage, or a park that numbers no questions (any more).
        if (given >= numbered.length) return sendError(response, 409, "NO_OPEN_QUESTIONS", `${ref} does not wait on question ${given + 1} (any more): reload the item.`);
        index = given;
      } else if (to !== undefined) {
        // The question in the item's log or on its host: by the host's id, or by its `at`.
        asked = open.find((question) => question.id === to) ?? open.find((question) => !Number.isNaN(Date.parse(to)) && Date.parse(question.at) === Date.parse(to));
        if (!asked) return sendError(response, 404, "QUESTION_NOT_FOUND", `No open question ${to} on ${ref}.`);
        // Naming one of the park's questions answers that one; any other question is answered only where it was asked.
        const named = asked;
        index = ofPark.findIndex((slot) => (slot.id !== undefined ? slot.id === named.id : !named.proposal && slot.decision!.question === named.question));
      } else if (ofPark.length > (onHost ? 1 : 0)) {
        return sendError(response, 400, "QUESTION_MISSING", `${ref} waits for answers to ${ofPark.length} questions: give "question", the index of the one answered.`);
      } else if (ofPark.length === 1) index = 0;
      else asked = newest;
      const slot = index >= 0 ? numbered[index] : undefined;
      const target = slot?.decision;
      // The question it answers where it was asked: the host's comment, or, for one of the park's several, the log's line written for it,
      // so the answer closes it there too. A rewrite's questions have no line of their own: its one line waits for the rewrite's decision.
      asked ??= slot?.id !== undefined ? open.find((question) => question.id === slot.id) : target && !slot!.ofRewrite ? open.find((question) => !question.proposal && question.question === target.question) : undefined;
      const onComment = slot?.id ?? asked?.id;
      if (onComment !== undefined && (item.answers ?? []).some((answer) => answer.to === onComment)) return sendError(response, 409, "ALREADY_ANSWERED", `That question on ${ref} has an answer already.`);
      const question = target?.question ?? asked?.question ?? decision?.question;
      resolved.push({ text, index, ...(slot?.ofRewrite ? { ofRewrite: true as const } : {}), ...(target ? { target } : {}), ...(asked ? { asked } : {}), ...(onComment !== undefined ? { to: onComment } : {}), ...(question ? { question } : {}) });
    }
    const keys = resolved.map((each) => each.to ?? (each.index >= 0 ? `#${each.index}` : each.asked ? each.asked.at : "parked"));
    if (new Set(keys).size !== keys.length) return sendError(response, 400, "DUPLICATE_ANSWER", "Give one answer to each question.");
    const set = parkedOf(job) ? parkSet(job!) : undefined;
    const at = now().toISOString();
    /** What the answer rests on, in the store and in the log alike, so every machine can reuse it (`reusableAnswer`). */
    const basis = (each: ResolvedAnswer): Pick<RecordedAnswer, "textHash" | "options"> => {
      const asking = each.target?.options ?? each.asked?.options ?? decision?.options;
      return { textHash: itemTextHash(item), ...(asking && asking.length > 0 ? { options: optionTexts(asking) } : {}) };
    };
    const addOne = (each: ResolvedAnswer): void => {
      addAnswer(store, { subject, answer: each.text, by: by().who, at, ...basis(each), ...(set !== undefined ? { set } : {}), ...(each.question ? { question: each.question } : {}) });
    };
    // Each answer is in the store already: sent again after it was recorded (the first reply was lost), it is not refused (#238).
    const already = (): boolean => {
      const known = loadAnswers(store).filter((answer) => refKey(answer.subject) === ref);
      return !onHost && resolved.every((each) => known.some((answer) => answer.answer === each.text && (answer.question ?? "") === (each.question ?? "")));
    };
    const refuse = (refused: AnswerRefusal, index: number): void => {
      if (already()) {
        options.onRefresh?.();
        return sendJson(response, 200, { recorded: true, released: false, already: true });
      }
      const refusals: Record<AnswerRefusal, [string, string]> = {
        "no-questions": ["NO_OPEN_QUESTIONS", `${ref} does not wait on that question (any more): reload the item.`],
        "parked-changed": ["PARKED_CHANGED", `${ref} parked on other questions now: reload the item.`],
        answered: ["ALREADY_ANSWERED", `Question ${index + 1} on ${ref} has an answer already.`],
      };
      const [code, message] = refusals[refused];
      sendError(response, 409, code, message);
    };
    // The same answers given again to the park they answered already (its questions not read back yet, so the job still waits): they
    // are recorded once. The log's fold would drop a second line identical to the first, and every machine must read the same answers.
    // A rewrite's question answered by index may be in the log only (a lost store, or a crash before the settle).
    const given = onHost ? [] : givenToRewrite(job, item);
    const sameGiven = (each: ResolvedAnswer): boolean => !!each.ofRewrite && given[each.index] !== undefined && sameAnswerTo(each.target!, given[each.index]!, each.text);
    if (!onHost && set !== undefined && resolved.every((each) => sameGiven(each) || loadAnswers(store).some((answer) => refKey(answer.subject) === ref && answer.set === set && answer.answer === each.text && (answer.question ?? "") === (each.question ?? "")))) {
      options.onRefresh?.();
      return sendJson(response, 200, { recorded: true, released: false, already: true });
    }
    // The parked state the page read; one of the park's several is checked with its answer.
    const ofSeveral = resolved.some((each) => each.target && !each.ofRewrite);
    if (!ofSeveral && parkedAt !== undefined && !sameParked(job, parkedAt)) return refuse("parked-changed", -1);
    for (const each of resolved) {
      // Answered in the job, or on another machine's board, which the job does not have before the tick.
      const refused = !each.target ? undefined : each.ofRewrite ? rewriteQuestionRefusal(job, each.index, parkedAt, given) : answerRefusal(job, each.index, parkedAt) ?? (each.target.answer !== undefined ? "answered" : undefined);
      if (refused) return refuse(refused, each.index);
    }

    // 2. Write, where the host keeps the answers: all of them or the first ones it took; none taken is a refusal, and nothing is recorded.
    let taken: readonly ResolvedAnswer[] = resolved;
    let written: AnswersWritten | undefined;
    if (sink) {
      const wrote = await sink.write(resolved, basis);
      if ("refused" in wrote) return sendError(response, wrote.refused.status, wrote.refused.code, wrote.refused.message);
      written = wrote;
      taken = resolved.slice(0, wrote.taken);
    }

    // 3. Settle.
    if (onHost) return settleFromHost(response, item, job, taken);
    type Outcome = { released: boolean; open?: number } | { refused: AnswerRefusal; index: number };
    let outcome: Outcome;
    try {
      outcome = store.tx((): Outcome => {
        const fresh = loadJobs(store)[ref];
        if (!ofSeveral && parkedAt !== undefined && !sameParked(fresh, parkedAt)) return { refused: "parked-changed", index: -1 };
        let released = false;
        let left: number | undefined;
        for (const each of taken) {
          // Checked again here, so two answers cannot race.
          const late = each.ofRewrite ? rewriteQuestionRefusal(fresh, each.index, parkedAt, given) : null;
          if (late) throw new AnswerRefused(late, each.index);
          addOne(each);
          // A rewrite's question answered alone leaves the rewrite waiting for its decision.
          if (each.ofRewrite) continue;
          if (ofPark.length > 0) {
            if (!each.target) {
              left ??= ofPark.filter((one) => one.decision!.answer === undefined).length;
              continue;
            }
            // Kept in the job, and released with the last open answer.
            const done = answerQuestion(store, subject, each.index, each.text, by().who, at, parkedAt);
            // Thrown, so the answers recorded before it in this transaction are rolled back too.
            if ("refused" in done) throw new AnswerRefused(done.refused, each.index);
            released ||= done.released;
            left = done.open;
            continue;
          }
          // An answer to another park's question (another machine's, read by a sync) is that park's: the job here waits on its own (#299).
          const ownPark = !each.asked?.set || (!!fresh && parkedOf(fresh) !== undefined && each.asked.set === parkSet(fresh));
          const picksUp = !released && !!parked && !!fresh && ownPark && parkedForAnswer(phaseOf(fresh));
          if (picksUp) released = releaseJob(store, subject, by().who, at, `${by().who} answered: ${each.text}`, "go-on", each.text);
        }
        return { released, ...(left !== undefined ? { open: left } : {}) };
      });
    } catch (error) {
      if (!(error instanceof AnswerRefused)) throw error;
      outcome = { refused: error.refused, index: error.index };
    }
    const problem = written?.problem !== undefined ? { problem: written.problem } : {};
    if ("refused" in outcome) {
      if (!written) return refuse(outcome.refused, outcome.index);
      // The log has them already (the Item changed while they were written): they are recorded as answers, and the job is left as it is.
      store.tx(() => taken.forEach(addOne));
      await options.syncNow?.();
      return sendJson(response, 200, { recorded: true, released: false, logged: true, stale: outcome.refused, ...problem });
    }
    const released = outcome.released;
    const left = outcome.open !== undefined ? { open: outcome.open } : {};
    if (written) {
      await options.syncNow?.();
      return sendJson(response, 200, { recorded: true, released, ...left, logged: true, shared: written.shared, ...problem });
    }
    options.onRefresh?.();
    return sendJson(response, 200, { recorded: true, released, ...left });
  }

  /**
   * Why an answer to question `index` of the rewrite parked on `job` is refused: the rewrite is not parked (any more) or has no such
   * question, the page read another parked state, or it has an answer already (`given`, `givenToRewrite`). Null when it may.
   */
  function rewriteQuestionRefusal(job: Job | undefined, index: number, parkedAt: string | undefined, given: readonly (string | undefined)[]): AnswerRefusal | null {
    const rewrite = parkedRewrite(job);
    if (!job || !rewrite || index >= rewrite.questions.length) return "no-questions";
    if (parkedAt !== undefined && !sameParked(job, parkedAt)) return "parked-changed";
    const question = rewrite.questions[index]!.question;
    const set = parkSet(job);
    return given[index] !== undefined || loadAnswers(store).some((answer) => refKey(answer.subject) === refKey(job.item) && answer.set === set && answer.question === question) ? "answered" : null;
  }

  /**
   * The answers a person gave by index to the questions of the rewrite parked on `job` (meta branch, #444), in order: in this store, else
   * in the item's log (`rewriteGiven`), which has them also when this store lost them.
   */
  function givenToRewrite(job: Job | undefined, item: WorkItem): (string | undefined)[] {
    const rewrite = parkedRewrite(job);
    if (!job || !rewrite) return [];
    const set = parkSet(job);
    const kept = loadAnswers(store).filter((answer) => refKey(answer.subject) === refKey(item.ref) && answer.set === set);
    const logged = rewriteGiven(job, item);
    return rewrite.questions.map((question, index) => kept.find((answer) => answer.question === question.question)?.answer ?? logged[index]);
  }

  /**
   * Where an Item's answers are written before they are settled (#444): answer comments where its host keeps questions as comments
   * (GitHub, Jira with writes on), else its log (meta branch); none where this store is their only record.
   */
  function answerSink(item: WorkItem, parked: Parked | undefined, job: Job | undefined): AnswerSink | undefined {
    if (options.questions && item.ref.host === options.questions.host) return hostAnswers(item, parked);
    const write = metaOf(item.ref)?.write;
    return write?.appendLog ? logAnswers(item.ref, write, job) : undefined;
  }

  /**
   * The answers as lines in the Item's log, one write for all of them where the log takes several, naming their questions so the answers
   * outlive the local store. The log may take the first ones only: those are recorded, and the reply says the rest are not.
   */
  function logAnswers(subject: Ref, write: WritePort, job: Job | undefined): AnswerSink {
    return {
      on: "log",
      async write(answers, basis) {
        // A question the store has not read back is named by the park that asked it (`toSet`) and its text.
        const set = job && parkedOf(job) ? parkSet(job) : undefined;
        // The question as the store records it, when the line does not name it otherwise, so every machine reads the same answer back.
        const lines = answers.map((each) => {
          const named = each.asked?.question ?? (set ? each.target?.question : undefined);
          return { kind: "answer", by: by(), fields: { answer: each.text, ...basis(each), ...(each.asked ? naming(each.asked) : set ? { toSet: set, ...(each.target ? { toQuestion: each.target.question } : {}) } : {}), ...(each.question && each.question !== named ? { question: each.question } : {}) } };
        });
        let logged: WriteOutcome | undefined;
        let written = 0;
        try {
          if (lines.length > 1 && write.appendLogs) {
            logged = await write.appendLogs(subject, lines);
            written = lines.length;
          } else {
            for (const line of lines) {
              logged = await write.appendLog!(subject, line);
              written++;
            }
          }
        } catch (error) {
          const said = error instanceof Error ? error.message : String(error);
          if (written === 0) {
            options.onRefresh?.();
            return { refused: { status: 502, code: "WRITE_REFUSED", message: `The answer is not recorded: it could not be written to ${subject.id}'s log (${said}). Try again.` } };
          }
          return { taken: written, ...(logged?.shared ? { shared: logged.shared } : {}), problem: `Only ${written} of ${lines.length} answers could be written to the log (${said}); the others are not recorded. Send them again.` };
        }
        return { taken: written, ...(logged?.shared ? { shared: logged.shared } : {}) };
      },
    };
  }

  /**
   * The answers as answer comments on the Item's host (GitHub, Jira): to the question comment each names, or, with none (an escalation),
   * naming no question. Several go in one comment. A failed write leaves the store as it was.
   */
  function hostAnswers(item: WorkItem, parked: Parked | undefined): AnswerSink {
    const host = options.questions!;
    const open = item.openQuestions ?? [];
    // Several questions that are no comments there (yet) are answered as their first.
    const decision = parked?.ask?.is === "question" ? parked.ask.decision : parked?.ask?.is === "questions" ? parked.ask.list[0] : undefined;
    return {
      on: "host",
      async write(answers) {
        const posts = answers.map((each) => {
          const question = each.to !== undefined ? open.find((one) => one.id === each.to) : undefined;
          const asked = question ?? (each.to === undefined ? decision : undefined);
          const answer: AnswerWrite = {
            answer: each.text, textHash: itemTextHash(item),
            ...(each.to === undefined && (asked?.question ?? parked?.reason) ? { question: asked?.question ?? parked!.reason } : {}),
            ...(asked && asked.options.length > 0 ? { options: optionTexts(asked.options) } : {}),
            by: by().who,
          };
          return { to: each.to ?? null, answer };
        });
        try {
          if (posts.length > 1 && host.answerMany) await host.answerMany(item.ref, posts);
          else for (const post of posts) await host.answer(item.ref, post.to, post.answer);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (error instanceof AlreadyAnswered) return { refused: { status: 409, code: "ALREADY_ANSWERED", message: reason } };
          store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(item.ref), actor: by().who, data: { reason: `Could not post the answer${posts.length > 1 ? "s" : ""} on ${item.ref.id} on ${item.ref.host}: ${reason}` } }, now().toISOString());
          return { refused: { status: 400, code: "WRITE_REFUSED", message: reason } };
        }
        return { taken: posts.length };
      },
    };
  }

  /**
   * The settle where the answers are the host's (GitHub, Jira): they were read back into the store with the write, so the job goes on once
   * every question comment it waits on has its answer there (`questionsSettled`), and the record keeps them (#472). This store records
   * none of them (`person.answered` events only). A rewrite's questions are followed by the tick (`followRewrite`), as replies on the host are.
   */
  async function settleFromHost(response: ServerResponse, item: WorkItem, job: Job | undefined, answers: readonly ResolvedAnswer[]): Promise<void> {
    const ref = refKey(item.ref);
    const at = now().toISOString();
    const waits = parkedOf(job)?.questions ?? [];
    const after = store.get<WorkItem>(item.ref) ?? item;
    store.tx(() => {
      for (const each of answers) store.appendEvent({ kind: "person.answered", subject: ref, actor: by().who, data: { reason: `${by().who} answered on ${item.ref.host}: ${each.text}`, answer: each.text, ...(each.to !== undefined ? { to: each.to } : {}) } }, at);
    });
    let released = false;
    const left = waits.filter((id) => (after.openQuestions ?? []).some((each) => each.id === id)).length;
    // Posts that failed may have reached the host all the same: what they asked is moot once the person's answer starts the Item again.
    const posting = parkedOf(job)?.retry === "post";
    const said = answers.map((each) => each.text);
    if (job && parkedOf(job)) {
      const settled = questionsSettled(job, after);
      if (settled && !settled.withdrawn) {
        released = releaseJob(store, item.ref, by().who, at, settled.reason, "go-on", said.join("\n"));
        if (released) await keepAnswers(item.ref);
      }
      // All the recommendations of a rewrite's questions leave the rewrite for Accept.
      else if (waits.length === 0 && !rewritePosted(job) && parkedForAnswer(phaseOf(job))) {
        released = releaseJob(store, item.ref, by().who, at, `${by().who} answered: ${said.join(" | ")}`, "go-on", said.join("\n"));
      }
    }
    if (released && posting) {
      const problem = await answerByMove(store.get<WorkItem>(item.ref) ?? after, `${by().who} started the Item again: what could not be posted is asked anew if it still applies.`);
      if (problem) store.appendEvent({ kind: "orchestrator.host_write_failed", subject: ref, actor: by().who, data: { reason: `Could not answer what the failed post left on ${item.ref.host}: ${problem}` } }, at);
    }
    options.onRefresh?.();
    return sendJson(response, 200, { recorded: true, released, ...(waits.length > 1 ? { open: left } : {}) });
  }

  /** One message of a person to a session of the Item; 202 once the turn is started, the reply follows on `GET /api/chat`. */
  async function chatSend(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref, session, message } = body;
    if (typeof ref !== "string" || typeof session !== "string" || typeof message !== "string") {
      return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id", "session": "the agent session id", "message": "text" }.');
    }
    if (!options.chat) return sendError(response, 409, "CHAT_REFUSED", "This server has no project configuration, so it runs no sessions.");
    if (!workByKey(ref)) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    const sent = await options.chat.send(ref, session, message, by().who);
    if (!sent.ok) return sendError(response, sent.status, sent.code, sent.message);
    return sendJson(response, 202, { turn: sent.turn.id });
  }

  /** When this process first read each pick request: a request lapses from then, whatever the clock of the machine that wrote it. */
  const firstSeen = new Map<string, number>();

  /** What a move is decided from, for an Item as the store has it now. */
  function moveInput(work: WorkItem, lane: ItemPage["lane"]): MoveInput {
    const key = refKey(work.ref);
    const live = store.list<Session>("session").find((session) => refKey(session.subject) === key && !session.chat && isLive(session));
    const plan = options.planning?.();
    const level = plan?.level ?? 0;
    const job = loadJobs(store)[key];
    const elsewhere = workElsewhere(work);
    return {
      item: work, job, lane, level, mergeQueueOn: mergeQueueOn(store), at: now().getTime(),
      ...(live ? { liveRole: live.role } : {}), ...(plan?.pickNeeds ? { needs: plan.pickNeeds() } : {}), ...(elsewhere ? { elsewhere } : {}),
      ...(ownClaimant ? { claimant: ownClaimant } : {}), ...(job && allAnswered(job, work, ownClaimant) ? { answered: true as const } : {}),
      ...(!job && readOwedPushes(store).some((each) => each.item === key && !each.letGo) ? { owesPush: true as const } : {}),
    };
  }

  /**
   * The machine whose agent holds the Item's work, when it is not this one and a request can reach it (#156). Agents'
   * claims name `scopesoup@<machine>` on every host.
   */
  function workElsewhere(work: WorkItem): string | undefined {
    const holder = work.holder;
    if (!options.requests || !holder?.actor.bot || !holdStands(holder, now().getTime())) return undefined;
    const machine = /^scopesoup@(.+)$/.exec(holder.actor.id)?.[1];
    return machine && machine !== options.requests.machine ? machine : undefined;
  }

  /** The newest pick requested for an Item from any board, with where it stands (`requestState`). */
  function lastRequest(key: string): (PickRequest & { state: ReturnType<typeof requestState> }) | undefined {
    const found = options.requests?.list().filter((request) => request.item === key).at(-1);
    return found ? { ...found, state: stateOf(found) } : undefined;
  }

  /** Marks the job of an Item a person made abandoned whose session runs here: the tick ends that session at once (#156). */
  function interruptForAbandon(ref: string, who: string): void {
    store.tx(() => {
      const jobs = loadJobs(store);
      const job = jobs[ref];
      if (!job) return;
      const live = store.list<Session>("session").find((session) => refKey(session.subject) === ref && !session.chat && isLive(session));
      const role = runningRole({ job, ...(live ? { liveRole: live.role } : {}) });
      if (!role) return;
      const at = now().toISOString();
      pick(job, who, "abandoned", at);
      saveJobs(store, jobs);
      store.appendEvent({ kind: "person.moved", subject: ref, actor: who, data: { to: "abandoned", reason: `${who} abandoned ${job.item.id}: ${ROLE_WORDS[role] ?? "the agent"}'s session is ended now; its result is not taken.`, via: "board" } }, at);
    });
  }

  /**
   * Why a change a person picked is refused because the Item changed since their page read it: `seen` is the stamp the page showed
   * (`itemStamp`: on the meta branch the count of the Item's log lines, #291; the State menu sends it after its Undo wait). Absent
   * `seen` checks nothing (the item commands, the Edit form).
   */
  function changedSince(work: WorkItem, seen: unknown): string | undefined {
    if (seen === undefined) return undefined;
    return seen === itemStamp(work) ? undefined : `${work.ref.id} changed meanwhile: look again and pick again.`;
  }

  /**
   * A person sets an Item's state from its page (#154): `{ ref, to, seen? }` with `to` one of `MOVES` (`src/server/moves.ts`):
   * triage again, back to To do, the review step now, the merge queue now. Acts on this machine's job, never on a running session.
   */
  async function moveItem(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref, to, seen } = body;
    if (typeof ref !== "string" || !isMove(to)) return sendError(response, 400, "BAD_FIELD", `Give { "ref": "host:work:id", "to": ${MOVES.map((each) => `"${each}"`).join(" | ")}, "seen"? }.`);
    if (options.configFile === undefined) return sendError(response, 409, "NO_PROJECT", "This server has no project configuration, so it runs no agents.");
    const snapshot = snapshotHere();
    const work = snapshot.works.find((each) => refKey(each.ref) === ref);
    if (!work) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    const changed = changedSince(work, seen);
    if (changed) return sendError(response, 409, "CHANGED", changed);
    const lane = buildItemPage(snapshot, ref, now())?.lane ?? null;
    const at = now().toISOString();
    const who = by().who;
    // The questions the move answers are written first: a move the log does not take is not made, so no question stays open there for a
    // job that is gone (#230). What the move would refuse is refused before.
    const offered = moveWhys({ ...moveInput(work, lane), job: loadJobs(store)[ref] })[to];
    // The move tried on a copy of the jobs first: one it refuses (its work runs on another machine, say) writes nothing to the log.
    const trial = structuredClone(loadJobs(store));
    const tried = applyMove(trial, ref, to, { ...moveInput(work, lane), job: trial[ref] }, who, at);
    if (!tried.ok) return sendError(response, 409, "REFUSED", `${work.ref.id}: ${tried.why}.`);
    if (offered && !offered.why) {
      const problem = await answerByMove(work, MOVE_ANSWERS[to]);
      if (problem) return sendError(response, 502, "WRITE_REFUSED", `${work.ref.id} is not moved: its open question could not be answered in its log (${problem}). Try again.`);
    }
    // To do and Triage start the Item again: the log says so, so a machine that rebuilds the job from it starts there too (#271, #277).
    if (to === "todo" || to === "triage") {
      const problem = await logRestart(work, to, MOVE_ANSWERS[to]);
      if (problem) return sendError(response, 502, "WRITE_REFUSED", `${work.ref.id} is not moved: the restart could not be written to its log (${problem}). Try again.`);
    }
    // Activity says "again" only for an Item that was triaged before, and that one asked in Backlog stays there.
    const triagedBefore = to === "triage" && (!!(loadJobs(store)[ref]?.triage ?? loadJobs(store)[ref]?.triaged) || (work.log ?? []).some((line) => line.kind === "session" && line.fields.role === "triage"));
    const triageWords = to === "triage" ? { ...(triagedBefore ? {} : { first: true }), ...(work.backlog ? { backlog: true } : {}) } : {};
    const done = store.tx(() => {
      const jobs = loadJobs(store);
      const result = applyMove(jobs, ref, to, { ...moveInput(work, lane), job: jobs[ref] }, who, at);
      if (!result.ok) return result;
      saveJobs(store, jobs);
      store.appendEvent({ kind: "person.moved", subject: ref, actor: who, data: { to, reason: result.reason, via: "board", ...triageWords } }, at);
      return result;
    });
    if (!done.ok) return sendError(response, 409, "REFUSED", `${work.ref.id}: ${done.why}.`);
    // A push this machine owes kept its claim on the Item: a start over lets it go, and the push stays owed (#344).
    if (to === "todo" || to === "triage") letGoOwedClaim(store, ref, who, at);
    // Implement anyway is work under way, which is never in Backlog (#221): the Item moves to To do.
    if (to === "implement" && work.backlog) {
      const moved = await inProcess(editItem, { ref, lane: "todo" });
      store.appendEvent({ kind: "person.moved", subject: ref, actor: who, data: { to: "todo", reason: moved.status < 400 ? `${work.ref.id} moved from Backlog to To do: ${who}'s Implement anyway puts work under way.` : `${work.ref.id} could not be moved from Backlog to To do for ${who}'s Implement anyway: ${moved.message ?? `the server answered ${moved.status}`}`, via: "board" } }, now().toISOString());
    }
    options.onRefresh?.();
    return sendJson(response, 200, { ref, message: done.reason });
  }

  /**
   * A person takes back their Triage ask before it runs (`{ ref }`; the card's "Triage asked" pressed again, `takeBackTriage`): the tick
   * drops the job before it starts anything, and the Item stays in its lane.
   */
  async function untriage(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref } = body;
    if (typeof ref !== "string") return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id" }.');
    const snapshot = snapshotHere();
    const work = snapshot.works.find((each) => refKey(each.ref) === ref);
    if (!work) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    const lane = buildItemPage(snapshot, ref, now())?.lane ?? null;
    const at = now().toISOString();
    const who = by().who;
    // The open children the same press sent to triage (#362) are taken back with it, where theirs has not started either.
    const came = new Set(childrenAsked(ref));
    const kids = came.size === 0 ? [] : openDescendants(snapshot.works, work.ref).filter((child) => came.has(child.ref.id));
    const done = store.tx(() => {
      const jobs = loadJobs(store);
      const result = takeBackTriage(jobs, ref, { ...moveInput(work, lane), job: jobs[ref] }, who);
      if (!result.ok) return result;
      const taken: string[] = [];
      const stayed: { item: string; why: string }[] = [];
      for (const child of kids) {
        const key = refKey(child.ref);
        const childLane = buildItemPage(snapshot, key, now())?.lane ?? null;
        const back = takeBackTriage(jobs, key, { ...moveInput(child, childLane), job: jobs[key] }, who);
        if (back.ok) {
          taken.push(child.ref.id);
          store.appendEvent({ kind: "person.moved", subject: key, actor: who, data: { to: "untriage", reason: back.reason, via: "board" } }, at);
        } else stayed.push({ item: child.ref.id, why: back.why });
      }
      saveJobs(store, jobs);
      const also = [taken.length > 0 ? `taken back for ${taken.join(", ")} too` : "", ...stayed.map((each) => `${each.item} not (${each.why})`)].filter((each) => each !== "").join("; ");
      const reason = also ? `${result.reason} Its open children's asks from the same press: ${also}.` : result.reason;
      store.appendEvent({ kind: "person.moved", subject: ref, actor: who, data: { to: "untriage", reason, via: "board", ...(kids.length > 0 ? { children: { taken, stayed } } : {}) } }, at);
      return { ok: true as const, reason, ...(kids.length > 0 ? { children: { taken, stayed } } : {}) };
    });
    if (!done.ok) return sendError(response, 409, "REFUSED", `${work.ref.id}: ${done.why}.`);
    options.onRefresh?.();
    return sendJson(response, 200, { ref, message: done.reason, ...(done.children ? { children: done.children } : {}) });
  }

  /**
   * The ids of the open children a parent's newest Triage press took along (`moveChildren`'s event), if that press is the parent's newest
   * triage ask: its children's event is written after the parent's own move, and a taken-back ask ends the search.
   */
  function childrenAsked(ref: string): string[] {
    for (const event of store.eventsOfKinds(["person.moved"], MAX_SCANNED_MOVES)) {
      if (event.subject !== ref) continue;
      const data = event.data as { to?: unknown; children?: { moved?: unknown } };
      if (data.to !== "triage" && data.to !== "untriage") continue;
      const moved = data.to === "triage" ? data.children?.moved : undefined;
      return Array.isArray(moved) ? moved.filter((each): each is string => typeof each === "string") : [];
    }
    return [];
  }

  /**
   * A person's To do or Triage move, or Start over, in the Item's log (meta branch): the work so far is dropped and the Item starts
   * again as new (`todo`) or at triage, so a machine that reads the log again (a lost store, or another machine went on with the Item,
   * #271) starts it there, not at the step its last session named (#277). It carries how many work lines the log has (`workLines`),
   * counted in the host's write, so a work line written after it ends it. Only on an Item Scope Soup has worked on. Returns why the write
   * failed, if it did.
   */
  async function logRestart(work: WorkItem, restart: "todo" | "triage", via: string): Promise<string | undefined> {
    const write = metaOf(work.ref)?.write;
    if (!write?.appendLog || (options.questions && work.ref.host === options.questions.host) || !(work.log ?? []).some((line) => line.by.agent)) return undefined;
    try {
      // Counted inside the host's write, after any line this machine wrote before it (its tick's session line too).
      await write.appendLog(work.ref, { kind: "edited", by: by(), fields: { changed: ["work"], restart, via }, fieldsFrom: (log) => ({ after: workLines(log) }) });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    await options.syncNow?.();
    return undefined;
  }

  /**
   * A person's move replaces what the Item waited for (Implement anyway overrules the not-ready question; the others drop or replace the
   * step): the questions the log still holds open are answered there with the move's words, so none is left open (#230). With
   * `which` "split" (a size that is not large) only the one about the split is. Returns why the write failed, if it did.
   */
  async function answerByMove(work: WorkItem, said: string, which: "all" | "split" = "all"): Promise<string | undefined> {
    if (options.questions && work.ref.host === options.questions.host) return answerByMoveOnHost(work, said, which);
    const write = metaOf(work.ref)?.write;
    const onLog = !!write?.appendLog && !(options.questions && work.ref.host === options.questions.host);
    const open = onLog ? (work.openQuestions ?? []).filter((each) => which === "all" || (each.by.agent && asksForSplit(each.question))) : [];
    // A question the job parked on and the store has not read back yet: an answer without `to` takes the newest open one. So too when
    // the store still reads only questions of earlier parks (a read-back after an answer was lost, #268).
    const parkedJob = loadJobs(store)[refKey(work.ref)];
    const parked = parkedOf(parkedJob);
    const set = parked ? parkSet(parkedJob!) : "";
    const unread = onLog && !!parkedJob && (which === "all" || heldForSplit(parkedJob)) && parkedForAnswer(phaseOf(parkedJob)) && open.every((question) => earlierPark(question, parkedJob.parks));
    const asked: (Pick<OpenQuestion, "at" | "by" | "question" | "set"> | null)[] = unread ? [...open, null] : open;
    for (const question of asked) {
      try {
        await write!.appendLog!(work.ref, { kind: "answer", by: by(), fields: { answer: said, ...(question ? naming(question) : { toSet: set }) } });
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    if (asked.length > 0) await options.syncNow?.();
    return undefined;
  }

  /**
   * The same where questions are comments on the issue: each open one gets the move's words as its answer, in one comment, and a triage
   * rewrite that waits is rejected with them. Else the issue would ask on for work that is dropped, and the agents would wait for it.
   */
  async function answerByMoveOnHost(work: WorkItem, said: string, which: "all" | "split"): Promise<string | undefined> {
    const host = options.questions!;
    const open = (work.openQuestions ?? []).filter((each) => each.id !== undefined && each.by.agent && (which === "all" || asksForSplit(each.question)));
    const posts = open.map((each) => ({ to: each.id!, answer: { answer: said, by: by().who, ...(each.proposal ? { proposal: "rejected" as const } : {}) } }));
    const rewrite = which === "all" ? work.hostRecord?.rewrite?.id : undefined;
    if (rewrite !== undefined) posts.push({ to: rewrite, answer: { answer: said, by: by().who, proposal: "rejected" as const } });
    if (posts.length === 0) return undefined;
    try {
      if (posts.length > 1 && host.answerMany) await host.answerMany(work.ref, posts);
      else for (const post of posts) await host.answer(work.ref, post.to, post.answer);
    } catch (error) {
      // Answered there meanwhile, or the comment went: the board shows it after the read, and a second try finds it so.
      await options.syncNow?.();
      return error instanceof Error ? error.message : String(error);
    }
    return undefined;
  }

  /**
   * Runs one of this server's POST handlers in this process with `body`, as the same person, and returns what it answered: the
   * steps of a State menu pick go through exactly the code their own endpoints run.
   */
  async function inProcess(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>, body: Record<string, unknown>): Promise<{ status: number; message?: string; text: string }> {
    const request = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
    let status = 500;
    let text = "";
    const response = {
      writeHead(code: number) {
        status = code;
        return response;
      },
      setHeader() {
        return response;
      },
      end(chunk?: unknown) {
        text = chunk === undefined ? "" : String(chunk);
        return response;
      },
    } as unknown as ServerResponse;
    await handler(request, response);
    type Answer = { message?: string; error?: { message?: string } };
    const read = (): Answer => {
      try {
        return text ? (JSON.parse(text) as Answer) : {};
      } catch {
        return {};
      }
    };
    const answer = read();
    const message = answer.error?.message ?? answer.message;
    return { status, text, ...(message ? { message } : {}) };
  }

  /**
   * A pick on the Item page's State menu (#154), after its Undo wait: `{ ref, seen, steps, blockedBy? }`. The steps (release, claim,
   * the state edit, Blocked by, a move) run here in order, each through its own endpoint's code; `seen`, the stamp the page
   * showed (`itemStamp`), is checked once before the first. One that is refused stops the rest, and the answer says which went through.
   */
  async function pickState(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref, seen, steps } = body;
    const blockedBy = body.blockedBy === undefined ? undefined : list(body.blockedBy);
    type PickStep = RequestStep;
    const valid = (step: unknown): step is PickStep => {
      if (typeof step !== "object" || step === null) return false;
      const each = step as Record<string, unknown>;
      if (each.kind === "release" || each.kind === "claim" || each.kind === "block") return true;
      if (each.kind === "state") return each.state === "todo" || each.state === "doing" || each.state === "done" || each.state === "abandoned";
      if (each.kind === "lane") return each.lane === "backlog" || each.lane === "todo";
      return each.kind === "move" && isMove(each.to);
    };
    if (typeof ref !== "string" || typeof seen !== "string" || !Array.isArray(steps) || steps.length === 0 || steps.length > 3 || !steps.every(valid) || blockedBy === null) {
      return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id", "seen": "the stamp shown", "steps": [{ "kind": ... }], "blockedBy"?: ["A-1"] }.');
    }
    const work = workByKey(ref);
    if (!work) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    const changed = changedSince(work, seen);
    if (changed) return sendError(response, 409, "CHANGED", changed);
    const typed = steps as PickStep[];
    const first = await pickOne(work, typed, blockedBy, seen);
    if (!first.ok) return sendError(response, first.status, first.code, first.message);
    // A parent's move takes its open children with it (#362); children under way stay.
    const target = pickTarget(typed, workByKey(ref)?.backlog === true);
    const children = target ? await moveChildren(work, target) : undefined;
    options.onRefresh?.();
    if (first.requested) return sendJson(response, 202, { ref, requested: first.requested, ...(children ? { children } : {}) });
    return sendJson(response, 200, { ref, done: first.done, ...(children ? { children } : {}) });
  }

  /** What each open descendant of `work` would do when it moves to `target`, with whether it is under way. */
  function childMoves(work: WorkItem, target: Target): { child: WorkItem; underWay: boolean; plan: ChildPlan }[] {
    const snapshot = snapshotHere();
    const jobs = loadJobs(store);
    const at = now().getTime();
    return openDescendants(snapshot.works, work.ref).map((child) => {
      const key = refKey(child.ref);
      const lane = buildItemPage(snapshot, key, now())?.lane;
      const job = jobs[key];
      // In Backlog with no session running, a job only waits (its one-off triage is over, or asks a person): the lane is all that changes (#390).
      const waitsInBacklog = target === "todo" && lane === "backlog" && runningRole(moveInput(child, lane)) === undefined;
      const underWay = (!!job && !pickedFor(job, "todo") && !waitsInBacklog) || lane === "in-progress" || lane === "in-review" || lane === "queued" || lane === "checking";
      return { child, underWay, plan: childPlan(target, child, underWay, at) };
    });
  }

  /**
   * The children go where their parent went, each through the same code as a pick of its own (no `seen`: the person picked the
   * parent). Says which came along and which stayed with why, in the parent's History too; undefined without open children. Called once
   * the parent has moved: the sync of its own move may have read in a child that another machine gave it (#390).
   */
  async function moveChildren(parent: WorkItem, target: Target): Promise<{ moved: string[]; stayed: { item: string; why: string }[] } | undefined> {
    const kids = childMoves(parent, target);
    if (kids.length === 0) return undefined;
    const moved: string[] = [];
    const stayed: { item: string; why: string }[] = [];
    for (const { child, plan } of kids) {
      if ("already" in plan) continue;
      if ("stays" in plan) {
        stayed.push({ item: child.ref.id, why: plan.stays });
        continue;
      }
      const fresh = workByKey(refKey(child.ref)) ?? child;
      const result = await pickOne(fresh, plan.steps, undefined, undefined);
      if (result.ok) moved.push(child.ref.id);
      else stayed.push({ item: child.ref.id, why: result.message });
    }
    const where = target === "backlog" ? "Backlog" : target === "todo" ? "To do" : "triage";
    const words = [moved.length > 0 ? `${moved.join(", ")} came along` : "", ...stayed.map((each) => `${each.item} stayed (${each.why})`)].filter((each) => each !== "");
    if (words.length > 0) store.appendEvent({ kind: "person.moved", subject: refKey(parent.ref), actor: by().who, data: { to: target, reason: `${by().who} moved ${parent.ref.id} to ${where}; its open children: ${words.join("; ")}.`, children: { moved, stayed }, via: "board" } }, now().toISOString());
    return { moved, stayed };
  }

  /** One Item's pick: the steps run here, or are asked of the machine its work runs on. `seen` is checked once when given. */
  async function pickOne(work: WorkItem, typed: readonly RequestStep[], blockedBy: string[] | undefined, seen: unknown): Promise<{ ok: true; done: string[]; requested?: undefined } | { ok: true; requested: { id: string; for: string }; done?: undefined } | { ok: false; status: number; code: string; message: string }> {
    const ref = refKey(work.ref);
    const changed = changedSince(work, seen);
    if (changed) return { ok: false, status: 409, code: "CHANGED", message: changed };
    // A draft (#339) gets no session and no claim until a person approves it: a parent's move leaves it where it is too.
    if (work.draft && typed.some((step) => step.kind === "move" || step.kind === "claim")) return { ok: false, status: 409, code: "REFUSED", message: `${work.ref.id} is a draft: approve it first.` };
    // The Item's work runs on another machine: a pick that acts on that work (a move, or Abandoned, which ends its session) is
    // written on the meta ref for that machine, which carries it out at its next fetch with these same steps (#156). A job
    // here then is stale (#271: the claim decides who goes on), and the pick is not made on it (#281).
    const elsewhere = workElsewhere(work);
    if (elsewhere && typed.some((step) => step.kind === "move" || (step.kind === "state" && step.state === "abandoned"))) {
      // Backlog (the work dropped, then the lane) goes there whole: that machine drops the work and writes the lane, so nothing
      // changes here before it does, and nothing at all when the request cannot be written.
      if (!requestable(typed)) return { ok: false, status: 409, code: "REFUSED", message: `${work.ref.id}'s work runs on ${elsewhere}: pick one state at a time for it.` };
      const id = randomUUID();
      const written = await options.requests!.write({ kind: "pick", by: { who: by().who, agent: false }, fields: { id, item: ref, for: elsewhere, seen, steps: typed } });
      if (!written.ok) return { ok: false, status: 502, code: "NOT_WRITTEN", message: `The pick could not be written for ${elsewhere}: ${written.error}` };
      store.appendEvent({ kind: "person.moved", subject: ref, actor: by().who, data: { to: typed.map((step) => (step.kind === "move" ? step.to : step.kind === "state" ? step.state : step.kind)).join(", "), reason: `${by().who} asked ${elsewhere}, where ${work.ref.id}'s work runs, to carry out their pick at its next fetch.`, via: "board", request: id, for: elsewhere } }, now().toISOString());
      return { ok: true, requested: { id, for: elsewhere } };
    }
    const result = await runPick(ref, typed, blockedBy);
    if (!result.ok) return { ok: false, status: result.status, code: "STEP_REFUSED", message: result.message };
    return { ok: true, done: result.done };
  }

  /** A pick's steps, in order, each through its own endpoint's code, as the picked person (the caller checked `seen`). */
  async function runPick(ref: string, steps: readonly RequestStep[], blockedBy: string[] | undefined): Promise<{ ok: true; done: string[] } | { ok: false; status: number; message: string }> {
    const done: string[] = [];
    const words: Record<string, string> = { release: "released", claim: "claimed", state: "state changed", lane: "lane changed", block: "blocker added", move: "moved" };
    for (const step of steps) {
      const kind = step.kind;
      const answer = kind === "release" || kind === "claim" ? await inProcess((req, res) => person(req, res, kind), { id: ref })
        : step.kind === "state" ? await inProcess(editItem, { ref, state: step.state })
        : step.kind === "lane" ? await inProcess(editItem, { ref, lane: step.lane })
        : step.kind === "move" ? await inProcess(moveItem, { ref, to: step.to })
        : await inProcess(editItem, { ref, blockedBy: blockedBy ?? [] });
      if (answer.status >= 400) {
        const message = `${done.length > 0 ? `${done.join(", ").replace(/^./, (first) => first.toUpperCase())}; then refused: ` : ""}${answer.message ?? `the server answered ${answer.status}`}`;
        return { ok: false, status: answer.status, message };
      }
      // Abandoned replaces the step that runs: its session is ended now (#156).
      if (step.kind === "state" && step.state === "abandoned") interruptForAbandon(ref, by().who);
      done.push(words[step.kind]!);
    }
    return { ok: true, done };
  }

  /** The requests for this machine still waiting, carried out in order (#156); see `ScopeSoupServer.carryOutRequests`. */
  async function carryOutRequests(): Promise<number> {
    const port = options.requests;
    if (!port) return 0;
    let answered = 0;
    answered += await pushUnanswered(port);
    for (const request of port.list()) {
      if (request.for !== port.machine || stateOf(request) !== "pending" || takenRequests().includes(request.id)) continue;
      // Taken before anything is done, in the store with an event: a restart or a slow answer never runs it twice.
      const at = now().toISOString();
      store.tx(() => {
        store.setValue(HANDLED_KEY, JSON.stringify([...takenRequests(), request.id].slice(-500)));
        store.appendEvent({ kind: "orchestrator.pick_request_taken", subject: request.item, actor: "orchestrator", data: { request: request.id, by: request.who, from: request.from, via: "meta branch" } }, at);
      });
      let result: { ok: true; done: string[] } | { ok: false; message: string };
      try {
        const work = workByKey(request.item);
        const ahead = aheadWhy(request, now().getTime());
        result = ahead ? { ok: false, message: ahead }
          : !work ? { ok: false, message: `no Item ${request.item} here` }
          : changedSince(work, request.seen) ? { ok: false, message: changedSince(work, request.seen)! }
          : await requestPerson.run(request.who, () => runPick(request.item, request.steps, undefined));
      } catch (error) {
        result = { ok: false, message: `it failed here: ${error instanceof Error ? error.message : String(error)}` };
      }
      const fields = result.ok ? { request: request.id, done: result.done } : { request: request.id, why: result.message };
      const kind = result.ok ? "pick-done" : "pick-refused";
      const written = await writeAnswer(port, { kind, fields });
      // The pick is carried out and not to run again: an answer that could not be pushed is kept and pushed at the next fetch.
      if (!written.ok) keepUnanswered([...unanswered(), { id: request.id, kind, fields }]);
      store.appendEvent({
        kind: "orchestrator.pick_request", subject: request.item, actor: "orchestrator",
        data: { request: request.id, by: request.who, from: request.from, via: "meta branch", done: result.ok, reason: result.ok ? `Carried out ${request.who}'s pick, asked from ${request.from ?? "another machine"} through the meta branch.` : `Refused ${request.who}'s pick, asked from ${request.from ?? "another machine"} through the meta branch: ${result.message}`, ...(written.ok ? {} : { notWritten: written.error }) },
      }, now().toISOString());
      answered++;
    }
    if (answered > 0) options.onRefresh?.();
    return answered;
  }

  const writeAnswer = (port: PickRequestPort, line: { kind: string; fields: Record<string, unknown> }) =>
    port.write({ kind: line.kind, by: { who: "scopesoup", agent: true }, fields: line.fields }).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));

  /** The answers of carried-out picks that could not be pushed yet (the newest 500), kept in the store until they land. */
  function unanswered(): { id: string; kind: string; fields: Record<string, unknown> }[] {
    try {
      const list = JSON.parse(store.getValue(UNANSWERED_KEY) ?? "[]") as unknown;
      return Array.isArray(list) ? list.filter((each): each is { id: string; kind: string; fields: Record<string, unknown> } => typeof each?.id === "string" && typeof each.kind === "string" && typeof each.fields === "object" && each.fields !== null) : [];
    } catch {
      return [];
    }
  }
  const keepUnanswered = (list: ReturnType<typeof unanswered>): void => store.setValue(UNANSWERED_KEY, JSON.stringify(list.slice(-500)));

  /** Pushes the kept answers again; one the log already holds (this machine's) is dropped. Returns how many landed. */
  async function pushUnanswered(port: PickRequestPort): Promise<number> {
    const kept = unanswered();
    if (kept.length === 0) return 0;
    const answeredIds = new Set(port.list().filter((request) => request.answer).map((request) => request.id));
    const left: typeof kept = [];
    let landed = 0;
    for (const each of kept) {
      if (answeredIds.has(each.id)) continue;
      if ((await writeAnswer(port, each)).ok) landed++;
      else left.push(each);
    }
    keepUnanswered(left);
    return landed;
  }

  /** The requests this machine took to carry out (the newest 500), kept in the store. */
  function takenRequests(): string[] {
    try {
      const list = JSON.parse(store.getValue(HANDLED_KEY) ?? "[]") as unknown;
      return Array.isArray(list) ? list.filter((each): each is string => typeof each === "string") : [];
    } catch {
      return [];
    }
  }

  /** Where a request stands here: it lapses 15 minutes after this machine first read it (or an hour after its own time). */
  function stateOf(request: PickRequest): ReturnType<typeof requestState> {
    const at = now().getTime();
    if (!firstSeen.has(request.id)) firstSeen.set(request.id, at);
    return requestState(request, at, firstSeen.get(request.id));
  }

  /**
   * A person starts an item over that is parked on a question or escalation of its implement step: `{ ref }`. The job is
   * dropped (branch, review round and findings with it) and the item starts at triage. An answer would go on with the step instead.
   */
  async function startOver(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref } = body;
    if (typeof ref !== "string") return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id" }.');
    const item = workByKey(ref);
    if (!item) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    if (item.draft) return sendError(response, 409, "REFUSED", `${item.ref.id} is a draft: approve it first.`);
    const parked = loadJobs(store)[refKey(item.ref)];
    if (!parked || !resumesStep(parked)) return sendError(response, 409, "NOT_PARKED", `${ref} is not parked on a question or escalation of an implement step.`);
    // Another machine's agent holds the Item: that machine went on with it, and the job here is stale (#271), so it is not
    // started over here; a To do picked on the Item page asks that machine (#281, #282).
    const elsewhere = workElsewhere(item);
    if (elsewhere) return sendError(response, 409, "ELSEWHERE", `${item.ref.id}'s work runs on ${elsewhere} now: pick To do on the Item page, which asks that machine to start it over.`);
    // The question the job is parked on is answered in the log first, as a move does: a Start over the log does not take is not made,
    // so no question stays open there for a job that is gone (#230, #253).
    const answered = await answerByMove(item, "Start over from triage");
    if (answered) return sendError(response, 502, "WRITE_REFUSED", `${item.ref.id} is not started over: its open question could not be answered in its log (${answered}). Try again.`);
    const restarted = await logRestart(item, "todo", "Start over from triage");
    if (restarted) return sendError(response, 502, "WRITE_REFUSED", `${item.ref.id} is not started over: the restart could not be written to its log (${restarted}). Try again.`);
    const at = now().toISOString();
    // The Start over is recorded by now, and a tick may have read it there while it was written.
    const refused = store.tx((): string | undefined => {
      const jobs = loadJobs(store);
      const key = refKey(item.ref);
      const job = jobs[key];
      // The tick dropped the job for it, and may have begun the Item again already: that is the Start over.
      if (!job || job.startedAt !== parked.startedAt) return undefined;
      if (resumesStep(job) && releaseJob(store, item.ref, by().who, at, `${by().who} started the item over from triage.`, "start-over")) return undefined;
      // The tick went on with the job as if the question was answered, or its work must be pushed first: dropped as a To do pick is.
      const read = store.get<WorkItem>(item.ref) ?? item;
      const moved = applyMove(jobs, key, "todo", { ...moveInput(read, buildItemPage(snapshotHere(), key, now())?.lane ?? null), job }, by().who, at);
      if (!moved.ok) return moved.why;
      saveJobs(store, jobs);
      store.appendEvent({ kind: "person.moved", subject: key, actor: by().who, data: { to: "todo", reason: moved.reason, via: "board" } }, at);
      return undefined;
    });
    if (refused) return sendError(response, 409, "REFUSED", `${item.ref.id} is not started over: ${refused}.`);
    options.onRefresh?.();
    return sendJson(response, 200, { started: true });
  }

  /**
   * A person decides on a proposed restructuring: `{ ref, id, action, ops? }` with `id` the list as the page showed it (`listKey`; refused
   * when it is another by now) and `action` "accept", "edit" (a person's own `ops`), "reject", or "stop" (end it with what is done so far).
   * See `restructureDecision`.
   */
  async function proposal(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref, id, action } = body;
    if (typeof ref !== "string" || typeof id !== "string" || (action !== "accept" && action !== "edit" && action !== "reject" && action !== "stop")) {
      return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id", "id": "the id of the proposal on the item page", "action": "accept" | "edit" | "reject" | "stop", "ops"? }.');
    }
    const snapshot = snapshotHere();
    const item = snapshot.works.find((work) => refKey(work.ref) === ref);
    if (!item) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    const parked = (snapshot.parked ?? []).find((each) => refKey(each.subject) === ref);
    const open = (item.openQuestions ?? []).filter((question) => question.proposal);
    const proposed = restructuringNow(item, parked?.ask?.is === "restructuring" ? parked.ask.proposal : undefined);
    const asked = open.find((question) => question.proposal!.id === proposed?.id) ?? open[open.length - 1];
    if (!proposed) return sendError(response, 404, "NO_PROPOSAL", `No proposed restructuring is waiting on ${ref}.`);
    if (listKey(proposed) !== id) return sendError(response, 409, "PROPOSAL_CHANGED", `The restructuring proposed on ${ref} is not the one this page shows any more, so nothing was done. Reload the item and decide on the list as it is now.`);
    // On GitHub the restructuring is a question comment, and a person's decision an answer comment to it.
    const onHost = options.questions && item.ref.host === options.questions.host ? asked?.id : undefined;
    return restructureDecision(response, body, item, asked, proposed, action, onHost);
  }

  /**
   * A person settles the triage's rewrite: `{ ref, parkedAt, answers, action, text? }`. `answers` has one answer per
   * question of the rewrite, in order. Keeping every recommendation, `action` settles the rewrite in one step: "accept" writes the
   * rewrite as the item's description, "edit" writes a person's `text`, "reject" keeps the description; the original stays in the
   * item's history (the `edited` line on the meta branch names it; GitHub keeps its own). On GitHub only the issue's body is replaced
   *; when that fails, or the item cannot be written here at all, the text is recorded as the answer and given to
   * the agents in place of the host's, with the failure in it so the Item page shows it. Any other answer is recorded and the first
   * look runs again with it (no round cap). The answers are recorded either way, and every later session gets them.
   * One path on every host (#444): checked, written (`RewriteSink`: answer comments where the rewrite was posted on GitHub or Jira,
   * `postedRewrite`; else the Item itself, `itemRewrite`), then settled. Each sink keeps its own order of writes (#230, #238).
   * Refusals: 400 BAD_FIELD, 404 ITEM_NOT_FOUND, 409 NO_REWRITE (none, or settled already), 409 PARKED_CHANGED (another park now),
   * 409 DECIDING (another request writes a decision on it now),
   * 400 ANSWERS_MISSING, 409 BODY_CHANGED (Accept when the host's description is neither the rewrite nor the text it was made from:
   * another board answered the park, or a person edited it, and this board's store has not read it; nothing is written, #285), 502 or
   * 400 WRITE_REFUSED (the log or the host refused the write).
   */
  async function rewriteRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref, parkedAt, action, text } = body;
    const given = Array.isArray(body.answers) && body.answers.every((each) => typeof each === "string") ? (body.answers as string[]).map((each) => each.trim()) : null;
    if (typeof ref !== "string" || typeof parkedAt !== "string" || Number.isNaN(Date.parse(parkedAt)) || given === null || (action !== "accept" && action !== "edit" && action !== "reject")) {
      return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id", "parkedAt": "the parked state at", "answers": ["one per question"], "action": "accept" | "edit" | "reject", "text"?: "with edit" }.');
    }
    if (action === "edit" && (typeof text !== "string" || text.trim() === "")) return sendError(response, 400, "BAD_FIELD", "Edit gives the description as text that is not empty.");
    // Edit may change the proposed labels too: `labels: { add: [...], remove: [...] }`.
    if (body.labels !== undefined && (action !== "edit" || typeof body.labels !== "object" || body.labels === null || Array.isArray(body.labels))) {
      return sendError(response, 400, "BAD_FIELD", 'Only Edit gives "labels", as { "add": ["name"], "remove": ["name"] }.');
    }
    const snapshot = snapshotHere();
    const item = snapshot.works.find((work) => refKey(work.ref) === ref);
    if (!item) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    const subject = item.ref;
    const refusals: Record<RewriteRefusal, [number, string, string]> = {
      "no-rewrite": [409, "NO_REWRITE", `No rewrite of the triage waits on ${ref} (any more): reload the item.`],
      "parked-changed": [409, "PARKED_CHANGED", `${ref} parked on another rewrite now: reload the item.`],
      answers: [400, "ANSWERS_MISSING", "Give one answer, not empty, to each question of the rewrite, in order."],
    };
    // 1. Check, the same on every host: the rewrite the page read still waits, and one answer to each of its questions.
    const job = loadJobs(store)[ref];
    // A link proposal about a closed Item is not shown (`asksNow`), so it has no answer: it counts as rejected, as when the tick withdraws it.
    const unasked = (parkedRewrite(job)?.questions ?? []).map((each) => {
      const about = linkAsked(subject, each.question);
      const other = about ? store.get<WorkItem>(about.item) : null;
      return other && (other.state === "done" || other.state === "abandoned") ? `${REJECT_LINK}: ${other.ref.id} is closed` : "";
    });
    const answers = Array.from({ length: Math.max(given.length, unasked.findLastIndex((each) => each !== "") + 1) }, (_, index) => given[index] || (unasked[index] ?? ""));
    const before = rewriteRefusal(job, parkedAt, answers);
    if (before) {
      const [status, code, message] = refusals[before];
      return sendError(response, status, code, message);
    }
    const there = decidedThere(snapshot, ref);
    if (there) return sendError(response, 409, "ALREADY_ANSWERED", there);
    const rewrite = parkedRewrite(job)!;
    const parkedReason = parkedOf(job)!.reason;
    const keeps = keepsRecommendations(rewrite, answers);
    // A rewrite that proposes no new text (only questions, such as those other Items' agents asked about this one) writes none at Accept,
    // so a description changed meanwhile on another board is left as it is, not refused (multiplayer seed 264).
    const proposesText = !sameText(rewrite.text, rewrite.original);
    const newText = keeps && action === "accept" ? (proposesText ? rewrite.text : undefined) : keeps && action === "edit" ? (text as string).trim() : undefined;
    // The label changes go with the description: Accept takes the proposal, Edit a person's (or the proposal), Reject none.
    const proposedLabels: LabelChange | undefined = !keeps || action === "reject" ? undefined : action === "edit" && body.labels !== undefined ? asLabelChange(body.labels) : rewrite.labels;
    // An accepted rewrite makes the Item AI-written: it gets the project's AI label (if any), never removed again.
    const aiLabel = newText !== undefined ? options.aiLabel?.() : undefined;
    const labelChange: LabelChange | undefined = aiLabel && !(item.labels ?? []).some((name) => name.toLowerCase() === aiLabel.toLowerCase())
      ? { add: [...new Set([...(proposedLabels?.add ?? []), aiLabel])], remove: (proposedLabels?.remove ?? []).filter((name) => name.toLowerCase() !== aiLabel.toLowerCase()) }
      : proposedLabels;
    // A rewrite posted as comments on GitHub or Jira is answered there; else in the item's log (meta branch), or as this store's answers.
    const posted = options.questions && subject.host === options.questions.host ? rewritePosted(job) : undefined;
    // One answer per question: one given by its index before (meta branch, #444) stands, and the decision takes it as given; one that
    // says otherwise is refused. (On GitHub and Jira such an answer is a reply the tick follows, `followRewrite`.)
    const byIndex = posted ? [] : givenToRewrite(job, item);
    const contradicted = rewrite.questions.findIndex((question, index) => byIndex[index] !== undefined && !sameAnswerTo(question, byIndex[index]!, answers[index]!));
    if (contradicted >= 0) return sendError(response, 409, "ALREADY_ANSWERED", `Question ${contradicted + 1} of the rewrite on ${ref} has an answer already: ${byIndex[contradicted]}. Decide with that answer, or reload the item.`);
    const from = action === "accept" ? (was: string) => !descriptionChanged(rewrite, { body: was }) : shownAs(body.was);
    // The text itself may be there already: an earlier press wrote it.
    const madeFrom = newText !== undefined && from ? (was: string) => from(was) || sameText(was, newText) || sameText(was, inertText(newText)) : undefined;
    const decision: RewriteDecision = { item, rewrite, answers, given: byIndex, action, keeps, newText, ...(madeFrom ? { madeFrom } : {}), labelChange, parkReason: parkedReason, set: parkSet(job!) };
    const sink = posted ? postedRewrite(decision, posted) : itemRewrite(decision);
    // Where the host keeps the answers (GitHub, Jira), they are read back from it; elsewhere this store records them.
    const onHost = sink.on === "host";
    // The tick, and another press, leave the rewrite to this request until it is settled: they would find its writes on the host (#525).
    if (!takeRewrite(store, subject, by().who, now().toISOString())) return sendError(response, 409, "DECIDING", `The rewrite on ${ref} is being decided now: reload the item.`);
    let wrote: RewriteWritten;
    let outcome: ReturnType<typeof settleRewrite>;
    try {
      // 2. Write: what the description would be written over is checked first, and a refused write leaves the rewrite waiting.
      const written = await sink.write();
      if ("refused" in written) return sendError(response, written.refused.status, written.refused.code, written.refused.message);
      wrote = written;
      // 3. Settle.
      const at = now().toISOString();
      outcome = store.tx(() => {
        const refused = rewriteRefusal(loadJobs(store)[ref], parkedAt, answers);
        if (refused) return { refused };
        if (!onHost) for (const each of rewriteAnswers(decision, keeps ? wrote.decision : undefined)) addAnswer(store, { subject, by: by().who, at, ...each });
        if (wrote.labelProblem !== undefined) {
          store.appendEvent({ kind: "orchestrator.host_write_failed", subject: ref, actor: by().who, data: { reason: `Could not change the labels of ${subject.id} on ${subject.host}: ${wrote.labelProblem}.` } }, at);
        }
        if (wrote.replaceProblem !== undefined) {
          store.appendEvent({ kind: "orchestrator.host_write_failed", subject: ref, actor: by().who, data: { reason: `Could not replace the description of ${subject.id} on ${subject.host}: ${wrote.replaceProblem}. The accepted text is kept as the answer.` } }, at);
        }
        return settleRewrite(store, subject, answers, action, by().who, at, parkedAt, newText === undefined ? [] : [newText, inertText(newText)], wrote.described);
      });
    } finally {
      leaveRewrite(store, subject, by().who, now().toISOString());
    }
    if ("refused" in outcome) {
      options.onRefresh?.();
      const [status, code, message] = refusals[outcome.refused];
      return sendError(response, status, code, `${message}${wrote.wrote ? " The description was written already." : ""}${onHost ? ` Your answers are on ${subject.host}.` : ""}`);
    }
    // The job went on from the answers on the host: its record keeps them (#472).
    if (onHost) await keepAnswers(subject);
    // The links the person accepted are written once the answer is taken (#368), whether it settles the rewrite or the triage runs again.
    await finishAccepted(item, rewrite, answers);
    const result = {
      recorded: true,
      ...("rerun" in outcome ? { rerun: true } : { settled: outcome.settled }),
      ...(wrote.wrote ? { written: true } : {}),
      ...(wrote.replaceProblem !== undefined ? { written: false, problem: `Could not write the description to the issue: ${wrote.replaceProblem}. It is kept as your answer.` } : {}),
      ...(wrote.labels ? { labels: wrote.labels } : {}),
      ...(wrote.labelProblem !== undefined ? { labelProblem: `Could not change the labels: ${wrote.labelProblem}.` } : {}),
      ...(wrote.logged ? { logged: true } : {}),
    };
    // The board shows the item as its host has it now. (Labels alone written on an issue host whose rewrite was not posted are read at the
    // next sync, as before #444.)
    if (wrote.logged || wrote.wrote || (onHost && wrote.labels)) await options.syncNow?.();
    if (!wrote.logged) options.onRefresh?.();
    return sendJson(response, 200, result);
  }

  /**
   * A decision on a triage rewrite posted as comments on GitHub or Jira (#444). The description first (Accept checks that the issue's body is
   * still the one the rewrite read: else 409 BODY_CHANGED, and the board shows the new body next to the rewrite), then the labels, then the
   * answer comments: one to each of the rewrite's questions the host has no answer to yet and, keeping every recommendation, the decision
   * on the rewrite, all in one comment. The decision comes last: another machine settles from it (`followRewrite`), so it never stands for a
   * description not written. A failed write leaves the rewrite waiting; pressing again skips what the host has.
   */
  function postedRewrite(decision: RewriteDecision, posted: RewritePosted): RewriteSink {
    const { item, rewrite, answers, action, keeps, newText, madeFrom, labelChange } = decision;
    const subject = item.ref;
    return {
      on: "host",
      async write() {
        const host = options.questions!;
        let written = false;
        let labelsDone: { added: string[]; removed: string[] } | undefined;
        // The page does not offer an Accept for a description that changed since the rewrite (`descriptionChanged`); a press of one is refused
        // alike, unless an earlier press wrote the rewrite already (the issue reads it, made inert).
        if (action === "accept" && newText !== undefined && descriptionChanged(rewrite, item, true) && !sameText(inertText(newText), item.body ?? "")) {
          await options.syncNow?.();
          options.onRefresh?.();
          return { refused: { status: 409, code: "BODY_CHANGED", message: `The description of ${subject.id} changed since the rewrite was written, so it cannot be accepted as it is: edit or reject it with the new text in view.` } };
        }
        try {
          // The issue reads so already (an earlier press wrote it): nothing to check or send.
          if (newText !== undefined && newText !== (item.body ?? "").trim() && inertText(newText) !== (item.body ?? "").trim()) {
            // Accept is checked against the rewrite's comment, an Edit against the description its page showed.
            if (action === "accept") await host.checkRewrite?.(subject, posted.id);
            if (!options.description || !(await options.description.replace(subject, newText, action === "edit" ? madeFrom : undefined))) throw new Error(`Scope Soup cannot write the description of ${subject.id} on ${subject.host}.`);
            written = true;
          }
          // The label changes, after the description and before the decision: one call per label that still makes sense, then a re-read.
          if (!isEmptyChange(labelChange)) {
            if (!options.labels || subject.host !== options.labels.host) throw new Error(`Scope Soup cannot change the labels of ${subject.id} on ${subject.host}.`);
            labelsDone = (await options.labels.change(subject, labelChange!)) ?? undefined;
          }
          const given = new Set((store.get<WorkItem>(subject)?.answers ?? []).map((each) => each.to));
          const posts: { to: string; answer: AnswerWrite }[] = [];
          for (const [index, id] of posted.questions.entries()) {
            const question = rewrite.questions[index];
            if (given.has(id) || !question) continue;
            posts.push({ to: id, answer: { answer: answers[index]!, textHash: itemTextHash(item), ...(question.options.length > 0 ? { options: optionTexts(question.options) } : {}) } });
          }
          if (keeps) {
            const settled = action === "accept" ? "accepted" : action === "edit" ? "edited" : "rejected";
            posts.push({ to: posted.id, answer: { answer: rewriteDecisionWords(decision, true, undefined, labelsDone, ""), proposal: settled } });
          }
          // The answers to the rewrite's questions and the decision on the rewrite go in one comment.
          if (posts.length > 1 && host.answerMany) await host.answerMany(subject, posts.map(({ to, answer }) => ({ to, answer: { ...answer, by: by().who } })));
          else for (const post of posts) await host.answer(subject, post.to, { ...post.answer, by: by().who });
        } catch (error) {
          // The board shows the issue as the host has it now: the new body next to the rewrite, or the description written already.
          if (written || labelsDone || error instanceof BodyChanged) await options.syncNow?.();
          options.onRefresh?.();
          const reason = error instanceof Error ? error.message : String(error);
          const already = `${written ? " The description was written already." : ""}${labelsDone ? " The labels were changed already." : ""}`;
          if (error instanceof BodyChanged) return { refused: { status: 409, code: "BODY_CHANGED", message: `${reason} Read the new description next to the rewrite, then edit or reject it.` } };
          if (error instanceof AlreadyAnswered) return { refused: { status: 409, code: "ALREADY_ANSWERED", message: `${reason}${already}` } };
          store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(subject), actor: by().who, data: { reason: `Could not settle the triage's rewrite of ${subject.id} on ${subject.host}: ${reason}` } }, now().toISOString());
          return { refused: { status: 400, code: "WRITE_REFUSED", message: `${reason}${already}` } };
        }
        return { described: written, wrote: written, ...(labelsDone ? { labels: labelsDone } : {}) };
      },
    };
  }

  /**
   * A decision on a triage rewrite where the board writes the Item itself (#444): the meta branch, or an issue host whose rewrite was not
   * posted as comments, or neither. On the meta branch the answer line for the rewrite's line, the description, the labels and
   * their `edited` line are one write: when it is refused, nothing is written and the rewrite still waits (#230). The description read
   * for the check is the one written over; one that another machine changes before the push puts the Item in conflict (#695). On an issue host the description and labels
   * are written after; a refusal there does not stop the decision: the text is kept as the answer, with the failure in it. Elsewhere the
   * text is kept as the answer and given to the agents in place of the host's.
   */
  function itemRewrite(decision: RewriteDecision): RewriteSink {
    const { item, rewrite, answers, action, keeps, newText, madeFrom, labelChange } = decision;
    const subject = item.ref;
    const write = metaOf(subject)?.write;
    const writable = !!write?.editWork;
    const logs = !!write?.appendLog;
    /** The refusal for a description that changed; the board shows the Item as the host has it now. */
    const stale = async (): Promise<{ refused: { status: number; code: string; message: string } }> => {
      if (action === "edit") return { refused: { status: 409, code: "BODY_CHANGED", message: await newerText(subject.id) } };
      if (options.syncNow) await options.syncNow();
      else options.onRefresh?.();
      return { refused: { status: 409, code: "BODY_CHANGED", message: `The description of ${subject.id} changed since the rewrite was written (on another board, or by an edit), so it cannot be accepted as it is: edit or reject it with the new text in view.` } };
    };
    return {
      on: logs ? "log" : "store",
      async write() {
        // The edit is worked out before anything is written, so the log's answer line can say what the store records. On the meta branch
        // the labels go in the same edit: the proposed changes that still make sense on the Item now.
        const patch: WorkPatch = {};
        let labelsPlanned: { added: string[]; removed: string[] } | undefined;
        if (writable && (newText !== undefined || !isEmptyChange(labelChange))) {
          // The Item as the host has it now: another machine's board may have answered this park, or a person edited the description,
          // before this board's store read it (#285), or since this machine's last fetch (#695).
          if (madeFrom && logs) {
            await readShared();
            const there = decidedThere(snapshotHere(), refKey(subject));
            if (there) return { refused: { status: 409, code: "ALREADY_ANSWERED", message: there } };
          }
          const current = (await items!.work?.getWork(subject).catch(() => null)) ?? item;
          const body = (current.body ?? "").trim();
          // Accept never writes over a description changed since the rewrite was made from it, nor an Edit over one its page did not show.
          if (madeFrom && !madeFrom(body)) return stale();
          if (newText !== undefined && newText !== body) patch.body = newText;
          if (!isEmptyChange(labelChange)) {
            const next = applyChange(current.labels, labelChange!);
            if (next.add.length > 0 || next.remove.length > 0) {
              patch.labels = next.labels;
              labelsPlanned = { added: next.add, removed: next.remove };
            }
          }
        }
        // On an issue host only the issue's body is replaced (below). The issue already reads so: nothing is sent, and the description above is the text.
        const describe = options.description;
        const describable = newText !== undefined && !writable && describe !== undefined && subject.host === describe.host;
        const unchanged = describable && newText === (item.body ?? "").trim();
        // Where the board writes the description itself (an issue host, the rewrite not posted as comments), Accept never writes over one
        // that changed since the rewrite, nor an Edit over one its page did not show, as on the meta branch.
        if (describable && madeFrom && !madeFrom(item.body ?? "")) return stale();
        // On the meta branch the store records the answers the log's line names (`answers`), so every machine reads back the same ones.
        const logged = logs && keeps ? rewriteDecisionWords(decision, writable || unchanged, undefined, labelsPlanned, "") : undefined;
        const lines: LogLineInput[] = [];
        if (logs) {
          const asked = (item.openQuestions ?? []).filter((question) => !question.proposal && question.question === decision.parkReason).pop();
          const said = !keeps ? `Answered the triage's questions: ${answers.join(" | ")}` : `${action === "reject" ? "Rejected" : action === "edit" ? "Edited and accepted" : "Accepted"} the triage's rewrite${answers.length > 0 ? `, keeping the recommendations: ${answers.join(" | ")}` : ""}.`;
          lines.push({ kind: "answer", by: by(), fields: { answer: said, answers: rewriteAnswers(decision, logged), ...(asked ? naming(asked) : { toSet: decision.set }) } });
        }
        const edits = Object.keys(patch).length > 0;
        if (edits && logs) {
          const changed = [...(patch.body !== undefined ? ["description"] : []), ...(patch.labels !== undefined ? ["labels"] : [])];
          lines.push({ kind: "edited", by: by(), fields: { changed, via: `triage, round ${rewrite.round}`, ...(patch.body !== undefined ? { was: rewrite.original } : {}), ...(labelsPlanned ? { labels: changeText({ add: labelsPlanned.added, remove: labelsPlanned.removed }) } : {}) } });
        }
        try {
          if (edits) await write!.editWork!(subject, patch, { lines, ...(madeFrom ? { madeFrom } : {}) });
          else if (logs) await write!.appendLog!(subject, lines[0]!);
        } catch (error) {
          if (error instanceof BodyChanged) return stale();
          const reason = error instanceof Error ? error.message : String(error);
          return { refused: { status: logs ? 502 : 400, code: "WRITE_REFUSED", message: `The answer is not recorded: it could not be written to ${subject.id} (${reason}). Try again.` } };
        }
        const written = edits;
        // The description itself was written here (not only labels): the job then waits until the store reads it back.
        const bodyWritten = patch.body !== undefined;
        let labelsDone = edits ? labelsPlanned : undefined;
        // A refusal does not stop the answer: the text is kept as the answer.
        let replaced = false;
        let fits = true;
        let replaceProblem: string | undefined;
        if (describable && !unchanged) {
          try {
            replaced = await describe!.replace(subject, newText!, (body) => (fits = madeFrom?.(body) ?? true));
          } catch (error) {
            if (!fits) return stale();
            replaceProblem = error instanceof Error ? error.message : String(error);
          }
        }
        // And the label changes, one call per label; a refusal is noted like the description's.
        let labelProblem: string | undefined;
        if (!writable && !isEmptyChange(labelChange) && options.labels && subject.host === options.labels.host) {
          try {
            labelsDone = (await options.labels.change(subject, labelChange!)) ?? undefined;
          } catch (error) {
            labelProblem = error instanceof Error ? error.message : String(error);
          }
        }
        const labelsFailed = labelProblem !== undefined ? ` Scope Soup could not change the labels (${labelProblem}): ${changeText(labelChange)}.` : "";
        // As the log's line names it (meta branch), else as the writes went.
        const recorded = logged ?? rewriteDecisionWords(decision, writable || replaced || unchanged, replaceProblem, labelsDone, labelsFailed);
        return {
          described: bodyWritten || replaced, wrote: written || replaced, decision: recorded,
          ...(labelsDone ? { labels: labelsDone } : {}), ...(replaceProblem !== undefined ? { replaceProblem } : {}), ...(labelProblem !== undefined ? { labelProblem } : {}), ...(logs ? { logged: true } : {}),
        };
      },
    };
  }

  /** What a person on another machine answered to the park of `ref`, in words, when this machine has read it and not gone on from it yet. */
  const decidedThere = (snapshot: Snapshot, ref: string): string | undefined =>
    (snapshot.parked ?? []).find((each) => refKey(each.subject) === ref && each.ask?.is === "answered-elsewhere")?.reason;

  /**
   * A person decides a rewrite of an Item's description that another Item's triage proposed with no question (#171):
   * `{ ref, at, action, text? }`, `at` naming the proposal the page showed. It never touches the Item's job. Accept writes the rewrite
   * as the description, Edit a person's `text`, both as an accepted triage rewrite is written (the meta branch's `edited` line, GitHub's
   * body; elsewhere the text is kept as an answer the agents use) and counted as the text the Item's triage saw; Reject drops it.
   * Refusals: 409 NO_REWRITE (none, or another one now), 409 BODY_CHANGED (Accept after the description was edited), 400 WRITE_REFUSED.
   */
  async function proposedRewriteRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref, at: shown, action, text } = body;
    if (typeof ref !== "string" || typeof shown !== "string" || (action !== "accept" && action !== "edit" && action !== "reject")) {
      return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id", "at": "when the proposed rewrite was made", "action": "accept" | "edit" | "reject", "text"?: "with edit" }.');
    }
    if (action === "edit" && (typeof text !== "string" || text.trim() === "")) return sendError(response, 400, "BAD_FIELD", "Edit gives the description as text that is not empty.");
    // What the other machines shared since this one's last fetch, as for the rewrite of the Item's own triage (#695).
    if ((action === "accept" || (action === "edit" && body.was !== undefined)) && items && ref.startsWith(`${items.host}:`)) await readShared();
    const item = workByKey(ref);
    if (!item) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    const subject = item.ref;
    const proposal = readProposedRewrites(store)[ref];
    if (!proposal || proposal.at !== shown) return sendError(response, 409, "NO_REWRITE", `No such proposed rewrite waits on ${ref} (any more): reload the item.`);
    const current = (item.body ?? "").trim();
    const newText = action === "accept" ? proposal.text : action === "edit" ? (text as string).trim() : undefined;
    // Accept is for the text the rewrite was made from, Edit for the one the page showed: compared here and again where it is written over (#695).
    const fits = action === "accept" ? shownAs(proposal.original) : shownAs(body.was);
    let newer = false;
    const madeFrom = fits && ((was: string): boolean => !(newer = !fits(was)));
    const stale = async (): Promise<string> => (action === "accept" ? `The description of ${subject.id} was edited since the rewrite was written: edit or reject it with the new text in view.` : newerText(subject.id));
    if (newText !== undefined && (action === "accept" || newText !== current) && madeFrom && !madeFrom(current)) return sendError(response, 409, "BODY_CHANGED", await stale());
    const via = `rewrite by ${proposal.askedBy}`;
    const aiLabel = newText !== undefined ? options.aiLabel?.() : undefined;
    const addLabel = aiLabel && !(item.labels ?? []).some((name) => name.toLowerCase() === aiLabel.toLowerCase()) ? aiLabel : undefined;
    const write = metaOf(subject)?.write;
    const writable = !!write?.editWork;
    const describable = !writable && options.description !== undefined && subject.host === options.description.host;
    let written = false;
    let kept = false;
    if (newText !== undefined && newText !== current) {
      try {
        if (writable) {
          const patch: WorkPatch = { body: newText, ...(addLabel ? { labels: [...item.labels, addLabel] } : {}) };
          const line: LogLineInput = { kind: "edited", by: by(), fields: { changed: ["description", ...(addLabel ? ["labels"] : [])], via, was: current } };
          await write!.editWork!(subject, patch, { ...(write!.appendLog ? { lines: [line] } : {}), ...(madeFrom ? { madeFrom } : {}) });
          written = true;
        } else if (describable) {
          if (!(await options.description!.replace(subject, newText, madeFrom))) throw new Error(`Scope Soup cannot write the description of ${subject.id} on ${subject.host}.`);
          written = true;
          if (addLabel && options.labels && subject.host === options.labels.host) await options.labels.change(subject, { add: [addLabel], remove: [] }).catch(() => null);
        } else kept = true;
      } catch (error) {
        if (newer) {
          if (action === "accept") await options.syncNow?.();
          return sendError(response, 409, "BODY_CHANGED", await stale());
        }
        return sendError(response, 400, "WRITE_REFUSED", error instanceof Error ? error.message : String(error));
      }
    }
    const at = now().toISOString();
    const settled = action === "accept" ? "accepted" : action === "edit" ? "edited" : "rejected";
    const outcome = store.tx(() => {
      const proposed = readProposedRewrites(store);
      if (proposed[ref]?.at !== shown) return false;
      delete proposed[ref];
      writeProposedRewrites(store, proposed);
      if (kept) addAnswer(store, { subject, answer: `${action === "edit" ? "Edited and accepted" : "Accepted"} the ${via}. Use this description instead of the one written above (the item is edited on its host, not here):\n${newText}`, by: by().who, at, question: `Proposed ${via}` });
      // Scope Soup wrote the text: the Item's triage counts it as the text it saw, so its work goes on.
      const jobs = loadJobs(store);
      const job = jobs[ref];
      if (newText !== undefined && job && (job.triaged || written)) {
        if (job.triaged) job.triaged = adoptWritten(job.triaged, [newText, inertText(newText)]);
        // Its next step starts on the text written, not on the one the store reads until the next sync.
        if (written) awaitWritten(store, job, subject, [newText, inertText(newText)], at);
        saveJobs(store, jobs);
      }
      store.appendEvent({ kind: `orchestrator.rewrite_${settled}`, subject: ref, actor: by().who, data: { reason: `A person ${settled} the ${via} of ${subject.id}'s description; its work goes on as it is.`, original: proposal.original, text: newText ?? proposal.text, askedBy: proposal.askedBy } }, at);
      return true;
    });
    if (!outcome) {
      options.onRefresh?.();
      return sendError(response, 409, "NO_REWRITE", `Another decision on the proposed rewrite of ${ref} came first: reload the item.${written ? " The description was written already." : ""}`);
    }
    if (written) await options.syncNow?.();
    options.onRefresh?.();
    return sendJson(response, 200, { recorded: true, settled, ...(written ? { written: true } : {}) });
  }

  /**
   * The job went on from the answers on the item's host: its record keeps them (#472). A failure is said; the answers stand on the host,
   * and only a deletion of their comment would open them again.
   */
  async function keepAnswers(subject: Ref): Promise<void> {
    const keep = options.questions?.keep;
    if (!keep) return;
    try {
      await keep(subject);
    } catch (error) {
      store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(subject), actor: by().who, data: { reason: `Could not keep the answers on ${subject.id} in its record: ${error instanceof Error ? error.message : String(error)}` } }, now().toISOString());
    }
  }

  /** Items whose restructuring is being carried out now: a second press is refused instead of doing it twice. */
  const restructuring = new Set<string>();

  /** Why an Item cannot be changed under whoever works on it, in words after its id. */
  function workedOn(): (item: WorkItem) => string | undefined {
    const index = buildIndex(snapshotHere());
    const jobs = loadJobs(store);
    return (item) => {
      const key = refKey(item.ref);
      const working = busyWords(index, key) ?? (item.startedOutside ? `it is in progress on ${item.ref.host}` : undefined);
      if (working) return working;
      // The person who accepts may hold it themselves.
      const { holder, ...rest } = item;
      return workingWhy({ claimant: ownClaimant, at: now().toISOString() }, holder && isSelfPerson(holder.actor, self()) ? rest : item, jobs[key]) ?? undefined;
    };
  }

  /** Work that a close would leave without its Item (#386), as read last: an open page asks again and again, and the answer reads the git remote. */
  const left = new Map<string, { at: number; why?: string }>();
  async function workLeft(item: Ref, fresh: boolean): Promise<string | undefined> {
    const key = refKey(item);
    const known = left.get(key);
    if (known && !fresh && now().getTime() - known.at < WORK_LEFT_MS) return known.why;
    const why = (await options.workLeft?.(item))?.replace(/\.$/, "");
    left.set(key, { at: now().getTime(), ...(why ? { why } : {}) });
    return why;
  }

  /**
   * What a restructuring of `subject` is checked against: the Items as they stand, what the host allows, and whose work an edit or a close
   * would hit. `fresh`: for a decision, so what is kept for the page is read again.
   */
  async function structureNow(subject: Ref, ops: readonly RestructureOp[], done: readonly DoneOp[], fresh: boolean): Promise<StructureNow> {
    const closing = await Promise.all(ops.flatMap((op) => (op.op === "close" ? [{ host: subject.host, kind: "work" as const, id: op.item }] : [])).map(async (item) => [refKey(item), await workLeft(item, fresh)] as const));
    const leaves = new Map(closing);
    const write = restructureHost(subject)?.write;
    const fixed = new Map<string, string>();
    for (const [index, op] of ops.entries()) {
      const item = op.op === "edit" && op.description !== undefined && !done.some((each) => each.op === index) ? store.get<WorkItem>({ host: subject.host, kind: "work", id: op.item }) : null;
      const why = item ? await write?.descriptionFixed?.(item.ref) : null;
      if (item && why) fixed.set(refKey(item.ref), why);
    }
    const hierarchy = await write?.hierarchy?.();
    const worked = workedOn();
    return {
      subject, works: store.list<WorkItem>("work"), done, ...(hierarchy ? { hierarchy } : {}),
      held: (item, op) => worked(item) ?? (op === "close" ? leaves : fixed).get(refKey(item.ref)),
      linkRefused: (works, links) => {
        const planned = planOpLinks(subject, ops, links, done, works);
        return "why" in planned ? planned : undefined;
      },
    };
  }

  /** The writes of a restructuring's link operations (`links`, in that order), planned on `works`, or the first that cannot be made and why. */
  function planOpLinks(subject: Ref, ops: readonly RestructureOp[], links: readonly number[], done: readonly DoneOp[], works: readonly WorkItem[]): { links: LinkPlan; parents: ParentWrite[] } | OpProblem {
    const byKey = new Map(works.map((work) => [refKey(work.ref), work]));
    const refOf = (name: string): Ref => opRef({ subject, done }, ops, name);
    const changes: LinkChange[] = [];
    const parents: ParentChange[] = [];
    const opOf = new Map<LinkChange | ParentChange, number>();
    for (const index of links) {
      const op = ops[index]!;
      if (op.op !== "link" && op.op !== "unlink") continue;
      const from = byKey.get(refKey(refOf(op.item)));
      const to = byKey.get(refKey(refOf(op.to))) ?? (op.op === "unlink" ? unknownWork(refOf(op.to)) : undefined);
      if (!from || !to) return { op: index, why: `${(from ? refOf(op.to) : refOf(op.item)).id} could not be read from ${subject.host} yet` };
      const change = op.op === "link" ? "add" as const : "remove" as const;
      if (op.type === "parent") parents.push({ op: change, child: from, parent: to });
      else changes.push({ op: change, subject: from, type: op.type, other: to, made: { by: `triage, accepted by ${by().who}` } });
      opOf.set((op.type === "parent" ? parents : changes).at(-1)!, index);
    }
    const linkPlan = planLinks(changes, parents, works);
    const refused = linkPlan.refused[0];
    if (refused) return { op: opOf.get(refused.change)!, why: refused.problem.message };
    const parentPlan = planParents(parents, linkPlan, works);
    return "problem" in parentPlan ? { op: opOf.get(parentPlan.change)!, why: parentPlan.problem.message } : { links: linkPlan, parents: parentPlan.writes };
  }

  /**
   * A person decides on a proposed restructuring (#395). This machine takes it first (`holdRestructuring`, #418): while
   * another has it, and when that cannot be shared, nothing is done. Then it is decided on as the Items stand (`decideOnList`), and let go
   * unless it is over.
   */
  async function restructureDecision(response: ServerResponse, body: Record<string, unknown>, item: WorkItem, asked: OpenQuestion | undefined, shown: Restructuring, action: ListDecision["action"], onHost?: string): Promise<void> {
    const subject = item.ref;
    const ref = refKey(subject);
    if (restructuring.has(ref)) return sendError(response, 409, "RESTRUCTURE_RUNNING", `The restructuring of ${ref} is being carried out now.`);
    restructuring.add(ref);
    const made: ListDecision = { subject, shown, action, ops: body.ops, asked, onHost, done: [], over: false };
    let reply: Reply;
    try {
      const writer = restructureHost(subject);
      if (writer?.machine && writer.read && (writer.write.appendLog ?? writer.write.logLine)) {
        const comment = asked?.id ?? parkedOf(loadJobs(store)[ref])?.questions?.[0];
        const held = await holdRestructuring({
          subject, id: shown.id, who: by().who, machine: writer.machine, write: writer.write, now: () => now().getTime(),
          read: async () => {
            const read = await writer.read!(subject);
            if (read) store.put(read, "sync", now().toISOString());
            return read;
          },
          over: (read, last) => {
            const decided = restructuringDecided(read, shown.id, comment);
            // This machine's own decision, whose answer got lost on the way back: pressing again ends it.
            const own = last && decided && (comment !== undefined ? decided.by !== undefined : decided.as !== undefined && (decided.as === "rejected") === (action === "reject"));
            if (!decided || own) return null;
            return { status: 409, code: "ALREADY_ANSWERED", message: `${decided.by ? `${decided.by} decided on the restructuring of ${ref} already` : `The restructuring of ${ref} does not wait for a decision any more`}: reload the item.` };
          },
        });
        if ("code" in held) {
          options.onRefresh?.();
          return sendError(response, held.status, held.code, held.message);
        }
        made.hold = held;
      }
      reply = await decideOnList(made);
    } finally {
      if (!made.over) await made.hold?.letGo(made.done);
      restructuring.delete(ref);
    }
    return reply(response);
  }

  /**
   * Edit gives a person's own `ops`, only while nothing is done. Accept and edit check the list against the Items as they are now
   * (`checkOps`; refused whole, with every reason) and carry it out (`carryOut`). Stop here ends it with what is done and records the rest
   * as text on the Item. On a host Scope Soup cannot write, nothing is done: the decision is recorded with the restructuring as text, for a
   * person to carry out. Reject starts the item over at triage, with the rejection passed on; once something is done it is refused, since
   * that would leave it without the decision.
   */
  async function decideOnList(made: ListDecision): Promise<Reply> {
    const { subject, shown, action, asked, onHost } = made;
    const ref = refKey(subject);
    const who = by().who;
    const no = (status: number, code: string, message: string): Reply => (response) => sendError(response, status, code, message);
    // What is done already, from the host too: written by another machine, before the store was rebuilt, or without its record.
    await options.syncNow?.();
    const waits = waitingList(subject, shown.id);
    if (!waits) return no(409, "NOT_PARKED", `${ref} does not wait for a decision on the proposed restructuring (any more): reload the item.`);
    const { proposed, isParked } = waits;
    const done = (made.done = doneOps(store.list<WorkItem>("work"), subject, proposed));
    if (listKey(proposed) !== listKey(shown)) return no(409, "PROPOSAL_CHANGED", `The restructuring proposed on ${ref} is not the one this page shows any more, so nothing was done. Reload the item and decide on the list as it is now.`);
    const question = `Proposed restructuring: ${proposed.reason}`;
    /** The decision is kept in the store too: not where the host has it in comments, nor when the log has an earlier press's or did not take this one. */
    let keepHere = !onHost;
    /**
     * Writes the decision where the question is: an answer comment, or a line in the Item's log. Before the job ends, so a write that fails
     * leaves it parked for another press, never an open question without its job. What it adds to the response, else what stopped it.
     */
    const decide = async (text: string, decision: "accepted" | "edited" | "rejected"): Promise<{ told: Record<string, unknown> } | { code: "ALREADY_ANSWERED" | "WRITE_REFUSED"; message: string }> => {
      const log = onHost ? undefined : metaOf(subject)?.write;
      try {
        if (onHost) await options.questions!.answer(subject, onHost, { answer: text, proposal: decision, by: who });
        if (!log?.appendLog) return { told: {} };
        // There already when its answer got lost on the way back.
        const read = store.get<WorkItem>(subject);
        if (read && restructuringDecided(read, proposed.id)) {
          keepHere = false;
          return { told: { logged: true } };
        }
        const line = await log.appendLog(subject, { kind: "answer", by: by(), fields: { answer: text, question, proposal: decision, ...(asked ? { to: asked.at, toBy: asked.by } : {}) } }, { onlyShared: true });
        return { told: { logged: true, shared: line.shared } };
      } catch (error) {
        options.onRefresh?.();
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof AlreadyAnswered) return { code: "ALREADY_ANSWERED", message };
        store.appendEvent({ kind: "orchestrator.host_write_failed", subject: ref, actor: who, data: { reason: `Could not write the decision on the restructuring of ${subject.id} on ${subject.host}: ${message}` } }, now().toISOString());
        return { code: "WRITE_REFUSED", message };
      }
    };
    /** Ends the restructuring: the answer kept here too (GitHub's and Jira's are read from their comments), `end` in the same transaction. */
    const settle = async (text: string, told: Record<string, unknown>, result: Record<string, unknown>, end: (at: string) => void): Promise<Reply> => {
      const at = now().toISOString();
      made.over = true;
      store.tx(() => {
        if (keepHere) addAnswer(store, { subject, answer: text, by: who, at, question });
        end(at);
      });
      await options.syncNow?.();
      options.onRefresh?.();
      return (response) => sendJson(response, 200, { recorded: true, ...result, ...told });
    };
    const refused = (problem: { code: "ALREADY_ANSWERED" | "WRITE_REFUSED"; message: string }, more = ""): Reply => no(problem.code === "ALREADY_ANSWERED" ? 409 : 400, problem.code, `${problem.message}${more}`);
    if (action === "reject") {
      if (done.length > 0) return no(409, "RESTRUCTURE_BEGUN", `A part of the restructuring of ${ref} is done already: accept it to finish it, or Stop here to end it with what is done.`);
      const text = `Rejected the proposed restructuring of the item (${proposed.ops.map((op) => opWords(proposed.ops, op)).join("; ")}; it was proposed because: ${proposed.reason}). Do not propose it again.`;
      const decided = await decide(text, "rejected");
      if ("code" in decided) return refused(decided);
      const result: Record<string, unknown> = {};
      return settle(text, decided.told, result, (at) => void (result.released = isParked ? releaseJob(store, subject, who, at, `${who} rejected the proposed restructuring.`) : false));
    }
    if (action === "stop") {
      // Ends it with what is done: the rest is for a person, as text on the Item.
      if (done.length === 0) return no(409, "NOTHING_DONE", `Nothing of the restructuring of ${ref} is done yet: reject it instead.`);
      const rest = restructuringText(subject, proposed, done);
      const count = `${done.length} of ${proposed.ops.length} operations done (${done.map((each) => `${opWords(proposed.ops, proposed.ops[each.op]!)}${each.made ? ` as ${each.made.id}` : ""}`).join("; ")})`;
      const reason = `${who} stopped the restructuring with ${count}: carry out the rest by hand.`;
      const text = `Stopped the proposed restructuring with ${count}. Scope Soup does nothing more of it: carry out the rest by hand.\n\n${rest}`;
      const decided = await decide(text, "accepted");
      if ("code" in decided) return refused(decided);
      return settle(text, decided.told, { stopped: true, text: rest }, (at) => endRestructuring(store, subject, "stopped", who, at, reason));
    }
    let edited: RestructureOp[] | undefined;
    if (action === "edit") {
      // Once something is done the restructuring is fixed: an edit would be silently set aside, so it is refused.
      if (done.length > 0) return no(409, "RESTRUCTURE_BEGUN", `A part of the restructuring of ${ref} is done already, so it can no longer be edited: Accept finishes it, or Stop here ends it with what is done.`);
      const read = asOps(made.ops);
      if ("problem" in read) return no(400, "BAD_FIELD", read.problem);
      edited = read.ops;
    }
    const decision = action === "edit" ? "edited" : "accepted";
    const changes = action === "edit" ? " with changes" : "";
    const writer = restructureHost(subject);
    if (!writer) {
      const chosen = { ...proposed, ops: edited ?? proposed.ops };
      const listed = restructuringText(subject, chosen);
      const text = `Accepted the proposed restructuring${changes}. Scope Soup did nothing (the host is read-only here): carry it out by hand.\n\n${listed}`;
      const decided = await decide(text, decision);
      if ("code" in decided) return refused(decided);
      return settle(text, decided.told, { byHand: true, text: listed }, (at) => endRestructuring(store, subject, "by-hand", who, at, `${who} accepted the restructuring (${opsWords(chosen.ops)}). Scope Soup cannot write to this host: carry it out by hand.`));
    }
    const plan: Restructuring = { ...proposedOf(proposed), ops: edited ?? proposed.ops, done };
    // In the turn for links: no link request of this board plans or writes in between.
    const problem = await inLinkTurn(() => carryOut(subject, plan, edited, writer, made.hold)).catch(linkFailure);
    made.done = plan.done!;
    if (problem) {
      options.onRefresh?.();
      return no(problem.status, problem.code, problem.message);
    }
    const lines = plan.ops.map((op, index) => {
      const item = plan.done!.find((each) => each.op === index)?.made;
      return `${opWords(plan.ops, op)}${item ? ` (${item.id})` : ""}`;
    }).join("; ");
    const text = `Accepted the proposed restructuring${changes}: ${lines}.`;
    // Everything is done; the decision goes last, so pressing again after a failure only posts it. One that is there already ends it too.
    const decided = await decide(text, decision);
    const gone = plan.ops.some((op) => op.op === "close" && refKey(opRef({ subject, done: plan.done! }, plan.ops, op.item)) === ref);
    const untold = "code" in decided && decided.code === "WRITE_REFUSED";
    // A close in the log ended the question with the Item, so no page offers another press: it is over without its decision (#390).
    if (untold && (onHost || !gone)) return refused(decided, " The restructuring is done: accept again to write the decision.");
    if (untold) keepHere = false;
    return settle(text, "told" in decided ? decided.told : untold ? { logged: false, problem: decided.message } : {}, { created: plan.done!.flatMap((each) => (each.made ? [refKey(each.made)] : [])) }, (at) => endRestructuring(store, subject, gone ? "closed" : "done", who, at, `Restructured: ${lines}.`));
  }

  /** The restructuring (`id`, or any) as it waits on the Item now, in the job parked on it here or as an open question; nothing once it is over. */
  function waitingList(subject: Ref, id?: string): { proposed: Restructuring; isParked: boolean } | undefined {
    const kept = restructuringOf(loadJobs(store)[refKey(subject)]);
    const item = store.get<WorkItem>(subject);
    const proposed = item ? restructuringNow(item, kept) : kept;
    return proposed && (id === undefined || proposed.id === id) ? { proposed, isParked: kept !== undefined } : undefined;
  }

  /**
   * Carries out what is left of an accepted restructuring, in the order of `checkOps`' plan; each operation is recorded (in `plan.done` and the job)
   * once it is written. Every Item it edits is read from the host before the check, so nothing is written when one's text is not the one the
   * edit was made on, and again just before its own write. Returns what stopped it: nothing is undone, and accepting again goes on from there.
   */
  async function carryOut(subject: Ref, plan: Restructuring, edited: RestructureOp[] | undefined, writer: RestructureHost, hold: RestructureHold | undefined): Promise<LinkProblem | null> {
    const who = by().who;
    const { ops } = plan;
    const at = (): string => now().toISOString();
    // Asked again in the turn for links: a move on this board may have ended it.
    if (!waitingList(subject, plan.id)) return { status: 409, code: "NOT_PARKED", message: `${refKey(subject)} does not wait for a decision on the proposed restructuring (any more): reload the item.` };
    /** The Item as the host has it now, into the store as well, where the check and the links are planned. */
    const read = async (ref: Ref): Promise<WorkItem | null> => {
      const item = writer.read ? await writer.read(ref) : store.get<WorkItem>(ref);
      if (item && writer.read) store.put(item, "sync", at());
      return item;
    };
    const refOf = (name: string): Ref => opRef({ subject, done: plan.done ?? [] }, ops, name);
    let checked: ReturnType<typeof checkOps>;
    try {
      // Made by another machine, and not listed here yet.
      for (const { made } of plan.done ?? []) if (made && !store.get<WorkItem>(made)) await read(made);
      for (const [index, op] of ops.entries()) if (op.op === "edit" && !plan.done?.some((each) => each.op === index) && store.get<WorkItem>(refOf(op.item))) await read(refOf(op.item));
      checked = checkOps(ops, await structureNow(subject, ops, plan.done ?? [], true));
    } catch (error) {
      return { status: 502, code: "CHECK_FAILED", message: `Nothing was written: ${subject.host} could not be read. ${error instanceof Error ? error.message : String(error)}` };
    }
    if ("problems" in checked) return { status: 409, code: "RESTRUCTURE_REFUSED", message: `The restructuring cannot be carried out as it stands; nothing was written now. ${checked.problems.map((each) => `${each.op + 1}. ${each.why}`).join(" ")}` };
    // The person's own version is shared before anything of it is written, so another machine never goes on with triage's.
    const unshared = edited && (await hold?.tell([], edited));
    if (unshared) return unshared;
    acceptRestructuring(store, subject, edited, plan.done ?? [], who, at());
    const soFar = (): string => `${plan.done?.length ?? 0} of ${ops.length} operations are done`;
    /** Before each write (`keep`), and after the links and each close, which the Items do not show as this list's (`tell`): why this machine must stop, if it must. */
    const lost = async (how: "keep" | "tell" = "keep"): Promise<LinkProblem | null> => {
      const why = await hold?.[how](plan.done ?? []);
      return why ? { ...why, message: `${why.message} ${soFar()}.` } : null;
    };
    const record = (done: DoneOp[]): void => {
      plan.done = [...(plan.done ?? []), ...done].sort((a, b) => a.op - b.op);
      recordDone(store, subject, plan, done, who, at());
    };
    const stopped = (index: number, why: unknown, next = "Accept again to finish (nothing is done twice), or Stop here to end it with what is done."): LinkProblem => ({
      status: 502, code: "RESTRUCTURE_INCOMPLETE",
      message: `${soFar()}; "${opWords(ops, ops[index]!)}" failed: ${(why instanceof Error ? why.message : String(why)).replace(/[.\s]+$/, "")}. ${next}`,
    });
    // On the meta branch the text is kept as given; elsewhere it is made inert (edits by `hostEdit` itself, but for the title).
    const meta = metaOf(subject) !== undefined;
    const inert = (text: string): string => withoutMarkers(meta ? text : inertText(text));
    const via = `restructuring of ${subject.id}`;
    const label = options.aiLabel?.();
    const lane = store.get<WorkItem>(subject)?.backlog ? "backlog" : "todo";
    for (const { op: index, parent } of checked.plan.creates) {
      const op = ops[index]!;
      if (op.op !== "create") continue;
      const other = await lost();
      if (other) return other;
      try {
        if (meta) metaWrites++;
        else hostWrites++;
        const { work: made, shared, problem } = await writer.write.createWork!(newWork(op, { subject, id: plan.id, inert, lane, by: by(), ...(parent ? { parent: refOf(parent) } : {}), ...(plan.carried ? { carried: plan.carried } : {}), ...(writer.verificationInBody ? { verificationInBody: true } : {}), ...(writer.issueNumbers ? { issueNumbers: true } : {}), ...(label ? { label } : {}) }), { onlyShared: true });
        // Recorded before anything else, so it is never made twice. A parent the host did not take is written with the links.
        record([{ op: index, made }]);
        if (shared === "pending") return stopped(index, waits(made, problem));
        await read(made);
      } catch (error) {
        return stopped(index, error);
      }
    }
    for (const index of checked.plan.edits) {
      const op = ops[index]!;
      if (op.op !== "edit") continue;
      const other = await lost();
      if (other) return other;
      const ref = refOf(op.item);
      try {
        const current = await read(ref);
        if (!current) return stopped(index, `${ref.id} is not an Item on ${ref.host} any more`);
        const stands = editStands(current, op);
        if (stands === "changed") return stopped(index, `the text of ${ref.id} changed meanwhile, and the newer text is not overwritten`);
        if (stands === "open") {
          const patch: WorkPatch = { ...(op.title !== undefined ? { title: inert(op.title) } : {}), ...(op.description !== undefined ? { body: withoutMarkers(op.description) } : {}), ...(op.verification !== undefined ? { verification: withoutMarkers(op.verification) } : {}) };
          await writeFields(ref, patch, [...(op.title !== undefined ? ["title"] : []), ...(op.description !== undefined ? ["description"] : []), ...(op.verification !== undefined ? ["verification"] : [])], via, { onlyShared: true });
          const after = await read(ref);
          if (!after || !hasWords(after, op)) return stopped(index, `${ref.id} does not show the new text; it may have been changed at the same moment`);
        }
        record([{ op: index }]);
      } catch (error) {
        return stopped(index, error);
      }
    }
    const { links } = checked.plan;
    if (links.length > 0) {
      const other = await lost();
      if (other) return other;
      const planned = planOpLinks(subject, ops, links, plan.done ?? [], store.list<WorkItem>("work"));
      if ("why" in planned) return stopped(planned.op, planned.why);
      const failed = await writeParents(planned.parents, who, subject, { onlyShared: true });
      if (failed) return stopped(links.find((index) => (ops[index] as { type?: string }).type === "parent")!, failed.message);
      const unlinked = await writeLinks(planned.links, who, subject, { onlyShared: true });
      if (unlinked) return stopped(links.find((index) => (ops[index] as { type?: string }).type !== "parent")!, unlinked.message);
      record(links.map((op) => ({ op })));
      const untold = await lost("tell");
      if (untold) return untold;
    }
    for (const index of checked.plan.closes) {
      const op = ops[index]!;
      if (op.op !== "close") continue;
      const own = refKey(refOf(op.item)) === refKey(subject);
      try {
        // Asked again: work may have started on it while the rest was written.
        const item = store.get<WorkItem>(refOf(op.item));
        const held = item && (workedOn()(item) ?? (await workLeft(item.ref, true)));
        if (held) return stopped(index, held);
        const other = await lost();
        if (other) return other;
        try {
          await writeFields(refOf(op.item), { state: "abandoned", ...(op.duplicateOf ? { duplicateOf: refOf(op.duplicateOf) } : {}) }, ["state", ...(op.duplicateOf ? ["duplicate of"] : [])], via, { onlyShared: true });
        } catch (error) {
          // The close of the Item itself, made though its answer was lost, takes the question off the page: nobody could press again.
          if (!own) throw error;
          if ((await read(subject).catch(() => null))?.state !== "abandoned") {
            // The meta branch took back its own copy of a close that may have landed: only the next fetch shows it.
            return meta && error instanceof WriteLater ? stopped(index, error, "It may be done already: reload when the connection is back, and accept again only if the restructuring is still offered.") : stopped(index, error);
          }
        }
        record([{ op: index }]);
        const untold = await lost("tell");
        // That the others could not be told stops nothing after the close of the Item itself, the last operation.
        if (untold && !(own && untold.code === "NOT_SHARED")) return untold;
      } catch (error) {
        return stopped(index, error);
      }
    }
    return null;
  }

  /**
   * Where the board's New item files: the items host (meta branch), else the issue host Scope Soup writes to (GitHub or Jira with writes
   * on, the host whose Items the board edits), as `item new` does there (#459).
   */
  function newItemsHost(): { host: string; write: WritePort } | undefined {
    if (items?.write.createWork) return items;
    const edits = options.hostEdit?.host;
    return edits ? (options.restructure ?? []).find((each) => each.host === edits && each.write.createWork !== undefined) : undefined;
  }

  /** The host this item's restructuring is carried out on: the one the item lives on, when Scope Soup may write items there. */
  function restructureHost(subject: Ref): RestructureHost | undefined {
    const writable = metaOf(subject)?.write.editWork !== undefined || options.hostEdit?.host === subject.host;
    return writable ? (options.restructure ?? []).find((each) => each.host === subject.host && each.write.createWork !== undefined) : undefined;
  }

  /** A list given as a list or as one comma-separated text. Null when it is neither. */
  function list(value: unknown): string[] | null {
    const parts = typeof value === "string" ? value.split(",") : Array.isArray(value) && value.every((each) => typeof each === "string") ? (value as string[]) : null;
    return parts === null ? null : parts.map((each) => each.trim()).filter(Boolean);
  }

  /** An item named by its id (`A-1`) or its ref key (`metaBranch:work:A-1`), on the items host. */
  const itemRef = (name: string): Ref => ({ host: items!.host, kind: "work", id: name.startsWith(`${items!.host}:work:`) ? name.slice(items!.host.length + 6) : name });

  async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
    const body: unknown = JSON.parse(await readBody(request, 256 * 1024));
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("The body is not a JSON object.");
    return body as Record<string, unknown>;
  }

  /** The request's JSON body, or undefined after answering 400 BAD_BODY: the caller then just returns. */
  async function jsonBody<T = Record<string, unknown>>(request: IncomingMessage, response: ServerResponse, read: (request: IncomingMessage) => Promise<T> = readJson as unknown as (request: IncomingMessage) => Promise<T>): Promise<T | undefined> {
    try {
      return await read(request);
    } catch (error) {
      sendError(response, 400, "BAD_BODY", error instanceof Error ? error.message : "The body is not JSON.");
      return undefined;
    }
  }

  /** Writes, then brings the store up to date so the answer and the board show the write. */
  async function written(response: ServerResponse, done: WriteOutcome, message?: string): Promise<void> {
    await options.syncNow?.();
    return sendJson(response, 200, { ref: refKey(done.work), shared: done.shared, conflict: done.conflict, ...(done.problem ? { problem: done.problem } : {}), ...(message ? { message } : {}) });
  }

  /**
   * The item commands of a person (`src/items`): `{ as, ... }` names who (else the board's picked person). The same rules as the command
   * line on the meta ref; the server adds what only it knows: a session running on the item.
   */
  async function person(request: IncomingMessage, response: ServerResponse, verb: "claim" | "handback" | "release" | "assign"): Promise<void> {
    const write = items?.write;
    if ((!items || !write || !items.work) && !options.jiraItems) return sendError(response, 403, "READ_ONLY", "Items cannot be written here: the project's host is read-only.");
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    // The State menu sends the stamp its page read (`itemStamp`): an Item changed since is refused rather than taken from under someone.
    if (body.seen !== undefined && typeof body.id === "string") {
      const seenWork = workByKey(body.id);
      const changed = seenWork ? changedSince(seenWork, body.seen) : undefined;
      if (changed) return sendError(response, 409, "CHANGED", changed);
    }
    if (typeof body.id === "string" && holdHost(body.id) === "jira") return jiraHold(response, verb, options.jiraItems!, body);
    if (!items || !write || !items.work) return sendError(response, 403, "READ_ONLY", "Items cannot be written here: the project's host is read-only.");
    // The item commands say who with `as`; the board's buttons with its picked person.
    const who = (typeof body.as === "string" ? body.as.trim() : "") || picked() || "";
    const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);
    if (who === "" || who.length > 100 || typeof body.id !== "string") return sendError(response, 400, "BAD_FIELD", 'Give { "id": "A-1", "as": "the person" }.');
    const backend: Backend = {
      kind: "metaBranch", host: items.host, ...(options.machine ? { machine: options.machine } : {}), who, work: items.work, write, now,
      mainBranch: remoteNames().mainBranch, ...(options.branches ? { branches: options.branches } : {}),
    };
    try {
      const ref = { host: items.host, kind: "work" as const, id: itemRef(body.id).id };
      if (verb === "claim") {
        const running = sessionRunning(ref);
        if (running) throw new Refused(running);
        const from = text(body.from);
        const done = await claimItem(backend, ref.id, from ? { from } : {});
        if (done.movedToTodo) store.appendEvent({ kind: "person.moved", subject: refKey(done.ref), actor: who, data: { to: "todo", reason: `${done.ref.id} moved from Backlog to To do: ${who} took it.`, via: "board" } }, now().toISOString());
        return written(response, { work: done.ref, shared: done.shared, conflict: false }, done.message);
      }
      if (verb === "assign") {
        // Given to someone, as their claim made on their behalf (#370): any name, also one who never used Scope Soup.
        const to = text(body.to)?.trim();
        if (!to || to.length > 100) throw new Refused('Give { "id": "A-1", "to": "the person" }.');
        const running = sessionRunning(ref);
        if (running) throw new Refused(running);
        const done = await assignItem(backend, ref.id, { id: to });
        store.appendEvent({ kind: "person.assigned", subject: refKey(done.ref), actor: who, data: { to, reason: done.message, via: "board" } }, now().toISOString());
        return written(response, { work: done.ref, shared: done.shared, conflict: false }, done.message);
      }
      if (verb === "handback") {
        // No branch or commit is given: Scope Soup reads the Item's branch from the remote.
        const note = text(body.note);
        const done = await handBackItem(backend, ref.id, note ? { note } : {});
        if (done.movedToTodo) store.appendEvent({ kind: "person.moved", subject: refKey(done.ref), actor: who, data: { to: "todo", reason: `${done.ref.id} moved from Backlog to To do: ${who} handed it back.`, via: "board" } }, now().toISOString());
        return written(response, { work: done.ref, shared: done.shared, conflict: false }, done.message);
      }
      const note = text(body.note);
      const done = await releaseItem(backend, ref.id, note);
      return written(response, { work: done.ref, shared: done.shared, conflict: false }, done.message);
    } catch (error) {
      if (error instanceof Refused) return sendError(response, 409, "REFUSED", error.message);
      return sendError(response, 400, "WRITE_REFUSED", error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * The board's buttons on a Jira Item, for the picked person (or `as`), through the server's token: the same rules as the item
   * commands on Jira. The person is the Jira account the picked name is (`JiraBoard.person`). Jira says only that the server's
   * account wrote, so the hand-back's comment and property and a release's comment name the person, and so does an event here.
   */
  async function jiraHold(response: ServerResponse, verb: "claim" | "handback" | "release" | "assign", board: JiraBoard, body: Record<string, unknown>): Promise<void> {
    const who = (typeof body.as === "string" ? body.as.trim() : "") || picked() || "";
    if (who === "" || who.length > 100 || typeof body.id !== "string") return sendError(response, 400, "BAD_FIELD", 'Give { "id": "DEMO-1" } and pick who you are at the top of the board.');
    const note = typeof body.note === "string" && body.note.trim() !== "" ? body.note : undefined;
    try {
      const ref = itemRefOn({ kind: "jira", host: board.host }, body.id);
      if (verb === "claim" || verb === "assign") {
        const running = sessionRunning(ref);
        if (running) throw new Refused(running);
      }
      // To claim the name must be a Jira account. A name Jira does not know may release another's hold, and is refused a hand-back
      // by the rules (it holds nothing); unless it is the holder's display name, which then cannot be told apart.
      const item = (await board.work.getWork(ref)) ?? undefined;
      const resolved = await board.resolve(who, item);
      const holderName = item?.holder && item.holder.actor.name.trim().toLowerCase() === who.toLowerCase();
      if ("why" in resolved && (resolved.hard || verb === "claim" || (verb === "handback" && holderName))) throw new Refused(resolved.why);
      const known = "person" in resolved ? resolved.person : undefined;
      const person = known ?? { id: who, name: who };
      const { mainBranch } = remoteNames();
      const backend: Backend = { ...board.backend(person), mainBranch, ...(options.branches ? { branches: options.branches } : {}) };
      // Given to someone on Jira (#370): the person must be one Jira can assign, named by account id, user name or display name.
      let to: { id: string; name: string } | undefined;
      if (verb === "assign") {
        const named = typeof body.to === "string" ? body.to.trim() : "";
        if (named === "" || named.length > 100) throw new Refused('Give { "id": "DEMO-1", "to": "the person" }.');
        const found = await board.resolve(named, undefined);
        if ("why" in found) throw new Refused(/^Jira could not say/.test(found.why) ? found.why : `"${named}" is not a person Jira can assign ${ref.id} to: name them by their name on Jira (or their account id on Cloud, their user name on Data Center).`);
        to = found.person;
      }
      const done = verb === "claim" ? await claimItem(backend, ref.id) : verb === "handback" ? await handBackItem(backend, ref.id, note ? { note } : {}) : verb === "assign" ? await assignItem(backend, ref.id, to!) : await releaseItem(backend, ref.id, note);
      const kind = verb === "claim" ? "person.claimed" : verb === "handback" ? "person.handed_back" : verb === "assign" ? "person.assigned" : "person.released";
      store.appendEvent({ kind, subject: refKey(ref), actor: who, data: { reason: done.message, via: "board", ...(known ? { account: known.id } : {}), ...(to ? { to: to.id } : {}), ...(note ? { note } : {}) } }, now().toISOString());
      return written(response, { work: done.ref, shared: done.shared, conflict: false }, done.message);
    } catch (error) {
      if (error instanceof Refused) return sendError(response, 409, "REFUSED", error.message);
      return sendError(response, 400, "WRITE_REFUSED", error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Which host an item the hold calls name is on: by its ref key (`jira:work:DEMO-1`, `metaBranch:work:A-1`); a bare id is on the
   * items host when there is one, else on Jira.
   */
  function holdHost(id: string): "jira" | "items" | undefined {
    const jira = options.jiraItems;
    if (jira && id.startsWith(`${jira.host}:work:`)) return "jira";
    if (items && id.startsWith(`${items.host}:work:`)) return "items";
    return items ? "items" : jira ? "jira" : undefined;
  }

  /** The project's remote and main branch, for the words and commands; the usual names when the configuration cannot be read. */
  function remoteNames(): { remote: string; mainBranch: string } {
    try {
      return options.branches?.names() ?? { remote: "origin", mainBranch: "main" };
    } catch {
      return { remote: "origin", mainBranch: "main" };
    }
  }

  /** Why a person cannot claim the item: a session of Scope Soup's runs on it (only the server knows). */
  function sessionRunning(ref: Ref): string | undefined {
    const job = loadJobs(store)[refKey(ref)];
    return job && sessionIdOf(job) ? `${ref.id} has its ${stepAt(job)} session running now. Scope Soup stops nothing that runs: pause Scope Soup on the board, or wait for the session to end.` : undefined;
  }

  /**
   * The hold buttons on an Item page, for the board's person, with the same rules as the item commands (`src/items`). None on
   * an Item that is over, or where items cannot be written.
   */
  async function holdButtons(work: WorkItem | undefined): Promise<ItemPage["hold"]> {
    if (!work || work.state === "done" || work.state === "abandoned") return undefined;
    const jira = options.jiraItems && work.ref.host === options.jiraItems.host ? options.jiraItems : undefined;
    if (!jira && (!items?.work || !items.write.appendLog || work.ref.host !== items.host)) return undefined;
    const at = now();
    const who = picked();
    const pick = "Pick who you are at the top of the board first.";
    const action = (why: string | undefined) => (why === undefined ? {} : { why });
    // Jira: who the picked name is there (`JiraBoard.resolve`); a name that may not act at all gets only a Claim that says why.
    const resolved = jira && who ? await jira.resolve(who, work) : undefined;
    if (resolved && "why" in resolved && resolved.hard) return { claim: { why: resolved.why } };
    const person = resolved && "person" in resolved ? resolved.person : undefined;
    const me = jira ? { kind: "jira" as const, who: person?.id ?? who ?? "", name: person?.name ?? who ?? "" } : { kind: "metaBranch" as const, who: who ?? "" };
    const mine = who !== undefined && holdsIt(me, work, at);
    const hold: NonNullable<ItemPage["hold"]> = {};
    if (!mine) hold.claim = action(!who ? pick : sessionRunning(work.ref) ?? whyNotClaim(me, work, at, true) ?? (resolved && "why" in resolved ? resolved.why : undefined));
    else {
      hold.handBack = action(whyNotHandBack(me, work, at, true) ?? (options.branches ? undefined : "Scope Soup cannot read the project's remote here (it runs without a project), so it cannot read the branch to hand it back."));
      const name = workBranch(work.ref);
      const { remote, mainBranch } = remoteNames();
      hold.branch = { name, remote, mainBranch, ...branchCommands(name, remote, mainBranch) };
    }
    if (work.holder && !work.holder.actor.bot && whyNotRelease(work, at) === undefined) hold.release = action(who ? undefined : pick);
    // Give it to anyone (#370): the people Scope Soup knows, and on Jira the people it can assign; any other name may be typed.
    const people = jira ? await jira.people().catch(() => []) : knownPeople(store.list<WorkItem>("work"), loadAnswers(store)).map((name) => ({ id: name, name }));
    hold.assign = { ...action(!who ? pick : sessionRunning(work.ref) ?? whyNotAssign(work, at)), people };
    return hold;
  }

  /**
   * What an Item's page and the board's drag both read to say where it may go (the State menu's inputs): the hold buttons, the
   * State menu's moves, and the machine that runs its work with the newest pick requested of it (#156).
   */
  async function menuParts(snapshot: ReturnType<typeof loadSnapshot>, page: ItemPage) {
    const work = snapshot.works.find((each) => refKey(each.ref) === refKey(page.item.ref));
    const ours = items !== undefined && page.item.ref.host === items.host;
    const hold = ours || page.item.ref.host === options.jiraItems?.host ? await holdButtons(work) : undefined;
    const moves = work ? moveWhys(moveInput(work, page.lane)) : undefined;
    const elsewhere = work ? workElsewhere(work) : undefined;
    const request = work ? lastRequest(refKey(work.ref)) : undefined;
    const remote = elsewhere || request
      ? { remote: { ...(elsewhere ? { machine: elsewhere } : {}), ...(request ? { request: { who: request.who, at: request.at, for: request.for, steps: request.steps, state: request.state, ...(request.answer?.why ? { why: request.answer.why } : {}) } } : {}) } }
      : {};
    return { hold, moves, elsewhere, remote };
  }

  /** Why `parent` cannot be the parent of `item` (it is the Item itself, or one of its sub-items), or null when it can (#365). */
  function parentLoop(item: Ref, parent: Ref, works: readonly WorkItem[] = store.list<WorkItem>("work")): string | null {
    if (refKey(item) === refKey(parent)) return `${item.id} cannot be its own parent.`;
    return parentLoops(item, parent, works) ? `${parent.id} cannot be the parent of ${item.id}: it is one of ${item.id}'s own children or their children, so the two would be under each other.` : null;
  }

  /** The Item a person names (`12`, `#12`, `A-3` or a ref key), on `subject`'s host; undefined when the store has none. */
  function namedWork(subject: Ref, name: string): WorkItem | undefined {
    const id = idNamed(subject, name);
    return id ? (store.get<WorkItem>({ host: subject.host, kind: "work", id }) ?? undefined) : undefined;
  }

  /** An Item the store does not have, by its ref only: the other end of a link that is taken away. */
  function unknownWork(ref: Ref): WorkItem {
    return { ref, title: ref.id, state: "todo", hostState: "", labels: [], blockedBy: [], openChildren: 0, updatedAt: "" };
  }

  /** The id of the Item a person names on `subject`'s host (`12`, `#12`, `A-3` or a ref key). */
  function idNamed(subject: Ref, name: string): string {
    const trimmed = name.trim();
    return trimmed.startsWith(`${subject.host}:work:`) ? trimmed.slice(subject.host.length + 6) : trimmed.replace(/^#/, "");
  }

  /**
   * The link types the host of an Item keeps (#368): every type where Scope Soup writes the Items itself (meta branch); on another host
   * with writes on, Blocked by (and its other side, Blocks: GitHub's dependencies, Jira's links), the types it has links for, and the
   * others in Scope Soup's records of it; none on a read-only host. The others are kept in Scope Soup's own record, on this machine.
   */
  function linkKeeps(ref: Ref): LinkType[] {
    if (metaOf(ref)?.write.editWork) return [...LINK_TYPES];
    if (options.hostEdit && ref.host === options.hostEdit.host) return ["blockedBy", "blocks", ...(options.hostEdit.links ?? []), ...(options.hostEdit.logsLinks ?? [])];
    return [];
  }

  /** Writes fields of an Item where it can be: the meta branch with an `edited` line, or the host through `hostEdit` (which logs itself). */
  /** A write that could be neither shared nor taken back. */
  const waits = (ref: Ref, problem = "the push did not land"): string => `${ref.id} is written here, and the other machines get it with the next push that lands: ${problem}`;

  async function writeFields(ref: Ref, patch: WorkPatch, changed: string[], via?: string, how: SharedWrite = {}): Promise<void> {
    const write = metaOf(ref)?.write;
    if (write?.editWork) {
      metaWrites++;
      const done = await write.editWork(ref, patch, how);
      if (how.onlyShared && done.shared === "pending") throw new Error(waits(ref, done.problem));
      if (write.appendLog) await write.appendLog(done.work, { kind: "edited", by: by(), fields: { changed, ...(patch.state ? { state: patch.state } : {}), ...(via ? { via } : {}) } });
      return;
    }
    if (options.hostEdit && ref.host === options.hostEdit.host) {
      hostWrites++;
      if (!(await options.hostEdit.edit(ref, patch))) throw new Error(`${ref.id} cannot be written on ${ref.host}.`);
      return;
    }
    throw new Error(`writes to ${ref.host} are off.`);
  }

  /**
   * The turn link changes take, one at a time (read what is shared, plan, write): `inLinkTurn` runs `work` once the ones before it are
   * done, and answers only once a sync that began after its write is done, so the page and the tick see it (#377). A turn that wrote on
   * the meta branch syncs before the next turn plans, since the plan reads the store; turns through `hostEdit` read their Items back
   * themselves and share the sync after them (`syncSince`). A turn that wrote nothing does not sync after it. The writes are counted, and
   * a turn compares the counts from its start with those from its end, so no other sync can clear the sign of its write. Host calls time
   * out in the clients, so no turn waits for good.
   */
  let linkTurn: Promise<unknown> = Promise.resolve();
  let metaWrites = 0;
  let hostWrites = 0;
  let syncing: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  function runSync(): Promise<void> {
    const done = (async () => {
      try {
        await options.syncNow?.();
      } catch {
        // The poll reads it at its next cycle.
      }
    })();
    void done.then(() => {
      if (syncing === done) syncing = null;
    });
    return done;
  }
  /** A sync that begins now, or after the one running: callers that come while one runs share the next. */
  function syncSince(): Promise<void> {
    if (queued) return queued;
    if (!syncing) return (syncing = runSync());
    queued = syncing.then(() => {
      queued = null;
      return (syncing = runSync());
    });
    return queued;
  }
  /** A turn that failed before it could say why (`writeLinks` says a host's refusal itself). */
  const linkFailure = (error: unknown): LinkProblem => ({ status: 502, code: "WRITE_FAILED", message: `The links could not be written: ${error instanceof Error ? error.message : String(error)}` });
  /**
   * What the other machines shared, read into the store before a ring of waits is looked for (#390). A remote that does not answer
   * in time, or a sync that waits for it, holds nobody up: the plan is made on what is here.
   */
  async function readShared(): Promise<void> {
    const fetchShared = options.items?.work?.fetch;
    if (!fetchShared) return;
    const read = fetchShared().catch(() => undefined).then(syncSince);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([read, new Promise<void>((done) => (timer = setTimeout(done, options.fetchWithinMs ?? FETCH_WITHIN_MS)))]);
    clearTimeout(timer);
  }
  async function inLinkTurn<T>(work: () => Promise<T>): Promise<T> {
    let wrote = false;
    let synced = false;
    const turn = linkTurn.then(async () => {
      await readShared();
      const metaBefore = metaWrites;
      const hostBefore = hostWrites;
      try {
        return await work();
      } finally {
        wrote = metaWrites !== metaBefore || hostWrites !== hostBefore;
        if (metaWrites !== metaBefore) {
          await syncSince();
          synced = true;
        }
      }
    });
    linkTurn = turn.catch(() => undefined);
    try {
      return await turn;
    } finally {
      if (wrote && !synced) await syncSince();
    }
  }

  /**
   * The link changes of one request, planned against one read of the store (#368): each Item's links as kept (its header blockers, its
   * own blockers from its log on the meta branch, and per other type the Items, on the host or in Scope Soup's record) before and after
   * the changes, in order. A change that cannot be made (`refused`) is left out, and the others are planned on without it: a blocker
   * that would make a ring of waits (#168, with the blockers planned so far), one on a host with writes off, the undoing of a
   * host's close as a duplicate. Related and Conflicts with read the same from both Items: an add that is there from the other Item
   * changes nothing, and a remove takes it from whichever Item has it. Who made an added link is in `made`.
   */
  function planLinks(changes: readonly LinkChange[], parents: readonly ParentChange[] = [], read: readonly WorkItem[] = store.list<WorkItem>("work")): LinkPlan {
    // Without the parents the same request takes away: an edit of a Parent link into Blocked by the same Item makes no ring.
    const works = read.map((work) => (parents.some((each) => each.op === "remove" && sameRef(each.child.ref, work.ref) && work.parent && sameRef(work.parent, each.parent.ref)) ? withParent(work, null) : work));
    const stored = readLinks(store);
    const byKey = new Map(works.map((work) => [refKey(work.ref), work]));
    const slots = new Map<string, LinkSlots>();
    const slotOf = (ref: Ref): LinkSlots | undefined => {
      const key = refKey(ref);
      const known = slots.get(key);
      if (known) return known;
      const work = byKey.get(key);
      if (!work) return undefined;
      const header = work.headerBlockedBy ?? work.blockedBy;
      const keeps = linkKeeps(work.ref);
      const lists = {} as Record<KeptLinkType, Ref[]>;
      for (const type of KEPT_LINK_TYPES) {
        const onHost = (work.links ?? []).filter((link) => link.type === type).map((link) => link.item);
        if (type === "duplicateOf" && work.duplicateOf && !onHost.some((each) => sameRef(each, work.duplicateOf!))) onHost.push(work.duplicateOf);
        lists[type] = keeps.includes(type) ? onHost : stored.filter((link) => link.kept === "scopesoup" && link.from === key && link.type === type).map((link) => refOf(link.to));
      }
      const own = work.blockedBy.filter((each) => !header.some((other) => sameRef(other, each)));
      const was = { header: [...header], own, lists };
      const slot: LinkSlots = { work, was, now: { header: [...header], own: [...own], lists: Object.fromEntries(KEPT_LINK_TYPES.map((type) => [type, [...lists[type]]])) as Record<KeptLinkType, Ref[]> } };
      slots.set(key, slot);
      return slot;
    };
    const has = (slot: LinkSlots | undefined, type: KeptLinkType | "blockedBy", to: Ref): boolean =>
      !!slot && (type === "blockedBy" ? [...slot.now.header, ...slot.now.own] : slot.now.lists[type]).some((each) => sameRef(each, to));
    const made = new Map<string, { by?: string; reason?: string }>();
    const refused: { change: LinkChange; problem: LinkProblem }[] = [];
    for (const change of changes) {
      let kept = keptAs(change.subject.ref, change.type, change.other.ref);
      if (kept.type === "related" || kept.type === "conflictsWith") {
        const here = has(slotOf(kept.from), kept.type, kept.to);
        const there = has(slotOf(kept.to), kept.type, kept.from);
        if (change.op === "add" && there && !here) continue;
        if (change.op === "remove" && there && !here) kept = { from: kept.to, type: kept.type, to: kept.from };
      }
      const from = slotOf(kept.from);
      const words = `${kept.from.id} ${LINK_WORDS[kept.type]} ${kept.to.id}`;
      const refuse = (status: number, code: string, message: string): void => void refused.push({ change, problem: { status, code, message } });
      if (!from) {
        refuse(404, "ITEM_NOT_FOUND", `No item ${kept.from.id}.`);
        continue;
      }
      const onHost = linkKeeps(kept.from).includes(kept.type);
      const without = (list: Ref[]): Ref[] => list.filter((each) => !sameRef(each, kept.to));
      if (kept.type === "blockedBy") {
        if (!onHost) {
          refuse(403, "READ_ONLY", `Writes to ${kept.from.host} are off, so the blockers of ${kept.from.id} cannot be changed here.`);
          continue;
        }
        if (change.op === "remove") {
          from.now.header = without(from.now.header);
          from.now.own = without(from.now.own);
          continue;
        }
        if (has(from, "blockedBy", kept.to)) continue;
        const planned = works.map((work) => {
          const slot = slots.get(refKey(work.ref));
          return slot ? { ...work, blockedBy: [...slot.now.header, ...slot.now.own] } : work;
        });
        const to = planned.find((work) => sameRef(work.ref, kept.to));
        if (to && waitsThrough(to, kept.from, planned)) {
          refuse(409, "RING", `${kept.to.id} already waits on ${kept.from.id} (directly or through other Items): ${words} would make the two wait on each other for good.`);
          continue;
        }
        from.now.header = [...from.now.header, kept.to];
      } else if (change.op === "remove") {
        // A host's close as a duplicate (not a link Scope Soup wrote) is undone on the host only.
        const closedAs = !!from.work.duplicateOf && sameRef(from.work.duplicateOf, kept.to) && !(from.work.links ?? []).some((link) => link.type === "duplicateOf" && sameRef(link.item, kept.to));
        if (kept.type === "duplicateOf" && closedAs && !metaOf(kept.from)?.write.editWork) {
          refuse(400, "WRITE_REFUSED", `${kept.from.host} keeps ${kept.from.id} as closed as a duplicate of ${kept.to.id}; reopen it there to undo that.`);
          continue;
        }
        from.now.lists[kept.type] = without(from.now.lists[kept.type]);
        continue;
      } else if (kept.type === "duplicateOf") {
        from.now.lists.duplicateOf = [kept.to];
      } else if (!has(from, kept.type, kept.to)) {
        from.now.lists[kept.type] = [...from.now.lists[kept.type], kept.to];
      }
      made.set(`${refKey(kept.from)} ${kept.type} ${refKey(kept.to)}`, change.made ?? {});
    }
    return { slots: [...slots.values()], made, refused };
  }

  /**
   * Writes a plan (`planLinks`): each Item's changed fields in one write where its host keeps them (a newer `blocked` line in its log
   * for its own blockers, #298), then Scope Soup's record of who made each link added, and the links it keeps itself; a link that
   * was there before and after is left as it was. A host's refusal is said in an event about `about`, and stops the writes there.
   */
  async function writeLinks(plan: LinkPlan, who: string, about: Ref, how: SharedWrite = {}): Promise<LinkProblem | null> {
    const at = (): string => now().toISOString();
    const key = (ref: Ref): string => refKey(ref);
    const minus = (a: readonly Ref[], b: readonly Ref[]): Ref[] => a.filter((each) => !b.some((other) => sameRef(other, each)));
    for (const slot of plan.slots) {
      const ref = slot.work.ref;
      const keeps = linkKeeps(ref);
      // What changed, as adds and removes: the host applies them to the links it has when it writes, so a link this machine's store has
      // not read yet (another machine's, or one made on the host) is neither removed nor lost.
      const delta: LinkDelta = {};
      const changed: string[] = [];
      const note = (type: "blockedBy" | KeptLinkType, was: readonly Ref[], then: readonly Ref[]): void => {
        const add = minus(then, was);
        const remove = minus(was, then);
        if (add.length === 0 && remove.length === 0) return;
        delta[type] = { add, remove };
        changed.push(LINK_WORDS[type]);
      };
      note("blockedBy", slot.was.header, slot.now.header);
      for (const type of KEPT_LINK_TYPES) if (keeps.includes(type)) note(type, slot.was.lists[type], slot.now.lists[type]);
      const ownGone = minus(slot.was.own, slot.now.own).map((each) => each.id);
      try {
        if (changed.length > 0) await writeFields(ref, { links: delta }, changed, undefined, how);
        const ownLog = metaOf(ref)?.write.appendLog;
        if (ownGone.length > 0 && ownLog) {
          metaWrites++;
          // One of Scope Soup's own blockers, in the Item's log: a newer `blocked` line names the rest, read from the log as it is then.
          await ownLog(ref, {
            kind: "blocked", by: by(),
            fieldsFrom: (log) => {
              const lines = log.filter((line) => line.kind === "blocked");
              const had = lines.at(-1)?.fields.on;
              return { on: (Array.isArray(had) ? had : []).filter((id) => typeof id === "string" && !ownGone.includes(id)), after: lines.length };
            },
          }, how);
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        store.appendEvent({ kind: "orchestrator.host_write_failed", subject: key(about), actor: who, data: { reason: `Could not change the links of ${ref.id} on ${ref.host} (${changed.join(", ") || LINK_WORDS.blockedBy}): ${reason}` } }, at());
        return { status: 400, code: "WRITE_REFUSED", message: reason };
      }
      const lists: [KeptLinkType | "blockedBy", Ref[], Ref[]][] = [
        ["blockedBy", [...slot.was.header, ...slot.was.own], [...slot.now.header, ...slot.now.own]],
        ...KEPT_LINK_TYPES.map((type) => [type, slot.was.lists[type], slot.now.lists[type]] as [KeptLinkType, Ref[], Ref[]]),
      ];
      for (const [type, was, then] of lists) {
        const onHost = type === "blockedBy" || keeps.includes(type);
        for (const to of minus(was, then)) {
          dropLink(store, { from: key(ref), type, to: key(to) }, who, `${who} removed the link ${ref.id} ${LINK_WORDS[type]} ${to.id}.`, at());
        }
        for (const to of minus(then, was)) {
          const words = `${ref.id} ${LINK_WORDS[type]} ${to.id}`;
          const made = plan.made.get(`${key(ref)} ${type} ${key(to)}`) ?? {};
          keepLink(store, { from: key(ref), type, to: key(to), by: made.by ?? who, at: at(), ...(made.reason ? { reason: made.reason } : {}), kept: onHost ? "host" : "scopesoup" }, who, `${who} linked ${words}${onHost ? "" : " (kept by Scope Soup, not on the host)"}.`);
        }
      }
    }
    return null;
  }

  /**
   * The link proposals of a triage's rewrite a person accepted, written as links once the answer is taken (#368), all in one plan. What
   * is written, and why the rest is not (said in an event as well): the Item then waits for a person instead of going on as if it were.
   */
  async function writeAccepted(item: WorkItem, rewrite: Rewrite, answers: readonly string[]): Promise<{ written: ProposedLink[]; problem?: string }> {
    const who = by().who;
    const at = now().toISOString();
    const problems: string[] = [];
    const changes: (LinkChange & { link: ProposedLink })[] = [];
    for (const link of acceptedLinks(rewrite, answers)) {
      const other = store.get<WorkItem>(link.item);
      if (other) changes.push({ op: "add", subject: item, type: link.type, other, made: { by: `triage, accepted by ${who}`, ...(link.reason ? { reason: link.reason } : {}) }, link });
      else problems.push(`there is no Item ${link.item.id} for "${item.ref.id} ${LINK_WORDS[link.type]} ${link.item.id}".`);
    }
    if (changes.length === 0 && problems.length === 0) return { written: [] };
    const plan = planLinks(changes);
    for (const { change, problem } of plan.refused) {
      const words = `${item.ref.id} ${LINK_WORDS[change.type]} ${change.other.ref.id}`;
      problems.push(`"${words}" was not written: ${problem.message}`);
      store.appendEvent({ kind: "orchestrator.link_refused", subject: refKey(item.ref), actor: who, data: { reason: `A person accepted the triage's link ${words}, but it is not written: ${problem.message}`, type: change.type, to: refKey(change.other.ref) } }, at);
    }
    const failed = await writeLinks(plan, who, item.ref);
    if (failed) problems.push(`the links could not be written: ${failed.message}`);
    const written = failed ? [] : changes.filter((change) => !plan.refused.some((each) => each.change === change)).map((change) => change.link);
    return { written, ...(problems.length > 0 ? { problem: problems.join(" ") } : {}) };
  }

  /**
   * The accepted links of a rewrite a person settled, once the answer is taken: written, then the settle the tick goes on from says
   * which were, or what was not (it waited for this while `links.writing`). The store is read again first, so the tick sees them.
   */
  async function finishAccepted(item: WorkItem, rewrite: Rewrite, answers: readonly string[]): Promise<void> {
    if (acceptedLinks(rewrite, answers).length === 0) return;
    const failed = (error: unknown): { written: ProposedLink[]; problem: string } => ({ written: [], problem: `the links could not be written: ${error instanceof Error ? error.message : String(error)}` });
    const { written, problem } = await inLinkTurn(async () => {
      // The tick's wait for these counts from now: one that waited its turn behind others is not a board that stopped (#377).
      store.tx(() => {
        const jobs = loadJobs(store);
        const job = jobs[refKey(item.ref)];
        if (!job || !startLinksWriting(job, rewrite.round, now().toISOString())) return;
        saveJobs(store, jobs);
        store.appendEvent({ kind: "orchestrator.links_writing", subject: refKey(item.ref), actor: by().who, data: { reason: `The board writes the links a person accepted for ${item.ref.id}.` } }, now().toISOString());
      });
      return writeAccepted(item, rewrite, answers);
    }).catch(failed);
    store.tx(() => {
      const jobs = loadJobs(store);
      const job = jobs[refKey(item.ref)];
      if (!job || !noteLinksWritten(job, rewrite.round, written, problem)) return;
      saveJobs(store, jobs);
      store.appendEvent({ kind: "orchestrator.links_written", subject: refKey(item.ref), actor: by().who, data: { reason: problem ? `Not all the links a person accepted for ${item.ref.id} are written: ${problem}` : `The links a person accepted for ${item.ref.id} are written.` } }, now().toISOString());
    });
  }

  /**
   * `{ ref, add?: { type, item }, remove?: { type, item } }`: a person adds, removes or changes (both: the remove first) a link of the
   * Item to another (#368), all in one plan, so a change to another Item replaces the link and a remove and add of the same link keep
   * it; one that cannot be made writes nothing. Types: blockedBy, blocks, related, duplicateOf, conflictsWith; the other Item by number,
   * id or ref key.
   */
  /**
   * A person's size and paths for an Item (#369): `{ ref, size, paths? }`. Written as a `scope` line in the Item's log, where triage's
   * answers are (the meta branch's log, or Scope Soup's records of a GitHub or Jira issue), so every machine reads it; from then on it is what
   * Scope Soup uses, and a later triage that says otherwise only proposes. A size other than large ends triage's "too large" park,
   * whichever machine asked and whether or not its job is here (#437): its question is answered in the log, and the implement step goes
   * next, as the level says.
   */

  async function scopeRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    if (typeof body.ref !== "string") return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id", "size": "small" | "medium" | "large", "paths"?: ["src/..."] }.');
    const work = workByKey(body.ref);
    if (!work) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${body.ref}.`);
    // Without `paths`, the paths in use stay as they are.
    const scope = readScope(body.size, body.paths === undefined ? scopeInUse(logOf(work), loadJobs(store)[refKey(work.ref)]?.triage).paths : body.paths);
    if ("problem" in scope) return sendError(response, 400, "BAD_FIELD", scope.problem);
    if (work.state === "done" || work.state === "abandoned") return sendError(response, 409, "REFUSED", `${work.ref.id} is ${work.state}.`);
    const who = by().who;
    if (!who) return sendError(response, 400, "BAD_FIELD", "Pick who you are at the top of the board first.");
    const write = metaOf(work.ref)?.write;
    try {
      if (write?.appendLog) await write.appendLog(work.ref, { kind: "scope", by: by(), fields: { size: scope.size, paths: scope.paths } });
      else if (options.hostEdit?.scope && work.ref.host === options.hostEdit.host) {
        if (!(await options.hostEdit.scope(work.ref, { size: scope.size, paths: scope.paths, person: who }))) throw new Error(`${work.ref.id} cannot be written on ${work.ref.host}.`);
      } else return sendError(response, 403, "READ_ONLY", `${work.ref.id}'s size and paths cannot be written here: its host keeps no log Scope Soup can write.`);
    } catch (error) {
      return sendError(response, 502, "WRITE_REFUSED", error instanceof Error ? error.message : String(error));
    }
    await options.syncNow?.();
    const said = `${who} set ${work.ref.id}'s size to ${scope.size} and its paths to ${scope.paths.length > 0 ? scope.paths.join(", ") : "none"}.`;
    // The park for a split is over once a person says it is not large. Without its job here the question in the log is answered all the
    // same, and a machine that reads the log goes on with the implement step. A second request while the first answers it writes nothing more.
    const key = refKey(work.ref);
    let freed = "";
    const held = (): boolean => heldForSplit(loadJobs(store)[key]) || (workByKey(key)?.openQuestions ?? []).some((each) => each.by.agent && asksForSplit(each.question));
    if (scope.size !== "large" && held() && !freeing.has(key)) {
      freeing.add(key);
      try {
        const fresh = workByKey(body.ref) ?? work;
        const problem = held() ? await answerByMove(fresh, `Size set to ${scope.size} by ${who}: no longer held for a split.`, "split") : "";
        if (problem) freed = ` It stays held for a split: its question could not be answered in its log (${problem}).`;
        else store.tx(() => {
          const jobs = loadJobs(store);
          const job = jobs[key];
          if (!heldForSplit(job)) {
            if (!job) freed = " It is no longer held for a split: its implement step is next, on the machine that takes it.";
            return;
          }
          releasePark(job!);
          nextStep(job!, "implement");
          delete job!.resumeWith;
          job!.failures = 0;
          saveJobs(store, jobs);
          freed = " It is no longer held for a split: its implement step is next.";
        });
      } finally {
        freeing.delete(key);
      }
    }
    store.appendEvent({ kind: "person.scoped", subject: refKey(work.ref), actor: who, data: { size: scope.size, paths: scope.paths, reason: `${said}${freed}`, via: "board" } }, now().toISOString());
    options.onRefresh?.();
    return sendJson(response, 200, { ref: refKey(work.ref), message: `${said}${freed}` });
  }

  async function linkRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const usage = 'Give { "ref": "host:work:id", "add"?: { "type": "blockedBy" | "blocks" | "related" | "duplicateOf" | "conflictsWith" | "parent" | "child", "item": "12" }, "remove"?: { ... } }.';
    const asLink = (value: unknown): { type: LinkType | ParentLinkType; item: string } | null | undefined => {
      if (value === undefined) return undefined;
      const { type, item } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
      const known = LINK_TYPES.includes(type as LinkType) || PARENT_LINK_TYPES.includes(type as ParentLinkType);
      return known && typeof item === "string" && item.trim() ? { type: type as LinkType | ParentLinkType, item } : null;
    };
    const add = asLink(body.add);
    const remove = asLink(body.remove);
    if (typeof body.ref !== "string" || add === null || remove === null || (!add && !remove)) return sendError(response, 400, "BAD_FIELD", usage);
    const subject = store.get<WorkItem>(refOf(body.ref));
    if (!subject) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${body.ref}.`);
    const stale = changedSince(subject, body.seen);
    if (stale) return sendError(response, 409, "CHANGED", stale);
    const who = by().who;
    const changes: LinkChange[] = [];
    const parents: ParentChange[] = [];
    const said: string[] = [];
    for (const [op, link] of [["remove", remove], ["add", add]] as const) {
      if (!link) continue;
      // A link that is taken away may go to an Item the store does not have: a parent in another project, or one that is gone.
      const gone: Ref = { host: subject.ref.host, kind: "work", id: idNamed(subject.ref, link.item) };
      const linked = op === "remove" && linksOf(subject, store.list<WorkItem>("work"), readLinks(store)).some((each) => sameRef(each.other, gone));
      const other = namedWork(subject.ref, link.item) ?? (linked ? unknownWork(gone) : undefined);
      if (!other) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${link.item.trim()} on ${subject.ref.host}.`);
      if (refKey(other.ref) === refKey(subject.ref)) return sendError(response, 400, "SELF_LINK", `${subject.ref.id} cannot be linked to itself.`);
      const words = `${op === "add" ? "added" : "removed"} ${subject.ref.id} ${link.type === "parent" || link.type === "child" ? PARENT_WORDS[link.type] : LINK_WORDS[link.type]} ${other.ref.id}`;
      said.push(words);
      // The parent is a link with one rule, at most one per Item (#386): it is the child's own field, set or taken away.
      if (link.type === "parent") parents.push({ op, child: subject, parent: other });
      else if (link.type === "child") parents.push({ op, child: other, parent: subject });
      else changes.push({ op, subject, type: link.type, other });
    }
    // Planned and written in the server's one turn for links, read back before the next plan: two requests at once cannot both plan
    // against the same read and lose a link or make a ring.
    const problem = await inLinkTurn(async (): Promise<LinkProblem | "unchanged" | null> => {
      const plan = planLinks(changes, parents);
      if (plan.refused[0]) return plan.refused[0].problem;
      const parentPlan = planParents(parents, plan);
      if ("problem" in parentPlan) return parentPlan.problem;
      if (parentPlan.writes.length === 0 && !changesLinks(plan)) return "unchanged";
      const failed = await writeParents(parentPlan.writes, who, subject.ref);
      if (failed) return failed;
      // The links after the parents, which can be set back when the links are refused: a refused request leaves the old links in place.
      const refusedLinks = await writeLinks(plan, who, subject.ref);
      return refusedLinks ? { ...refusedLinks, message: await undoParents(parentPlan.writes, refusedLinks.message) } : null;
    }).catch(linkFailure);
    options.onRefresh?.();
    if (problem === "unchanged") return sendJson(response, 200, { ref: refKey(subject.ref), unchanged: true, message: `Nothing changed: the links of ${subject.ref.id} are like that already.` });
    if (problem) return sendError(response, problem.status, problem.code, problem.message);
    return sendJson(response, 200, { ref: refKey(subject.ref), message: `${said.join("; ")}.` });
  }

  /**
   * The parent changes of one link request (#386), planned after its other links (`plan`), against the same read: each child's
   * parent as it will be, in order. Refused, with nothing written: a second parent (an Item has at most one), a loop (#365), a ring of
   * waits (a parent waits on its open children, so a child that already waits on its parent, through blockers or children, would wait
   * for good, #168), or a host with writes off. A change that is there already writes nothing.
   */
  function planParents(changes: readonly ParentChange[], plan: LinkPlan, read: readonly WorkItem[] = store.list<WorkItem>("work")): { writes: ParentWrite[] } | { problem: LinkProblem; change: ParentChange } {
    if (changes.length === 0) return { writes: [] };
    // The Items with the blockers the plan leaves them, and each parent as planned so far.
    const blockers = new Map(plan.slots.map((slot) => [refKey(slot.work.ref), [...slot.now.header, ...slot.now.own]]));
    let works = read.map((work) => (blockers.has(refKey(work.ref)) ? { ...work, blockedBy: blockers.get(refKey(work.ref))! } : work));
    const planned = new Map<string, ParentWrite>();
    for (const change of changes) {
      const refuse = (status: number, code: string, message: string) => ({ problem: { status, code, message }, change });
      const child = works.find((work) => sameRef(work.ref, change.child.ref));
      if (!child) return refuse(404, "ITEM_NOT_FOUND", `No item ${change.child.ref.id}.`);
      if (!metaOf(child.ref)?.write.editWork && !(options.hostEdit && child.ref.host === options.hostEdit.host)) {
        return refuse(403, "READ_ONLY", `Writes to ${child.ref.host} are off, so the parent of ${child.ref.id} cannot be changed here.`);
      }
      const has = child.parent ? sameRef(child.parent, change.parent.ref) : false;
      if (change.op === "remove") {
        if (!has) continue;
      } else {
        if (has) continue;
        if (child.parent) return refuse(409, "HAS_PARENT", `${child.ref.id} has a parent already, ${child.parent.id}: an Item has at most one parent. Remove that link first, or edit it.`);
        const loop = parentLoop(child.ref, change.parent.ref, works);
        if (loop) return refuse(409, "PARENT_LOOP", loop);
        const parent = works.find((work) => sameRef(work.ref, change.parent.ref));
        if (parent && waitsThrough(child, parent.ref, works)) {
          return refuse(409, "RING", `${child.ref.id} already waits on ${parent.ref.id} (directly or through other Items): as its parent, ${parent.ref.id} would wait on ${child.ref.id} too, and the two would wait on each other for good.`);
        }
      }
      const next = change.op === "add" ? change.parent.ref : null;
      planned.set(refKey(child.ref), { child: child.ref, parent: next, was: planned.has(refKey(child.ref)) ? planned.get(refKey(child.ref))!.was : (child.parent ?? null) });
      works = works.map((work) => (sameRef(work.ref, child.ref) ? withParent(work, next) : work));
    }
    return { writes: [...planned.values()] };
  }

  /**
   * Sets the parents of `writes` back to what they were, after a later write of the same request was refused. The refusal, with what was
   * set back and what could not be, exactly as it is now.
   */
  async function undoParents(writes: readonly ParentWrite[], refusal: string, how: SharedWrite = {}): Promise<string> {
    const said: string[] = [];
    for (const { child, parent, was } of [...writes].reverse()) {
      const words = (ref: Ref | null): string => ref?.id ?? "none";
      try {
        await writeFields(child, { parent: was }, ["parent"], undefined, how);
        said.push(`The parent of ${child.id} is ${words(was)} again.`);
      } catch (error) {
        said.push(`The parent of ${child.id} was changed from ${words(was)} to ${words(parent)} and could not be set back: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return said.length > 0 ? `${refusal.replace(/[.\s]+$/, "")}. ${said.join(" ")}` : refusal;
  }

  /**
   * Writes the parents `planParents` planned, each on its child's host (a sub-issue, Jira's parent field or the log, the meta branch
   * header). When one is refused, those before it are set back.
   */
  async function writeParents(writes: readonly ParentWrite[], who: string, about: Ref, how: SharedWrite = {}): Promise<LinkProblem | null> {
    for (const [at, { child, parent }] of writes.entries()) {
      try {
        await writeFields(child, { parent }, ["parent"], undefined, how);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(about), actor: who, data: { reason: `Could not change the parent of ${child.id} on ${child.host}: ${reason}` } }, now().toISOString());
        return { status: 400, code: "WRITE_REFUSED", message: await undoParents(writes.slice(0, at), reason, how) };
      }
    }
    return null;
  }

  /** `{ title, body?, verification?, labels?, blockedBy?, parent?, todo? }`: a new item (in Backlog, or To do with `todo`), and a `created` line in its log. */
  async function createItem(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const target = newItemsHost();
    const write = target?.write;
    if (!target || !write?.createWork) return sendError(response, 403, "READ_ONLY", "Items cannot be written here: the project's host is read-only.");
    // GitHub or Jira with writes on (#459): the item commands' rules (`createItem` in `src/items/service.ts`).
    const issues = target !== items;
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { title, body: text, verification } = body;
    const labels = body.labels === undefined ? [] : list(body.labels);
    const blockedBy = body.blockedBy === undefined ? [] : list(body.blockedBy);
    if (typeof title !== "string" || title.trim() === "") return sendError(response, 400, "TITLE_MISSING", "Give the item a title.");
    if ((text !== undefined && typeof text !== "string") || (verification !== undefined && typeof verification !== "string") || labels === null || blockedBy === null) {
      return sendError(response, 400, "BAD_FIELD", "body and verification are text; labels and blockedBy are lists of text.");
    }
    const priority = body.priority;
    if (priority !== undefined && priority !== "" && !isPriority(priority)) return sendError(response, 400, "BAD_FIELD", `priority must be one of ${PRIORITIES.join(", ")}.`);
    // Under an existing Item (#365): a new Item can be in no loop.
    if (body.parent !== undefined && typeof body.parent !== "string") return sendError(response, 400, "BAD_FIELD", "parent is an item id.");
    const parentName = typeof body.parent === "string" ? body.parent.trim() : "";
    const refOf = (name: string): Ref => (issues ? { host: target.host, kind: "work", id: name.startsWith(`${target.host}:work:`) ? name.slice(target.host.length + 6) : name.replace(/^#/, "") } : itemRef(name));
    const parent = parentName ? namedWork(refOf(parentName), parentName) : undefined;
    if (parentName && !parent) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${parentName} to put it under.`);
    // A blocker that is the parent, or waits on it, would wait on the new Item too (#168): the parent waits on its children.
    if (parent && blockedBy.length > 0) {
      await readShared();
      const works = store.list<WorkItem>("work");
      for (const each of blockedBy.map(refOf)) {
        const blocker = works.find((work) => sameRef(work.ref, each));
        if (sameRef(each, parent.ref) || (blocker && waitsThrough(blocker, parent.ref, works))) return sendError(response, 409, "RING", `It cannot be a child of ${parent.ref.id} and blocked by ${each.id}: ${parent.ref.id} waits on its children, so the two would wait on each other for good.`);
      }
    }
    const named = typeof body.as === "string" && body.as.trim() ? body.as.trim() : picked();
    if (!named) return sendError(response, 400, "PERSON_MISSING", 'Say who files it: { "as": "the person" }, or pick who you are at the top of the board.');
    const creator = { who: named, agent: false };
    const from = typeof body.from === "string" && body.from.trim() ? body.from.trim() : undefined;
    // On an issue host a holder is a login or an account, which a board's person is not: it is filed free, and claimed on its page.
    if (issues && body.claim === true) return sendError(response, 400, "BAD_FIELD", `On ${target.host} a new Item is filed without a holder: claim it on its page once it is filed.`);
    if (issues && blockedBy.length > 0 && !write.addBlockers) return sendError(response, 400, "BAD_FIELD", `${target.host} takes no blockers here: file the Item, then add them on its page.`);
    // On Jira the text goes out inert, as Scope Soup's other writes there: no mention, no closing keyword.
    const inert = (text: string): string => (issues && target.host === "jira" ? inertText(text) : text);
    try {
      const done = await write.createWork({
        ...(issues ? {} : { log: [{ kind: "created", by: creator }, ...(body.claim === true ? [{ kind: "claimed", by: creator, fields: { until: farUntil(now()), ...(from ? { from } : {}) } }] : [])] }),
        title: inert(title.trim()),
        ...(text?.trim() ? { body: inert(text) } : {}),
        ...(verification?.trim() ? { verification: inert(verification.trim()) } : {}),
        labels,
        ...(issues ? {} : { blockedBy: blockedBy.map(refOf) }),
        ...(parent ? { parent: parent.ref } : {}),
        ...(priority ? { priority: priority as Priority } : {}),
        // A person who takes the Item as they file it has chosen it: To do (#221).
        lane: body.todo === true || body.claim === true ? "todo" : "backlog",
      });
      // An issue host takes the blockers as links after the issue is made; one it refused is said, and the Item stays.
      if (issues && blockedBy.length > 0) {
        try {
          await write.addBlockers!(done.work, blockedBy.map(refOf));
        } catch (error) {
          done.problem = [done.problem, `Filed ${done.work.id}, but its blockers could not be written: ${error instanceof Error ? error.message : String(error)}`].filter(Boolean).join(" ");
        }
      }
      return written(response, done, `Filed ${done.work.id}: ${title.trim()}${body.claim === true ? `. ${creator.who} holds it; Scope Soup will not start it` : ""}`);
    } catch (error) {
      return sendError(response, 400, "WRITE_REFUSED", error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * A person's picks on an Item's decisions that its implementor took itself, held in the browser and sent together:
   * `{ ref, decisions: [{ id, action: "accept" | "overturn", answer? }] }`. Accept closes a decision; Overturn (with the answer)
   * puts it into the running work while the change has not merged, else makes a new Item that carries it. All are refused when one
   * is gone (404) or settled already (409): nothing is written. Decisions not in the list stay open. On the host the verdicts are one
   * write (GitHub: one edit of the decisions' comment; the meta branch: one commit); then one store transaction records them, an
   * event per decision, with the overturns kept for the running work.
   */
  async function settleDecisions(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const { ref } = body;
    const given = Array.isArray(body.decisions) ? (body.decisions as unknown[]) : null;
    const usage = 'Give { "ref": "host:work:id", "decisions": [{ "id": "the decision", "action": "accept" | "overturn", "answer"?: "..." }] }.';
    if (typeof ref !== "string" || given === null || given.length === 0) return sendError(response, 400, "BAD_FIELD", usage);
    const picks: AssumptionPick[] = [];
    for (const each of given) {
      const { id, action, answer } = (typeof each === "object" && each !== null ? each : {}) as Record<string, unknown>;
      if (typeof id !== "string" || (action !== "accept" && action !== "overturn")) return sendError(response, 400, "BAD_FIELD", usage);
      if (action === "overturn" && (typeof answer !== "string" || answer.trim() === "")) return sendError(response, 400, "ANSWER_MISSING", "Overturn needs your answer: the decision that replaces the implementor's.");
      if (picks.some((pick) => pick.id === id)) return sendError(response, 400, "DUPLICATE_DECISION", "Give one pick for each decision.");
      picks.push({ id, action, ...(action === "overturn" ? { answer: (answer as string).trim() } : {}) });
    }
    const item = workByKey(ref);
    if (!item) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    const decisions: Assumption[] = [];
    for (const pick of picks) {
      const decision = item.assumptions?.find((each) => each.id === pick.id);
      if (!decision) return sendError(response, 404, "DECISION_NOT_FOUND", `No decision ${pick.id} on ${ref}.`);
      if (decision.settled) return sendError(response, 409, "ALREADY_SETTLED", `"${decision.question}" is ${decision.settled.verdict} already: reload the item. Nothing was sent.`);
      decisions.push(decision);
    }
    const target = assumptionHost(item.ref);
    if (!target) return sendError(response, 403, "READ_ONLY", `Decisions on ${item.ref.host} cannot be settled here: writes to it are off.`);
    const who = by().who;
    let outcomes: AssumptionOutcome[];
    try {
      outcomes = await target.settle(item.ref, picks, who);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof AlreadyAnswered) return sendError(response, 409, "ALREADY_SETTLED", `${message} Nothing was sent: reload the item.`);
      store.appendEvent({ kind: "orchestrator.host_write_failed", subject: ref, actor: who, data: { reason: `Could not settle ${picks.length === 1 ? `decision ${picks[0]!.id}` : `${picks.length} decisions`} on ${item.ref.id} on ${item.ref.host}: ${message}` } }, now().toISOString());
      return sendError(response, 400, "WRITE_REFUSED", message);
    }
    const at = now().toISOString();
    // One transaction: an event per decision, and the overturns that go into the running work kept for the cycle.
    store.tx(() => {
      outcomes.forEach((outcome, index) => {
        const decision = decisions[index]!;
        const pick = picks[index]!;
        if (outcome.verdict === "accepted") {
          store.appendEvent({ kind: "person.assumption_accepted", subject: ref, actor: who, data: { reason: `${who} accepted the implementor's decision: ${decision.question} ${decision.chosen}.`, id: decision.id } }, at);
          return;
        }
        const answer = pick.answer ?? "";
        if (outcome.work) keepOverturn(store, item, decision, answer, who, at);
        if (outcome.reused && outcome.item) {
          store.appendEvent({ kind: "orchestrator.overturn_reused", subject: ref, actor: "orchestrator", data: { reason: `${outcome.item.id} was filed for decision ${decision.id} on ${item.ref.id} before; it is reused, and only the verdict is written now.` } }, at);
        }
        const tail = outcome.work ? ` It went into the running work of ${item.ref.id}.` : outcome.item ? ` ${outcome.item.id} reworks it.` : "";
        store.appendEvent({ kind: "person.assumption_overturned", subject: ref, actor: who, data: { reason: `${who} overturned the implementor's decision (${decision.question} ${decision.chosen}) with: ${answer}${tail}`, id: decision.id, ...(outcome.item ? { item: refKey(outcome.item) } : {}), ...(outcome.work ? { work: true } : {}) } }, at);
      });
    });
    await options.syncNow?.();
    options.onRefresh?.();
    return sendJson(response, 200, { settled: outcomes.map((outcome) => ({ id: outcome.id, verdict: outcome.verdict, ...(outcome.item ? { item: refKey(outcome.item) } : {}), ...(outcome.work ? { work: true } : {}) })) });
  }

  /**
   * `POST /api/item/edit` and `POST /api/item/move`. A lane edit (Backlog or To do) and a move to To do move a parent: its idle open
   * children go with it, the same way a pick moves them (J5, #362, #390). The rest goes straight to `handler`, a move to triage too: it is
   * asked for that Item alone (J1).
   */
  async function withChildren(handler: typeof editItem, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const work = typeof body.ref === "string" ? workByKey(body.ref) : undefined;
    const lane = body.lane === "backlog" || body.lane === "todo" ? body.lane : undefined;
    const step: RequestStep | undefined = handler === moveItem ? (body.to === "todo" ? { kind: "move", to: "todo" } : undefined) : lane && { kind: "lane", lane };
    const answer = await inProcess(handler, body);
    const target = work && step && answer.status < 400 ? pickTarget([step], workByKey(refKey(work.ref))?.backlog === true) : undefined;
    const children = work && target ? await moveChildren(work, target) : undefined;
    if (!children) return sendRaw(response, answer.status, answer.text);
    options.onRefresh?.();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(answer.text) as Record<string, unknown>;
    } catch {
      // The answer is not JSON: the children are still reported.
    }
    return sendJson(response, answer.status, { ...parsed, children });
  }

  /** An answer already written by a handler run in process, passed on as it was. */
  function sendRaw(response: ServerResponse, status: number, text: string): void {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    response.end(text);
  }

  /**
   * For a person's text: whether a description is the one their page showed when they began (`was`), so theirs is not written over one
   * they never saw. Absent when the request does not say (the item commands): then nothing is compared.
   */
  const shownAs = (was: unknown): ((body: string) => boolean) | undefined => (typeof was === "string" ? (body) => body.trim() === was.trim() : undefined);
  /** The refusal of a person's text for a description their page did not show; the board shows the Item as the host has it now. */
  async function newerText(id: string): Promise<string> {
    if (options.syncNow) await options.syncNow();
    else options.onRefresh?.();
    return `The description of ${id} changed since you opened it, so your text is not written over it. Your text is still here: look at the newer description, then save again.`;
  }

  /**
   * `{ ref, title?, body?, was?, state?, verification?, labels?, blockedBy? }`: changes what is given, and logs what changed. `was`: the
   * description the page showed; 409 BODY_CHANGED when the one to replace is another.
   */
  async function editItem(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const hostEdit = options.hostEdit;
    if (!items?.write.editWork && !hostEdit && !options.drafts?.write.editWork) return sendError(response, 403, "READ_ONLY", "Items cannot be written here: the project's host is read-only.");
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    if (typeof body.ref !== "string") return sendError(response, 400, "REF_MISSING", 'Give { "ref": "host:work:id", ... }.');
    const current: WorkItem | undefined = workByKey(body.ref);
    const write = current ? metaOf(current.ref)?.write : undefined;
    const onItems = !!write?.editWork;
    const onHost = !onItems && hostEdit !== undefined && current?.ref.host === hostEdit.host;
    if (!current || (!onItems && !onHost)) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${body.ref} that can be edited here.`);
    const stale = changedSince(current, body.seen);
    if (stale) return sendError(response, 409, "CHANGED", stale);

    const shown = body.body === undefined ? undefined : shownAs(body.was);
    // Whether the refusal of the write is ours (Jira refuses a description it cannot write back with the same error).
    let newer = false;
    const madeFrom = shown && ((was: string): boolean => !(newer = !shown(was)));
    const patch: WorkPatch = {};
    const blockers: LinkChange[] = [];
    const changed: string[] = [];
    const bad = (field: string, what: string) => sendError(response, 400, "BAD_FIELD", `${field} must be ${what}.`);
    if (body.title !== undefined) {
      if (typeof body.title !== "string" || body.title.trim() === "") return bad("title", "text that is not empty");
      if (body.title.trim() !== current.title) (patch.title = body.title.trim()), changed.push("title");
    }
    if (body.body !== undefined) {
      if (typeof body.body !== "string") return bad("body", "text");
      if (body.body.trim() !== (current.body ?? "").trim()) (patch.body = body.body), changed.push("description");
    }
    if (body.state !== undefined) {
      const allowed = onHost ? HOST_STATES : STATES;
      if (!allowed.includes(body.state as WorkState)) return bad("state", allowed.join(", "));
      if (body.state !== (onHost ? current.state : current.hostState.split(";")[0])) (patch.state = body.state as WorkState), changed.push("state");
      // A draft that moved to GitHub or Jira on Approve is that issue now: reopening the meta branch Item would make it a second one.
      const moved = (current.log ?? []).find((line) => line.kind === "moved");
      if (patch.state && patch.state !== "done" && patch.state !== "abandoned" && current.proposedBy && moved) {
        return sendError(response, 409, "REFUSED", `${current.ref.id} moved to ${String(moved.fields.to ?? "the project's host")} when it was approved: it is not reopened here.`);
      }
    }
    const reopens = (current.state === "done" || current.state === "abandoned") && patch.state !== undefined && patch.state !== "done" && patch.state !== "abandoned";
    /** Why opening it again is refused: it would close a ring of waits (#422). `blockers`: its blockers once this request is written. */
    const ringOnReopen = (blockers?: string[] | null): string | undefined => {
      const work = store.get<WorkItem>(current.ref) ?? current;
      const ring = ringOf(blockers ? { ...work, blockedBy: blockers.map((name) => ({ host: work.ref.host, kind: "work", id: idNamed(work.ref, name) })) } : work, store.list<WorkItem>("work"));
      return ring ? `${work.ref.id} is not reopened: ${ringWords(ring, true)}, then reopen it.` : undefined;
    };
    const ring = reopens ? ringOnReopen(body.blockedBy === undefined ? undefined : list(body.blockedBy)) : undefined;
    if (ring) return sendError(response, 409, "RING", ring);
    // A reopen takes its turn with the links, and is checked again there: a link added meanwhile and the reopen cannot make a ring together.
    const inTurn = async (write: () => Promise<void>): Promise<string | undefined> => {
      if (!reopens) return void (await write());
      return inLinkTurn(async () => {
        const closing = ringOnReopen();
        if (closing) return closing;
        // Counted, so the next turn plans with the Item read back open.
        if (onItems) metaWrites++;
        await write();
      });
    };
    if (body.lane !== undefined) {
      if (body.lane !== "backlog" && body.lane !== "todo") return bad("lane", "backlog or todo");
      // A closed Item keeps no lane on GitHub and Jira: the pick that reopens it writes the lane it goes to.
      if (body.lane !== (current.backlog ? "backlog" : "todo") || current.state !== "todo") (patch.lane = body.lane), changed.push("lane");
    }
    // Backlog is no work (#221): a job on the Item here is dropped first, as To do drops it, or the move is refused.
    if (patch.lane === "backlog") {
      const key = refKey(current.ref);
      const lane = buildItemPage(snapshotHere(), key, now())?.lane ?? null;
      const at = now().toISOString();
      const who = by().who;
      // As a move (`moveItem`): tried on a copy of the jobs first, then the open questions are answered and the restart written, and only
      // then is the job dropped, so a log that does not take them leaves everything as it was (#230, #337).
      const before = loadJobs(store)[key];
      const dropping = !!before && !pickedFor(before, "todo");
      if (dropping) {
        const trial = structuredClone(loadJobs(store));
        const tried = applyMove(trial, key, "todo", { ...moveInput(current, lane), job: trial[key] }, who, at);
        if (!tried.ok) return sendError(response, 409, "REFUSED", `${current.ref.id} cannot go to Backlog: ${tried.why}.`);
      }
      const offered = dropping ? moveWhys({ ...moveInput(current, lane), job: before }).todo : undefined;
      if (offered && !offered.why) {
        const problem = await answerByMove(current, "Put back in Backlog");
        if (problem) return sendError(response, 502, "WRITE_REFUSED", `${current.ref.id} is not moved to Backlog: its open question could not be answered in its log (${problem}). Try again.`);
      }
      // As a To do move, the log says the Item starts again, so a machine that rebuilds the job from it starts there too (#277, #337). Also
      // with no job here (another machine's, or none; a reopen into Backlog too): Backlog is no work, wherever it ran. Not when the log's
      // newest word is a To do restart already (a pick's To do step wrote it).
      const read = store.get<WorkItem>(current.ref) ?? current;
      if (restartedSince(read)?.to !== "todo") {
        const problem = await logRestart(read, "todo", "Put back in Backlog");
        if (problem) return sendError(response, 502, "WRITE_REFUSED", `${current.ref.id} is not moved to Backlog: the restart could not be written to its log (${problem}). Try again.`);
      }
      const dropped = store.tx(() => {
        const jobs = loadJobs(store);
        const job = jobs[key];
        if (!job || pickedFor(job, "todo")) return { ok: true as const };
        const result = applyMove(jobs, key, "todo", { ...moveInput(current, lane), job }, who, at);
        if (!result.ok) return result;
        saveJobs(store, jobs);
        store.appendEvent({ kind: "person.moved", subject: key, actor: who, data: { to: "backlog", reason: `${result.reason} It goes to Backlog.`, via: "board" } }, at);
        return result;
      });
      if (!dropped.ok) return sendError(response, 409, "REFUSED", `${current.ref.id} cannot go to Backlog: ${dropped.why}.`);
    }
    if (body.verification !== undefined) {
      if (typeof body.verification !== "string") return bad("verification", "text");
      const next = body.verification.trim();
      if (next !== (current.verification ?? "")) (patch.verification = next === "" ? null : next), changed.push("verification");
    }
    if (body.labels !== undefined) {
      const labels = list(body.labels);
      if (labels === null) return bad("labels", "a list of text");
      if (labels.join("\n") !== current.labels.join("\n")) (patch.labels = labels), changed.push("labels");
    }
    if (body.blockedBy !== undefined) {
      const names = list(body.blockedBy);
      if (names === null) return bad("blockedBy", "a list of item ids");
      // On the item's own host: a GitHub Item names its blockers as `#12` or `12`. Written as link changes against the store's list
      // (#377): what it adds and what it takes away, applied to the host's blockers as they are then, in the turn for links, so a
      // blocker the store has not read yet stays.
      const wanted = [...new Set(names.map((name) => idNamed(current.ref, name)))];
      const had = current.blockedBy.map((each) => each.id);
      for (const [op, ids] of [["remove", had.filter((id) => !wanted.includes(id))], ["add", wanted.filter((id) => !had.includes(id))]] as const) {
        for (const id of ids) {
          // A blocker taken away may be one the store has no Item for (another repository's, or out of scope): it goes all the same.
          const other = namedWork(current.ref, id) ?? (op === "remove" ? unknownWork({ host: current.ref.host, kind: "work", id }) : undefined);
          if (!other) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${id} on ${current.ref.host}.`);
          if (refKey(other.ref) === refKey(current.ref)) return sendError(response, 400, "SELF_LINK", `${current.ref.id} cannot be blocked by itself.`);
          blockers.push({ op, subject: current, type: "blockedBy", other });
        }
      }
    }
    // The parent is a link (#386): set, changed and taken away with the other links, where the ring check sees it.
    if (body.parent !== undefined) return sendError(response, 400, "BAD_FIELD", 'The parent is a link: add, change or remove it with POST /api/item/link ({ "type": "parent" | "child" }).');
    // Closed as a duplicate (#368): with state abandoned, the Item it duplicates.
    if (body.duplicateOf !== undefined) {
      if (body.state !== "abandoned" || typeof body.duplicateOf !== "string") return bad("duplicateOf", 'an item id, given with "state": "abandoned"');
      const of = namedWork(current.ref, body.duplicateOf);
      if (!of) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${body.duplicateOf.trim()} on ${current.ref.host}.`);
      if (refKey(of.ref) === refKey(current.ref)) return sendError(response, 400, "SELF_LINK", `${current.ref.id} cannot be a duplicate of itself.`);
      patch.duplicateOf = of.ref;
      if (patch.state === undefined) patch.state = "abandoned";
      changed.push("duplicate of");
    }
    if (body.priority !== undefined) {
      if (body.priority !== "" && !isPriority(body.priority)) return bad("priority", PRIORITIES.join(", "));
      const next = body.priority === "" ? undefined : (body.priority as Priority);
      if (next !== current.priority) (patch.priority = next ?? null), changed.push("priority");
    }
    if (changed.length === 0 && blockers.length === 0) return sendJson(response, 200, { ref: refKey(current.ref), unchanged: true });
    // Everything is checked before anything is written.
    if (onHost && patch.labels !== undefined) return sendError(response, 400, "BAD_FIELD", `The labels of ${current.ref.id} are changed on ${current.ref.host}, not here.`);
    if (patch.body !== undefined && madeFrom && !madeFrom(current.body ?? "")) return sendError(response, 409, "BODY_CHANGED", await newerText(current.ref.id));
    // Said when a write after the blockers fails: they stay changed.
    const after = blockers.length > 0 ? "The blockers were changed; then: " : "";
    if (blockers.length > 0) {
      const who = by().who;
      const problem = await inLinkTurn(async (): Promise<LinkProblem | null> => {
        const plan = planLinks(blockers);
        if (plan.refused[0]) return plan.refused[0].problem;
        return writeLinks(plan, who, current.ref);
      }).catch(linkFailure);
      if (problem) return sendError(response, problem.status, problem.code, problem.message);
      if (changed.length === 0) {
        options.onRefresh?.();
        return sendJson(response, 200, { ref: refKey(current.ref), shared: "shared", conflict: false });
      }
    }
    if (onHost) {
      try {
        const closing = await inTurn(async () => {
          hostWrites++;
          await hostEdit!.edit(current.ref, patch, patch.body === undefined ? undefined : madeFrom);
        });
        if (closing) return sendError(response, 409, "RING", `${after}${closing}`);
        // As on the meta branch below: a question from before the close asks nothing now.
        if (reopens) await answerByMove(store.get<WorkItem>(current.ref) ?? current, "Reopened");
      } catch (error) {
        if (newer) return sendError(response, 409, "BODY_CHANGED", `${after}${await newerText(current.ref.id)}`);
        const reason = error instanceof Error ? error.message : String(error);
        // The store is not touched: the next poll shows what the host has.
        store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(current.ref), actor: by().who, data: { reason: `Could not change the ${changed.join(", ")} of ${current.ref.id} on ${current.ref.host}: ${reason}` } }, now().toISOString());
        return sendError(response, 400, "WRITE_REFUSED", `${after}${reason}`);
      }
      // The re-read into the store.
      return written(response, { work: current.ref, shared: "shared", conflict: false });
    }
    try {
      let logged: WriteOutcome;
      const closing = await inTurn(async () => {
        // A close names the state it set: the Item's log then ends its open questions (`foldLog`).
        const line: LogLineInput = { kind: "edited", by: by(), fields: { changed, ...(patch.state ? { state: patch.state } : {}) } };
        logged = await write!.editWork!(current.ref, patch, { ...(write!.appendLog ? { lines: [line] } : {}), ...(patch.body !== undefined && madeFrom ? { madeFrom } : {}) });
      });
      if (closing) return sendError(response, 409, "RING", `${after}${closing}`);
      // Reopened: a question still open from before the close asks nothing now (a new triage asks again if it still applies; #230).
      // Read again first: a closed Item shows none, and a close whose log line was lost (the connection broke after the state) ended none.
      if (patch.state === "todo" && (current.state === "done" || current.state === "abandoned")) {
        await options.syncNow?.();
        await answerByMove(store.get<WorkItem>(current.ref) ?? current, "Reopened");
      }
      return written(response, logged!);
    } catch (error) {
      if (newer) return sendError(response, 409, "BODY_CHANGED", `${after}${await newerText(current.ref.id)}`);
      return sendError(response, 400, "WRITE_REFUSED", `${after}${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * `{ ref, text, supersedes }`: settles an item in conflict. `text` is the item's whole text as the
   * person chose or wrote it; `supersedes` names the versions put aside that a person saw, so a
   * version that came in since stays.
   */
  async function resolve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!items?.write.resolveConflict && !options.drafts?.write.resolveConflict) return sendError(response, 403, "READ_ONLY", "Conflicts cannot be settled here: the project's host is read-only.");
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const supersedes = list(body.supersedes);
    if (typeof body.ref !== "string" || typeof body.text !== "string" || body.text.trim() === "" || supersedes === null || supersedes.length === 0) {
      return sendError(response, 400, "BAD_FIELD", 'Give { "ref": "host:work:id", "text": "the item\'s text", "supersedes": ["version ids"] }.');
    }
    const current = workByKey(body.ref);
    const write = current ? metaOf(current.ref)?.write : undefined;
    if (!current || !write?.resolveConflict) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${body.ref} that can be edited here.`);
    try {
      const done = await write.resolveConflict(current.ref, body.text, supersedes);
      // The chosen version may open an Item that the log says is closed, or the other way round: the line says so, as each change of the
      // state does. Else a question asked from now on counts as asked of a closed Item, and nobody sees it (#677). Not when the choice met
      // another machine's: the Item keeps that one's state until a person settles the new conflict.
      const settled = "the text, settling a conflict";
      const chosen = parseItem(body.text, current.ref.id);
      const logged = write.appendLog ? await write.appendLog(done.work, { kind: "edited", by: by(), fields: { changed: [settled] }, fieldsFrom: (log) => {
        const was = log.findLast((line) => line.kind === "edited" && typeof line.fields.state === "string")?.fields.state ?? "todo";
        const is = chosen.ok ? chosen.fields.state : was;
        return !done.conflict && is !== was && [is, was].some((state) => state === "done" || state === "abandoned") ? { changed: [settled, "state"], state: is } : {};
      } }) : done;
      return written(response, { ...logged, conflict: done.conflict });
    } catch (error) {
      return sendError(response, 400, "WRITE_REFUSED", error instanceof Error ? error.message : String(error));
    }
  }

  /** A change to the safe fields of the configuration file. 400 with the errors, and the file left as it was, when refused. */
  async function changeConfig(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (options.configFile === undefined) return sendError(response, 404, "NO_CONFIG", "There is no project configuration: Scope Soup runs as a board only.");
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const person = picked();
    // A switch to multiplayer whose remote names another project or host: the person's choice, "join" or "mine" (#127).
    // `confirm`: the person saw what a new Jira filter adds and said yes (#141).
    const { players, confirm, ...change } = body;
    // Join theirs replaces this clone's Items: not while an agent works on them, here or (by its claims) elsewhere.
    if (players === "join") {
      const snapshot = snapshotHere();
      const busy = busyMachines(snapshot.works, snapshot.sessions, options.machine, now());
      if (busy.length > 0) return sendJson(response, 400, { error: { code: "CONFIG_REFUSED", message: busyText(busy, "Join theirs") }, errors: [busyText(busy, "Join theirs")] });
    }
    // A new Jira filter is asked of Jira first: refused with Jira's message when Jira cannot read it, and confirmed when it adds Items.
    const filter = await filterCheck(change, confirm === true);
    if (filter) return sendJson(response, filter.status, filter.body);
    // The budgets are the machine's (#384): saved in its store for every project, not in this project's file.
    const budgets = budgetsIn(change);
    if (budgets) {
      const problem = options.machineStore ? budgetProblem(budgets) : "The budgets are kept in the machine's store, and this server has none.";
      if (problem) return sendJson(response, 400, { error: { code: "CONFIG_REFUSED", message: problem }, errors: [problem] });
    }
    const rest = budgets ? withoutBudgets(change) : change;
    const result: Awaited<ReturnType<typeof editConfig>> | { ok: true; changed: boolean; level?: undefined; shared?: undefined } = budgets && Object.keys(rest).length === 0 ? { ok: true, changed: false } : await editConfig(options.configFile, rest, { ...configOptions, ...(person ? { by: person } : {}), ...(players === "join" || players === "mine" ? { players } : {}) });
    if (result.ok && budgets) {
      const before = options.machineStore!.budgets();
      const after = options.machineStore!.setBudgets(budgets);
      if (before.five_hour !== after.five_hour || before.seven_day !== after.seven_day) Object.assign(result, { changed: true });
    }
    if (!result.ok) {
      return sendJson(response, result.status, { error: { code: result.status === 409 ? "PLAYERS_DIFFER" : result.status === 400 ? "CONFIG_REFUSED" : "CONFIG_WRITE_FAILED", message: result.errors.join(" ") }, errors: result.errors, ...("players" in result ? { players: result.players } : {}) });
    }
    let saved: string | undefined;
    if (result.changed) {
      const at = now().toISOString();
      const by = picked() ?? "board";
      // A level change carries the level it came from and went to. A shared change carries its meta commit and
      // what it changed; it is in effect now.
      store.appendEvent({ kind: "config.changed", actor: by, data: { via: "board", fields: Object.keys(change), ...(players === "join" || players === "mine" ? { players } : {}), ...(result.level ? { level: result.level } : {}), ...(result.shared ? { shared: { commit: result.shared.commit, changes: result.shared.changes } } : {}) } }, at);
      if (result.shared) saved = sharedSavedText(result.shared, by);
      options.onConfigChanged?.();
    }
    const playersNote = result.changed && typeof change.multiplayer === "boolean" ? await playersNoteOf(change.multiplayer).catch((error: unknown) => (change.multiplayer ? `Multiplayer is on, but sharing failed: ${error instanceof Error ? error.message : String(error)}` : "Singleplayer is on.")) : undefined;
    return sendJson(response, 200, { changed: result.changed, ...(saved ? { shared: saved } : {}), ...(playersNote ? { playersNote } : {}), ...configView() });
  }

  /** The configuration as the Settings page reads it, with the machine's budgets. */
  function configView(): ReturnType<typeof readConfigView> & { budgets?: Budgets } {
    const view = readConfigView(options.configFile, configOptions);
    return view.present && options.machineStore ? { ...view, budgets: options.machineStore.budgets() } : view;
  }

  /** What a switch of Players did, in a line: to multiplayer, what was shared (it is pushed now); to singleplayer, what stays and who else seems to be there. */
  async function playersNoteOf(multiplayer: boolean): Promise<string | undefined> {
    const view = readConfigView(options.configFile, configOptions);
    const config = view.present ? view.config : null;
    if (!config) return undefined;
    if (multiplayer) {
      if (!options.sharedSettings?.share) return undefined;
      const done = await options.sharedSettings.share(config.repoPath, config.remote, config.machineName);
      if (done.sharing) options.recordShare?.(done.sharing, config.machineName);
      if (done.state === "local") return "Multiplayer: the repository has no remote, so nothing is shared yet.";
      if (done.state === "pending") return `Multiplayer: not pushed yet: ${done.problem ?? "it goes with the next push"}`;
      return done.pushed ? "Shared: your Items and settings are pushed to the remote." : "Nothing new to share: the remote is up to date.";
    }
    // Other machines, as far as the code can tell cheaply: agents' claims and the machines that ever saved settings (hedged: one may be retired).
    const snapshot = snapshotHere();
    const here = options.machine ?? config.machineName;
    const others = new Set(busyMachines(snapshot.works, snapshot.sessions, options.machine, now()).filter((name) => name !== here && name !== "this machine"));
    for (const entry of options.settingsLog?.() ?? []) if (entry.machine && entry.machine !== here && entry.machine !== config.machineName) others.add(entry.machine);
    const warning = others.size > 0 ? ` Other machines have used this project (${[...others].sort().join(", ")}); if they still use this remote, they keep its copy.` : "";
    return `Singleplayer: Items and settings stay on this machine from now on. What is already on the remote stays there.${warning}`;
  }

  /**
   * Before a change of the Jira filter is saved (#141): the filter checked in form, then on Jira, which counts the open issues it adds
   * and removes. An answer to send instead of saving (400 refused, 409 to confirm what it adds), or null to save.
   */
  async function filterCheck(change: Record<string, unknown>, confirmed: boolean): Promise<{ status: number; body: unknown } | null> {
    const wanted = change.host;
    if (typeof wanted !== "object" || wanted === null || !Object.hasOwn(wanted, "filter")) return null;
    const view = readConfigView(options.configFile, configOptions);
    const host = view.present ? view.config?.host : undefined;
    if (host?.kind !== "jira") return null;
    const given = (wanted as Record<string, unknown>).filter;
    if (given !== null && typeof given !== "string") return null;
    const next = typeof given === "string" && given.trim() !== "" ? given.trim() : undefined;
    if (next === host.filter) return null;
    const refused = (message: string) => ({ status: 400, body: { error: { code: "CONFIG_REFUSED", message }, errors: [message] } });
    const problem = next === undefined ? null : jqlFragmentProblem(next);
    if (problem) return refused(`host.filter (${next}) ${problem}`);
    const level = view.present ? (view.config?.level ?? 0) : 0;
    const preview = await filterPreview(host, next, level, options.connect ?? { env: process.env });
    if (!preview.ok) return refused(preview.error);
    if (preview.added === 0 || confirmed) return null;
    return { status: 409, body: { error: { code: "FILTER_WIDENS", message: preview.lines.join(" ") }, errors: preview.lines, filter: { added: preview.added, removed: preview.removed, lines: preview.lines } } };
  }

  /**
   * Settings' "Connect to GitHub Issues" / "Connect to Jira" (#127). Without `confirm` it only says what connecting
   * would do, or why it cannot: the configuration checked as a whole, the token from the environment, one look at the host, no
   * agent session running on any machine; from the meta branch it lists the open Items to tick (`move`). With `confirm` and nothing
   * in the way it moves the ticked Items, then writes the shared `host` (one meta commit) and this machine's part. `mode: "join"`
   * sets this machine up for the host the project already has ("Set up this machine"): only this machine's part is written.
   */
  async function connect(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (options.configFile === undefined) return sendError(response, 404, "NO_CONFIG", "There is no project configuration: Scope Soup runs as a board only.");
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const view = readConfigView(options.configFile, configOptions);
    const current = view.present ? view.config?.host : undefined;
    const join = body.mode === "join";
    const given = join ? (current ? joinConnection(current, body) : { ok: false as const, error: "The project has no host in its settings to set this machine up for." }) : connectionOf(body);
    if (!given.ok) return sendError(response, 400, "BAD_FIELD", given.error);
    const { connection } = given;
    const person = picked();
    const editOptions = { ...configOptions, ...(person ? { by: person } : {}), join };
    if (given.kind === "metaBranch") return toMetaBranch(response, body, join, connection, current, person);
    const kind = given.kind;
    const deps = options.connect ?? { env: process.env };
    const host = connection.host;
    const target = kind === "github" ? `GitHub Issues (${String(host.repo)})` : `Jira (project ${String(host.project)})`;
    const snapshot = snapshotHere();
    // From another host only through the meta branch: GitHub and Jira are not connected to each other (#127).
    const across = !join && (current?.kind === "github" || current?.kind === "jira") && current.kind !== kind;
    const busy = join ? [] : busyMachines(snapshot.works, snapshot.sessions, options.machine, now());
    // The open Items a person may tick to move: from the meta branch only.
    const fromMeta = !join && current?.kind === "metaBranch" && items ? items : undefined;
    const open = fromMeta ? snapshot.works.filter((work) => work.ref.host === fromMeta.host && work.state !== "done" && work.state !== "abandoned") : [];
    const ticked = new Set(Array.isArray(body.move) ? body.move.filter((id): id is string => typeof id === "string") : []);
    const moving = open.filter((work) => ticked.has(work.ref.id));
    const checked = across ? null : await connectHost(options.configFile, connection, { ...editOptions, checkOnly: true });
    const looked = checked?.ok ? await lookAtHost(kind, connection, deps, { waitsForGitHubCi: view.present && view.config != null && mergeQueueCi(view.config) === "github" }) : { problems: [], lines: [] };
    // Said before anything is written (#410): a private tracker beside a public code repository. Only a warning.
    const publicCodeWords = checked?.ok && !join && options.publicCode
      ? await options.publicCode.before(kind === "github" ? { kind: "github", repo: String(host.repo) } : { kind: "jira", site: String(host.site), project: String(host.project) })
      : null;
    const problems = [
      ...(across ? [`The project's host is ${hostWhere(current)}. Going from there to ${HOST_NAME[kind]} goes through the meta branch: "Move back to the meta branch" first, then Connect.`] : []),
      ...(checked && !checked.ok ? checked.errors : looked.problems),
      ...(busy.length > 0 ? [busyText(busy, "Connecting")] : []),
      ...(moving.length > 0 && host.write !== true ? ['Moving Items needs writes on: tick "Let Scope Soup write", or move none.'] : []),
      // Links and parents the host cannot keep go in Scope Soup's records of the new issues: without them they would be lost silently (#394).
      ...(moving.length > 0 && !options.records ? ["Moving Items needs Scope Soup's records of the issues, which are kept on the meta branch with writes on: set it up (SCOPESOUP_META_WRITE=1 with an author) or move none."] : []),
    ];
    const stay = open.length - moving.length;
    const keeps = moving.length > 0 && fromMeta && problems.length === 0 ? await keepPreview(kind, connection, deps, options.records, moving) : [];
    const lines = join
      ? [
        ...looked.lines,
        ...(connection.email !== undefined ? [`Writes jira.email (${connection.email}) to this machine's scopesoup.config.json; the project's shared settings stay as they are.`] : []),
        "Start Scope Soup again on this machine: it reads the host, and starts agents, only then.",
      ]
      : [
        ...looked.lines,
        ...(publicCodeWords ? [`Warning: ${publicCodeWords}`] : []),
        `Host: ${target}${host.write ? "" : ", read-only"}, for every machine (one commit to the shared settings${person ? ` by ${person}` : ""}).`,
        ...(connection.email !== undefined ? [`Saves jira.email (${connection.email}) on this machine only.`] : []),
        ...(moving.length > 0 ? [`Moves ${plural(moving.length, "Item")} to ${target}: ${moving.map((work) => work.ref.id).join(", ")}. Each becomes an issue with its text and history; the old Item is closed, naming it.`] : []),
        ...keeps,
        ...(fromMeta ? [stay > 0 ? `The other ${plural(stay, "open Item")} ${stay === 1 ? "stays" : "stay"} on the meta branch, off the board.` : moving.length > 0 ? "No open Item stays behind." : "There are no open Items to move."] : []),
        `Other machines then need ${kind === "jira" ? `SCOPESOUP_JIRA_TOKEN${host.deployment === "datacenter" ? "" : " and a Jira email"}` : "SCOPESOUP_GITHUB_TOKEN"} ("Set up this machine for ${HOST_NAME[kind]}") before their agents start.`,
        "Then restart Scope Soup.",
      ];
    const listed = fromMeta ? { items: open.map((work) => ({ id: work.ref.id, title: work.title })) } : {};
    if (body.confirm !== true) return sendJson(response, 200, { problems, lines, ...listed });
    if (problems.length > 0) return sendJson(response, 400, { error: { code: "CONNECT_REFUSED", message: problems.join(" ") }, problems, lines, ...listed });
    let moved: MoveReport | undefined;
    if (moving.length > 0 && fromMeta) {
      const token = deps.env[TOKEN_VARIABLE[kind]] ?? "";
      const outside = new Map<string, string>();
      // The priority labels a move makes are Scope Soup's (offboarding lists them); the Items' own labels are the project's.
      const configFile = options.configFile;
      const onLabelCreated = (name: string): void => void (/^priority:/i.test(name) && recordInManifest(configFile, [{ kind: "label", repo: String(host.repo), name }], "scopesoup"));
      const to = hostFor(kind, connection, token, deps, options.records, { onOutside: (key, reason) => outside.set(key, reason), onLabelCreated });
      // Issues an earlier run made are found by their marker in the whole project, whatever the filter says.
      const find = kind === "jira" && typeof host.filter === "string" ? hostFor(kind, connection, token, deps, options.records, { unfiltered: true }).work : undefined;
      // No new session starts on this machine while the Items move; the switches are put back as they were after.
      const actor = person ?? "board";
      const paused = pauseRemembering(store, now().toISOString(), "connect", actor);
      try {
        moved = await moveItems({
          kind, items: moving, all: snapshot.works.filter((work) => work.ref.host === fromMeta.host), from: fromMeta.write, to, ...(find ? { find } : {}), by: actor,
          // Made now: the host said so while making it. Found again: read through the filter, as the board would.
          outside: async (made) => outside.get(made.id) ?? (find && (await to.work!.getWork(made)) === null ? `falls outside host.filter (${String(host.filter)}): Scope Soup would not read, show or touch it.` : undefined),
          beforeClose: () => {
            const fresh = snapshotHere();
            const still = busyMachines(fresh.works, fresh.sessions, options.machine, now());
            return still.length > 0 ? busyText(still, "Closing the old Items") : undefined;
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return sendJson(response, 400, { error: { code: "MOVE_REFUSED", message }, problems: [message], lines, ...listed });
      } finally {
        startAgain(store, paused, now().toISOString(), "connect", actor);
      }
      store.appendEvent({ kind: "items.moved", actor: person ?? "board", data: { to: kind, rows: moved.rows, ...(moved.failed ? { failed: moved.failed } : {}) } }, now().toISOString());
      // Not connected while a ticked Item is not moved: running it again finishes the move, making nothing twice.
      if (moved.failed) return sendJson(response, 500, { error: { code: "MOVE_FAILED", message: moveLines(moved).join(" ") }, problems: moveLines(moved), lines, ...listed });
    }
    await connected(response, connection, editOptions, { kind, join, person, lines, ...(moved ? { moved: moveLines(moved) } : {}) });
  }

  /**
   * The last step of a connect, a move back or a set-up: the host and this machine's part written, once everything moved. Answers the
   * request; true when it was written.
   */
  async function connected(response: ServerResponse, connection: HostConnection, editOptions: EditOptions & { join: boolean }, done: { kind: HostKind; join: boolean; person: string | undefined; lines: string[]; moved?: string[] }): Promise<boolean> {
    const { kind, join, person, lines, moved } = done;
    const result = await connectHost(options.configFile!, connection, editOptions);
    if (!result.ok) {
      sendJson(response, result.status, { error: { code: "CONNECT_REFUSED", message: result.errors.join(" ") }, problems: result.errors, lines, ...(moved ? { moved } : {}) });
      return false;
    }
    let saved: string | undefined;
    if (result.changed) {
      const by = person ?? "board";
      const fields = join ? [kind === "jira" ? "jira" : "meta"] : ["host", ...(connection.meta ? ["meta"] : [])];
      store.appendEvent({ kind: "config.changed", actor: by, data: { via: "board", fields, connect: kind, ...(join ? { join: true } : {}), ...(result.shared ? { shared: { commit: result.shared.commit, changes: result.shared.changes } } : {}) } }, now().toISOString());
      if (result.shared) saved = sharedSavedText(result.shared, by);
      options.onConfigChanged?.();
    }
    sendJson(response, 200, { done: true, problems: [], lines, ...(moved ? { moved } : {}), ...(saved ? { shared: saved } : {}), ...configView() });
    return true;
  }

  /**
   * Settings' "Move back to the meta branch" (#134), and "Set up this machine" for a project on the meta branch. Without
   * `confirm` it says what it would do: this machine's meta part checked, the old host's open issues listed to tick (`move`), no agent
   * session on any machine. With `confirm` the ticked issues move (`src/items/moveToMeta.ts`), and only once every one moved the shared
   * `host` becomes the meta branch (one meta commit) and this machine's `meta` part is written; the old host's part stays beside it.
   */
  async function toMetaBranch(response: ServerResponse, body: Record<string, unknown>, join: boolean, connection: HostConnection, current: HostConfig | undefined, person: string | undefined): Promise<void> {
    const editOptions = { ...configOptions, ...(person ? { by: person } : {}), join };
    const meta = connection.meta;
    const prefix = meta?.prefix || "?";
    const part = `commits as ${meta?.authorName || "?"} <${meta?.authorEmail || "?"}>, Item ids ${prefix}-1, ${prefix}-2, ...`;
    const checked = await connectHost(options.configFile!, connection, { ...editOptions, checkOnly: true });
    const problems = [...metaPartProblems(meta, !join && current?.kind === "jira" ? current.project : undefined), ...(checked.ok ? [] : checked.errors)];
    if (join) {
      const lines = [`This machine ${part}; the project's shared settings stay as they are.`, "Then restart Scope Soup here: it reads the meta branch, and starts agents, only then."];
      if (body.confirm !== true) return sendJson(response, 200, { problems, lines });
      if (problems.length > 0) return sendJson(response, 400, { error: { code: "CONNECT_REFUSED", message: problems.join(" ") }, problems, lines });
      await connected(response, connection, editOptions, { kind: "metaBranch", join, person, lines });
      return;
    }
    const from = current?.kind === "github" || current?.kind === "jira" ? current : undefined;
    if (!from) problems.push(current?.kind === "metaBranch" ? "The project's Items are on the meta branch already." : "The project's host is set by the environment: there is nothing to move back from.");
    const deps = options.connect ?? { env: process.env };
    const variable = from ? TOKEN_VARIABLE[from.kind] : undefined;
    const token = variable ? deps.env[variable] : undefined;
    const snapshot = snapshotHere();
    const busy = busyMachines(snapshot.works, snapshot.sessions, options.machine, now());
    if (busy.length > 0) problems.push(busyText(busy, "Moving back"));
    const where = from ? hostWhere(from) : "";
    const lines: string[] = [];
    let source: MoveSource | undefined;
    let open: { id: string; title: string; held: HeldIssue }[] = [];
    let unread = false;
    if (from && token) {
      try {
        source = sourceOf(from, token, deps, options.records);
        open = await source.list();
        lines.push(`${variable} is set and reads ${plural(open.length, "open issue")} of ${where}.`);
      } catch (error) {
        unread = true;
        source = undefined;
        problems.push(`${where} could not be read with the token in ${variable}: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (from) lines.push(`${variable} is not set in the environment Scope Soup was started in, so the open issues of ${where} cannot be listed and none can move. Set it and start Scope Soup again to move some.`);
    const ticked = new Set(Array.isArray(body.move) ? body.move.filter((id): id is string => typeof id === "string") : []);
    const moving = open.filter((issue) => ticked.has(issue.id));
    const close = body.close === true;
    if (moving.length > 0 && from && !from.write) problems.push(`${where} is read-only here (host.write is false), so its issues cannot be told where they went: move none, or connect it with writes on first.`);
    if (moving.length > 0 && !options.metaBranch) problems.push("This Scope Soup cannot write the meta branch here, so nothing can move.");
    const hostName = from?.kind === "jira" ? "Jira" : "GitHub";
    const marked = close ? (from?.kind === "jira" ? "closed there" : "closed there as not planned") : from?.kind === "github" ? "left open, labelled moved-to-scopesoup" : "left open";
    const stay = open.length - moving.length;
    lines.push(
      `Host: the meta branch, for every machine (one commit to the shared settings${person ? ` by ${person}` : ""}).`,
      `This machine: ${part}`,
      ...(moving.length > 0
        ? [
          `Moves ${plural(moving.length, "issue")} to the meta branch: ${moving.map((issue) => issue.id).join(", ")}. Their text comes along; their comments go to the Items' logs.`,
          ...(from ? keepBackLines(from.kind, moving.map((issue) => issue.held)) : []),
          `Then each gets a comment on ${hostName} naming its new Item and is ${marked}.`,
        ]
        : []),
      ...(source && !unread ? [stay > 0 ? `The other ${plural(stay, "open issue")} ${stay === 1 ? "stays" : "stay"} on ${where}, off the board.` : moving.length > 0 ? "No open issue stays behind." : "There are no open issues to move."] : []),
      `Other machines then need their own name, email and id prefix ("Set up this machine for the meta branch") before their agents start.`,
      `Agents here stay paused: restart Scope Soup, then press Resume all.`,
    );
    const listed = source ? { items: open.map(({ id, title }) => ({ id, title })) } : {};
    if (body.confirm !== true) return sendJson(response, 200, { problems, lines, ...listed });
    if (problems.length > 0) return sendJson(response, 400, { error: { code: "CONNECT_REFUSED", message: problems.join(" ") }, problems, lines, ...listed });
    let moved: MoveBackReport | undefined;
    const actor = person ?? "board";
    // No new session starts on this machine from here. The old host is read until Scope Soup starts again, so after a move back that
    // succeeded the switches stay paused (a person presses Resume all after the restart); they are put back only when it stops.
    const paused = pauseRemembering(store, now().toISOString(), "connect", actor);
    const resume = () => startAgain(store, paused, now().toISOString(), "connect", actor);
    if (moving.length > 0 && source && from && meta && options.metaBranch) {
      const target = options.metaBranch(meta);
      try {
        const items = await source.read(moving.map((issue) => issue.id));
        moved = await moveBack({
          kind: from.kind, source: source.source, items, to: target, from: source.old, close, by: actor,
          beforeClose: () => {
            const fresh = snapshotHere();
            const still = busyMachines(fresh.works, fresh.sessions, options.machine, now());
            return still.length > 0 ? busyText(still, "Marking the old issues") : undefined;
          },
        });
      } catch (error) {
        resume();
        const message = error instanceof Error ? error.message : String(error);
        return sendJson(response, 400, { error: { code: "MOVE_REFUSED", message }, problems: [message], lines, ...listed });
      } finally {
        await target.stop?.().catch(() => undefined);
      }
      store.appendEvent({ kind: "items.moved", actor, data: { from: from.kind, to: "metaBranch", rows: moved.rows, ...(moved.failed ? { failed: moved.failed } : {}) } }, now().toISOString());
      // Not switched while a ticked issue is not moved: running it again finishes the move, making nothing twice.
      if (moved.failed) {
        resume();
        return sendJson(response, 500, { error: { code: "MOVE_FAILED", message: moveBackLines(moved).join(" ") }, problems: moveBackLines(moved), lines, ...listed });
      }
    }
    if (!(await connected(response, connection, editOptions, { kind: "metaBranch", join, person, lines, ...(moved ? { moved: moveBackLines(moved) } : {}) }))) resume();
  }

  /** What this machine lacks for the project's host (#127), for the board's "Set up this machine" note; null when nothing. */
  function setupNow(): { setup: MachineSetup; host: Record<string, unknown> } | null {
    if (!options.machineSetup) return null;
    const host = options.configFile === undefined ? undefined : readConfigView(options.configFile, configOptions);
    const shared = host?.present ? host.config?.host : undefined;
    if (!shared) return null;
    const { email: _own, authorName: _name, authorEmail: _email, prefix: _prefix, repoPath: _path, ...shown } = shared as Record<string, unknown>;
    return { setup: options.machineSetup, host: shown };
  }

  /** The project now, or null when there is none or it cannot be read. */
  const projectNow = (): ProjectInfo | null => {
    try {
      return options.project?.() ?? null;
    } catch {
      return null;
    }
  };

  /**
   * Opens one of the project's folders in the file manager. The body names the folder (`{ folder: "checkout" | "clone" |
   * "config" }`) and nothing else: the path is the configuration's, never one the page sends.
   */
  async function openProjectFolder(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    const extra = Object.keys(body).filter((key) => key !== "folder");
    if (extra.length > 0) return sendError(response, 400, "BAD_FOLDER", `Only folder is read (a name: checkout, clone or config); a path is never taken from the page. Not read: ${extra.join(", ")}.`);
    const name = body.folder;
    if (!isFolderName(name)) return sendError(response, 400, "BAD_FOLDER", "folder must be checkout, clone or config.");
    const project = projectNow();
    if (!project) return sendError(response, 404, "NO_CONFIG", "There is no project configuration, so there is no folder to open.");
    const path = project.folders[name];
    if (path === undefined) return sendError(response, 404, "NO_FOLDER", name === "checkout" ? "The configuration names no checkout of your own: set ownClone (or realPaths) in scopesoup.config.json." : `The configuration names no ${name} folder.`);
    if (!isFolder(path)) return sendError(response, 404, "FOLDER_MISSING", `${path} is not a folder on this machine.`);
    try {
      await (options.openFolder ?? openFolder)(path);
    } catch (error) {
      return sendError(response, 500, "OPEN_FAILED", `Could not start the file manager on ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return sendJson(response, 200, { opened: name, path });
  }

  /**
   * Opens an Item's change, or one file of it, in the person's diff tool on this machine. The body is `{ ref, file? }` and nothing
   * else: no command, no path, no tool. Only from this machine (the socket and the Host header are loopback, also when the server
   * listens on the LAN), because it starts a program with a window.
   */
  async function openDiff(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await jsonBody(request, response);
    if (body === undefined) return;
    if (!isLoopback(request.socket.remoteAddress?.replace(/^::ffff:/i, "") ?? "") || !isLoopbackHost(request.headers.host)) {
      return sendError(response, 403, "NOT_LOCAL", "A diff tool opens only from the machine Scope Soup runs on.");
    }
    const extra = Object.keys(body).filter((key) => key !== "ref" && key !== "file");
    if (extra.length > 0) return sendError(response, 400, "BAD_BODY", `Only ref and file are read. Not read: ${extra.join(", ")}.`);
    if (typeof body.ref !== "string" || body.ref === "") return sendError(response, 400, "REF_MISSING", "Give the item as ref: host:work:id.");
    if (body.file !== undefined && (typeof body.file !== "string" || body.file === "")) return sendError(response, 400, "BAD_FILE", "file must be a path from the change's file list.");
    const page = buildItemPage(snapshotHere(), body.ref, now(), undefined, self());
    if (!page) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${body.ref}.`);
    if (!options.openDiff) return sendError(response, 404, "NO_CONFIG", "This server has no project configuration, so it has no clones to open a diff in.");
    const file = body.file;
    const opened = await options.openDiff(page.item.ref, file);
    if (!opened.ok) return sendError(response, opened.status, opened.code, opened.message);
    store.appendEvent({ kind: "person.opened_diff", subject: refKey(page.item.ref), actor: picked() ?? "board", data: { reason: `${picked() ?? "Someone"} opened ${file ?? "the change"} of ${page.item.ref.id} in the diff tool (${opened.tool}).`, tool: opened.tool, ...(file !== undefined ? { file } : {}) } }, now().toISOString());
    return sendJson(response, 200, { opened: true, tool: opened.tool, ...(file !== undefined ? { file } : {}) });
  }

  /**
   * The overview's one line at level 0: how many ready Items have no triage. With a project configuration only
   * (board-only mode runs no sessions), and only at level 0.
   */
  const withoutTriageNow = (snapshot: ReturnType<typeof loadSnapshot>): number => {
    if (options.configFile === undefined || (options.planning?.().level ?? 0) !== 0) return 0;
    return countWithoutTriage(snapshot.works, snapshot.changes, loadJobs(store), now().toISOString());
  };

  /** The POST endpoints that record who did it; the board names its picked person, or the request is refused. */
  const NEEDS_PERSON = new Set(["/api/answer", "/api/answers", "/api/proposal", "/api/rewrite", "/api/proposed-rewrite", "/api/start-over", "/api/chat", "/api/decisions", "/api/item/edit", "/api/item/link", "/api/item/vote", "/api/item/place", "/api/item/resolve", "/api/item/media/delete", "/api/item/move", "/api/item/pick", "/api/item/untriage"]);

  /** The Item a request names by its key, as the store has it. */
  const workByKey = (key: string): WorkItem | undefined => snapshotHere().works.find((work) => refKey(work.ref) === key);
  /**
   * The meta branch an Item lives on, with its write port: the project's Items, or the meta branch a GitHub or Jira project keeps its
   * drafts on (#339), so a draft is edited, linked, scoped and closed there like any meta branch Item. Undefined for an Item of
   * another host (GitHub, Jira: `hostEdit`). The Item page and every Item endpoint that writes the meta branch ask this.
   */
  const metaOf = (ref: Ref): { host: string; write: WritePort } | undefined =>
    items && ref.host === items.host ? items : options.drafts && ref.host === options.drafts.host ? { host: options.drafts.host, write: options.drafts.write } : undefined;
  /** Why an Item has no place in an order (vote and place, and the page's vote buttons): a draft is in none until it is approved. */
  const orderOff = (work: { ref: Ref; draft?: unknown }): string | undefined =>
    work.draft ? `${work.ref.id} is a draft: it has no place in the order until a person approves it.` : undefined;

  /** `GET /media/<item key>/<name>`: one image, as the image it is and nothing else (no sniffing, no script, no frame). */
  async function serveMedia(path: string, response: ServerResponse, headOnly: boolean): Promise<void> {
    const parts = path.slice("/media/".length).split("/");
    let key = "";
    try {
      key = decodeURIComponent(parts[0] ?? "");
    } catch {
      key = "";
    }
    const work = parts.length === 2 ? workByKey(key) : undefined;
    const found = work && options.media ? await options.media.read(work.ref, parts[1]!).catch(() => null) : null;
    if (!found) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
      response.end("No such image.\n");
      return;
    }
    response.writeHead(200, {
      "Content-Type": found.type,
      "Content-Length": String(found.bytes.length),
      "X-Content-Type-Options": "nosniff",
      // Opened on its own (an SVG above all): nothing it holds may run, load or be framed.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; sandbox",
      "Content-Disposition": "inline",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "private, no-cache",
    });
    response.end(headOnly ? undefined : found.bytes);
  }

  /** Drafts being decided now: a second answer waits for the first instead of moving the draft twice. */
  const deciding = new Set<string>();

  /**
   * A person's answer to a draft's question (#339): Approve or Deny (`src/server/drafts.ts`). A refused one writes no answer,
   * so the question stays open and the reply says why. An Approve that stopped part way (the move, or the `approved` line after it)
   * leaves a draft, which Approve again finishes: nothing is made twice.
   */
  async function answerDraft(response: ServerResponse, draft: WorkItem, entries: AnswerEntry[]): Promise<void> {
    const key = refKey(draft.ref);
    const asked = draftQuestion(draft);
    const entry = entries[0];
    if (!asked || !entry || entries.length > 1) return sendError(response, 400, "DUPLICATE_ANSWER", `${draft.ref.id} is a draft: its one question is answered Approve or Deny.`);
    if (entry.index !== undefined || (entry.to !== undefined && Date.parse(entry.to) !== Date.parse(asked.at))) return sendError(response, 404, "QUESTION_NOT_FOUND", `No open question ${entry.to ?? entry.index} on ${key}: reload the item.`);
    const action = draftAction(entry.text);
    if (!action) return sendError(response, 400, "BAD_ANSWER", `${draft.ref.id} is a draft: answer Approve or Deny. Edit its text first with Edit.`);
    const drafts = options.drafts;
    if (!drafts) return sendError(response, 403, "READ_ONLY", "No meta branch can be written here, so drafts cannot be decided.");
    if (deciding.has(key)) return sendError(response, 409, "DECIDING", "This draft is being decided now.");
    deciding.add(key);
    try {
      const done = await decideDraft(store, drafts, draft, action, by().who, now().toISOString());
      if (!done.ok) return sendError(response, done.status, done.code, done.message);
      const made = refKey(done.item) !== key ? { made: refKey(done.item) } : {};
      store.appendEvent({ kind: "person.draft_decided", subject: key, actor: by().who, data: { verdict: action === "approve" ? "approved" : "denied", title: draft.title, reason: done.message, ...made } }, now().toISOString());
      await options.syncNow?.();
      return sendJson(response, 200, { recorded: true, released: false, message: done.message, ref: refKey(done.item) });
    } catch (error) {
      store.appendEvent({ kind: "orchestrator.host_write_failed", subject: key, actor: by().who, data: { reason: `Could not ${action} the draft ${draft.ref.id}: ${error instanceof Error ? error.message : String(error)}` } }, now().toISOString());
      await options.syncNow?.();
      return sendError(response, 502, "WRITE_REFUSED", error instanceof Error ? error.message : String(error));
    } finally {
      deciding.delete(key);
    }
  }

  /** `POST /api/item/media/delete` with `{ ref, name }`: the image goes here and, when it was pushed, from the media ref. */
  async function deleteMedia(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readJson(request);
    const ref = typeof body.ref === "string" ? body.ref : "";
    const name = typeof body.name === "string" ? body.name : "";
    const work = workByKey(ref);
    if (!work) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
    if (!options.media) return sendError(response, 404, "NO_MEDIA", "This server keeps no images.");
    const result = await options.media.remove(work.ref, name, picked() ?? "board");
    if (!result.removed) return sendError(response, 404, "MEDIA_NOT_FOUND", `No image ${name} on ${work.ref.id}.`);
    // Gone here, but the remote's ref still has it: the page says so; Scope Soup tries again every hour.
    if (result.ref === "failed") return sendError(response, 502, "MEDIA_STILL_ON_REMOTE", `Deleted here, but still on the remote: ${result.problem ?? "the remote could not be updated"}. Scope Soup tries again every hour.`);
    return sendJson(response, 200, result);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Every request, files and the event stream too: only a page opened on this machine's own address is answered.
    if (options.allowLan !== true && !isLoopbackHost(request.headers.host)) {
      request.resume();
      return sendError(response, 403, "NOT_LOCAL", "Scope Soup answers only on 127.0.0.1 or localhost, unless it was started with SCOPESOUP_ALLOW_LAN=1.");
    }
    const person = readPersonHeader(request.headers[PERSON_HEADER]);
    if (typeof person === "object") return sendError(response, 400, "BAD_PERSON", person.problem);
    return requestPerson.run(person, () => route(request, response));
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const method = request.method ?? "GET";
    const path = url.pathname;

    if (path.startsWith("/api/")) {
      // Reads too: some ask git or GitHub.
      if (isCrossSite(request)) {
        request.resume();
        return sendError(response, 403, "CROSS_ORIGIN", "Requests from another site are refused.");
      }
      if (method === "POST") {
        if (!sameOrigin(request)) return sendError(response, 403, "CROSS_ORIGIN", "Requests from another origin are refused.");
        if (NEEDS_PERSON.has(path) && !picked()) {
          request.resume();
          return sendError(response, 400, "PERSON_MISSING", "Pick who you are at the top of the board first: the answer records who gave it.");
        }
        if (path === "/api/answer") return answer(request, response);
        if (path === "/api/answers") return answers(request, response);
        if (path === "/api/proposal") return proposal(request, response);
        if (path === "/api/rewrite") return rewriteRequest(request, response);
        if (path === "/api/proposed-rewrite") return proposedRewriteRequest(request, response);
        if (path === "/api/start-over") return startOver(request, response);
        if (path === "/api/chat") return chatSend(request, response);
        if (path === "/api/items") return createItem(request, response);
        if (path === "/api/decisions") return settleDecisions(request, response);
        if (path === "/api/item/edit") return withChildren(editItem, request, response);
        if (path === "/api/item/link") return linkRequest(request, response);
        if (path === "/api/item/scope") return scopeRequest(request, response);
        if (path === "/api/item/vote") return vote(request, response);
        if (path === "/api/item/place") return place(request, response);
        if (path === "/api/item/move") return withChildren(moveItem, request, response);
        if (path === "/api/item/pick") return pickState(request, response);
        if (path === "/api/item/untriage") return untriage(request, response);
        if (path === "/api/item/resolve") return resolve(request, response);
        if (path === "/api/item/media/delete") return deleteMedia(request, response);
        if (path === "/api/item/claim") return person(request, response, "claim");
        if (path === "/api/item/handback") return person(request, response, "handback");
        if (path === "/api/item/release") return person(request, response, "release");
        if (path === "/api/item/assign") return person(request, response, "assign");
        if (path === "/api/config") return changeConfig(request, response);
        if (path === "/api/connect") return connect(request, response);
        if (path === "/api/open-folder") return openProjectFolder(request, response);
        if (path === "/api/open-diff") return openDiff(request, response);
        request.resume();
        // Each switch on its lane: /api/{triage,implement,review,merge-queue}/{start,pause}; /api/agents/... is the three roles at once.
        const switched = /^\/api\/(triage|implement|review|merge-queue|agents)\/(start|pause)$/.exec(path);
        if (switched) return sendJson(response, 200, control(`${switched[1] === "merge-queue" ? "mergeQueue" : switched[1] as "triage" | "implement" | "review" | "agents"}.${switched[2] as "start" | "pause"}`, "board"));
        if (path === "/api/stop") return sendJson(response, 200, control("stop", "board"));
        // The old stop switch, kept for scripts: pause pauses all four switches (running sessions finish their step);
        // resume resumes all four. Stop is the one that ends sessions.
        if (path === "/api/pause") return sendJson(response, 200, control("pause", "/api/pause"));
        if (path === "/api/resume") return sendJson(response, 200, control("resume", "/api/resume"));
        if (path === "/api/queue/resume") {
          const asked = requestQueueResume(store, now().toISOString(), picked() ?? "board");
          return asked.ok ? sendJson(response, 200, { requested: true }) : sendError(response, 409, "QUEUE_NOT_PAUSED", asked.reason);
        }
        if (path === "/api/public-code/dismiss") {
          options.publicCode?.dismiss();
          return sendJson(response, 200, { notice: null });
        }
        if (path === "/api/branch-protection/dismiss") {
          options.branchProtection?.dismiss();
          return sendJson(response, 200, { warning: null });
        }
        if (path.startsWith("/api/upgrade/")) {
          const upgrade = options.upgrade;
          if (!upgrade) return sendError(response, 404, "NO_UPGRADE", "This server has no upgrade.");
          if (path === "/api/upgrade/check") return sendJson(response, 200, await upgrade.check());
          if (path === "/api/upgrade/get") return sendJson(response, 202, upgrade.getLatest());
          if (path === "/api/upgrade/back") return sendJson(response, 202, upgrade.goBack());
          if (path === "/api/upgrade/cancel") return sendJson(response, 200, upgrade.cancel());
          if (path === "/api/upgrade/dismiss") return sendJson(response, 200, upgrade.dismissNote());
        }
        if (path === "/api/refresh") {
          options.onRefresh?.();
          return sendJson(response, 202, { accepted: true });
        }
        return sendError(response, 404, "NOT_FOUND", `No such endpoint: POST ${path}`);
      }
      if (method !== "GET") {
        response.setHeader("Allow", "GET, POST");
        return sendError(response, 405, "METHOD_NOT_ALLOWED", `${method} is not supported.`);
      }
      if (path === "/api/events") return streams.open(request, response, url);
      if (path === "/api/board") {
        const snapshot = snapshotHere();
        const without = withoutTriageNow(snapshot);
        const project = projectNow();
        return sendJson(response, 200, { ...boardNow(), ...(project ? { project: { ...projectView(project), ...(options.configFile !== undefined ? { renamable: true } : {}) } } : {}), canWrite: newItemsHost() !== undefined, ...(options.replay ? { replay: true } : {}), people: knownPeople(snapshot.works, loadAnswers(store), options.jiraItems?.host), ...(Object.keys(peopleNames(snapshot.works, options.jiraItems?.host)).length > 0 ? { peopleNames: peopleNames(snapshot.works, options.jiraItems?.host) } : {}), ...(without > 0 ? { withoutTriage: without } : {}) });
      }
      if (path === "/api/items") return sendJson(response, 200, (({ snapshot, notTriaged }) => buildItemList(snapshot, parseListQuery(url.searchParams), now(), picked(), notTriaged))(triageView()));
      // The item commands' list: who holds what, as one person sees it (`?as=name`).
      if (path === "/api/item/rows") {
        const who = url.searchParams.get("as")?.trim();
        if (!items?.work || !who) return sendError(response, 400, "BAD_FIELD", "Give ?as=<the person>; the items need a host that can be read here.");
        const backend: Backend = { kind: "metaBranch", host: items.host, ...(options.machine ? { machine: options.machine } : {}), who, work: items.work, write: items.write, now, mainBranch: "main", storedLinks: () => readLinks(store) };
        const search = url.searchParams.get("search")?.trim();
        let rows: Row[];
        try {
          rows = await listItems(backend, { mine: url.searchParams.has("mine"), free: url.searchParams.has("free"), all: url.searchParams.has("all"), open: url.searchParams.has("open"), ...(url.searchParams.get("childrenOf") ? { childrenOf: url.searchParams.get("childrenOf")! } : {}), ...(url.searchParams.get("relatedTo") ? { relatedTo: url.searchParams.get("relatedTo")! } : {}), ...(search ? { search } : {}) });
        } catch (error) {
          if (error instanceof Refused) return sendError(response, 404, "REFUSED", error.message);
          throw error;
        }
        return sendJson(response, 200, { rows });
      }
      // Whether the Item's branch is on the remote now, so the Item page shows the right command to start working.
      if (path === "/api/item/branch") {
        const id = url.searchParams.get("id")?.trim();
        if ((!items && !options.jiraItems) || !id) return sendError(response, 400, "BAD_FIELD", "Give ?id=<the item>; the items need a host that can be written here.");
        let branch: string;
        try {
          branch = workBranch(holdHost(id) === "jira" ? itemRefOn({ kind: "jira", host: options.jiraItems!.host }, id) : itemRef(id));
        } catch (error) {
          return sendError(response, 400, "BAD_FIELD", error instanceof Error ? error.message : String(error));
        }
        if (!options.branches) return sendJson(response, 200, { branch, problem: "Scope Soup cannot read the project's remote here." } satisfies ItemBranchState);
        try {
          return sendJson(response, 200, { branch, onRemote: await options.branches.exists(branch) } satisfies ItemBranchState);
        } catch (error) {
          return sendJson(response, 200, { branch, problem: error instanceof Error ? error.message : String(error) } satisfies ItemBranchState);
        }
      }
      // The item commands' show: one item in full.
      if (path === "/api/item/show") {
        const id = url.searchParams.get("id")?.trim();
        if (!items?.work || !id) return sendError(response, 400, "BAD_FIELD", "Give ?id=<the item>; the items need a host that can be read here.");
        const backend: Backend = { kind: "metaBranch", host: items.host, who: url.searchParams.get("as")?.trim() || "someone", work: items.work, write: items.write, now, mainBranch: "main", storedLinks: () => readLinks(store) };
        try {
          return sendJson(response, 200, { item: await itemDetails(backend, id) });
        } catch (error) {
          if (error instanceof Refused) return sendError(response, 404, "REFUSED", error.message);
          throw error;
        }
      }
      if (path === "/api/chat") {
        const ref = url.searchParams.get("ref");
        if (!ref) return sendError(response, 400, "REF_MISSING", "Give the item as ?ref=host:work:id.");
        if (!workByKey(ref)) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
        if (!options.chat) return sendJson(response, 200, { now: now().toISOString(), sessions: [], blocked: "This server has no project configuration, so it runs no sessions." });
        return sendJson(response, 200, options.chat.view(ref));
      }
      // One session's details behind its row in the Rounds table.
      if (path === "/api/session") {
        const id = url.searchParams.get("id")?.trim();
        if (!id) return sendError(response, 400, "BAD_FIELD", "Give the session as ?id=<Scope Soup's session id>.");
        const details = sessionDetails(store, id);
        if (!details) return sendError(response, 404, "SESSION_NOT_FOUND", `No session ${id} is kept here.`);
        const held = store.get<Session>({ host: "scopesoup", kind: "session", id });
        const use = held && !details.session.use ? sessionUses(store, [held], now(), options.machineStore?.histories()).get(id) : undefined;
        if (use) details.session.use = use;
        return sendJson(response, 200, details);
      }
      if (path === "/api/status") return sendJson(response, 200, toStatusView(boardNow()));
      // For a service monitor: reads only the store's last event number, not the board.
      if (path === "/api/health") {
        // Which project this server serves: the item commands use a server only for their own project.
        const project = projectNow();
        return sendJson(response, 200, { ok: true, pid: process.pid, seq: store.lastSeq(), now: now().toISOString(), ...(project ? { project: { name: project.name, repository: project.repository } } : {}) });
      }
      if (path === "/api/config") return sendJson(response, 200, configView());
      // This machine's meta part too, which the meta branch's dialogs fill in (names and a prefix, nothing secret).
      if (path === "/api/machine-setup") return sendJson(response, 200, { ...(setupNow() ?? { setup: null }), ...(options.configFile ? { meta: metaPartOf(options.configFile) } : {}) });
      if (path === "/api/offboard") {
        if (!options.offboard) return sendJson(response, 200, { now: now().toISOString(), available: false, reason: "This server has no project configuration, so Scope Soup has left nothing for this project." });
        try {
          return sendJson(response, 200, await options.offboard());
        } catch (error) {
          return sendJson(response, 200, { now: now().toISOString(), available: false, reason: `The list could not be made: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      if (path === "/api/public-code") return sendJson(response, 200, { notice: (await options.publicCode?.read()) ?? null });
      if (path === "/api/branch-protection") return sendJson(response, 200, { warning: (await options.branchProtection?.read()) ?? null });
      if (path === "/api/upgrade") {
        if (!options.upgrade) return sendError(response, 404, "NO_UPGRADE", "This server has no upgrade.");
        return sendJson(response, 200, options.upgrade.view());
      }
      // Replay (#454): the meta branch's steps, and the board at one, built from its Items alone as a board without jobs is, with the
      // sessions whose line the step wrote shown at work.
      if (path === "/api/replay" && options.replay) return sendJson(response, 200, { steps: pastSteps(await options.replay.steps()).map(pastStepView) });
      if (path === "/api/replay/board" && options.replay) {
        const past = await options.replay.at(url.searchParams.get("commit") ?? "");
        if (!past) return sendError(response, 404, "NO_SUCH_STEP", "That step is not in the meta branch's history.");
        return sendJson(response, 200, withPastSessions(buildBoard(pastSnapshot(past.works, past.changes, past.at), new Date(past.at)), past.works, past.lines));
      }
      if (path === "/api/activity") {
        let settings: SettingsLogEntry[] = [];
        try {
          settings = options.settingsLog?.() ?? [];
        } catch {
          // A settings' log that cannot be read leaves only its rows out.
        }
        return sendJson(response, 200, activityView(store, settings, now(), options.machineStore?.histories()));
      }
      if (path === "/api/settings/log") return sendJson(response, 200, { now: now().toISOString(), entries: options.settingsLog?.() ?? [] });
      if (path === "/api/diff") {
        const ref = url.searchParams.get("ref");
        if (!ref) return sendError(response, 400, "REF_MISSING", "Give the item as ?ref=host:work:id.");
        const page = buildItemPage(snapshotHere(), ref, now(), undefined, self());
        if (!page) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
        if (!options.diff) return sendJson(response, 200, { now: now().toISOString(), available: false, reason: "This server has no project configuration, so it has no branches to show." });
        return sendJson(response, 200, await options.diff(page.item.ref));
      }
      if (path === "/api/usage") {
        const span = parseSpan(url.searchParams.get("span"));
        if (!span) return sendError(response, 400, "SPAN_INVALID", "Give the span as ?span=5h, 7d or <N>d with N from 1 to 30.");
        const snapshot = snapshotHere();
        const plan = options.planning?.();
        if (plan?.plannedSessions !== undefined) snapshot.plannedSessions = plan.plannedSessions;
        let name: string | undefined;
        try {
          name = options.project?.()?.name;
        } catch {
          // The page names no project.
        }
        const machine = options.machineStore;
        return sendJson(response, 200, buildUsageView(store, snapshot, span, now(), plan?.budget, plan?.allowances, { ...(machine ? { others: machine.others(), histories: machine.histories() } : {}), ...(name ? { name } : {}) }));
      }
      if (path === "/api/history") {
        if (!options.history) return sendJson(response, 200, { now: now().toISOString(), available: false, reason: "Commits show when Scope Soup runs with a project configuration; this board reads no repository." });
        const asked = url.searchParams.get("limit");
        return sendJson(response, 200, await options.history(asked === null ? Number.NaN : Number(asked)));
      }
      if (path === "/api/commit") {
        const sha = url.searchParams.get("sha") ?? "";
        if (!isSha(sha)) return sendError(response, 400, "SHA_INVALID", "Give the commit as ?sha=<hex id>.");
        if (!options.commit) return sendJson(response, 200, { now: now().toISOString(), available: false, reason: "Commits show when Scope Soup runs with a project configuration; this board reads no repository." });
        return sendJson(response, 200, await options.commit(sha));
      }
      if (path === "/api/item/drop") {
        // What a drag on the board needs of an Item, much less than its page: where it may be dropped (the State menu's inputs) and
        // what planning the drop reads (label, stamp). Read-only; the page's rules (`menuParts`) answer it.
        const ref = url.searchParams.get("ref");
        if (!ref) return sendError(response, 400, "REF_MISSING", "Give the item as ?ref=host:work:id.");
        const { snapshot, notTriaged } = triageView();
        const page = buildItemPage(snapshot, ref, now(), undefined, self(), notTriaged);
        if (!page) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
        const ours = items !== undefined && page.item.ref.host === items.host;
        const onHost = options.hostEdit !== undefined && page.item.ref.host === options.hostEdit.host;
        const { hold, moves, remote } = await menuParts(snapshot, page);
        const drop: DropView = {
          lane: page.lane,
          item: { state: page.item.state, ...(page.item.backlog ? { backlog: true as const } : {}), label: page.item.label, stamp: page.item.stamp, ...(page.item.holder ? { holder: page.item.holder } : {}) },
          bands: droppedBands(snapshot, snapshot.works.find((work) => refKey(work.ref) === refKey(page.item.ref))),
          sessions: { live: page.sessions.live.map((session) => ({ role: session.role, ...(session.chat ? { chat: session.chat } : {}) })) },
          canEdit: (ours && items.write.editWork !== undefined) || onHost,
          ...(hold ? { hold } : {}),
          ...(moves && options.configFile !== undefined ? { moves } : {}),
          ...remote,
        };
        return sendJson(response, 200, drop);
      }
      if (path === "/api/item") {
        const ref = url.searchParams.get("ref");
        if (!ref) return sendError(response, 400, "REF_MISSING", "Give the item as ?ref=host:work:id.");
        const { snapshot, notTriaged } = triageView();
        let page = buildItemPage(snapshot, ref, now(), undefined, self(), notTriaged);
        if (!page) return sendError(response, 404, "ITEM_NOT_FOUND", `No item ${ref}.`);
        if (options.blocking && page.item.ref.host === options.blocking.host) {
          // One request; when it fails, the page shows what the store's items say.
          const blocking = await options.blocking.list(page.item.ref).catch(() => undefined);
          if (blocking) page = buildItemPage(snapshot, ref, now(), blocking, self(), notTriaged) ?? page;
        }
        const meta = metaOf(page.item.ref);
        const ours = meta !== undefined;
        if (meta?.write.conflictVersions && page.item.hostState.includes("conflict:")) {
          const conflict = await meta.write.conflictVersions(page.item.ref);
          if (conflict) page.conflict = conflict;
        }
        const todoCard = boardNow().lanes.find((lane) => lane.lane === "todo")?.cards.find((card) => card.key === ref);
        if (todoCard?.why) page.why = todoCard.why;
        if (todoCard?.why && page.item.state !== "done" && page.item.state !== "abandoned" && !orderOff(page.item) && (!!options.votes?.(page.item.ref.host) || !!meta?.write.editWork)) {
          page.canVote = true;
          if (todoCard.voteOff) page.voteOff = todoCard.voteOff;
        }
        const restructures = page.proposal && restructureHost(page.item.ref);
        if (page.proposal && restructures) {
          page.proposal.canCreate = true;
          const item = store.get<WorkItem>(page.item.ref);
          const elsewhere = restructures.machine && item ? heldElsewhere(item, waitingList(item.ref)?.proposed.id, restructures.machine, now().getTime()) : undefined;
          if (elsewhere) page.proposal.elsewhere = { who: elsewhere.who, machine: elsewhere.machine, until: elsewhere.until };
          // Checked as Accept will check it; when the host does not answer, Accept says so.
          const { ops } = page.proposal;
          const checked = await structureNow(page.item.ref, ops, page.proposal.done.map(({ op, made }) => ({ op, ...(made ? { made: made.ref } : {}) })), false).then((now) => checkOps(ops, now), () => undefined);
          if (checked && "problems" in checked) page.proposal.problems = checked.problems;
        }
        // What each session used where its log line has no dollars: a provider's allowance, or the windows' estimate.
        const ownSessions = snapshot.sessions.filter((session) => refKey(session.subject) === refKey(page!.item.ref));
        const uses = sessionUses(store, ownSessions, now(), options.machineStore?.histories());
        for (const row of page.rounds) if (!row.use && row.session && uses.has(row.session)) row.use = uses.get(row.session)!;
        for (const session of [...page.sessions.live, ...page.sessions.finished]) if (!session.use && uses.has(session.ref.id)) session.use = uses.get(session.ref.id)!;
        const onHost = options.hostEdit !== undefined && page.item.ref.host === options.hostEdit.host;
        if (assumptionHost(page.item.ref)) page.canSettle = true;
        // Links are kept on the host where it keeps the type, else in Scope Soup's record: so they can always be made here (#368).
        page.canLink = { keeps: linkKeeps(page.item.ref) };
        // The Item's images, and whether everyone with the repository sees them (the page reminds the viewer).
        const images = options.media ? await options.media.list(page.item.ref).catch(() => []) : [];
        if (images.length > 0) page.media = { names: images, shared: options.media!.pushing() };
        const { hold, moves, elsewhere, remote } = await menuParts(snapshot, page);
        // Start over acts on this machine's job, which is stale while another machine's agent holds the Item: not offered (#281).
        if (elsewhere && page.parked?.canStartOver) {
          const { canStartOver: _stale, ...rest } = page.parked;
          page.parked = rest;
        }
        // Its size and paths in use, whose they are, and what a later triage proposes instead (#369).
        const work = snapshot.works.find((each) => refKey(each.ref) === refKey(page.item.ref));
        const scopeLog = logOf(work);
        const inUse = scopeInUse(scopeLog, loadJobs(store)[refKey(page.item.ref)]?.triage);
        const setBy = inUse.from === "person" ? personScope(scopeLog)?.who : undefined;
        const proposal = scopeProposal(scopeLog);
        const scopeWritable = page.item.state !== "done" && page.item.state !== "abandoned" && (meta?.write.appendLog !== undefined || (options.hostEdit?.scope !== undefined && page.item.ref.host === options.hostEdit.host));
        page.scope = { ...inUse, ...(setBy ? { by: setBy } : {}), ...(proposal ? { proposal: { size: proposal.size, paths: proposal.paths } } : {}), ...(scopeWritable ? { canEdit: true } : {}) };
        return sendJson(response, 200, { ...page, canEdit: meta?.write.editWork !== undefined || onHost, ...(hold ? { hold } : {}), states: onHost && !ours ? HOST_STATES : STATES, ...(moves && options.configFile !== undefined ? { moves } : {}), ...remote });
      }
      return sendError(response, 404, "NOT_FOUND", `No such endpoint: GET ${path}`);
    }

    if (method !== "GET" && method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD");
      return sendError(response, 405, "METHOD_NOT_ALLOWED", `${method} is not supported.`);
    }
    if (path.startsWith("/media/")) return serveMedia(path, response, method === "HEAD");
    if (options.staticDir && (await serveStatic(options.staticDir, path, response, method === "HEAD"))) return;
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end(options.staticDir ? "Not found. Is the web app built? Run: pnpm web:build\n" : "Not found.\n");
  }

  return {
    carryOutRequests,
    handle,
    start() {
      return new Promise((resolve, reject) => {
        const created = createHttpServer((request, response) => {
          handle(request, response).catch((error: unknown) => {
            if (response.headersSent) response.destroy();
            else sendError(response, 500, "INTERNAL", error instanceof Error ? error.message : String(error));
          });
        });
        created.once("error", reject);
        created.listen(options.port ?? DEFAULT_PORT, host, () => {
          server = created;
          const { port } = created.address() as AddressInfo;
          resolve({ host, port, url: `http://${host.includes(":") ? `[${host}]` : host}:${port}` });
        });
      });
    },

    stop() {
      streams.closeAll();
      const running = server;
      server = null;
      if (!running) return Promise.resolve();
      return new Promise((resolve) => {
        running.close(() => resolve());
        running.closeAllConnections();
      });
    },
  };
}
