// What the card and the Item page say of a parked Item, read through the snapshot as the board does (#447).

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBoard } from "../core/board.ts";
import { buildItemPage } from "../core/item-page.ts";
import type { CardView } from "../core/views.ts";
import type { Restructuring } from "../model/restructure.ts";
import type { LogRecord, RecordedAnswer, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Ask, Job } from "../orchestrator/jobs.ts";
import { descriptionChanged } from "../core/rewriteBody.ts";
import { postingProblem, postingReason, saveJobs } from "../orchestrator/jobs.ts";
import { openStore } from "../store/store.ts";
import { loadSnapshot } from "./snapshot.ts";

const AT = "2026-11-18T10:00:00.000Z";
const NOW = new Date("2026-11-18T12:00:00.000Z");
const SELF = "scopesoup@laptop-a";
const BOT = { who: "scopesoup", agent: true, machine: "laptop-a" };
const ADA = { who: "Ada", agent: false, machine: "laptop-a" };
const decision = (question: string) => ({ question, options: [{ label: "yes", description: "y" }, { label: "no", description: "n" }], recommendation: "yes" });
const PARTS = [decision("Should it do part 1?"), decision("Should it do part 2?")];

function work(host: string, extra: Partial<WorkItem> = {}): WorkItem {
  return { ref: { host, kind: "work", id: "1" }, title: "Item one", body: "Old text.", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT, ...extra };
}

/** The card and the page of Item 1, as the board's snapshot of this store makes them. */
function shown(item: WorkItem, ask: Ask, over: Partial<Job> = {}, reason = "Triage, round 1.", parkedMore: object = {}): { card: CardView; page: NonNullable<ReturnType<typeof buildItemPage>> } {
  const store = openStore(":memory:");
  try {
    store.put(item, "sync", AT);
    const job: Job = { item: item.ref, workspace: "w", branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: AT, parks: 1, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason, at: AT, ...parkedMore }, ask }, ...over };
    saveJobs(store, { [refKey(item.ref)]: job });
    const snapshot = loadSnapshot(store, NOW.toISOString(), SELF);
    const board = buildBoard(snapshot, NOW);
    const card = [...board.yourTurn, ...board.lanes.flatMap((lane) => lane.cards)].find((each) => each.key === refKey(item.ref))!;
    return { card, page: buildItemPage(snapshot, item.ref, NOW)! };
  } finally {
    store.close();
  }
}

const failing = { unpushed: { since: "2026-11-18T10:30:00.000Z", lastError: "no network" } } as Partial<Job>;
const asked = (text: string, set = `1@${AT}`): LogRecord => ({ at: AT, by: BOT, kind: "question", fields: { question: text, parked: "needs-decision", set } });
const answered = (text: string, to: string, extra: object = {}): LogRecord => ({ at: "2026-11-18T10:05:00.000Z", by: ADA, kind: "answer", fields: { answer: text, to: AT, toBy: BOT, toQuestion: to, ...extra } });

test("all of several questions answered, before the tick: nobody's turn, in words that say the work goes on at the next look (#447 point 1)", () => {
  const log = [...PARTS.map((each) => asked(each.question)), answered("yes", PARTS[0]!.question), answered("no", PARTS[1]!.question)];
  const { card, page } = shown(work("metaBranch", { log }), { is: "questions", list: PARTS });
  assert.equal(card.reason, "Every question is answered: yes | no. The work goes on at the next look.");
  assert.equal(card.waits, undefined);
  assert.equal(page.actor, "nobody");
  assert.equal(page.parked?.ask?.is, "answered-elsewhere");
  // With the push failing the card says so, and counts nothing as open.
  const stuck = shown(work("metaBranch", { log }), { is: "questions", list: PARTS }, failing);
  assert.doesNotMatch(stuck.card.reason, /It also waits/);
  assert.doesNotMatch(`${card.waits} ${stuck.card.waits}`, /0 questions/);
});

test("a question, a not-ready or an escalation answered here while its push is owed: nobody's turn but the push's (#450)", () => {
  const unpushed = { unpushed: { owed: true } } as Partial<Job>;
  for (const as of ["needs-decision", "not-ready", "escalated"] as const) {
    const at = { kind: "parked", step: "implement", parked: { as, reason: "Is it metres?", at: AT }, ...(as === "needs-decision" ? { ask: { is: "question", decision: decision("Is it metres?") } } : {}) } as Job["at"];
    const open = shown(work("metaBranch", { log: [asked("Is it metres?")], openQuestions: [{ at: AT, by: BOT, question: "Is it metres?", options: [], set: `1@${AT}` }], needsDecision: true }), undefined as never, { ...unpushed, at });
    assert.equal(open.page.actor, "anyone", as);
    const done = shown(work("metaBranch", { log: [asked("Is it metres?"), answered("yes", "Is it metres?")] }), undefined as never, { ...unpushed, at });
    assert.equal(done.page.parked?.ask?.is, "answered-elsewhere", as);
    assert.equal(done.page.parked?.reason, "Ada answered: yes. The work goes on once scopesoup/1 is pushed from here.", as);
    assert.equal(done.page.actor, "nobody", as);
  }
});

const rewrite = (questions = PARTS) => ({ original: "Old text.", text: "New text.", round: 1, questions });
const posted = { id: "c0", questions: ["c1", "c2"] };
const hostAnswer = (to: string, answer: string): RecordedAnswer => ({ subject: { host: "github", kind: "work", id: "1" }, to, answer, by: "Ada", at: AT, ...(to === "c0" ? { proposal: "accepted" as const } : {}) });

test("a rewrite decided on the host: nobody's turn, and the page offers nothing; a failing push counts only what is open (#447 point 2)", () => {
  const item = work("github", { answers: [hostAnswer("c0", "Accepted."), hostAnswer("c1", "yes"), hostAnswer("c2", "yes")] });
  const ask: Ask = { is: "rewrite", rewrite: rewrite(), posted };
  const parkedMore = { questions: posted.questions };
  const { card, page } = shown(item, ask, {}, "Triage, round 1.", parkedMore);
  assert.match(card.reason, /^The triage's rewrite \(round 1\) was decided on github; the machine that decided goes on with it/);
  assert.equal(page.parked?.ask?.is, "answered-elsewhere", "the page has no rewrite panel and no buttons");
  assert.deepEqual(page.proposals, []);
  const stuck = shown(item, ask, failing, "Triage, round 1.", parkedMore);
  assert.equal(stuck.card.waits, "a push that fails");
  assert.doesNotMatch(stuck.card.reason, /It also waits/);
});

test("a failing push with a rewrite says what of it is open (#447 points 2 and 3)", () => {
  const some = shown(work("metaBranch"), { is: "rewrite", rewrite: rewrite([PARTS[0]!]) }, failing).card.reason;
  assert.match(some, /It also waits for the rewrite and 1 question\.$/);
  const none = shown(work("metaBranch"), { is: "rewrite", rewrite: rewrite([]) }, failing).card.reason;
  assert.match(none, /It also waits for the rewrite to be decided\.$/);
  const item = work("github", { answers: [hostAnswer("c1", "yes"), hostAnswer("c2", "yes")] });
  const read = shown(item, { is: "rewrite", rewrite: rewrite(), posted }, failing, "Triage, round 1.", { questions: posted.questions }).card.reason;
  assert.match(read, /It also waits for the rewrite to be decided\.$/);
  const proposal: Restructuring = { id: "r1", reason: "Split it.", ops: [{ op: "close", item: "1" }] };
  const split = shown(work("metaBranch"), { is: "restructuring", proposal }, failing).card.reason;
  assert.match(split, /It also waits for a decision on the restructuring\.$/);
});

test("a rewrite without questions asks to accept, edit or reject it, not to answer a question; with questions it says another answer runs the triage again (#447 point 3)", () => {
  const none = shown(work("metaBranch"), { is: "rewrite", rewrite: rewrite([]) });
  assert.equal(none.card.reason, "Accept, edit or reject the rewrite of the description (triage, round 1)");
  assert.equal(none.card.waits, "a rewrite to accept");
  const some = shown(work("metaBranch"), { is: "rewrite", rewrite: rewrite([PARTS[0]!]) });
  assert.equal(some.card.reason, "Accept, edit or reject the rewrite of the description (triage, round 1); another answer to its question runs the triage again");
  const two = shown(work("metaBranch"), { is: "rewrite", rewrite: rewrite() });
  assert.match(two.card.reason, /another answer to its questions runs the triage again$/);
  // Its questions answered on the host: only the rewrite is left.
  const item = work("github", { answers: [hostAnswer("c1", "yes"), hostAnswer("c2", "yes")] });
  const read = shown(item, { is: "rewrite", rewrite: rewrite(), posted }, {}, "Triage, round 1.", { questions: posted.questions });
  assert.equal(read.card.reason, "Accept, edit or reject the rewrite of the description: its questions are answered (triage, round 1)");
});

test("a restructuring decided on this machine's board, before the tick: the card agrees with the page (#447 point 4)", () => {
  const proposal: Restructuring = { id: "abc12345", reason: "Split it.", ops: [{ op: "close", item: "1" }] };
  const question: LogRecord = { at: AT, by: BOT, kind: "question", fields: { question: "Split it.", proposal, parked: "needs-decision", set: `1@${AT}` } };
  const decided: LogRecord = { at: "2026-11-18T10:05:00.000Z", by: ADA, kind: "answer", fields: { answer: "Rejected.", proposal: "rejected", to: AT, toBy: BOT } };
  const open = shown(work("metaBranch", { log: [question], openQuestions: [{ at: AT, by: BOT, question: "Split it.", options: [], proposal }], needsDecision: true }), { is: "restructuring", proposal });
  assert.equal(open.card.waits, "a restructuring to accept");
  assert.ok(open.page.proposal);
  const done = shown(work("metaBranch", { log: [question, decided] }), { is: "restructuring", proposal });
  assert.equal(done.card.reason, "Ada answered: Rejected. The work goes on at the next look.");
  assert.equal(done.card.waits, undefined);
  assert.equal(done.page.proposal, undefined);
  assert.equal(done.page.actor, "nobody");
  assert.equal(done.page.parked?.ask?.is, "answered-elsewhere");
});

// --- questions not yet posted on an issue host (#452) ---

const HOST_DOWN = postingReason("github", "GitHub 502 Bad Gateway.", "The questions were: Should it do part 1? Should it do part 2?");
const notPosted = { as: "escalated", retry: "post", posting: "Triage found 2 decisions." };

test("questions waiting to be posted on GitHub: nobody's turn, the card says they are tried again and why, and the page shows them with no answer (#452)", () => {
  const asks: [string, Ask][] = [
    ["questions", { is: "questions", list: PARTS }],
    ["question", { is: "question", decision: PARTS[0]! }],
    ["rewrite", { is: "rewrite", rewrite: rewrite() }],
  ];
  for (const [name, ask] of asks) {
    const { card, page } = shown(work("github"), ask, {}, HOST_DOWN, notPosted);
    assert.equal(page.actor, "nobody", name);
    assert.equal(card.waits, undefined, name);
    assert.equal(card.actor, "nobody", name);
    assert.match(card.reason, /could not be posted on github yet; Scope Soup tries again at each tick by itself\. The last failure: GitHub 502 Bad Gateway\.$/, name);
    assert.equal(page.parked?.ask?.is, "posting", name);
    assert.equal(page.parked?.reason, card.reason, name);
    assert.equal(page.parked?.canStartOver, undefined, name);
  }
  // The questions are on the page to read, as they will be asked.
  const { page } = shown(work("github"), { is: "questions", list: PARTS }, {}, HOST_DOWN, notPosted);
  const ask = page.parked!.ask!;
  assert.ok(ask.is === "posting" && ask.of.is === "questions" && ask.of.list.length === 2);
  // Without a known failure the card still says what is going on.
  const unknown = shown(work("github"), { is: "question", decision: PARTS[0]! }, {}, "github could not be written.", notPosted);
  assert.equal(unknown.card.reason, "The question could not be posted on github yet; Scope Soup tries again at each tick by itself.");
});

test("a post only a person can mend is not this state: it stays an escalation that asks a person (#452)", () => {
  const refused = "github could not be written: GitHub 403 Resource not accessible. The questions were: Should it do part 1? Answer here to start again.";
  const { card, page } = shown(work("github"), { is: "questions", list: PARTS }, {}, refused, { as: "escalated" });
  assert.equal(page.actor, "anyone");
  assert.equal(card.waits, "escalated");
  assert.match(card.reason, /GitHub 403 Resource not accessible/);
  assert.equal(page.parked?.ask?.is, "text");
});

test("the posting reason names the failure again, however it is worded (#452)", () => {
  assert.equal(postingProblem(postingReason("github", "GitHub 502 Bad Gateway.", "The question was: Why?")), "GitHub 502 Bad Gateway.");
  assert.equal(postingProblem(postingReason("jira", "fetch failed", "The triage's rewrite (round 2) waits on Scope Soup's board.")), "fetch failed");
});

// --- Accept on a rewrite whose description was edited meanwhile (#452) ---

test("the description changed since the rewrite was written: the card says to edit or reject, and the page's rule agrees with the server's (#452)", () => {
  const edited = work("metaBranch", { body: "Somebody's own new text." });
  const none = shown(edited, { is: "rewrite", rewrite: rewrite([]) });
  assert.equal(none.card.reason, "Edit or reject the rewrite of the description (triage, round 1); the description changed since the rewrite was written");
  assert.equal(none.card.waits, "a rewrite to decide");
  const some = shown(edited, { is: "rewrite", rewrite: rewrite([PARTS[0]!]) });
  assert.equal(some.card.reason, "Edit or reject the rewrite of the description (triage, round 1); the description changed since the rewrite was written; another answer to its question runs the triage again");
  // The description as it was, or already the rewrite: Accept is offered, in the words that were.
  for (const body of ["Old text.", "Old   text.\n", "New text."]) {
    const same = shown(work("metaBranch", { body }), { is: "rewrite", rewrite: rewrite([]) });
    assert.equal(same.card.reason, "Accept, edit or reject the rewrite of the description (triage, round 1)", body);
  }
  // A rewrite that proposes no text writes none, so an edited description is no reason to refuse it.
  const noText = shown(edited, { is: "rewrite", rewrite: { ...rewrite([PARTS[0]!]), text: "Old text." } });
  assert.match(noText.card.reason, /^Accept, edit or reject/);
  const text = { original: "Old text.", text: "New text." };
  assert.equal(descriptionChanged(text, { body: "Somebody's own new text." }), true);
  assert.equal(descriptionChanged(text, {}), true);
  assert.equal(descriptionChanged({ original: "Old text.", text: "Old text." }, { body: "Other." }), false);
  // A rewrite posted on an issue host is judged as the host does, by the body it read.
  const read = (bodyKnown: boolean) => ({ body: "Somebody's own new text.", hostRecord: { rewrite: { bodyKnown } } }) as never;
  assert.equal(descriptionChanged(text, read(false), true), true);
  assert.equal(descriptionChanged(text, read(true), true), false);
  assert.equal(descriptionChanged(text, { body: "Somebody's own new text." }, true), false, "nothing known of the host's body: the host decides");
  const onHost = shown(work("github", { body: "Somebody's own new text.", hostRecord: { rewrite: { id: "c0", round: 1, at: AT, text: "New text.", bodyKnown: false, questions: [] }, log: [] } as never }), { is: "rewrite", rewrite: rewrite([]), posted: { id: "c0", questions: [] } }, {}, "Triage, round 1.", { questions: [] });
  assert.match(onHost.card.reason, /^Edit or reject the rewrite of the description/);
});
