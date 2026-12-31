import assert from "node:assert/strict";
import { test } from "node:test";
import type { Batch } from "../model/types.ts";
import { bisectState } from "./bisect.ts";
import { buildBoard } from "./board.ts";
import { buildItemList } from "./item-list.ts";
import { buildItemPage } from "./item-page.ts";
import type { Snapshot } from "./snapshot.ts";
import { toStatusView } from "./status.ts";
import { at, batch, change, member, passed, ref, run, session, snapshot, T0, verdict, work } from "./testing.ts";

const now = new Date(T0);
const approved = { verdicts: [verdict("review", "pass")] };

function sample(): Snapshot {
  const suite = run("suite", { status: "running", startedAt: at(-4), runner: "laptop" });
  const probe = run("probe", { status: "running", startedAt: at(-2) });
  const red = run("red", { status: "failed", startedAt: at(-30), finishedAt: at(-22) });
  return snapshot({
    works: [
      work(1, { title: "Ready" }),
      work(2, { title: "Blocked", blockedBy: [ref("work", 3)] }),
      work(3, { title: "Decide", needsDecision: true, updatedAt: at(-60) }),
      work(4, { title: "Being built", state: "doing" }),
      work(5, { title: "Re-review" }),
      work(6, { title: "Queued" }),
      work(7, { title: "Tested A" }),
      work(8, { title: "Tested B" }),
      work(9, { title: "Bisect A" }),
      work(10, { title: "Bisect B" }),
      work(11, { title: "Bisect C" }),
      work(12, { title: "Finished", state: "done" }),
      work(13, { title: "Dropped", state: "abandoned" }),
    ],
    changes: [
      change(40, [4], { draft: true }),
      change(50, [5], { verdicts: [verdict("review", "pass", { stale: true })], updatedAt: at(-20), ref: { ...ref("change", 50), url: "https://host.example/c/50" } }),
      change(60, [6], approved),
      change(70, [7], approved),
      change(80, [8], approved),
      change(90, [9], approved),
      change(100, [10], approved),
      change(110, [11], approved),
    ],
    runs: [suite, probe, red, passed("h1", 6, at(-100)), passed("h2", 10, at(-200))],
    batches: [
      batch(6, [member(70), member(80)], { runs: [suite.ref], startedAt: at(-4) }),
      batch(5, [member(90), member(100), member(110)], {
        status: "bisecting",
        runs: [red.ref],
        startedAt: at(-30),
        suspect: ref("change", 100),
        probes: [{ prefix: 1, status: "passed" }, { prefix: 2, status: "running", run: probe.ref }],
      }),
    ],
    sessions: [
      session("s1", ref("work", 4), { model: "opus", lastAction: "writing tests", startedAt: at(-14) }),
      session("s0", ref("work", 4), { status: "failed", startedAt: at(-90), finishedAt: at(-80), endReason: "turn limit" }),
    ],
    runners: [{ id: "r1", name: "laptop", online: true, busy: true, labels: [], current: suite.ref }],
    usage: { at: at(-1), status: "allowed", windows: [{ kind: "five_hour", utilization: 0.62, resetsAt: at(190) }, { kind: "seven_day", utilization: 0.31, resetsAt: at(4000) }] },
    sync: { lastAt: at(-1) },
  });
}

test("the bisect state: green prefix, red prefix, the culprit once one is left", () => {
  const members = [member(1), member(2), member(3), member(4)];
  const none = bisectState(batch(1, members, { status: "bisecting" }));
  assert.deepEqual([none.goodPrefix, none.badPrefix, none.marks], [0, 4, ["in-doubt", "in-doubt", "in-doubt", "in-doubt"]]);
  const mid = bisectState(batch(1, members, { status: "bisecting", probes: [{ prefix: 2, status: "passed" }, { prefix: 3, status: "running" }] }));
  assert.deepEqual(mid.marks, ["good", "good", "in-doubt", "in-doubt"]);
  assert.equal(mid.culprit, undefined);
  const found = bisectState(batch(1, members, { status: "bisecting", probes: [{ prefix: 2, status: "passed" }, { prefix: 3, status: "failed" }] }));
  assert.deepEqual(found.marks, ["good", "good", "culprit", "untested"]);
  assert.equal(found.culprit?.id, "3");
  const flaky = bisectState(batch(1, members, { status: "bisecting", probes: [{ prefix: 2, status: "passed" }, { prefix: 1, status: "failed" }] }));
  assert.deepEqual([flaky.goodPrefix, flaky.badPrefix], [2, 4]);
});

test("the board puts every item in its lane, hides abandoned ones, and gives every card a reason", () => {
  const board = buildBoard(sample(), now);
  const lanes = Object.fromEntries(board.lanes.map((lane) => [lane.lane, lane.cards.map((card) => card.label)]));
  assert.deepEqual(lanes, {
    backlog: [],
    blocked: ["#2"],
    todo: ["#3", "#1"],
    "in-progress": ["#4"],
    "in-review": ["#5"],
    queued: ["#6"],
    checking: ["#10", "#7", "#8", "#9", "#11"],
    done: ["#12"],
  });
  for (const lane of board.lanes) for (const card of lane.cards) assert.ok(card.reason.length > 0, card.label);
  assert.equal(board.now, T0);
});

test("a card carries its change, its live session with last action and model, and its batch", () => {
  const board = buildBoard(sample(), now);
  const cards = new Map(board.lanes.flatMap((lane) => lane.cards).map((card) => [card.label, card]));
  const built = cards.get("#4")!;
  assert.equal(built.session?.ref.id, "s1");
  assert.deepEqual([built.session?.model, built.session?.lastAction, built.session?.live], ["opus", "writing tests", true]);
  assert.equal(built.change?.draft, true);
  assert.equal(built.tone, "moving");
  assert.equal(cards.get("#5")!.change?.url, "https://host.example/c/50");
  assert.deepEqual(cards.get("#7")!.batch, { ref: ref("batch", 6, "scopesoup"), name: "batch 6", status: "testing" });
  assert.equal(cards.get("#2")!.tone, "blocked");
});

test("the your-turn list is a person's, ordered by what it unblocks", () => {
  const board = buildBoard(sample(), now);
  assert.deepEqual(board.yourTurn.map((card) => [card.label, card.unblocks, card.reason]), [
    ["#3", 1, "Answer the question: the item needs a decision"],
  ]);
});

test("a batch whose check was cut off shows no bar, and says when it runs again", () => {
  const [bisecting] = buildBoard({ ...sample(), cutCheck: "5", mergeQueue: "paused" }, now).queue.batches;
  assert.equal(bisecting!.progress.state, "finished");
  assert.equal(bisecting!.words, "its check was cut off and runs again when the merge queue is resumed (Resume on Merge queue)");
});

test("batches are boxes: members in chain order, one progress, the bisect with its probes and suspect", () => {
  const { queue } = buildBoard(sample(), now);
  assert.deepEqual(queue.batches.map((each) => each.name), ["batch 5", "batch 6"]);
  const [bisecting, testing] = queue.batches;
  assert.deepEqual(testing!.members.map((each) => [each.items[0]?.label, each.items[0]?.title, each.state]), [["#7", "Tested A", "testing"], ["#8", "Tested B", "testing"]]);
  assert.deepEqual([testing!.progress.state, testing!.progress.fraction, testing!.progress.estimateMs], ["running", 0.5, 8 * 60_000]);
  assert.equal(testing!.words, "checking: 4 min of ~8 min");
  assert.equal(testing!.bisect, undefined);

  assert.deepEqual(bisecting!.members.map((each) => [each.items[0]?.label, each.mark, each.suspect]), [["#9", "good", false], ["#10", "in-doubt", true], ["#11", "in-doubt", false]]);
  assert.deepEqual(bisecting!.bisect?.probes.map((each) => each.words), ["first 1 of 3: passed", "first 2 of 3: 2 min of ~8 min"]);
  assert.equal(bisecting!.bisect?.probes[1]?.progress?.fraction, 0.25);
  assert.equal(bisecting!.words, "failed; bisecting: the culprit is among #10 and #11");
  assert.deepEqual(queue.waiting.map((each) => [each.position, each.items[0]?.label]), [[1, "#6"]]);
  assert.deepEqual([queue.forming, queue.recent], [[], []]);
});

test("the status line: runners and since when, usage windows, queue, pause, sync, alerts", () => {
  const board = buildBoard(sample(), now);
  const { status } = board;
  assert.deepEqual(status.runners, { online: 1, busy: 1, total: 1, list: [{ id: "r1", name: "laptop", online: true, busy: true, words: "online, busy 4 min", since: at(-4) }] });
  assert.deepEqual(status.usage?.windows, [
    { kind: "five_hour", label: "5 h", utilization: 0.62, resetsAt: at(190) },
    { kind: "seven_day", label: "week", utilization: 0.31, resetsAt: at(4000) },
  ]);
  assert.deepEqual(status.queue, { waiting: 1, forming: 0, testing: 1, bisecting: 1 });
  assert.deepEqual([status.paused, status.sync, status.alerts], [false, { lastAt: at(-1) }, []]);

  const away = buildBoard({ ...sample(), paused: true, sync: { lastAt: at(-9), error: "host unreachable" }, runners: [{ id: "r1", name: "laptop", online: false, busy: false, labels: [], since: at(-120) }] }, now);
  assert.equal(away.status.runners.list[0]?.words, "away for 2 h");
  assert.equal(away.status.paused, true);
  assert.deepEqual(away.status.alerts, ["No runner is online and work is waiting for one.", "The last sync failed: host unreachable"]);

  // A read-only host: the status line says plainly that nothing is written.
  const readOnly = buildBoard({ ...sample(), readOnly: "Read-only host: nothing is written to it, and finished work stays on its local branch." }, now);
  assert.deepEqual(readOnly.status.alerts, ["Read-only host: nothing is written to it, and finished work stays on its local branch."]);
});

test("the status line carries the orchestrator's idle reason, and none when it is absent", () => {
  assert.equal("idle" in buildBoard(sample(), now).status, false);
  const idle = buildBoard({ ...sample(), idle: "Nothing was started because the stop switch is on." }, now);
  assert.equal(idle.status.idle, "Nothing was started because the stop switch is on.");
});

test("the compact status mirrors the board", () => {
  const status = toStatusView(buildBoard(sample(), now));
  assert.deepEqual(status.lanes, { backlog: 0, todo: 2, blocked: 1, "in-progress": 1, "in-review": 1, queued: 1, checking: 5, done: 1 });
  assert.deepEqual(status.yourTurn.map((each) => each.ref), ["demo:work:3"]);
  assert.deepEqual(status.batches[1], { name: "batch 6", status: "testing", words: "checking: 4 min of ~8 min", members: ["#7", "#8"], progress: "4 min of ~8 min" });
  assert.equal(status.runners[0]?.words, "online, busy 4 min");
});

test("the item page: text, decision, changes with verdicts and diff link, runs, batch, sessions", () => {
  const snap = sample();
  assert.equal(buildItemPage(snap, "demo:work:999", now), null);
  const built = buildItemPage(snap, ref("work", 4), now)!;
  assert.deepEqual([built.item.label, built.lane, built.actor], ["#4", "in-progress", "agent"]);
  assert.deepEqual(built.sessions.live.map((each) => each.ref.id), ["s1"]);
  assert.deepEqual(built.sessions.finished.map((each) => [each.ref.id, each.endReason]), [["s0", "turn limit"]]);

  const review = buildItemPage(snap, "demo:work:5", now)!;
  assert.deepEqual([review.changes[0]?.url, review.changes[0]?.verdicts[0]?.value, review.changes[0]?.sha], ["https://host.example/c/50", "pass", "sha-50"]);
  assert.equal(review.actor, "agent");

  const decide = buildItemPage(snap, "demo:work:3", now)!;
  assert.equal(decide.decision.needed, true);
  assert.deepEqual(decide.blocks.map((each) => each.label), ["#2"]);
  assert.deepEqual(buildItemPage(snap, "demo:work:2", now)!.blockedBy.map((each) => [each.label, each.open]), [["#3", true]]);

  const tested = buildItemPage(snap, "demo:work:10", now)!;
  assert.deepEqual(tested.batches.map((each) => [each.batch.name, each.memberState, each.position]), [["batch 5", "testing", 2]]);
  assert.deepEqual(tested.runs.map((each) => [each.ref.id, each.status]), [["probe", "running"], ["red", "failed"]]);
  assert.equal(tested.runs[0]?.progress.fraction, 0.25);
});

test("the item page finds the merge queue's batch, which names its member by the Item, with the checked commit; none before the queue", () => {
  const snap = snapshot({
    works: [work(1, { title: "Merged", state: "done" }), work(2, { title: "Not queued yet" })],
    // A meta branch change is named by the Item id; the queue names the member by the Item itself.
    changes: [change(1, [1], { state: "merged" }), change(2, [2])],
    batches: [batch(1, [{ change: ref("work", 1), sha: "sha-checked", state: "merged" }], { status: "merged", startedAt: at(-10), finishedAt: at(-5) })],
  });
  const merged = buildItemPage(snap, ref("work", 1), now)!;
  assert.deepEqual(merged.batches.map((each) => [each.batch.name, each.batch.status, each.memberState, each.position, each.batch.members[each.position - 1]?.sha]), [["batch 1", "merged", "merged", 1, "sha-checked"]]);
  assert.deepEqual(buildItemPage(snap, ref("work", 2), now)!.batches, []);
});

test("a batch whose only run passed is not drawn as a bisect", () => {
  const ref = (kind: "batch" | "change", id: string) => ({ host: "fake", kind, id });
  const batch: Batch = {
    ref: ref("batch", "1"),
    status: "merged",
    base: "b0",
    members: [{ change: ref("change", "7"), sha: "s7", state: "merged" }],
    runs: [],
    probes: [{ prefix: 1, status: "passed" }],
  };
  const board = buildBoard({ works: [], changes: [], runs: [], batches: [batch], sessions: [], runners: [], usage: null, paused: false, agents: "started", triage: "started", implement: "started", review: "started", mergeQueue: "started", sync: {} }, new Date("2026-01-01T00:00:00Z"));
  const shown = [...board.queue.batches, ...board.queue.recent][0];
  assert.ok(shown);
  assert.equal(shown.bisect, undefined);
});

test("a queue member the host has no change object for shows its item's title, not (not synced)", () => {
  const snap = snapshot({
    works: [work(7, { title: "Seven" })],
    batches: [batch(3, [{ change: ref("work", 7), sha: "sha-7", state: "waiting" }])],
  });
  const view = buildBoard(snap, now).queue.batches[0];
  assert.equal(view?.members[0]?.change.title, "Seven");
  assert.equal(view?.members[0]?.items[0]?.title, "Seven");
  const unknown = buildBoard(snapshot({ batches: [batch(3, [{ change: ref("work", 8), sha: "sha-8", state: "waiting" }])] }), now).queue.batches[0];
  assert.equal(unknown?.members[0]?.change.title, "(not synced)");
});

test("the queue's pause, flakes and problems reach the queue view and the status line alerts", () => {
  const health = {
    paused: { reason: "The host refused the push.", at: at(-5) },
    notes: [
      { at: at(-30), kind: "flake" as const, text: "test/a.test.js failed and passed on a rerun." },
      { at: at(-10), kind: "problem" as const, text: "The main branch moved without the queue." },
    ],
  };
  const board = buildBoard({ ...snapshot({}), queue: health }, now);
  assert.deepEqual(board.queue.health?.notes.map((n) => n.kind), ["flake", "problem"]);
  assert.ok(board.status.alerts.some((a) => /merge queue is paused: The host refused the push\. Resume it on the Queue page/.test(a)), board.status.alerts.join("|"));
  const running = buildBoard({ ...snapshot({}), queue: { notes: health.notes } }, now);
  assert.ok(running.status.alerts.some((a) => /reported a problem: The main branch moved/.test(a)));
  assert.ok(!running.status.alerts.some((a) => /rerun/.test(a)), "a flake is on the Queue page, not an alert");
  const old = buildBoard({ ...snapshot({}), queue: { notes: [{ at: at(-60 * 30), kind: "problem" as const, text: "old" }] } }, now);
  assert.deepEqual(old.status.alerts, []);
  assert.equal(buildBoard(snapshot({}), now).queue.health, undefined);
});

test("a parent with open children waits in Blocked; once they are done it is numbered in To do like any card (#386)", () => {
  const snap = snapshot({ works: [work(1, { title: "Parent", openChildren: 2 }), work(2, { title: "First" }), work(3, { title: "Second" })] });
  const order = snap.works.map((item) => `${item.ref.host}:${item.ref.kind}:${item.ref.id}`);
  const board = buildBoard(snap, now, order);
  assert.deepEqual(board.lanes.find((lane) => lane.lane === "blocked")?.cards.map((card) => card.title), ["Parent"]);
  assert.deepEqual(board.lanes.find((lane) => lane.lane === "todo")?.cards.map((card) => card.position), [1, 2]);
  const done = buildBoard({ ...snap, works: [work(1, { title: "Parent", openChildren: 0, children: 2 }), work(2, { title: "First" }), work(3, { title: "Second" })] }, now, order);
  assert.deepEqual(done.lanes.find((lane) => lane.lane === "todo")?.cards.map((card) => [card.title, card.position]), [["Parent", 1], ["First", 2], ["Second", 3]]);
});

test("every todo card takes a number in the plan, whatever its labels: there is no invite label", () => {
  const snap = snapshot({ works: [work(1, { title: "Plain" }), work(2, { title: "Labelled", labels: ["scopesoup"] })] });
  const order = snap.works.map((item) => `${item.ref.host}:${item.ref.kind}:${item.ref.id}`);
  const cards = buildBoard(snap, now, order).lanes.find((lane) => lane.lane === "todo")?.cards ?? [];
  assert.deepEqual(cards.map((card) => card.position), [1, 2]);
  assert.ok(cards.every((card) => card.reason.startsWith("ready")));
});

test("Backlog is in the planned order too, unnumbered: nothing starts there (#221); To do numbers only its own", () => {
  const snap = snapshot({ works: [work(1, { backlog: true }), work(2), work(3, { backlog: true })] });
  const board = buildBoard(snap, now, ["demo:work:2", "demo:work:3", "demo:work:1"]);
  assert.deepEqual(board.lanes.find((lane) => lane.lane === "backlog")!.cards.map((card) => [card.label, card.position]), [["#3", undefined], ["#1", undefined]]);
  assert.deepEqual(board.lanes.find((lane) => lane.lane === "todo")!.cards.map((card) => [card.label, card.position]), [["#2", 1]]);
  assert.deepEqual(board.yourTurn, []);
});

test("a person's turn on the board: theirs is yours, another person's names them and is not coloured as yours", () => {
  const far = "2036-03-02T10:00:00.000Z";
  const board = buildBoard(snapshot({ works: [work(1, { holder: { actor: { id: "alice@a", name: "alice on a" }, until: far } }), work(2, { holder: { actor: { id: "bob@b", name: "bob on b" }, until: far } })] }), now, undefined, { person: "alice", machine: "a" });
  const cards = board.lanes.flatMap((lane) => lane.cards);
  const one = cards.find((card) => card.label === "#1")!;
  const two = cards.find((card) => card.label === "#2")!;
  assert.deepEqual([one.actor, one.person, one.tone], ["person", { name: "alice", mine: true }, "yours"]);
  assert.deepEqual([two.actor, two.person, two.tone], ["person", { name: "bob", mine: false }, "waiting"]);
  assert.deepEqual(board.yourTurn.map((card) => card.label), ["#1"]);
  // An item a person holds is numbered like any card in To do (#372): Scope Soup does not start it, but it has its place.
  const planned = buildBoard(snapshot({ works: [work(1, { holder: { actor: { id: "alice@a", name: "alice on a" } } }), work(2)] }), now, ["demo:work:2", "demo:work:1"]);
  assert.deepEqual(planned.lanes.find((lane) => lane.lane === "todo")!.cards.map((card) => [card.label, card.position]), [["#2", 1], ["#1", 2]]);
});

test("an open Item with decisions to look at is in Your turn, after what waits for an answer, once, until each is settled or it is closed", () => {
  const decision = (id: string, minutes: number, settled = false) => ({ id, at: at(minutes), question: "Which name?", chosen: "a", others: ["b"], why: "", ...(settled ? { settled: { verdict: "accepted" as const, at: at(0), by: "mira" } } : {}) });
  const works = [
    work(1, { state: "doing", assumptions: [decision("a", -9), decision("b", -30), decision("c", -99, true)] }),
    work(2, { state: "doing", assumptions: [decision("d", -40)] }),
    work(3, { state: "doing", assumptions: [decision("e", -5, true)] }),
    work(4, { state: "done", hostState: "closed", assumptions: [decision("f", -5)] }),
    work(5, { needsDecision: true, assumptions: [decision("g", -5)] }),
    work(6, { needsDecision: true }),
    work(7),
  ];
  const snap = { ...snapshot({ works, sessions: [session("s1", ref("work", 1), { startedAt: at(-3) })] }), level: 4 };
  const board = buildBoard(snap, now, undefined, { person: "mira", machine: "laptop-a" });
  assert.deepEqual(board.yourTurn.map((card) => [card.label, card.waits, card.tone, card.since]), [
    ["#5", "1 question", "yours", T0], ["#6", "1 question", "yours", T0],
    ["#2", "1 decision to look at", "yours", at(-40)], ["#1", "2 decisions to look at", "yours", at(-30)],
  ]);
  assert.equal(board.yourTurn.at(-1)!.reason, "Accept or overturn 2 decisions its implementor made without asking; the work goes on meanwhile");
  // Its card in the lane still says what the work does.
  const lane = board.lanes.flatMap((each) => each.cards).find((card) => card.label === "#1")!;
  assert.deepEqual([lane.actor, lane.tone, lane.openDecisions, lane.waits], ["agent", "moving", 2, undefined]);
});

test("the item page names whose turn it is", () => {
  const snap = snapshot({ works: [work(1, { holder: { actor: { id: "bob@b", name: "bob on b" } } })] });
  assert.deepEqual(buildItemPage(snap, ref("work", 1), now, undefined, { person: "alice", machine: "a" })?.person, { name: "bob", mine: false });
  assert.deepEqual(buildItemPage(snap, ref("work", 1), now, undefined, { person: "bob", machine: "b" })?.person, { name: "bob", mine: true });
});

test("with no person picked no mention is marked as mine, on the card or the item page; the Your turn list is unchanged", () => {
  const snap = snapshot({ works: [work(1, { holder: { actor: { id: "bob@b", name: "bob on b" } } })] });
  const board = buildBoard(snap, now);
  const card = board.lanes.flatMap((lane) => lane.cards).find((c) => c.label === "#1")!;
  assert.deepEqual([card.person, card.tone], [{ name: "bob", mine: false }, "yours"]);
  assert.deepEqual(board.yourTurn.map((c) => c.label), ["#1"]);
  assert.deepEqual(buildItemPage(snap, ref("work", 1), now)?.person, { name: "bob", mine: false });
});

test("the item page and the item list say a waiting Item waits for a paused triage", () => {
  const snap = { ...snapshot({ works: [work(1), work(2)] }), triage: "paused" as const };
  const notTriaged = new Set(["demo:work:1"]);
  const words = "triage next, but triage is paused (Resume on To do)";
  assert.equal(buildItemPage(snap, "demo:work:1", now, undefined, undefined, notTriaged)!.reason, words);
  assert.equal(buildItemPage(snap, "demo:work:1", now)!.reason, "ready; waiting for a free agent slot");
  const list = buildItemList(snap, {}, now, undefined, notTriaged);
  assert.deepEqual(list.items.map((row) => [row.label, row.reason]).sort(), [["#1", words], ["#2", "ready; waiting for a free agent slot"]]);
});

test("the item page lists the implementor's decisions oldest first, open and answered alike; the same time goes by id", () => {
  const decision = (id: string, minutes: number, accepted?: true) => ({
    id, at: at(minutes), question: `Q ${id}?`, chosen: "x", others: [], why: "",
    ...(accepted ? { settled: { verdict: "accepted" as const, at: at(minutes + 1), by: "robin" } } : {}),
  });
  // Two open ones minutes old, listed first in the Item, and three answered hours ago.
  const item = work(1, { state: "doing", assumptions: [decision("new-b", -5), decision("new-a", -5), decision("old-3", -180, true), decision("old-1", -240, true), decision("old-2", -200, true)] });
  const page = buildItemPage(snapshot({ works: [item] }), ref("work", 1), now)!;
  assert.deepEqual(page.assumptions.map((each) => each.id), ["old-1", "old-2", "old-3", "new-a", "new-b"]);
});

test("an abandoned Item that asks whether to throw its branch away is in Your turn, on no lane; its page asks the question (#342)", () => {
  const asked = { at: T0, by: { who: "scopesoup", machine: "a", agent: true }, question: "Delete the work on scopesoup/1 (2 commits not on main), or keep it?", options: ["Delete", "Keep"] };
  const snap = snapshot({ works: [work(1, { state: "abandoned", hostState: "abandoned", openQuestions: [asked], needsDecision: true }), work(2, { state: "abandoned", hostState: "abandoned" })] });
  const board = buildBoard(snap, now);
  assert.deepEqual(board.yourTurn.map((card) => [card.label, card.lane, card.actor, card.waits]), [["#1", null, "anyone", "1 question"]]);
  assert.match(board.yourTurn[0]!.reason, /^Pick an option: Delete the work on scopesoup\/1/);
  assert.ok(board.lanes.every((lane) => lane.cards.every((card) => card.label !== "#1" && card.label !== "#2")));
  const page = buildItemPage(snap, "demo:work:1", now)!;
  assert.deepEqual([page.actor, page.questions.length], ["anyone", 1]);
  // Any other question left on a closed Item (GitHub keeps open question comments) is not asked.
  const other = buildBoard(snapshot({ works: [work(3, { state: "abandoned", hostState: "abandoned", openQuestions: [{ ...asked, question: "Which table?" }] })] }), now);
  assert.deepEqual(other.yourTurn, []);
});

test("a done card says when its Item was finished (the Item's last change), newest first, so the board can hide old ones", () => {
  const board = buildBoard(snapshot({ works: [work(1, { state: "done", updatedAt: at(-3000) }), work(2, { state: "done", updatedAt: at(-10) }), work(3, { state: "done", updatedAt: at(-200) })] }), now);
  const done = board.lanes.find((lane) => lane.lane === "done")!;
  assert.deepEqual(done.cards.map((card) => [card.label, card.since]), [["#2", at(-10)], ["#3", at(-200)], ["#1", at(-3000)]]);
});

test("a Backlog card whose triage a person asked for, not started yet, says so (triageAsked) with why it waits; one running or not asked does not", () => {
  const asked = (over: Partial<Snapshot> = {}, run: { is: "waiting" } | { is: "running"; session: string } = { is: "waiting" }, picked = true) => {
    const board = buildBoard(snapshot({ works: [work(1, { backlog: true })], jobs: [{ subject: ref("work", 1), stage: "start", step: "triage", ...(picked ? { picked: true as const } : {}), phase: { at: "triage", run, why: "first" } }], level: 4, triage: "paused", ...over }), new Date(T0));
    return board.lanes.flatMap((lane) => lane.cards).find((card) => card.key === "demo:work:1");
  };
  const card = asked();
  assert.equal(card?.lane, "backlog");
  assert.equal(card?.triageAsked, true);
  assert.match(card?.reason ?? "", /paused/i);
  assert.equal(asked({}, { is: "waiting" }, false)?.triageAsked, undefined);
  assert.equal(asked({ triage: "started" }, { is: "running", session: "s1" })?.triageAsked, undefined);
});
