// The item page: the item drawn with everything attached. It stores nothing of its own.

import { itemTextHash } from "./answerReuse.ts";
import { doneOps, listKey, restructuringDecided, restructuringNow } from "./restructure.ts";
import type { Ref, Run, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { assumptionViews, batchView, changeLink, itemLink, sessionView } from "./board.ts";
import { runProgress } from "./estimates.ts";
import type { Self } from "./holdings.ts";
import { actorParts, holdDetails, isSelfPerson } from "./holdings.ts";
import { situate } from "./lanes.ts";
import { buildRounds } from "./rounds.ts";
import type { Snapshot } from "./snapshot.ts";
import type { Index } from "./snapshot.ts";
import { buildIndex, refLabel } from "./snapshot.ts";
import { assess, turnContext } from "./turns.ts";
import type { ItemChangeView, ItemPage, OtherItem, RunView } from "./views.ts";
import { linksOf, ringOf, ringWords } from "./links.ts";
import { draftQuestion } from "./draftQuestion.ts";

/**
 * What a person's pick is checked against, so that one made on a page that read the Item before a change is refused (#291): where the
 * host keeps a log per Item (meta branch), how many lines it has, since lines are only added and every change writes one; elsewhere the
 * host's `updatedAt`. Not `updatedAt` on the meta branch: it is a line's time, to the second, so a line written in the second the page
 * read the Item did not change it.
 */
export const itemStamp = (item: Pick<WorkItem, "log" | "updatedAt">): string => (item.log ? `${item.log.length} lines` : item.updatedAt);

/** Where the decision is. A host with a log (meta branch) has it on this page; another host has it at the item's link. */
function decisionWords(item: WorkItem): string {
  if (!item.needsDecision) return "No decision is waiting.";
  if ((item.openQuestions ?? []).some((question) => question.proposal)) return "This item waits for your decision on the proposed restructuring below.";
  if ((item.openQuestions ?? []).length > 0) return "This item waits for your answer to the question below.";
  if (item.hostState.includes("conflict:")) return "The item's text was changed on two machines. Keep one version or write the result below.";
  if (!item.ref.url) return "This item waits for your decision.";
  return "This item waits for your decision. The options and the discussion are on the host.";
}

/** The host's names for a person, by the host ids the adapters use ("github", "jira"); the meta branch has no page to link to. */
const HOST_LINKS: Record<string, string> = { github: "Open on GitHub", jira: "Open in Jira" };

/** The words of the link to the Item on its host: the host by name, else the address's site ("Open on forge.example"). */
export function hostLinkWords(ref: Ref): string | undefined {
  if (!ref.url) return undefined;
  const named = HOST_LINKS[ref.host];
  if (named) return named;
  try {
    return `Open on ${new URL(ref.url).hostname}`;
  } catch {
    return "Open on the host";
  }
}

/**
 * Accepts a Ref or its refKey ("host:work:id"). Returns null when the item is not in the snapshot. `blocking`: the open Items
 * this one blocks as its host says (GitHub's dependencies); without it they are found in the snapshot.
 */
/** `self`: this board's person, so a person's turn says whether it is theirs. */
export function buildItemPage(snapshot: Snapshot, ref: Ref | string, now: Date, blocking?: Ref[], self?: Self, notTriaged?: ReadonlySet<string>): ItemPage | null {
  const index = buildIndex(snapshot);
  const key = typeof ref === "string" ? ref : refKey(ref);
  const item = index.work.get(key);
  if (!item) return null;
  const { turn, tone, situation } = assess(situate(item, index), turnContext(index, now, notTriaged));

  const changes = [...(index.changesByWork.get(key) ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const changeKeys = new Set(changes.map((change) => refKey(change.ref)));
  // The merge queue names a member by its Item (`queueDriver` submit) and a host's queue by its change: either is this Item's.
  const memberKeys = new Set([...changeKeys, key]);
  const batches = snapshot.batches
    .filter((batch) => batch.members.some((member) => memberKeys.has(refKey(member.change))))
    .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));

  // Runs on a revision of one of the changes, plus the runs of its batches and their probes.
  const shas = new Set(changes.flatMap((change) => change.revisions.map((revision) => revision.sha)));
  const runKeys = new Set<string>();
  for (const batch of batches) for (const run of [...batch.runs, ...batch.probes.flatMap((probe) => (probe.run ? [probe.run] : []))]) runKeys.add(refKey(run));
  const runs: Run[] = snapshot.runs
    .filter((run) => shas.has(run.sha) || runKeys.has(refKey(run.ref)))
    .sort((a, b) => (b.startedAt ?? b.createdAt ?? "").localeCompare(a.startedAt ?? a.createdAt ?? ""));

  const sessions = [...(index.sessionsBySubject.get(key) ?? []), ...changes.flatMap((change) => index.sessionsBySubject.get(refKey(change.ref)) ?? [])]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map(sessionView);

  const parent = item.parent ? (index.work.has(refKey(item.parent)) ? itemLink(item.parent, index) : { ref: item.parent, label: refLabel(item.parent) }) : undefined;
  const page: ItemPage = {
    now: now.toISOString(),
    item: {
      ...itemLink(item.ref, index),
      body: item.body,
      state: item.state,
      hostState: item.hostState,
      labels: item.labels,
      verification: item.verification,
      priority: item.priority,
      issueType: item.issueType,
      holder: item.holder ? { ...item.holder, ...holdDetails(item, now) } : undefined,
      parent,
      updatedAt: item.updatedAt,
      stamp: itemStamp(item),
      url: item.ref.url,
      ...(item.ref.url ? { openWords: hostLinkWords(item.ref) } : {}),
      ...(item.draft && item.proposedBy ? { draft: { role: item.proposedBy.role, from: index.work.has(refKey(item.proposedBy.item)) ? itemLink(item.proposedBy.item, index) : { ref: item.proposedBy.item, label: refLabel(item.proposedBy.item) } } } : {}),
    },
    lane: situation.lane,
    actor: turn.actor,
    ...(turn.actor === "person" && turn.person ? { person: { name: actorParts(turn.person).who, mine: isSelfPerson(turn.person, self) } } : {}),
    reason: turn.reason,
    ...(turn.waits ? { waits: turn.waits } : {}),
    ...(item.holder ? { heldBy: item.holder.actor.bot ? item.holder.actor.name : actorParts(item.holder.actor).who } : {}),
    tone,
    unblocks: turn.unblocks ?? 0,
    decision: { needed: item.needsDecision === true, words: decisionWords(item) },
    // A draft's Approve or Deny is its one question (decision 173).
    questions: [...(item.openQuestions ?? []), ...(draftQuestion(item) ? [draftQuestion(item)!] : [])],
    answers: (snapshot.answers ?? [])
      .filter((answer) => refKey(answer.subject) === key)
      .sort((a, b) => a.at.localeCompare(b.at))
      .map(({ question, answer, by, at }) => ({ ...(question ? { question } : {}), answer, by, at })),
    blockedBy: item.blockedBy.map((blocker) => {
      const other = index.work.get(refKey(blocker));
      return { ...itemLink(blocker, index), open: other ? other.state !== "done" && other.state !== "abandoned" : false };
    }),
    blocks: blocking
      ? blocking.map((other) => itemLink(other, index))
      : snapshot.works
        .filter((other) => other.state !== "done" && other.state !== "abandoned" && other.blockedBy.some((blocker) => refKey(blocker) === key))
        .map((other) => itemLink(other.ref, index)),
    changes: changes.map((change): ItemChangeView => {
      const current = change.revisions[change.revisions.length - 1];
      return {
        ...changeLink(change),
        state: change.state,
        target: change.target,
        author: change.author,
        revisions: change.revisions.length,
        sha: current?.sha ?? "",
        verdicts: change.verdicts.map(({ dimension, value, score, by, stale, url }) => ({ dimension, value, score, by, stale, url })),
        mergeable: change.mergeable,
        blockers: change.blockers ?? [],
        updatedAt: change.updatedAt,
      };
    }),
    runs: runs.map((run): RunView => ({
      ref: run.ref,
      pipeline: run.pipeline,
      status: run.status,
      sha: run.sha,
      runner: run.runner,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      progress: runProgress(run, snapshot.runs, now),
      url: run.ref.url,
    })),
    batches: batches.map((batch) => {
      const position = batch.members.findIndex((member) => memberKeys.has(refKey(member.change)));
      return { batch: batchView(batch, index, now), memberState: batch.members[position]!.state, position: position + 1 };
    }),
    sessions: { live: sessions.filter((session) => session.live), finished: sessions.filter((session) => !session.live) },
    rounds: [],
    links: [],
    proposals: [],
    history: item.history ?? [],
    assumptions: assumptionViews(item, index),
  };
  const parkedHere = index.parkedByWork.get(key);
  // A restructuring decided on another machine's board waits for nobody; the next tick lets this machine's job go.
  const parked = parkedHere?.proposal && restructuringDecided(item, parkedHere.proposal.id) ? undefined : parkedHere;
  // The steps from the item's log (meta branch), or from Scope Soup's records (GitHub, Jira); costs and links from the store's sessions.
  const mergedMark = item.merged && !item.merged.reopened ? item.merged : undefined;
  page.rounds = buildRounds({
    log: item.log ?? item.hostRecord?.log ?? [],
    sessions: index.sessionsBySubject.get(key) ?? [],
    ...(parked ? { parked } : {}),
    ...(mergedMark ? { merged: mergedMark } : {}),
  });
  const proposed = (item.openQuestions ?? []).filter((question) => question.proposal).pop();
  const proposal = proposed?.proposal ?? parked?.proposal;
  if (proposal) {
    const chosen = restructuringNow(item, parked?.proposal) ?? proposal;
    const created = new Set(chosen.ops.flatMap((op) => (op.op === "create" ? [op.item] : [])));
    const named = [...new Set(chosen.ops.flatMap((op) => [op.item, ..."to" in op ? [op.to] : [], ..."duplicateOf" in op && op.duplicateOf ? [op.duplicateOf] : []]))].filter((name) => !created.has(name));
    page.proposal = {
      id: listKey(chosen),
      reason: proposal.reason,
      ops: chosen.ops,
      items: Object.fromEntries(named.flatMap((name) => {
        const work = index.work.get(refKey({ host: item.ref.host, kind: "work", id: name }));
        return work ? [[name, { ...itemLink(work.ref, index), state: work.state, description: work.body ?? "", verification: work.verification ?? "", seen: itemTextHash(work) }]] : [];
      })),
      problems: [],
      ...(chosen.carried ? { carried: chosen.carried } : {}),
      done: doneOps(snapshot.works, item.ref, chosen).map(({ op, made }) => ({ op, ...(made ? { made: itemLink(made, index) } : {}) })),
      ...(proposed ? { at: proposed.at, by: proposed.by } : {}),
    };
  }
  if (parked) {
    // "queued" and "handed-over" are ends of the cycle, not questions: an answer does not restart them.
    const canAnswer = !parked.answered && (parked.as === "needs-decision" || parked.as === "not-ready" || parked.as === "escalated");
    page.parked = { as: parked.as, reason: parked.reason, at: parked.at, canAnswer, ...(parked.answered ? { answered: true } : {}), ...(parked.canStartOver ? { canStartOver: true } : {}), ...(parked.decision ? { decision: parked.decision } : {}), ...(parked.questions && parked.questions.length > 0 ? { questions: parked.questions } : {}), ...(parked.rewrite ? { rewrite: parked.rewrite } : {}) };
  }
  const proposedRewrite = (snapshot.proposedRewrites ?? []).find((each) => refKey(each.subject) === key);
  if (proposedRewrite) page.proposedRewrite = { askedBy: proposedRewrite.askedBy, original: proposedRewrite.original, text: proposedRewrite.text, at: proposedRewrite.at };
  // The links from both sides (#368), with the Items GitHub says this one blocks.
  const found = linksOf(item, snapshot.works, snapshot.storedLinks ?? []);
  for (const other of blocking ?? []) if (!found.some((link) => link.side === "blocks" && refKey(link.other) === refKey(other))) found.push({ side: "blocks", other, kept: "host" });
  page.links = found.map(({ side, other, kept, by, reason, at }) => ({ side, item: otherItem(other, index), kept, ...(by ? { by } : {}), ...(reason ? { reason } : {}), ...(at ? { at } : {}) }));
  const ring = item.state === "done" || item.state === "abandoned" ? null : ringOf(item, index);
  if (ring) page.ring = `${ringWords(ring, false, refLabel)}.`;
  page.proposals = (parked?.rewrite?.questions ?? []).flatMap((question) => (question.link ? [{ index: question.index, type: question.link.type, item: otherItem(question.link.item, index), ...(question.link.reason ? { reason: question.link.reason } : {}), ...(question.stopsOn ? { close: question.stopsOn } : {}) }] : []));
  return page;
}

/** Another Item as a link row shows it: its link, state and lane (null when it is not known here, or abandoned). */
function otherItem(ref: Ref, index: Index): OtherItem {
  const work = index.work.get(refKey(ref));
  return { ...itemLink(ref, index), state: work?.state ?? "todo", lane: work ? situate(work, index).lane : null };
}

/** What stands in the way of changing an Item now: an open change, or an agent session on it. Undefined when nothing does. */
export function busyWords(index: Index, key: string): string | undefined {
  const open = (index.changesByWork.get(key) ?? []).find((change) => change.state === "open");
  if (open) return `it has an open change ${refLabel(open.ref)}`;
  const running = (index.sessionsBySubject.get(key) ?? []).some((session) => session.status === "starting" || session.status === "running" || session.status === "stalled");
  return running ? "an agent is working on it" : undefined;
}
