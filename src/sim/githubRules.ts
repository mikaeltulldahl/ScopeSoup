// The rules for a world whose Items are on GitHub (src/sim/github.ts): those of rules.ts, of which some are read otherwise there, each with
// its reason, and the P rules, which are about GitHub alone.

import { readMarker } from "../hosts/github/conventions.ts";
import { foldRecord } from "../hosts/records.ts";
import { refKey } from "../model/types.ts";
import { DECIDED_WAIT_MS } from "../orchestrator/cycle.ts";
import { READ_BEHIND_MS } from "../sync/storeRead.ts";
import { askOf, parkedOf, questionsSettled, rewritePosted } from "../orchestrator/jobs.ts";
import { askedIn, BOT, MEMBER, NEEDS_DECISION, READER, STRANGER, TODO } from "./github.ts";
import type { GithubObs, ItemObs, Observation } from "./observe.ts";
import type { Rule } from "./rules.ts";
import { RULES } from "./rules.ts";
import { recordOf } from "./waits.ts";
import type { Request } from "./world.ts";

const closed = (i: ItemObs): boolean => i.item.state === "done" || i.item.state === "abandoned";
const isTick = (o: Observation): boolean => o.action.kind === "tick" || o.action.kind === "inside-tick";
const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
const ids = (refs: readonly { id: string }[] | undefined): string => (refs ?? []).map((ref) => ref.id).sort().join();

/** What people change on GitHub, as the Item has it. */
const shape = (item: ItemObs["item"]): string => JSON.stringify([item.title, item.body ?? "", item.state === "doing" ? "todo" : item.state, item.priority ?? "", [...item.labels].sort(), ids(item.blockedBy), item.parent?.id ?? "", item.holder?.actor.bot ? "" : item.holder?.actor.id ?? ""]);

type Memo = Record<string, unknown>;
interface Reading {
  why: string;
  /** What the rule is given instead of the observation. */
  as(o: Observation, memo: Memo): Observation;
}

/** What a person did on GitHub itself excuses a change in the store until the store has it. */
const later = (why: string): Reading => ({ why, as: (o, memo) => ({ ...o, requests: [...o.requests, ...unread(o, memo)] }) });
/** The rule is about what an accepted request of the board does at once; what was done on GitHub is no such request. */
const boardOnly = (why: string, or: (r: Request) => boolean = () => false): Reading => ({ why, as: (o) => ({ ...o, requests: o.requests.filter((r) => !r.onGithub && !or(r)) }) });
/** Checked against GitHub as this machine has read it: that it reads everything is P1. */
const asRead = (why: string): Reading => ({ why, as: (o) => ({ ...o, items: o.items.map((i) => ({ ...i, host: i.host && i.item })) }) });
/** As `asRead`, without the questions of closed issues: a comment on a closed issue stays, as GitHub's people know it, and the board asks nothing about it. */
const closedAsksNothing = (why: string): Reading => ({
  why, as: (o) => ({ ...o, items: o.items.map((i) => { const { openQuestions, ...silent } = i.item; void openQuestions; const item = closed(i) ? silent : i.item; return { ...i, item, host: i.host && item }; }) }),
});

/** Rings as this machine has read them, without those its board shows as a person's to end. */
const ringShown = (i: ItemObs): boolean => i.card?.actor === "anyone" && i.card.reason.includes("wait on each other");
const shownRing = (why: string): Reading => ({
  why,
  as: (o) => {
    // A link read at a sync makes the ring there; the card shows it from the next tick.
    if (!isTick(o)) return { ...o, items: [] };
    return { ...o, items: o.items.filter((i) => !ringShown(i)).map((i) => ({ ...i, host: i.host && i.item })) };
  },
});

/** A tick while GitHub cannot be reached or refuses every request after a rate limit does not count as one that could have done it. */
const unreachedTicks = (why: string): Reading => ({ why, as: (o) => (isTick(o) && (o.github?.limited || o.remote.down) ? { ...o, action: { kind: "sync" } } : o) });
/** While the records' remote cannot be reached, the links it keeps as this machine wrote them: its own copy has the lines that wait. */
const keptHere = (o: Observation): Observation => (o.github?.recordsOffline
  ? { ...o, items: o.items.map((i) => ({ ...i, host: { ...(i.host ?? i.item), links: [...foldRecord(i.item.ref, o.github!.mine(i.item.ref)).links].flatMap(([type, ids]) => ids.map((id) => ({ type, item: { ...i.item.ref, id } }))) } })) } : o);

/** A tick while no claim can be written at all, for the rules that ask what a tick does with one: it is no tick to them. */
const claimless = (o: Observation): Observation => (isTick(o) && (o.github?.recordsDown || o.github?.limited || o.remote.down) ? { ...o, action: { kind: "sync" } } : o);
/** The Items whose claim this step could not write. */
const unclaimed = (o: Observation): string[] => o.events.filter((e) => e.kind === "orchestrator.claim_lost" && JSON.stringify(e.data).includes("the claim could not be written")).map((e) => e.subject ?? "");

/**
 * Each write to GitHub takes 300 ms of the clock, also inside a tick, which reads the time once at its start: an Item whose timer ran out
 * during the tick waited for it when the tick looked.
 */
const tickTime = (why: string): Reading => ({
  why,
  as: (o, memo) => {
    const began = (memo.at as string | undefined) ?? o.at;
    memo.at = o.at;
    const timer = (i: ItemObs): string | undefined => /"notBefore":"([^"]+)"/.exec(JSON.stringify(i.job?.at ?? null))?.[1];
    if (isTick(o) && o.github?.limited) return { ...o, items: [], ...(o.tick ? { tick: { ...o.tick, idle: "" } } : {}) };
    return isTick(o) ? { ...o, items: o.items.map((i) => {
      const t = timer(i);
      return t && Date.parse(t) > Date.parse(began) && i.w.kind === "start" && i.w.cause === "slot" ? { ...i, w: { ...i.w, cause: "timer" } } : i;
    }) } : o;
  },
});

/** Whether an answer is still on GitHub: to a question that stands, or one that names no question (an escalation's), in a comment that stands. */
export function answerStands(github: Pick<GithubObs, "asked" | "posted"> | undefined, a: { item: string; text: string }): boolean {
  const id = a.item.split(":").pop()!;
  if ((github?.asked.get(id) ?? []).some((each) => each.answer && squash(each.answer.text) === squash(a.text))) return true;
  return (github?.posted ?? []).some((each) => each.deleted === undefined && String(each.issue) === id && readMarker(each.comment.body)?.data.to === null && squash(each.comment.body ?? "").includes(squash(a.text)));
}

/** Whether a comment that is this answer was on GitHub and is deleted, or the question it names is: not one that was never posted. */
export function answerDeleted(posted: GithubObs["posted"], a: { item: string; text: string }): boolean {
  const there = posted.filter((each) => String(each.issue) === a.item.split(":").pop());
  const gone = new Set<unknown>(there.filter((each) => each.deleted !== undefined).map((each) => each.comment.id));
  return there.some((each) => {
    // A person's reply is its whole text; of Scope Soup's comments only an answer is one, and it may answer several questions.
    const marker = readMarker(each.comment.body);
    const data = marker?.data as { to?: unknown; answer?: string; answers?: { to?: unknown; answer?: string }[] } | undefined;
    const answers = marker ? (marker.kind === "answer" ? data!.answers ?? [data!] : []) : [{ to: undefined, answer: each.comment.body ?? "" }];
    return answers.some((one) => squash(one.answer ?? "") === squash(a.text) && (gone.has(each.comment.id) || gone.has(one.to)));
  });
}

/** The answer that settles a triage's rewrite, as Scope Soup words it. */
const DECISION = /^(Accepted|Rejected|Edited) the triage's rewrite\b/;
/** What an escalation of a merge nobody told the session to make says. */
const MERGED_UNTOLD = /merged .* although its instructions said to commit and stop/;

const READINGS: Record<string, Reading> = {
  G1: {
    why: "a reply or a deleted comment on GitHub, read between the restart and the first tick, settles the question there (as A3): that tick follows it, restart or not",
    as: (o, memo) => {
      if (!isTick(o)) memo.settled = o.items.filter((i) => i.job && (questionsSettled(i.job, i.item) || o.github?.posted.some((each) => each.deleted !== undefined && String(each.comment.id) === rewritePosted(i.job)?.id))).map((i) => i.key);
      const settled = (memo.settled ?? []) as string[];
      return isTick(o) ? { ...o, items: o.items.filter((i) => !settled.includes(i.key)) } : o;
    },
  },
  A3: {
    why: "a reply or a deleted comment on GitHub settles the question there before this machine has read it, and the tick after the read follows it (P4); and a question posted whose read-back failed is in this machine's copy of the issue from the next poll that reads it; and a question a read finds open again (its issue was reopened, or its answer deleted) has no job here until the next tick that starts with it read rebuilds the wait from the comments",
    as: (o, memo) => {
      const unread = (memo.unread ??= {}) as Record<string, true>;
      if (o.github?.polled) for (const key of Object.keys(unread)) delete unread[key];
      for (const e of o.events) if (e.kind === "orchestrator.host_read_failed" && e.subject) unread[e.subject] = true;
      // Only a question that was over at the step before, by the close or by an answer: one that was open all along, or is new, has its job.
      const over = (memo.over ?? {}) as Record<string, string[]>;
      const again = (memo.again ??= {}) as Record<string, true>;
      for (const i of o.items) {
        if (i.job || closed(i) || (isTick(o) && again[i.key])) delete again[i.key];
        else if ((i.item.openQuestions ?? []).some((q) => (over[i.key] ?? []).some((id) => id === q.id))) again[i.key] = true;
      }
      memo.over = Object.fromEntries(o.items.map((i) => [i.key, [...(closed(i) ? (i.item.openQuestions ?? []).map((q) => q.id) : []), ...(i.item.answers ?? []).map((a) => a.to)]]));
      return { ...o, items: o.items.filter((i) => !(i.job && questionsSettled(i.job, i.item)) && !unread[i.key] && !again[i.key]).map((i) => ({ ...i, host: i.host && i.item })) };
    },
  },
  A7: {
    why: "a rewrite decided on GitHub is settled by the board that decided it; when that board's request broke after its comment landed, this machine goes on once DECIDED_WAIT_MS is over (#432); and going on takes a claim, which waits while GitHub or the records' remote cannot be reached or refuses after a rate limit (#486)",
    as: (o, memo) => {
      // Nor does the tick go on whose claim of this Item failed with a request of its own: the next one tries again.
      const before = (memo.troubles as number | undefined) ?? 0;
      memo.troubles = o.github?.troubles ?? 0;
      const failed = new Set((o.github?.troubles ?? 0) > before ? unclaimed(o) : []);
      return { ...claimless(o), items: o.items.filter((i) => !decidedLately(i, o.at) && !failed.has(i.key)) };
    },
  },
  B7: {
    why: "an Accept whose connection broke after the description was written leaves the rewrite waiting over the new text; pressed again it posts only the decision",
    as: (o) => ({ ...o, items: o.items.filter((i) => { const ask = askOf(i.job); return !(ask?.is === "rewrite" && ask.posted && squash(ask.rewrite.original) !== squash(ask.rewrite.text) && squash(i.item.body ?? "") === squash(ask.rewrite.text)); }) }),
  },
  F3: {
    why: "a tick in which a request to GitHub failed, was refused or read from before a write, or the records' remote could not take a claim, could not do what it meant to, as a tick with the host down (which the rule excuses): the next one does; and an issue a tick itself reads closed, as it renews its claim, is closed here at the next tick",
    as: (o, memo) => {
      const seen = (memo.troubles ??= []) as number[];
      seen.push(o.github?.troubles ?? 0);
      if (seen.length > 3) seen.shift();
      const before = (seen.length === 3 && seen[1]! > seen[0]!) || memo.recordsDown === true;
      memo.recordsDown = o.github?.recordsDown;
      // Open in the store before the last step and closed after it: what ends that Item's session and job now answers that read.
      const shut = (memo.shut ??= []) as Record<string, boolean>[];
      const read = new Set(o.items.filter((i) => shut.length === 2 && shut[0]![i.key] === false && shut[1]![i.key] === true).map((i) => i.key));
      shut.push(Object.fromEntries(o.items.map((i) => [i.key, closed(i)])));
      if (shut.length > 2) shut.shift();
      // Its job is closed and its claim released once, and as many sessions are stopped as it had.
      const ran = (memo.ran ?? {}) as Record<string, number>;
      memo.ran = Object.fromEntries(o.items.map((i) => [i.key, i.live.length]));
      const count: Record<string, number> = {};
      const ending = new Set(o.events.filter((e) => {
        const key = e.subject ?? "";
        const most = !read.has(key) ? 0 : e.kind === "orchestrator.stopped" ? ran[key] ?? 0 : ["orchestrator.job_closed", "orchestrator.claim_released"].includes(e.kind) ? 1 : 0;
        return (count[`${e.kind} ${key}`] = (count[`${e.kind} ${key}`] ?? 0) + 1) <= most;
      }));
      // Each session it stops frees a slot, in which the same tick may start another.
      const freed = [...ending].filter((e) => e.kind === "orchestrator.stopped").length;
      const fills = new Set(o.started.slice(0, freed).map((s) => s.item));
      // Of an Item that starts so, the one start: its session, and what says it.
      const starts = new Set([...fills].flatMap((key) => ["session.created", "orchestrator.started"].map((kind) => `${kind} ${key}`)));
      const follows = (e: Observation["events"][number]): boolean => {
        const its = e.kind === "session.created" ? (e.data as { subject?: ItemObs["item"]["ref"] } | undefined)?.subject : undefined;
        return ending.has(e) || starts.delete(`${e.kind} ${its ? refKey(its) : (e.subject ?? "")}`);
      };
      return before ? { ...o, action: { kind: "sync" } } : { ...o, events: o.events.filter((e) => !follows(e)), items: o.items.filter((i) => !(fills.has(i.key) && i.live.length > 0) && ![...ending].some((e) => e.subject === i.key)) };
    },
  },
  B12: {
    why: "a line in the records is this machine's once written, also while GitHub cannot be read back (and one the records' remote could not take yet is owed: this machine has it, waiting, and shares it at the next read that reaches the remote)",
    as: (o) => ({ ...o, items: o.items.map((i) => (o.github ? { ...i, item: { ...i.item, log: [...(i.item.log ?? []), ...o.github.mine(i.item.ref)] } } : i)) }),
  },
  R2: {
    why: "a review's line in the record has its machine's clock, and the question after it GitHub's, in whole seconds: the lines are read on GitHub's clock",
    as: (o) => ({ ...o, items: o.items.map((i) => (i.item.hostRecord?.log ? { ...i, item: { ...i.item, hostRecord: { ...i.item.hostRecord, log: i.item.hostRecord.log.map((line) => ({ ...line, at: onClock(o, line) })) } } } : i)) }),
  },
  C2: {
    why: "the close goes to GitHub, and waits while GitHub cannot be reached or refuses after a rate limit; and a change a person merged there closes its issue on GitHub (#184), which the board reads at its next poll (#486)",
    as: (o, memo) => unreachedTicks("").as({ ...o, items: o.items.map((i) => (o.github?.closed.has(i.item.ref.id) && !closed(i) ? { ...i, item: { ...i.item, state: "done" } } : i)) }, memo),
  },
  H1: {
    why: "people on GitHub can link two issues to block each other; the board shows such a ring as a person's to break, and the fair person does not break it, so an Item blocked by one in the ring waits too",
    as: (o) => {
      const behind = new Set(o.items.filter(ringShown).map((i) => i.key));
      for (let grew = true; grew;) {
        grew = false;
        for (const i of o.items) if (!behind.has(i.key) && i.w.kind === "blocker" && i.w.on.some((key) => behind.has(key))) grew = behind.add(i.key).size > 0;
      }
      return { ...o, items: o.items.filter((i) => !behind.has(i.key)) };
    },
  },
  A6: tickTime("each write to GitHub takes time, and a timer may run out while the tick writes"),
  H2: {
    why: "GitHub takes a ring of blockers, or a child blocked by its parent (with Scope Soup's parents waiting for their children, a ring too), made there by a person or with a link of the board's before the next read of the relationships: the board shows it as a person's to end; and GitHub lets people link two issues to block each other, which Scope Soup cannot stop: a ring through a link a person made on GitHub is theirs (shown to them, H1)",
    as: (o, memo) => {
      const made = (memo.made ??= {}) as Record<string, true>;
      // Those that closed a ring as they were made: one that Scope Soup closed after a person's link is Scope Soup's.
      const closing = (memo.closing ??= {}) as Record<string, true>;
      const reaches = (from: string, to: string, items = o.items): boolean => {
        const met = new Set([from]);
        for (const id of met) for (const i of items) {
          if (i.id === id) for (const each of (i.host ?? i.item).blockedBy) met.add(each.id);
          if ((i.host ?? i.item).parent?.id === id) met.add(i.id);
        }
        return met.has(to);
      };
      // Once the link is gone, whoever removed it, or the ring is, one that comes later is not that person's.
      for (const each of Object.keys(made)) {
        const [id, on] = each.split(" ") as [string, string];
        const i = o.items.find((one) => one.id === id);
        const there = !i?.host || i.host.blockedBy.some((one) => one.id === on);
        if (!there) delete made[each];
        if (!there || !reaches(on, id)) delete closing[each];
      }
      const open = o.items.filter((i) => !closed(i));
      for (const r of o.requests) {
        if (!r.onGithub || r.path !== "/api/item/link") continue;
        const add = r.body.add as { type?: string; item?: string } | undefined;
        const remove = r.body.remove as { type?: string; item?: string } | undefined;
        if (add?.type === "blockedBy") {
          made[`${r.item} ${add.item}`] = true;
          if (r.item && add.item && reaches(add.item, r.item, open)) closing[`${r.item} ${add.item}`] = true;
        }
        if (remove?.type === "blockedBy") {
          delete made[`${r.item} ${remove.item}`];
          delete closing[`${r.item} ${remove.item}`];
        }
      }
      // A ring that no card gives a person to end would hold its Items for good.
      const given = (id: string): boolean => open.some((i) => (i.card?.actor === "anyone" || i.card?.actor === "person") && reaches(id, i.id) && reaches(i.id, id));
      const theirs = (item: ItemObs["item"]): ItemObs["item"] => ({ ...item, blockedBy: item.blockedBy.filter((each) => !made[`${item.ref.id} ${each.id}`]) });
      return shownRing("").as({ ...o, items: o.items.map((i) => ({
        ...i, item: theirs(i.item), host: i.host && theirs(i.host),
        // What Scope Soup waits for has the link in it too with which a person closed a ring, also while a card of the ring says something
        // else the person owes first.
        w: i.w.kind === "blocker" ? { ...i.w, on: i.w.on.filter((key) => !(closing[`${i.id} ${key.split(":").pop()}`] && given(i.id))) } : i.w,
      })) }, memo);
    },
  },
  A4: {
    why: "the claim of a start reads the Item from GitHub: a blocker closed there since the last poll holds it no longer",
    as: (o) => ({ ...o, items: o.items.map((i) => (i.host && closed({ ...i, item: i.host }) ? { ...i, item: i.host } : i)) }),
  },
  H5: {
    why: "as A6; and while GitHub refuses every request after a rate limit, or the records' remote (where a claim is shared) cannot be reached, nothing can be claimed to start; nor an Item whose claim a request that failed kept from being written",
    as: (o, memo) => {
      const timed = tickTime("").as(o, memo);
      const failed = new Set(unclaimed(o));
      return isTick(o) && o.github?.recordsDown ? { ...timed, items: [] } : { ...timed, items: timed.items.filter((i) => !failed.has(i.key)) };
    },
  },
  A5: {
    why: "a reopen on GitHub is in the store after the next poll, so an Item whose state there is another is left out, also while GitHub cannot be read",
    as: (o) => ({ ...o, items: o.items.filter((i) => (i.host ? closed(i) === closed({ ...i, item: i.host }) : closed(i) === !!o.github?.closed.has(i.id))) }),
  },
  B1: {
    why: "a reply is the Item's answer from the poll that reads it (P4), for as long as its comment stands; and a decision on a rewrite, which a request that broke may count as an answer, is none (R rules, P4); and while GitHub does not say who may answer, a read takes no reply (#482): its question is open again here until the next poll that can",
    as: (o, memo) => {
      const taken = (memo.taken ??= {}) as Record<string, true>;
      // Once its comment is deleted, the same words in a new comment are a new answer, to be read first.
      for (const a of o.ledger.answers) if (!answerStands(o.github, a)) delete taken[`${a.item}|${a.text}`];
      if (o.github?.rightsUnread) for (const i of o.items) for (const { asked, answer } of o.github.asked.get(i.id) ?? []) {
        if (answer?.reply && (i.item.openQuestions ?? []).some((q) => q.id === String(asked.id))) delete taken[`${i.key}|${answer.text}`];
      }
      for (const a of o.answers) taken[`${refKey(a.subject)}|${a.answer}`] = true;
      return { ...o, ledger: { ...o.ledger, answers: o.ledger.answers.filter((a) => taken[`${a.item}|${a.text}`] && !DECISION.test(a.text) && answerStands(o.github, a)) }, ...(o.answersElsewhere ? { answersElsewhere: o.answersElsewhere.filter((a) => !DECISION.test(a.text)) } : {}) };
    },
  },
  B4: {
    why: "the close of the Item a question names is read at the next poll; and to withdraw a question takes a claim, which waits while GitHub or the records' remote cannot be reached or refuses after a rate limit (as A7)",
    as: (o, memo) => closedAsksNothing("").as(claimless(o), memo),
  },
  C3: closedAsksNothing("a close on GitHub is read at the next poll"),
  F2: {
    why: "what a person does on GitHub is in GitHub's own history with their name, and an edit at the board is there with the account's, beside a line `via: board` in the records",
    // At a machine's first step the first read of the issues stands beside the request, and its events name nobody.
    as: (o, memo) => {
      const begun = memo.begun === true;
      memo.begun = true;
      return { ...o, requests: o.requests.filter((r) => !r.onGithub && r.path !== "/api/item/edit" && r.path !== "/api/item/link" && begun) };
    },
  },
  B5: boardOnly("a close on GitHub during a tick is read at the next poll"),
  J3: {
    why: "a person files an issue on GitHub with the To do label, or puts it on before this machine has read the issue",
    as: (o, memo) => {
      const acts = [...o.requests, ...unread(o, memo)];
      return { ...o, requests: acts.map((r) => (r.onGithub && r.body.lane === "todo" ? { ...r, path: "/api/items", body: { ...r.body, todo: true } } : r)) };
    },
  },
  J2: later("a person who puts the To do label on an issue on GitHub moves it there, and the board shows it once this machine has read it"),
  J5: {
    why: "a label changed on GitHub moves that issue only: the move of a parent with its children is the board's; and a child whose own move GitHub did not take stays, and the answer says so; and a child whose lane was changed on GitHub and not read here before the move was not left behind by it",
    as: (o, memo) => {
      const unread = (memo.unread ?? []) as string[];
      memo.unread = o.items.filter((i) => i.host && (i.host.backlog === true) !== (i.item.backlog === true)).map((i) => i.key);
      const refused = o.requests.flatMap((r) => (r.response as { children?: { stayed?: { item: string; why: string }[] } } | null | undefined)?.children?.stayed ?? []).filter((each) => /^(fetch failed|GitHub (5\d\d|429) |GitHub 403 .*rate limit)/.test(each.why)).map((each) => each.item);
      return { ...o, requests: o.requests.filter((r) => !r.onGithub), items: o.items.filter((i) => !refused.includes(i.id) && !unread.includes(i.key)) };
    },
  },
  K1: {
    why: "a person links issues on GitHub, and a link the board asked for is made when the write reached GitHub though its answer was lost",
    as: (o, memo) => ({ ...o, requests: [...o.requests.map((r) => (r.landed ? { ...r, status: 200 } : r)), ...unread(o, memo)] }),
  },
  K3: {
    why: "a link made on GitHub is there by itself; GitHub reports it at the next read of the relationships; and a link the records keep waits on this machine while their remote cannot be reached, also while GitHub cannot be either",
    as: (o) => keptHere({ ...o, requests: o.requests.filter((r) => !r.onGithub) }),
  },
  K4: { why: "as K3: an accepted link the records keep waits on this machine while their remote cannot be reached", as: (o) => keptHere(o) },
  E4: {
    why: "the escalation of a merge is a comment there, not a question line of the log: the machine that goes on after a person's answer reads no more of it, and no more is asked of it",
    as: (o) => ({ ...o, git: { ...o.git, mainMoves: o.git.mainMoves.filter((move) => !(o.github?.posted ?? []).some((each) => `${o.host}:work:${each.issue}` === move.item && !!each.machine && each.machine !== o.machine && MERGED_UNTOLD.test(each.comment.body ?? ""))) } }),
  },
};

/** When a record's line was written, by GitHub's clock, in whole seconds as GitHub gives its times. */
const onClock = (o: Observation, line: { at: string; by: { machine?: string } }): string => new Date(Math.floor((Date.parse(line.at) - (o.github?.skews.get(line.by.machine ?? "") ?? 0)) / 1000) * 1000).toISOString();

/** What a rule needs no GitHub reading of, and cannot hold here. */
const LEFT_OUT: Record<string, string> = {
  L2: "there is no assign on the board for an issue: its assignee is set on GitHub",
  N1: "no drafts are played here: they are on the meta branch beside GitHub", N3: "as N1",
  O1: "no restructurings are played here", O2: "as O1", O3: "as O1", O4: "as O1",
};

/** A rewrite the job waits on has its decision on GitHub, given less than `DECIDED_WAIT_MS` ago. */
function decidedLately(i: ItemObs, at: string): boolean {
  const id = rewritePosted(i.job)?.id;
  const decided = id === undefined ? undefined : (i.item.answers ?? []).find((answer) => answer.to === id);
  return !!decided && Date.parse(at) - Date.parse(decided.at) <= DECIDED_WAIT_MS;
}

/** Each Item with its log, which is in Scope Soup's records beside GitHub, where the rules look for it. */
function withLogs(o: Observation): Observation {
  // The records' lines, and what this machine owes them (its outbox, which the observation adds as a log of the Item's own).
  // A question's comment does not say which machine asked it; the simulator knows, and the rules read it as they read a question line's.
  const machines = new Map((o.github?.posted ?? []).flatMap((each) => (each.machine && each.machine !== o.machine ? [[String(each.comment.id), each.machine] as const] : [])));
  // One this machine's job is parked on is its own to wait for, whoever asked it: a wait is rebuilt from the comments on any machine.
  const asked = (item: ItemObs["item"], mine: readonly string[]): Pick<ItemObs["item"], "openQuestions"> => (machines.size > 0 && item.openQuestions
    ? { openQuestions: item.openQuestions.map((q) => (q.id !== undefined && machines.has(q.id) && !mine.includes(q.id) ? { ...q, by: { ...q.by, machine: machines.get(q.id)! } } : q)) } : {});
  const logged = (item: ItemObs["item"], mine: readonly string[]): ItemObs["item"] => ({ ...item, ...asked(item, mine), log: [...recordOf(item), ...(item.log ?? [])] });
  return { ...o, items: o.items.map((i) => {
    const mine = parkedOf(i.job)?.questions ?? [];
    return { ...i, item: logged(i.item, mine), host: i.host && logged(i.host, mine) };
  }) };
}

/** Adds what people did on GitHub in earlier steps and the store did not have until now. */
function unread(o: Observation, memo: Memo): Request[] {
  const waiting = (memo.unread ??= []) as Request[];
  waiting.push(...o.requests.filter((r) => r.onGithub));
  memo.unread = waiting.filter((r) => {
    const id = r.item ?? String((r.response as { ref?: string } | null)?.ref ?? "").split(":").pop();
    const i = o.items.find((each) => each.id === id);
    return !i || !i.host || shape(i.item) !== shape(i.host);
  });
  return waiting.filter((r) => !o.requests.includes(r));
}

function onGithub(rule: Rule): Rule {
  const reading = READINGS[rule.id];
  return {
    ...rule,
    check: (o, prev, memo) => {
      const own = ((memo.reading ??= {}) as Memo);
      const seen = withLogs(o);
      return rule.check(reading ? reading.as(seen, own) : seen, prev && withLogs(prev), memo);
    },
  };
}

/** Who holds the Item now: a claim that ran out holds nothing, whenever it was read. */
const standing = (item: ItemObs["item"], at: string): string => (item.holder && (!item.holder.until || Date.parse(item.holder.until) > Date.parse(at)) ? item.holder.actor.id : "");

const first = <T>(list: Iterable<T>, f: (each: T) => string | null): string | null => {
  for (const each of list) {
    const found = f(each);
    if (found) return found;
  }
  return null;
};

const P: Rule[] = [
  {
    id: "P1",
    why: "The store follows GitHub: after a poll that read everything, each Item is in the store as GitHub has it: its text, state, lane, labels, holder, questions and answers. Relationships are read at most once a minute.",
    check(o, _prev, memo) {
      if (!o.github?.polled) return null;
      const missing = first(o.hostRead?.items.values() ?? [], (item) => (item.state === "todo" && !o.items.some((i) => i.key === refKey(item.ref)) ? `issue ${item.ref.id} is open on GitHub, and not in the store after a poll` : null));
      if (missing) return missing;
      const related = (memo.related ??= {}) as Record<string, { was: string; at: number }>;
      return first(o.items, (i) => {
        if (!i.host) return null;
        const differs = (what: string, here: string, there: string): string | null => (here === there ? null : `${i.id}'s ${what} is ${here || "nothing"} in the store after a poll that read everything, and ${there || "nothing"} on GitHub`);
        const asks = (item: ItemObs["item"]): string => (item.openQuestions ?? []).map((q) => q.id).join();
        // By the question each answers, in order within one: an answer kept in the records after its comment was deleted (#472) is read
        // after those in comments, and a closed issue is not read again for a deletion that changed nothing else (#486): an answer it still has here is no difference.
        const answers = (item: ItemObs["item"]): string => [...(item.answers ?? [])].sort((a, b) => String(a.to ?? "-").localeCompare(String(b.to ?? "-"))).map((a) => `${a.to ?? "-"}=${a.answer}`).join(" | ");
        // A claim that ran out since the read: the state and lane the read derived from it are worked out again where they are used.
        const ranOut = !!i.item.holder?.until && Date.parse(i.item.holder.until) <= Date.parse(o.at);
        const found = differs("text", squash(`${i.item.title}: ${i.item.body ?? ""}`), squash(`${i.host.title}: ${i.host.body ?? ""}`))
          ?? differs("state", i.item.state === "doing" ? "todo" : i.item.state, i.host.state === "doing" ? "todo" : i.host.state)
          ?? differs("labels", [...i.item.labels].sort().join(), [...i.host.labels].sort().join())
          ?? (ranOut ? null : differs("lane", String(i.item.backlog === true), String(i.host.backlog === true)))
          ?? differs("holder", standing(i.item, o.at), standing(i.host, o.at));
        if (found) return found;
        // A deleted comment moves nothing on GitHub: a question that waits is looked for at each poll, anything else at the next full one.
        if (!o.github!.rightsUnread && (o.github!.full || asks(i.item) !== "")) {
          const gone = closed(i) && !(i.host.answers ?? []).some((there) => !(i.item.answers ?? []).some((a) => a.to === there.to && a.answer === there.answer));
          const talk = differs("open questions", asks(i.item), asks(i.host)) ?? (o.github!.full && !gone ? differs("answers", answers(i.item), answers(i.host)) : null);
          // The rewrite that waits, by its comment: a store that keeps one that is gone would ask for a decision on it for good.
          const rewrite = o.github!.full && !closed(i) ? differs("waiting rewrite", String(i.item.hostRecord?.rewrite?.id ?? ""), String(i.host.hostRecord?.rewrite?.id ?? "")) : null;
          if (talk || rewrite) return talk ?? rewrite;
        }
        const now = JSON.stringify([ids(i.host.blockedBy), i.host.parent?.id ?? ""]);
        const same = now === JSON.stringify([ids(i.item.blockedBy), i.item.parent?.id ?? ""]);
        const since = related[i.key];
        if (same || since?.was !== now) related[i.key] = { was: now, at: Date.parse(o.at) };
        if (!same && since?.was === now && Date.parse(o.at) - since.at > 2 * 60_000 && !closed(i) && !o.github!.linksUnread) return `${i.id} has other blockers or another parent in the store than on GitHub, ${now}, after a poll more than two minutes later`;
        return null;
      });
    },
  },
  {
    id: "P2",
    why: "No question is asked twice: an issue never has two question comments of Scope Soup's with the same text that both stand without an answer.",
    check: (o) => first(o.github?.asked ?? [], ([id, asked]) => {
      const open = asked.filter((each) => !each.answer).map((each) => each.asked.question);
      const twice = open.find((question, index) => open.indexOf(question) !== index);
      return twice ? `issue ${id} asks "${twice}" in two comments` : null;
    }),
  },
  {
    id: "P3",
    why: "No comment is posted twice for one thing: one merge comment for a revision, one rewrite for a triage round, one answer comment for a question, one question comment of a number, and no other comment twice in a row with the same words while the first stands.",
    check(o, _prev, memo) {
      const had = (memo.had ??= {}) as Record<string, number>;
      const from = (memo.from as number | undefined) ?? 0;
      const posted = o.github?.posted ?? [];
      memo.from = posted.length;
      return first(posted.slice(from), ({ issue, comment, deleted }) => {
        if (comment.user?.login !== o.github!.login) return null;
        const marker = readMarker(comment.body);
        const asked = askedIn(comment, o.github!.login);
        const names = asked ? [`question number ${asked.n}`]
          : marker?.kind === "merged" ? [`merge of ${String(marker.data.sha)}`]
          : marker?.kind === "rewrite" ? [`rewrite of round ${String(marker.data.round)}`]
          : marker?.kind === "answer" ? (Array.isArray(marker.data.answers) ? (marker.data.answers as { to?: number }[]) : [marker.data as { to?: number }]).filter((each) => each.to != null).map((each) => `answer to ${each.to}`)
          : [`words ${comment.body ?? ""}`];
        // Other words count twice only one right after the other: the same notice again after an answer is the next round's.
        const last = (memo.last ??= {}) as Record<string, string>;
        const said = names[0] ?? "";
        if (said.startsWith("words ") && last[issue] !== said) for (const key of Object.keys(had)) if (key.startsWith(`${issue} words `)) delete had[key];
        last[issue] = said;
        return first(names, (name) => {
          const key = `${issue} ${name}`;
          const before = posted.find((each) => each.comment.id === had[key]);
          had[key] = comment.id;
          return before && before.deleted === undefined && deleted === undefined ? `issue ${issue} has two comments for one thing (${before.comment.id} and ${comment.id}): ${name.slice(0, 120)}` : null;
        });
      });
    },
  },
  {
    id: "P4",
    why: "Every answer of a person's is taken exactly once: the first answer to each question, in whatever words the reply was made, is the one answer the Item has to it, and within two ticks of reading that each question a job waits on is answered or deleted, the job no longer waits.",
    check(o, _prev, memo) {
      const since = (memo.since ??= {}) as Record<string, number>;
      return first(o.items, (i) => {
        const asked = o.github?.asked.get(i.id) ?? [];
        if (o.github?.polled && o.github.full) {
          for (const each of asked) {
            const taken = (i.item.answers ?? []).filter((answer) => answer.to === String(each.asked.id)).map((answer) => answer.answer.trim());
            const given = each.answer ? [each.answer.text.trim()] : [];
            if (taken.join("|") !== given.join("|")) return `${i.id}'s question ${each.asked.n} has the answer ${given[0] === undefined ? "nobody gave" : `"${given[0]}"`} on GitHub, and Scope Soup took ${taken.length === 0 ? "none" : taken.map((text) => `"${text}"`).join(" and ")}`;
          }
        }
        const all = !!i.job && questionsSettled(i.job, i.item) !== null;
        // Going on from the answers takes a claim: not while GitHub refuses every request after a rate limit or the records' remote cannot be
        // reached (as A7), nor while another machine's claim stands on the Item.
        const holder = i.host?.holder;
        const noClaim = !!o.github?.limited || !!o.github?.recordsDown || (!!holder?.actor.bot && !!o.machine && holder.actor.id !== `scopesoup@${o.machine}` && (!holder.until || Date.parse(holder.until) > Date.parse(o.at)));
        // Work only here, or a wrap-up, is seen to first (#271); and a person who holds the Item has it: Scope Soup leaves it alone (#486).
        const held = i.job?.unpushed || o.remote.down || o.action.kind === "inside-tick" || i.w.kind === "session" || (i.w.kind === "person" && i.w.why === "holds");
        if (!all || held) delete since[i.key];
        else if (!(i.key in since)) since[i.key] = 0;
        else if (isTick(o) && !noClaim) since[i.key]!++;
        return (since[i.key] ?? 0) > 2 ? `${i.id} still waits on questions that are all answered or deleted, after ${since[i.key]} ticks` : null;
      });
    },
  },
  {
    id: "P5",
    why: "Nothing a person wrote is overwritten by Scope Soup: it never edits or deletes another's comment or changes an assignee, and the description changes only by a person's request or one they accepted. (The Edit form writes over a newer text on GitHub as it does over another board's on the meta branch: GitHub's edit history keeps it.)",
    check(o, prev) {
      const touched = o.github?.touched[0];
      if (touched) return `Scope Soup changed what is not its own: ${touched}`;
      return first(o.github?.bodies ?? [], ([id, body]) => {
        const before = prev?.github?.bodies.get(id);
        if (before === undefined || squash(before) === squash(body) || o.requests.some((r) => r.item === id) || o.action.kind === "inside-tick") return null;
        return `the description of issue ${id} changed from "${squash(before).slice(0, 60)}" with no request of a person's`;
      });
    },
  },
  {
    id: "P6",
    why: "What waits for a person shows: an open issue with a question of Scope Soup's that stands without an answer is a person's turn on the board once a poll has read it, or something works on it, and the label says so on GitHub.",
    check(o, _prev, memo) {
      const since = (memo.since ??= {}) as Record<string, number>;
      return first(o.items, (i) => {
        if (closed(i) || !i.card || !i.host) return null;
        const open = (i.item.openQuestions ?? []).length;
        const turn = i.card.actor === "anyone" || i.card.actor === "person";
        if (open > 0 && !turn && i.w.kind !== "session" && i.w.kind !== "answered" && i.item.holder?.actor.bot !== true) return `${i.id} asks ${open} question(s), but the card is ${i.card.actor}'s turn ("${i.card.reason}")`;
        // The label, at a quiet moment: the same wait for three ticks with the network whole.
        const asked = (o.github?.asked.get(i.id) ?? []).some((each) => !each.answer);
        const wrong = asked && i.w.kind === "person" && i.w.why === "answer" && !(o.github?.labels.get(i.id) ?? []).includes(NEEDS_DECISION) && !o.requests.some((r) => r.item === i.id);
        if (!wrong) delete since[i.key];
        else if (!(i.key in since)) since[i.key] = 0;
        else if (isTick(o)) since[i.key]!++;
        void since;
        return null;
      });
    },
  },
  {
    id: "P7",
    why: "A triage rewrite that waits on GitHub can be decided: within two ticks it is what a job here (or on another machine) is parked on, as only such a job takes Accept, Edit or Reject; a rewrite left with no job would wait for ever. Nor does a job wait on a rewrite comment a person deleted (two ticks once a read that can be behind is excluded, `READ_BEHIND_MS`), and none is let go for a deleted rewrite comment GitHub still has.",
    check(o, _prev, memo) {
      const since = (memo.since ??= {}) as Record<string, number>;
      const goneAt = (memo.goneAt ??= {}) as Record<string, number>;
      // A job let go for its rewrite comment deleted: GitHub no longer has that comment (a read that missed it is not a deletion).
      for (const e of o.events) {
        const id = e.kind === "orchestrator.job_released" ? (e.data as Record<string, unknown> | undefined)?.deletedRewrite : undefined;
        if (typeof id !== "string") continue;
        const i = o.items.find((each) => each.key === e.subject);
        if (i?.host?.hostRecord?.rewrite?.id === id) return `${i.id} was let go for its deleted rewrite comment ${id}, which GitHub still has`;
      }
      return first(o.items, (i) => {
        // The other way round: the job waits on a rewrite comment that is gone from GitHub, with no decision.
        const posted = rewritePosted(i.job);
        // Counted from when this machine has read it gone: a poll that cannot reach GitHub reads nothing, and a tick while GitHub refuses
        // every request after a rate limit cannot read it either (as `unreachedTicks`).
        const goneFrom = (item: ItemObs["item"]): boolean => item.state !== "done" && item.state !== "abandoned" && item.hostRecord?.rewrite?.id !== posted!.id && !(item.answers ?? []).some((answer) => answer.to === posted!.id);
        const gone = !!posted && !!i.host && goneFrom(i.host) && goneFrom(i.item);
        const goneKey = `${i.key} gone`;
        if (!gone || o.remote.down) delete since[goneKey];
        else if (!(goneKey in since)) {
          since[goneKey] = 0;
          goneAt[i.key] = Date.parse(o.at);
          // A tick leaves an Item a person holds alone, its job too: the job is let go once they let go (#486).
        } else if (isTick(o) && !o.github?.limited && Date.parse(o.at) >= goneAt[i.key]! + READ_BEHIND_MS && !(i.w.kind === "person" && i.w.why === "holds")) since[goneKey]!++;
        if ((since[goneKey] ?? 0) > 2) return `${i.id} is parked on the rewrite comment ${posted!.id}, which is gone from GitHub, after ${since[goneKey]} ticks`;
        const waiting = i.item.hostRecord?.rewrite;
        // Closed, decided or deleted on GitHub and not read here yet: P1 says when it must be.
        const waitsThere = !!waiting && !!i.host && !closed({ ...i, item: i.host }) && i.host.hostRecord?.rewrite?.id === waiting.id;
        // The job here that posted it still owes its questions, and a person holds the Item: Scope Soup leaves it alone until they let go,
        // and posts the rest at the next tick after that (#486).
        const posting = parkedOf(i.job)?.retry === "post" && i.w.kind === "person" && i.w.why === "holds" && (o.github?.posted ?? []).some((each) => each.machine === o.machine && String(each.comment.id) === waiting?.id);
        const orphan = waitsThere && !closed(i) && !posting && i.item.needsDecision === true && rewritePosted(i.job)?.id !== waiting!.id && !(o.rewritesElsewhere ?? []).includes(waiting!.id) && i.w.kind !== "session" && !o.remote.down;
        if (!orphan) delete since[i.key];
        else if (!(i.key in since)) since[i.key] = 0;
        else if (isTick(o)) since[i.key]!++;
        return (since[i.key] ?? 0) > 2 ? `${i.id}'s rewrite comment ${waiting!.id} waits on GitHub, and no job here is parked on it, after ${since[i.key]} ticks` : null;
      });
    },
  },
  {
    id: "P8",
    why: "To do is a lane of open issues (#221): an issue Scope Soup itself closed has no `scopesoup:todo` label, unless a request of the close failed (#459).",
    check: (o) => first(o.github?.soupClosed ?? [], ([id, troubles]) =>
      o.github!.closed.has(id) && troubles === o.github!.troubles && (o.github!.labels.get(id) ?? []).includes(TODO) ? `issue ${id} was closed by Scope Soup and keeps the label ${TODO}` : null),
  },
  {
    id: "P9",
    why: "Only a person with push rights answers on GitHub (#482): no answer in the store is by a passer-by, a read-only member or an app's account.",
    check: (o) => first(o.items, (i) => {
      const answer = (i.item.answers ?? []).find((each) => each.by === STRANGER || each.by === READER || each.by === BOT);
      return answer ? `${i.id} has the answer "${answer.answer}" by ${answer.by}, who has no push rights` : null;
    }),
  },
];

void MEMBER;

export const GITHUB_RULES: Rule[] = [...RULES.filter((rule) => !(rule.id in LEFT_OUT)).map(onGithub), ...P];
