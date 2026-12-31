// The orchestrator's actions carried out on a real host: claim and release an item, say on the host
// what happened, close a merged item, and add lines to an item's own log (meta branch). Used only
// when writes are switched on.

import { createHash } from "node:crypto";
import type { ProjectConfig } from "../config/types.ts";
import { aiLabelOf } from "../config/types.ts";
import type { Assumption, AssumptionSettled, DecisionOption, KeptLinkType, LabelChange, Ref, WorkItem } from "../model/types.ts";
import type { AssumptionOutcome, AssumptionPick } from "./assumptions.ts";
import { overturnedBy, overturnItem, splitAssumptionId } from "./assumptions.ts";
import { overturnsFor, takesOverturn } from "./overturns.ts";
import { holdStands } from "../model/people.ts";
import { KEPT_LINK_TYPES, refKey } from "../model/types.ts";
import type { AnswerWrite, AssumptionWrite, LinkDelta, RewriteWrite, Host, QuestionWrite, WorkPatch, WritePort } from "../ports/host.ts";
import { AlreadyAnswered, WriteLater } from "../ports/host.ts";
import type { Store } from "../store/store.ts";
import { storeRead } from "../sync/storeRead.ts";
import type { Actions } from "./ports.ts";
import { workLines } from "../core/restart.ts";
import { inertText } from "./hostText.ts";
import { mapTexts } from "../model/restructure.ts";
import { isOwnLabel } from "../model/labels.ts";
import { loadJobs, rewriteOf } from "./jobs.ts";
import { oweLabel } from "./owedLabels.ts";
import type { Git } from "./process.ts";

export interface HostActionsDeps {
  host: Host;
  git: Git;
  config: () => ProjectConfig;
  store: Store;
  /** The time an Item read from the host is stored at; the real clock without it. */
  now?: () => string;
}

/** The writer of the orchestrator's lines in an item's log. `recover.ts` reads back only these. */
export const SCOPESOUP = { who: "scopesoup", agent: true };

/** An answer made inert before it goes on a host. */
const inertAnswer = (answer: AnswerWrite): AnswerWrite => ({
  ...answer, answer: inertText(answer.answer),
  ...(answer.question ? { question: inertText(answer.question) } : {}), ...(answer.options ? { options: answer.options.map(inertText) } : {}),
  ...(answer.by ? { by: inertText(answer.by) } : {}),
});

/**
 * The lines Scope Soup writes to the log of a GitHub or Jira item, in its records. Questions, answers and merges are comments. `duplicate` names the issue a duplicate was closed for, which GitHub does not say.
 */
const HOST_LOG_KINDS = new Set(["session", "revision", "review", "reviewer", "check", "edited", "duplicate", "scope"]);

/**
 * The link types kept in Scope Soup's records beside a host (#368): those it has no link for (`keepsLinks` names the ones it has). None
 * without records.
 */
export function loggedLinkTypes(write: { keepsLinks?: readonly KeptLinkType[]; logLinks?: unknown } | undefined): KeptLinkType[] {
  return write?.logLinks ? KEPT_LINK_TYPES.filter((type) => !(write.keepsLinks ?? []).includes(type)) : [];
}

/** A link change split by where it is kept: what the host keeps itself, and the types Scope Soup's records beside it keep (#368). */
export function splitLinks(write: WritePort | undefined, links: LinkDelta): { host: LinkDelta; logged: KeptLinkType[] } {
  const host = { ...links };
  const logged = loggedLinkTypes(write).filter((type) => host[type] !== undefined);
  for (const type of logged) delete host[type];
  return { host, logged };
}

/** Writes link changes to an existing item where each type is kept: the host's own links, else the records. Adding what is there already writes nothing twice. */
export async function writeLinks(write: WritePort, item: Ref, links: LinkDelta): Promise<void> {
  const { host, logged } = splitLinks(write, links);
  if (Object.keys(host).length > 0) await write.editWork!(item, { links: host });
  if (logged.length > 0) await write.logLinks!(item, { links: Object.fromEntries(logged.map((type) => [type, links[type]])) });
}

/** What the board writes on an issue host by itself (the server's `hostEdit`); nothing where Items are not edited. */
export function hostEditOf(host: Host, actions: Actions) {
  const { editItem, writeScope, writeRestart } = actions;
  if (!editItem) return undefined;
  const logged = loggedLinkTypes(host.write);
  return {
    host: host.info.id, edit: editItem, ...(host.write?.keepsLinks ? { links: host.write.keepsLinks } : {}), ...(logged.length > 0 ? { logsLinks: logged } : {}),
    ...(writeScope ? { scope: writeScope } : {}), ...(writeRestart ? { restart: writeRestart } : {}),
  };
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The words the log's `edited` line uses for the fields of a patch. */
const FIELD_WORDS: Record<string, string> = { title: "title", body: "description", verification: "verification", state: "state", priority: "priority", blockedBy: "blocked by", parent: "parent", duplicateOf: "duplicate of", related: "related", conflictsWith: "conflicts with" };

const SIGNATURE ="\n\n---\n_Written by Scope Soup._";

const ASK_TITLES: Record<Parameters<Actions["answerTurn"]>[1], string> = {
  decision: "A decision is needed",
  escalation: "The agents could not finish this",
  "not-ready": "This is not ready to start",
  handover: "Waiting for you to merge it",
};

/**
 * Items of another host (or of none) are left alone: every action is then a no-op, so a
 * project can mix items Scope Soup may write about with items it may not.
 */
export function createHostActions(deps: HostActionsDeps): Actions {
  const { host } = deps;
  const now = deps.now ?? ((): string => new Date().toISOString());
  const write = host.write;
  const mine = (ref: Ref): boolean => ref.host === host.info.id;
  /** The item as the host has it now, into the store. False when the read is older than what the store has (`storeRead`), and so not stored. */
  const reread = async (item: Ref): Promise<boolean> => {
    const after = await host.work?.getWork(item);
    return !after || storeRead(deps.store, after, now());
  };
  /**
   * The read-back after a write (#377): a read that fails is an event and nothing more, so it never hides how the write went (the
   * server's sync after the request reads it again).
   */
  const readAfterWrite = async (item: Ref): Promise<boolean> => {
    try {
      return await reread(item);
    } catch (error) {
      const reason = `Could not read ${item.id} back from ${item.host} after a write: ${error instanceof Error ? error.message : String(error)} The next sync reads it.`;
      deps.store.appendEvent({ kind: "orchestrator.host_read_failed", subject: refKey(item), actor: "orchestrator", data: { reason } }, new Date().toISOString());
      return false;
    }
  };
  /** The claim `claimant` gave back, taken off the stored item: for a release that was written and could not be read back. The next read has the rest. */
  const dropClaim = (item: Ref, claimant: string): void => {
    const stored = deps.store.get<WorkItem>(item);
    if (!stored) return;
    const { holder, claimBehind, doingByClaim, ...rest } = stored;
    const ours = (each: { actor: { id: string } } | undefined): boolean => each?.actor.id === claimant;
    if (!ours(holder) && !ours(claimBehind)) return;
    // In progress on the host itself (Jira): what it is without the claim only the host's read says.
    if (stored.state === "doing" && !doingByClaim) return;
    deps.store.put({ ...rest, state: doingByClaim ? "todo" : stored.state, ...(holder && !ours(holder) ? { holder } : {}) } satisfies WorkItem, "sync", now());
  };
  /**
   * Answers written to the host. When that fails the comment may be there all the same (its reply was lost, or the label's removal after it
   * failed): the item is read again, and an answer that this read shows counts, so it is not refused. What failed is then an event, and the
   * label is settled by a later tick (`retryOwedLabels`).
   */
  const answersWritten = async (item: Ref, answers: readonly { to: string | null; answer: AnswerWrite }[], send: () => Promise<{ open: number }>): Promise<{ open: number }> => {
    try {
      const done = await send();
      await readAfterWrite(item);
      return done;
    } catch (error) {
      // Judged by this read alone: with none, nothing says that the answer is there, and the failure stands.
      const now = await host.work?.getWork(item).catch(() => null);
      if (!now) throw error;
      deps.store.put(now, "sync", new Date().toISOString());
      const there = answers.every(({ to, answer }) => to !== null && (now.answers ?? []).some((each) => each.to === to && each.answer === answer.answer.trim() && each.proposal === answer.proposal));
      // Someone else's answer came first: the caller says so, also when it is the same.
      if (!there || error instanceof AlreadyAnswered) throw error;
      const reason = `The answer on ${item.id} is on ${item.host} and counts, but the write did not end as it should: ${error instanceof Error ? error.message : String(error)}`;
      deps.store.tx(() => {
        oweLabel(deps.store, item);
        deps.store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(item), actor: "orchestrator", data: { reason } }, new Date().toISOString());
      });
      return { open: now.openQuestions?.length ?? 0 };
    }
  };
  /**
   * A line in the item's log (GitHub and Jira). A failed write is `orchestrator.host_write_failed` and nothing more: nothing
   * is queued, and the step it tells of goes on without it (a missing log line costs only a recovery after a store loss).
   */
  const logOnHost = async (item: Ref, kind: string, fields: Record<string, unknown>): Promise<void> => {
    if (!write?.logLine || !HOST_LOG_KINDS.has(kind)) return;
    try {
      await write.logLine(item, { kind, fields });
    } catch (error) {
      const reason = `Could not write the ${kind} line to the log of ${item.id}: ${error instanceof Error ? error.message : String(error)} The step goes on without it.`;
      deps.store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(item), actor: "orchestrator", data: { reason } }, new Date().toISOString());
    }
  };
  /** The decisions of an `assumption` line as one comment (GitHub), made inert; a failure is an event, and the step goes on. */
  const postAssumptions = async (item: Ref, fields: Record<string, unknown>): Promise<void> => {
    if (!write?.postAssumptions) return;
    const decisions = (Array.isArray(fields.decisions) ? fields.decisions : []) as AssumptionWrite[];
    try {
      await write.postAssumptions(item, decisions.map((each) => ({ question: inertText(each.question), chosen: inertText(each.chosen), others: each.others.map(inertText), why: inertText(each.why) })));
      await readAfterWrite(item);
    } catch (error) {
      const reason = `Could not post the implementor's decisions on ${item.id} on ${item.host}: ${error instanceof Error ? error.message : String(error)} The step goes on without them.`;
      deps.store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(item), actor: "orchestrator", data: { reason } }, new Date().toISOString());
    }
  };
  /**
   * The verdicts of one Send in one write: one commit of `accepted` / `overturned` lines naming them, in the records
   * (GitHub and Jira) or the Item's log (meta branch).
   */
  const settleAll = async (item: Ref, settles: { id: string; settled: AssumptionSettled }[]): Promise<void> => {
    if (write?.settleAssumptions) return write.settleAssumptions(item, settles);
    const lines = settles.map(({ id, settled }) => {
      const place = splitAssumptionId(id);
      if (!write?.appendLog || !place) throw new Error(`Decision ${id} cannot be settled on ${item.host}.`);
      return {
        kind: settled.verdict, by: { who: settled.by, agent: false },
        fields: { to: place.record, n: place.n, ...(settled.answer ? { answer: settled.answer } : {}), ...(settled.item ? { item: settled.item.id } : {}), ...(settled.work ? { work: true } : {}) },
      };
    });
    if (lines.length > 1 && write?.appendLogs) await write.appendLogs(item, lines);
    else for (const line of lines) await write!.appendLog!(item, line);
  };
  /** The machine Scope Soup's claims name. */
  const claimMachine = host.info.machine ?? host.info.claimMachine;
  /** The sha256 of the item's description as the store has it, before Scope Soup changes it: the `edited` line's `wasSha`. */
  const wasSha = (item: Ref): string => sha256((deps.store.get<WorkItem>(item)?.body ?? "").trim());

  return {
    // The meta branch: nothing closes an Item when its change merges but Scope Soup (#184).
    ...(!write?.closeWork && write?.appendLog && write.editWork ? { closesItself: true as const } : {}),
    ...(claimMachine ? { claimant: `${SCOPESOUP.who}@${claimMachine}` } : {}),
    // Claims are written by themselves where other machines can see them: a shared meta branch, or the records of a GitHub or Jira project.
    // Read each time: a meta branch is shared only in multiplayer, which can be switched while Scope Soup runs.
    get claims(): true | undefined {
      return host.info.claimMachine || (host.info.machine && host.info.shared) ? true : undefined;
    },
    async claim(item, until, at) {
      if (!mine(item)) return { won: true };
      if (write?.claim) {
        // Written, renewed and checked in the records; the re-read goes into the store, so the next tick sees the new `until`.
        const outcome = await write.claim(item, { until });
        await readAfterWrite(item);
        return outcome;
      }
      if (!write?.appendLog) return { won: true };
      const me = host.info.machine ? `${SCOPESOUP.who}@${host.info.machine}` : undefined;
      const others = (holder: WorkItem["holder"]): boolean => !!holder && !!me && holder.actor.id !== me && holdStands(holder, Date.parse(at));
      const stands = (holder: WorkItem["holder"]): boolean => !!holder && holder.actor.id === me && holdStands(holder, Date.parse(at));
      // Look before writing: a claim written over another machine's live claim would only be ordered by the two clocks. The host reads a
      // copy that may be a minute old, so what the others shared is fetched first (#674): not for a renewal of a claim that stands, where
      // only a person can have come between, whom `unlessHeld` finds.
      let read = stands(deps.store.get<WorkItem>(item)?.holder) ? await host.work?.getWork(item) : undefined;
      let unread: string | undefined;
      if (!stands(read?.holder)) {
        unread = await host.work?.share?.();
        read = await host.work?.getWork(item);
      }
      const before = read?.holder;
      if (others(before)) {
        // Read into the store, as a claim that lost after its write is: this machine shows who holds it now (a person's claim made on
        // another machine, #256), not a wait for a slot that the next tick tries to fill again.
        deps.store.put(read!, "sync", new Date().toISOString());
        return { won: false, why: `held by ${before!.actor.name}` };
      }
      if (unread !== undefined) throw new WriteLater(`the claim could not be shared with the other machines (${unread})`);
      // A claim written in the same second as an earlier identical one (a release and a claim again within one tick, which every wait
      // for a person's answers makes, #271) is that line again, which the fold drops (#243). So its `until` is set past this machine's
      // claims written since (each `until` this far out was written this second or later), which makes it a line of its own. Nobody
      // holding it after the write is tried once more one second later.
      const since = (read?.log ?? []).filter((line) => line.kind === "claimed" && line.by.agent && line.by.machine === host.info.machine && typeof line.fields.until === "string" && Date.parse(line.fields.until) >= Date.parse(until)).length;
      for (let attempt = 0; attempt < 2; attempt++) {
        const lasts = new Date(Date.parse(until) + (since + attempt) * 1000).toISOString();
        // Other machines see the claim only once it is shared; one that is not shared protects nothing, and must not take the Item from
        // the machine that has it when it is pushed later (#565): also not a renewal, once the claim it renews ran out and another took it.
        const outcome = await write.appendLog(item, { kind: "claimed", by: SCOPESOUP, fields: { until: lasts } }, { onlyShared: true, unlessHeld: others }).catch((error: unknown) => {
          if (error instanceof WriteLater) return { shared: "pending" as const, problem: error.message };
          throw error;
        });
        if (outcome.shared === "pending") {
          // The pushes that were refused brought the others' lines: they may say who has it. A claim among them counts as first, whatever the
          // clocks say: its machine may have read it back and started.
          const now = await host.work?.getWork(item);
          if (now && others(now.holder)) {
            deps.store.put(now, "sync", new Date().toISOString());
            return { won: false, why: `held by ${now.holder!.actor.name}` };
          }
          // Nobody else has it, so it is not lost: it is tried again, and work under way goes on under the claim that stands.
          throw new WriteLater(`the claim could not be shared with the other machines${outcome.problem ? ` (${outcome.problem})` : ""}`);
        }
        // The claim is written and shared; the fold of the log says whose it is. The earliest claim stands. Read back into the store,
        // so the next tick sees the new `until` and does not renew it again.
        const after = await host.work?.getWork(item);
        if (after) deps.store.put(after, "sync", new Date().toISOString());
        const holder = after?.holder;
        if (holder && me && holder.actor.id !== me) return { won: false, why: `held by ${holder.actor.name}` };
        if (holder || !me) return { won: true };
      }
      // Still nobody: a release is ordered after this machine's claim (its clock is behind the releaser's). It is claimed again later.
      return { won: false, why: "the claim did not take (the log shows nobody holding it after the write: a release later than this machine's clock); it is claimed again next time" };
    },
    async release(item, reason) {
      if (!mine(item)) return;
      if (write?.releaseClaim) {
        await write.releaseClaim(item);
        if (!(await readAfterWrite(item)) && claimMachine) dropClaim(item, `${SCOPESOUP.who}@${claimMachine}`);
        return;
      }
      if (!write?.appendLog) return;
      await write.appendLog(item, { kind: "released", by: SCOPESOUP, fields: { reason } });
      // Read back, as a claim is: the store shows the claim gone at once, not only after the next sync.
      await readAfterWrite(item);
    },

    async answerTurn(item, kind, reason) {
      if (!mine(item) || !write?.comment) return;
      await write.comment(item, `**${ASK_TITLES[kind]}**\n\n${inertText(reason)}\n\nAnswer on Scope Soup's board, on this item's page.${SIGNATURE}`);
    },

    async closeMerged(item, merged) {
      if (!mine(item)) return "not-needed";
      // The meta branch has no issue to close: Scope Soup marks the Item done itself (#184).
      if (!write?.closeWork && write?.appendLog && write.editWork) {
        await write.editWork(item, { state: "done" });
        await readAfterWrite(item);
        return "closed";
      }
      if (!write?.closeWork) return write?.appendLog ? "not-needed" : "by-hand";
      const where = `${merged.target} as ${merged.sha.slice(0, 7)}${merged.batch !== undefined ? ` in batch ${merged.batch}` : ""}`;
      // The comment carries the `merged` marker where the host reads it back (GitHub).
      await write.closeWork(item, inertText(`Merged on ${where}. Closing this item.`) + SIGNATURE, merged);
      // Read back, as after every other write: else the board shows it under way until the next poll.
      await readAfterWrite(item);
      return "closed";
    },

    async closeDone(item, reason) {
      if (!mine(item)) return "by-hand";
      // The meta branch has no issue to close: Scope Soup marks the Item done itself, with an `edited` line that says why.
      if (!write?.closeWork && write?.appendLog && write.editWork) {
        await write.editWork(item, { state: "done" });
        await write.appendLog(item, { kind: "edited", by: SCOPESOUP, fields: { changed: ["state"], state: "done", via: "an approving review with nothing to change" } });
        await readAfterWrite(item);
        return "closed";
      }
      if (!write?.closeWork) return "by-hand";
      await write.closeWork(item, inertText(reason) + SIGNATURE);
      await readAfterWrite(item);
      return "closed";
    },

    // Where Scope Soup keeps the item's log (meta branch) its blockers are a line there (`keepsLog`). On GitHub the blockers are the issue's
    // dependencies, only added (a triage never removes one); the re-read goes into the store at once, so the tick that wrote
    // it sees the Item blocked.
    ...(write?.addBlockers && !write.appendLog
      ? {
        async addBlockers(item: Ref, blockers: Ref[]) {
          if (!mine(item)) return;
          const added = blockers.filter((each) => each.host === item.host);
          if (added.length === 0) return;
          await write.addBlockers!(item, added);
          await logOnHost(item, "edited", { changed: ["blocked by"], via: "triage" });
          await reread(item);
        },
      }
      : {}),
    // Where Scope Soup keeps the item's log (meta branch), its own blockers are a `blocked` line there, written through the outbox.
    ...(write?.appendLog && host.info.machine ? { keepsLog: { writer: `${SCOPESOUP.who}@${host.info.machine}` } } : {}),
    ...(write?.appendLog && write.editWork
      ? {
        // A person answered "close as a duplicate": abandoned, with `duplicateOf` in the header, and an `edited` line.
        async closeDuplicate(item: Ref, of: Ref) {
          if (!mine(item) || of.host !== item.host) return false;
          await write.editWork!(item, { state: "abandoned", duplicateOf: of });
          await write.appendLog!(item, { kind: "edited", by: SCOPESOUP, fields: { changed: ["state", "duplicate of"], state: "abandoned", via: "a person's answer" } });
          await readAfterWrite(item);
          return true;
        },
      }
      : {}),

    // Scope Soup's own edits of a GitHub issue (an Accept or Edit of a triage rewrite, the board's edit), written
    // through. New text is made inert like all host text. Not on a host that keeps its own log (meta branch): the board writes there.
    ...(write?.editWork && !write.appendLog
      ? {
        async replaceDescription(item: Ref, text: string) {
          if (!mine(item)) return false;
          const was = wasSha(item);
          await write.editWork!(item, { body: inertText(text) });
          const round = rewriteOf(loadJobs(deps.store)[refKey(item)])?.round;
          await logOnHost(item, "edited", { changed: ["description"], via: round ? `triage, round ${round}` : "triage", wasSha: was });
          return true;
        },
        // A person answered "close as a duplicate": `state_reason: "duplicate"` with the target, then the `duplicate` line.
        async closeDuplicate(item: Ref, of: Ref) {
          if (!mine(item) || of.host !== item.host) return false;
          await write.editWork!(item, { state: "abandoned", duplicateOf: of });
          await logOnHost(item, "duplicate", { of: of.id });
          await readAfterWrite(item);
          return true;
        },
        ...(write.logLine
          ? {
            async writeScope(item: Ref, scope: { size: string; paths: string[]; person: string }) {
              if (!mine(item)) return false;
              await write.logLine!(item, { kind: "scope", fields: scope });
              await reread(item);
              return true;
            },
            async writeRestart(item: Ref, by: { who: string; agent: boolean }, restart: "todo" | "triage", via: string) {
              if (!mine(item)) return false;
              await write.logLine!(item, { kind: "edited", by, fields: { changed: ["work"], restart, via }, fieldsFrom: (log) => ({ after: workLines(log) }) });
              // It stands once written: a read that fails leaves it to the next sync.
              await readAfterWrite(item);
              return true;
            },
          }
          : {}),
        async editItem(item: Ref, patch: WorkPatch) {
          if (!mine(item)) return false;
          const inert: WorkPatch = { ...patch };
          if (patch.body !== undefined) inert.body = inertText(patch.body);
          if (patch.verification) inert.verification = inertText(patch.verification);
          // Links of a type the host has no link for go in Scope Soup's records (#368).
          const { host: delta, logged } = splitLinks(write, patch.links ?? {});
          if (patch.links) {
            if (Object.keys(delta).length > 0) inert.links = delta;
            else delete inert.links;
          }
          if (Object.values(inert).some((value) => value !== undefined)) {
            const was = wasSha(item);
            const hadParent = deps.store.get<WorkItem>(item)?.parent;
            try {
              // A parent the host cannot keep goes in the records, from inside the write (Jira, #386).
              await write.editWork!(item, inert);
            } finally {
              // Read back whatever the write did, so the store and the next request see the host as it is; the parents too, which count
              // their children on the host.
              await readAfterWrite(item);
              for (const parent of patch.parent !== undefined ? [hadParent, patch.parent] : []) if (parent && mine(parent) && deps.store.get(parent)) await readAfterWrite(parent);
            }
            const changed = Object.keys(inert).filter((field) => inert[field as keyof WorkPatch] !== undefined).flatMap((field) => (field === "links" ? Object.keys(delta).map((type) => FIELD_WORDS[type] ?? type) : [FIELD_WORDS[field] ?? field]));
            await logOnHost(item, "edited", { changed, via: "board", ...(patch.body !== undefined ? { wasSha: was } : {}) });
            // GitHub does not say what a closed duplicate is a duplicate of: the line does, as in `closeDuplicate`.
            if (patch.state === "abandoned" && patch.duplicateOf) {
              await logOnHost(item, "duplicate", { of: patch.duplicateOf.id });
              await readAfterWrite(item);
            }
          }
          if (logged.length > 0) {
            try {
              await write.logLinks!(item, { links: Object.fromEntries(logged.map((type) => [type, patch.links![type]])) });
            } finally {
              await readAfterWrite(item);
            }
          }
          return true;
        },
      }
      : {}),

    // Questions and answers on GitHub are comments, written through and made inert; the re-read goes into the store at once.
    ...(write?.askQuestions && write.answerQuestion && write.settleQuestions
      ? {
        async askQuestions(item: Ref, questions: QuestionWrite[]) {
          if (!mine(item)) return null;
          const inertOption = (option: DecisionOption): DecisionOption => (typeof option === "string" ? inertText(option) : { label: inertText(option.label), description: inertText(option.description) });
          const asked = await write.askQuestions!(item, questions.map((each) => ({
            ...each, question: inertText(each.question), options: each.options.map(inertOption),
            ...(each.recommendation ? { recommendation: inertText(each.recommendation) } : {}), ...(each.context ? { context: inertText(each.context) } : {}),
            ...(each.keeps ? { keeps: each.keeps.map(inertText) } : {}),
            ...(each.proposal ? { proposal: mapTexts(each.proposal, inertText) } : {}),
          })));
          await readAfterWrite(item);
          return asked;
        },
        async answerQuestion(item: Ref, to: string | null, answer: AnswerWrite) {
          if (!mine(item)) return null;
          const inert = inertAnswer(answer);
          return answersWritten(item, [{ to, answer: inert }], () => write.answerQuestion!(item, to, inert));
        },
        // The answers of one Send, in one comment.
        ...(write.answerQuestions
          ? {
            async answerQuestions(item: Ref, answers: { to: string | null; answer: AnswerWrite }[]) {
              if (!mine(item)) return null;
              const inert = answers.map((each) => ({ to: each.to, answer: inertAnswer(each.answer) }));
              return answersWritten(item, inert, () => write.answerQuestions!(item, inert));
            },
          }
          : {}),
        async settleQuestions(item: Ref) {
          if (mine(item)) await write.settleQuestions!(item);
        },
        ...(write.keepAnswers
          ? {
            async keepAnswers(item: Ref) {
              if (!mine(item)) return;
              await write.keepAnswers!(item);
              await readAfterWrite(item);
            },
          }
          : {}),
      }
      : {}),
    // Deleted questions are kept in the records, and the other open ones withdrawn; the re-read goes into the store at once.
    ...(write?.withdrawQuestions
      ? {
        async withdrawQuestions(item: Ref, deleted: { question: string; n?: number }[], only?: "reviews") {
          if (!mine(item)) return;
          await write.withdrawQuestions!(item, deleted, only);
          await readAfterWrite(item);
        },
      }
      : {}),

    ...(write?.hierarchy ? { hierarchy: async (item: Ref) => (mine(item) ? write.hierarchy!() : null) } : {}),
    // The labels a triage may propose: the repository's list (GitHub), or every label the host's items have (meta branch).
    ...(host.work?.labels || (write?.appendLog && write.editWork)
      ? {
        async repoLabels(item: Ref) {
          if (!mine(item)) return null;
          if (host.work?.labels) return host.work.labels();
          const names = new Map<string, string>();
          for (const each of deps.store.list<WorkItem>("work", host.info.id)) for (const name of each.labels) if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
          return [...names.values()].sort((a, b) => a.localeCompare(b)).map((name) => ({ name }));
        },
      }
      : {}),
    // A rewrite's label changes on GitHub at Accept: one call per label, the re-read, a log line; the re-read goes into the store.
    ...(write?.changeLabels
      ? {
        async changeLabels(item: Ref, change: LabelChange) {
          if (!mine(item)) return null;
          // Scope Soup's own labels are its code's to set, never a rewrite's.
          const done = await write.changeLabels!(item, change.add.filter((name) => !isOwnLabel(name)), change.remove.filter((name) => !isOwnLabel(name)));
          // The AI label is the project's own choice, not one of the repository's labels a triage may pick: put on if the host kept it out.
          const ai = aiLabelOf(deps.config());
          const wantsAi = ai !== undefined && change.add.some((name) => name.toLowerCase() === ai.toLowerCase());
          if (wantsAi && write.setLabels && !done.added.some((name) => name.toLowerCase() === ai.toLowerCase())) {
            const have = ((await host.work?.getWork(item)) ?? deps.store.get<WorkItem>(item))?.labels ?? [];
            if (!have.some((name) => name.toLowerCase() === ai.toLowerCase())) {
              await write.setLabels(item, [ai], []);
              done.added.push(ai);
            }
          }
          if (done.added.length > 0 || done.removed.length > 0) {
            const round = rewriteOf(loadJobs(deps.store)[refKey(item)])?.round;
            await logOnHost(item, "edited", { changed: ["labels"], via: round ? `triage, round ${round}` : "triage", ...(done.added.length > 0 ? { added: done.added } : {}), ...(done.removed.length > 0 ? { removed: done.removed } : {}) });
          }
          await readAfterWrite(item);
          return done;
        },
      }
      : {}),

    // Each triage round's rewrite is a comment on GitHub; Accept first checks that the body is still the one it read.
    ...(write?.postRewrite && write.checkRewrite
      ? {
        async postRewrite(item: Ref, rewrite: RewriteWrite) {
          if (!mine(item)) return null;
          const posted = await write.postRewrite!(item, { ...rewrite, text: inertText(rewrite.text) });
          // Read back, so the store has the comment: a read without it after that is a person's deletion (`followRewrite`).
          await readAfterWrite(item);
          return posted;
        },
        async checkRewrite(item: Ref, id: string) {
          if (mine(item)) await write.checkRewrite!(item, id);
        },
        async rewriteThere(item: Ref, id: string) {
          if (!mine(item)) return null;
          if (!(await reread(item))) return null;
          const read = deps.store.get<WorkItem>(item);
          return read?.hostRecord?.rewrite?.id === id || (read?.answers ?? []).some((answer) => answer.to === id);
        },
      }
      : {}),

    // A person's Accept and Overturn of decisions an implementor took itself, sent together, where the host keeps them.
    ...(write?.settleAssumptions || write?.appendLog
      ? (() => {
        const onLog = write.appendLog !== undefined;
        /** The item as the host has it now, and its decision `id`. */
        const decisionOf = async (item: Ref, id: string): Promise<{ current: WorkItem; decision: Assumption }> => {
          const current = (await host.work?.getWork(item)) ?? deps.store.get<WorkItem>(item);
          const decision = current?.assumptions?.find((each) => each.id === id);
          if (!current || !decision) throw new Error(`There is no decision ${id} on ${item.id}.`);
          return { current, decision };
        };
        /** The Item an overturn files, into the store at once, so a second Send finds it by its mark. */
        const fileOverturn = async (current: WorkItem, decision: Assumption, answer: string, by: string): Promise<Ref> => {
          const item = current.ref;
          const made = overturnItem(current, decision, answer);
          const aiLabel = aiLabelOf(deps.config());
          const created = await write.createWork!({
            title: inertText(made.title), body: inertText(made.body), verification: inertText(made.verification),
            ...(aiLabel ? { labels: [aiLabel] } : {}),
            // A person's overturn is a person's decision: the rework is in To do (#221), unlike an agent's draft.
            lane: "todo",
            // The rework waits for the change it reworks (metaBranch: a blocker in the item; GitHub: the issue dependency below).
            ...(onLog && !made.merged ? { blockedBy: [item] } : {}),
            ...(onLog ? { log: [{ kind: "created", by: { who: by, agent: false } }] } : {}),
          });
          const ref = created.work;
          await reread(ref);
          if (!onLog && !made.merged && write.addBlockers) {
            try {
              await write.addBlockers(ref, [item]);
            } catch (error) {
              deps.store.appendEvent({ kind: "orchestrator.host_write_failed", subject: refKey(ref), actor: "orchestrator", data: { reason: `Could not write ${ref.id} blocked by ${item.id}: ${error instanceof Error ? error.message : String(error)}` } }, new Date().toISOString());
            }
          }
          return ref;
        };
        /** One Send at a time, so the second of two sees what the first settled before it files an Item. */
        let turn: Promise<unknown> = Promise.resolve();
        const settle = async (item: Ref, picks: AssumptionPick[], by: string): Promise<AssumptionOutcome[]> => {
          const current = (await host.work?.getWork(item)) ?? deps.store.get<WorkItem>(item);
          if (!current) throw new AlreadyAnswered(`There is no item ${item.id}.`);
          // One that is gone or settled refuses them all, before anything is written.
          const decisions = picks.map((pick) => {
            const decision = current.assumptions?.find((each) => each.id === pick.id);
            if (!decision) throw new AlreadyAnswered(`There is no decision ${pick.id} on ${item.id}.`);
            if (decision.settled) throw new AlreadyAnswered(`Decision ${pick.id} on ${item.id} is ${decision.settled.verdict} already.`);
            return decision;
          });
          const key = refKey(item);
          const job = loadJobs(deps.store)[key];
          const kept = new Set([...overturnsFor(deps.store, key).map((each) => each.id), ...(job?.overturned ?? [])]);
          const outcomes: AssumptionOutcome[] = picks.map((pick, index): AssumptionOutcome => {
            if (pick.action === "accept") return { id: pick.id, verdict: "accepted" };
            const decision = decisions[index]!;
            // Sent again after the verdicts could not be written: the Item filed then (its body carries the decision's mark, and the
            // store has it, re-read right after it was made or synced since) is reused, so no second one is filed.
            const filed = overturnedBy(deps.store.list<WorkItem>("work", host.info.id), current, decision);
            if (filed) return { id: pick.id, verdict: "overturned", item: filed.ref, reused: true };
            // The change has not merged: the answer goes into the running work; the caller keeps it with the picks.
            if (kept.has(decision.id) || takesOverturn(job, current)) return { id: pick.id, verdict: "overturned", work: true };
            return { id: pick.id, verdict: "overturned" };
          });
          const toFile = outcomes.flatMap((outcome, index) => (outcome.verdict === "overturned" && !outcome.item && !outcome.work ? [index] : []));
          if (toFile.length > 0 && !write.createWork) throw new Error(`${item.host} cannot file the Item an Overturn makes once the change is out of the implementor's hands.`);
          if (toFile.length > 0) await write.checkVerdicts?.(item, picks.map((pick) => pick.id));
          for (const index of toFile) outcomes[index]!.item = await fileOverturn(current, decisions[index]!, picks[index]!.answer ?? "", by);
          const at = new Date().toISOString();
          await settleAll(item, outcomes.map((outcome, index) => ({
            id: outcome.id,
            settled: { verdict: outcome.verdict, at, by, ...(outcome.verdict === "overturned" ? { answer: (picks[index]!.answer ?? "").trim() } : {}), ...(outcome.item ? { item: outcome.item } : {}), ...(outcome.work ? { work: true as const } : {}) },
          })));
          await readAfterWrite(item);
          return outcomes;
        };
        return {
          settleAssumptions(item: Ref, picks: AssumptionPick[], by: string): Promise<AssumptionOutcome[] | null> {
            if (!mine(item)) return Promise.resolve(null);
            const done = turn.then(() => settle(item, picks, by));
            turn = done.catch(() => undefined);
            return done;
          },
          ...(write.createWork
            ? {
              async reworkOverturn(item: Ref, id: string, answer: string, by: string): Promise<Ref | null> {
                if (!mine(item)) return null;
                const { current, decision } = await decisionOf(item, id);
                const filed = overturnedBy(deps.store.list<WorkItem>("work", host.info.id), current, decision);
                if (filed) return filed.ref;
                return fileOverturn(current, decision, answer, by);
              },
            }
            : {}),
        };
      })()
      : {}),

    async appendLog(item, kind, fields, at) {
      if (!mine(item)) return;
      // On GitHub the decisions are a comment of their own with the `scopesoup:assumption` label; a failure does not stop the step.
      if (kind === "assumption" && !write?.appendLog) return postAssumptions(item, fields);
      if (!write?.appendLog) return logOnHost(item, kind, fields);
      // A line not shared yet goes with the meta ref's next push; the sharing report says why it waits.
      await write.appendLog(item, { kind, by: SCOPESOUP, fields, ...(at ? { at } : {}) });
    },
    // Meta branch only: a GitHub Item's record is read at the next sync, with no call of its own.
    async readBack(item) {
      if (!mine(item) || !write?.appendLog) return;
      // An Item the host does not return is a read-back that failed: the store keeps the copy without the line.
      const after = await host.work?.getWork(item);
      if (!after) throw new Error(`${item.id} was not found when it was read back`);
      deps.store.put(after, "sync", new Date().toISOString());
    },
  };
}
