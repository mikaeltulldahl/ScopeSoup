// The Item page's State menu (web/src/stateMenu.ts, #154): which options there are per situation, what each sends, why one is
// off, the toast's words in each theme, and the Undo wait.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { THEMES } from "../web/src/theme.ts";
import { laneOf } from "./core/lanes.ts";
import { buildIndex } from "./core/snapshot.ts";
import { ref, snapshot, work } from "./core/testing.ts";
import type { MenuPage, Pending, StateKey } from "../web/src/stateMenu.ts";
import { addPending, cancelPending, currentState, duePending, queueAfterWaiting, effectNote, implementAnyway, implementToast, requestNote, stillAsked, triageNow, triageNowText, stateOptions, STATE_KEYS, toastText, UNDO_MS, withBlocker } from "../web/src/stateMenu.ts";

const theme = THEMES.default.words;
const page = (fields: Partial<MenuPage> = {}, item: Partial<MenuPage["item"]> = {}): MenuPage => ({
  lane: "todo",
  canEdit: true,
  hold: { claim: {} },
  moves: { triage: { why: "in line for triage already" }, "in-review": { why: "nothing to review yet" }, "merge-queue": { why: "not reviewed yet" } },
  sessions: { live: [] },
  ...fields,
  item: { state: "todo", label: "A-2", ...item },
});
const byKey = (menu: MenuPage) => Object.fromEntries(stateOptions(menu, theme).map((option) => [option.key, option])) as Record<StateKey, ReturnType<typeof stateOptions>[number]>;

test("the options are the board's columns plus Triage and Abandoned, in that order, in the theme's words", () => {
  assert.deepEqual(stateOptions(page(), theme).map((option) => option.label), ["Triage", "Backlog", "To do", "Blocked", "In progress", "In review", "Merge queue", "Done", "Abandoned"]);
  assert.deepEqual(stateOptions(page(), THEMES.graveyard.words).map((option) => option.label), ["Line-up", "Tip-offs", "At large", "Stakeout", "On the case", "Cross-examination", "Crime lab", "Laid to rest", "Cold case"]);
  assert.equal(STATE_KEYS.length, 9);
});

test("the current option: the lane under Your turn, the merge queue for Queued and Checking, Abandoned with no lane, Triage while one runs", () => {
  assert.equal(currentState(page({ lane: "in-review" })), "in-review");
  assert.equal(currentState(page({ lane: "checking" })), "merge-queue");
  assert.equal(currentState(page({ lane: null }, { state: "abandoned" })), "abandoned");
  assert.equal(currentState(page({ sessions: { live: [{ role: "triage" }] } })), "triage");
  assert.equal(currentState(page({ sessions: { live: [{ role: "triage", chat: true }] } })), "todo");
});

test("a waiting Item: the state doing for In progress (no claim), the state edit for Done and Abandoned, the server's why on the agents' moves", () => {
  const menu = byKey(page());
  assert.deepEqual(menu["in-progress"].steps, [{ kind: "state", state: "doing" }]);
  assert.deepEqual(menu.done.steps, [{ kind: "state", state: "done" }]);
  assert.deepEqual(menu.abandoned.steps, [{ kind: "state", state: "abandoned" }]);
  assert.deepEqual(menu.blocked.steps, [{ kind: "block" }]);
  assert.equal(menu["in-review"].why, "nothing to review yet");
  assert.equal(menu.triage.why, "in line for triage already");
  assert.equal(menu.todo.why, "in To do already");
  assert.deepEqual(menu.backlog.steps, [{ kind: "lane", lane: "backlog" }]);
  // Without Scope Soup's agents on this server the moves are off, and a read-only host offers no edit.
  const bare = byKey(page({ moves: undefined, canEdit: false, hold: undefined }));
  assert.equal(bare.triage.why, "no agents run here");
  assert.equal(bare.done.why, "can't be changed here");
  assert.equal(bare["in-progress"].why, "can't be changed here");
});

test("work under way: To do drops it, Backlog drops it too, In review starts the review, In progress is it already", () => {
  const menu = byKey(page({ lane: "in-progress", moves: { triage: {}, todo: {}, "in-review": {}, "merge-queue": { why: "not reviewed yet" } } }));
  assert.deepEqual(menu.todo.steps, [{ kind: "move", to: "todo" }]);
  assert.deepEqual(menu.backlog.steps, [{ kind: "move", to: "todo" }, { kind: "lane", lane: "backlog" }]);
  assert.deepEqual(menu["in-review"].steps, [{ kind: "move", to: "in-review" }]);
  assert.deepEqual(menu.triage.steps, [{ kind: "move", to: "triage" }]);
  assert.equal(menu["in-progress"].why, "in progress already");
});

test("another person's hold: To do, Done and Abandoned release it first; In progress only marks it started and leaves the hold (#379)", () => {
  const held = page({ hold: { claim: { why: "held by Ana" }, release: {} } }, { holder: { actor: { id: "ana", name: "Ana" } } });
  const menu = byKey(held);
  assert.deepEqual(menu.todo.steps, [{ kind: "release" }]);
  assert.deepEqual(menu.done.steps, [{ kind: "release" }, { kind: "state", state: "done" }]);
  assert.deepEqual(menu["in-progress"].steps, [{ kind: "state", state: "doing" }]);
  assert.equal(effectNote("in-progress", held, theme), "");
  assert.equal(effectNote("todo", held, theme), "releases Ana's hold");
  // The board's own person holds it: a hold is separate from the column, so In progress is still the state edit.
  assert.deepEqual(byKey(page({ hold: { handBack: {}, release: {} } }, { holder: { actor: { id: "mira", name: "mira" } } }))["in-progress"].steps, [{ kind: "state", state: "doing" }]);
});

test("done or abandoned: To do or Backlog reopens it with the state edit and the lane; the agents' moves wait for that", () => {
  const menu = byKey(page({ lane: null, hold: undefined, moves: { triage: { why: "reopen it first" } } }, { state: "abandoned" }));
  assert.deepEqual(menu.todo.steps, [{ kind: "state", state: "todo" }, { kind: "lane", lane: "todo" }]);
  assert.deepEqual(menu.backlog.steps, [{ kind: "state", state: "todo" }, { kind: "lane", lane: "backlog" }]);
  assert.equal(menu.blocked.why, "reopen it first");
  assert.equal(menu["in-progress"].why, "reopen it first");
});

test("an Item in Backlog whose open change keeps its card in another lane: To do is its way out, and nothing under way is dropped", () => {
  // Nothing runs on it: its job went with the move to Backlog.
  for (const lane of ["in-review", "in-progress", "queued"] as const) {
    const menu = byKey(page({ lane }, { backlog: true }));
    assert.deepEqual([menu.todo.why, menu.todo.steps], [undefined, [{ kind: "lane", lane: "todo" }]], lane);
    assert.equal(menu.backlog.why, "in Backlog already", lane);
  }
  assert.equal(byKey(page({ lane: "in-review", canEdit: false }, { backlog: true })).todo.why, "can't be changed here");
  // With a job there still (one that asks a person, say), To do changes the lane alone, and Backlog drops the work.
  const working = page({ lane: "in-review", moves: { todo: {} }, sessions: { live: [{ role: "review" }] } }, { backlog: true });
  assert.deepEqual(byKey(working).todo.steps, [{ kind: "lane", lane: "todo" }]);
  assert.equal(effectNote("todo", working, theme), "", "the review that runs goes on");
  assert.deepEqual(byKey(working).backlog.steps, [{ kind: "move", to: "todo" }, { kind: "lane", lane: "backlog" }]);
});

test("the toast: the theme's words, and what the pick does to work under way", () => {
  assert.equal(toastText("A-2", "backlog", "", theme), "A-2 → Backlog");
  assert.equal(toastText("A-2", "abandoned", "", THEMES.graveyard.words), "Murdered A-2");
  const running = page({ sessions: { live: [{ role: "implement" }] } });
  // A pick that replaces the step that runs ends its session at once (#156); Done lets it finish.
  for (const key of ["abandoned", "backlog", "triage", "in-review", "merge-queue"] as const) assert.equal(effectNote(key, running, theme), "interrupts the implementor", key);
  assert.equal(effectNote("abandoned", running, THEMES.graveyard.words), "interrupts the detective");
  assert.equal(effectNote("done", running, theme), "stops after the implementor");
  assert.equal(effectNote("blocked", running, theme), "the implementor goes on");
  // The work runs on another machine: the pick goes there, at its next fetch.
  const elsewhere = page({ remote: { machine: "laptop-b" } }, { holder: { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true } } });
  assert.equal(effectNote("todo", elsewhere, theme), "interrupts the implementor on laptop-b, within a minute");
  assert.equal(effectNote("done", elsewhere, theme), "stops after the implementor on laptop-b");
  assert.equal(effectNote("abandoned", page({ lane: "in-review", remote: { machine: "laptop-b" } }), theme), "interrupts the reviewer on laptop-b, within a minute");
  assert.equal(effectNote("abandoned", page({ lane: "queued" }), theme), "leaves the merge queue");
  assert.equal(toastText("A-2", "done", effectNote("done", page({ lane: "checking" }), theme), theme), "A-2 → Done · stops after the merge queue's check");
  assert.equal(effectNote("done", page(), theme), "");
});

test("a pick requested of another machine: waiting, refused, or lapsed, for an hour; done says nothing", () => {
  const at = Date.parse("2026-11-25T10:00:00Z");
  const asked = (state: "pending" | "done" | "refused" | "lapsed", why?: string) => page({ remote: { machine: "laptop-b", request: { who: "mira", at: "2026-11-25T10:00:00Z", for: "laptop-b", steps: [{ kind: "move", to: "todo" }], state, ...(why ? { why } : {}) } } });
  assert.equal(requestNote(asked("pending"), theme, at), "mira's To do waits for laptop-b (at its next fetch, within a minute)");
  assert.equal(requestNote(asked("refused", "A-2 changed meanwhile: look again and pick again."), theme, at), "laptop-b refused mira's To do: A-2 changed meanwhile: look again and pick again.");
  assert.equal(requestNote(asked("lapsed"), theme, at + 20 * 60_000), "laptop-b did not answer mira's To do within 15 minutes; it is not carried out");
  assert.equal(requestNote(asked("done"), theme, at), "");
  assert.equal(requestNote(asked("refused", "x"), theme, at + 2 * 60 * 60_000), "");
});

test("a new blocker is added to the ones there, as ids", () => {
  assert.deepEqual(withBlocker(["metaBranch:work:A-1"], "metaBranch:work:A-3"), ["A-1", "A-3"]);
  assert.deepEqual(withBlocker(["metaBranch:work:A-1"], "metaBranch:work:A-1"), ["A-1"]);
});

test("the Undo wait: due after about 5 s, Undo takes it out unsent, each pick on its own timer", () => {
  let list = addPending<Pending>([], { id: 1, text: "A-2 → Done" }, 1000);
  list = addPending(list, { id: 2, text: "A-3 → Backlog" }, 3000);
  assert.equal(list[0]!.at, 1000 + UNDO_MS);
  assert.deepEqual(duePending(list, 5999).due, []);
  const first = duePending(list, 6000);
  assert.deepEqual([first.due.map((each) => each.id), first.rest.map((each) => each.id)], [[1], [2]]);
  list = cancelPending(first.rest, 2);
  assert.deepEqual(duePending(list, 99_999).due, []);
});

test("a second action while one waits (#372): the waiting one is sent first, a group together, the new one keeps its own Undo", () => {
  type Drop = Pending & { group?: number };
  const sent: number[] = [];
  // A drop at 1000, then a second drop at 2000, before the first's Undo wait is over.
  let list = queueAfterWaiting<Drop>([], [{ id: 1, text: "41 → above 52" }], 1000);
  sent.push(...list.send.map((each) => each.id));
  list = queueAfterWaiting<Drop>(list.pending, [{ id: 2, text: "87 → above 46" }], 2000);
  sent.push(...list.send.map((each) => each.id));
  // The first went at once; the second waits its own 5 s, with its own Undo.
  assert.deepEqual(sent, [1]);
  assert.deepEqual(list.pending.map((each) => [each.id, each.at]), [[2, 2000 + UNDO_MS]]);
  sent.push(...duePending(list.pending, 2000 + UNDO_MS).due.map((each) => each.id));
  assert.deepEqual(sent, [1, 2], "the first drop reaches the server before the second");
  // A group waiting goes whole, before the next one; a group queued waits whole.
  const group = queueAfterWaiting<Drop>([], [{ id: 3, text: "3 cards", group: 3 }, { id: 4, text: "3 cards", group: 3 }], 1000);
  const after = queueAfterWaiting<Drop>(group.pending, [{ id: 5, text: "A-5 → Done" }], 1500);
  assert.deepEqual([after.send.map((each) => each.id), after.pending.map((each) => each.id)], [[3, 4], [5]]);
  // The board queues every pick through it (Pending.tsx), a vote too (Card.tsx).
  const pendingSource = readFileSync(new URL("../web/src/Pending.tsx", import.meta.url), "utf8");
  assert.match(pendingSource, /export function queueChange[^}]*wait\(/);
  assert.match(pendingSource, /export function queueGroup[^}]*wait\(/);
  assert.match(pendingSource, /function wait\([^]*?queueAfterWaiting/);
});

test("Triage now (#321): the State menu's Triage step through the Undo wait; Undo within 5 s sends nothing", () => {
  const change = triageNow("A-4", "stamp-1", theme);
  assert.deepEqual(change, { state: "triage", seen: "stamp-1", steps: [{ kind: "move", to: "triage" }], text: "A-4 → Triage" });
  assert.equal(triageNowText(theme), "Triage now");
  const waiting = addPending<Pending & typeof change>([], { id: 7, ...change }, 1000);
  assert.deepEqual(duePending(cancelPending(waiting, 7), 1000 + UNDO_MS - 1).due, []);
  assert.deepEqual(duePending(cancelPending(waiting, 7), 99_999).due, []);
  assert.deepEqual(duePending(waiting, 1000 + UNDO_MS).due.map((each) => each.steps), [[{ kind: "move", to: "triage" }]]);
});

test("Triage now (#321): asked from the press on, through the wait and while it is sent; only Undo or a refusal takes it back", () => {
  assert.equal(stillAsked(undefined, new Set()), false);
  let list = addPending<Pending>([], { id: 3, text: "A-4 → Triage" }, 1000);
  const dropped = new Set<number>();
  assert.equal(stillAsked(3, dropped), true);
  // Due: it has left the wait and the request is in flight; nothing says it is not asked.
  const { due, rest } = duePending(list, 1000 + UNDO_MS);
  assert.deepEqual([due.map((each) => each.id), rest], [[3], []]);
  assert.equal(stillAsked(3, dropped), true);
  // Refused by the server, or undone within the wait: back to Triage now.
  dropped.add(3);
  assert.equal(stillAsked(3, dropped), false);
  list = addPending(list, { id: 4, text: "A-5 → Triage" }, 2000);
  assert.equal(stillAsked(4, dropped), true);
});

test("below level 4 the server offers no Merge queue, and the menu leaves it out, unless the Item is in the queue", () => {
  const keys = (menu: MenuPage) => stateOptions(menu, theme).map((option) => option.key);
  const low = page({ moves: { triage: {}, "in-review": {} } });
  assert.equal(keys(low).includes("merge-queue"), false);
  assert.equal(keys({ ...low, lane: "queued" }).includes("merge-queue"), true);
  assert.equal(keys(page()).includes("merge-queue"), true);
});

test("Implement anyway is a button by triage's verdict, not a menu option: the server's move, waiting as In progress (#159)", () => {
  assert.equal(implementAnyway(page()), undefined);
  const offered = page({ moves: { ...page().moves, implement: {} } });
  assert.deepEqual(implementAnyway(offered), { key: "in-progress", steps: [{ kind: "move", to: "implement" }] });
  assert.deepEqual(implementAnyway(page({ moves: { implement: { why: "held by Bo" } } })), { key: "in-progress", why: "held by Bo", steps: [] });
  // The menu's In progress is the person's mark that it is started, not Implement anyway.
  assert.deepEqual(byKey(offered)["in-progress"].steps, [{ kind: "state", state: "doing" }]);
  assert.equal(implementToast("A-2"), "A-2 → Implement anyway");
});

test("an Item in Backlog (#221): To do moves it there, Triage runs one triage and it stays", () => {
  const menu = byKey(page({ lane: "backlog", moves: { triage: {}, "in-review": { why: "nothing to review yet" } } }));
  assert.deepEqual(menu.todo.steps, [{ kind: "lane", lane: "todo" }]);
  assert.equal(menu.backlog.why, "in Backlog already");
  assert.deepEqual(menu.triage.steps, [{ kind: "move", to: "triage" }]);
  assert.equal(currentState(page({ lane: "backlog" })), "backlog");
  assert.equal(byKey(page({ lane: "backlog", canEdit: false })).todo.why, "can't be changed here");
});

test("GitHub keeps no In progress without an assignee: the option says why and points to assigning it to yourself (#379)", () => {
  const github = page({}, { ref: { host: "github", kind: "work", id: "7" } });
  assert.equal(byKey(github)["in-progress"].why, "GitHub has no In progress without an assignee: assign it to yourself");
  assert.deepEqual(byKey(page({}, { ref: { host: "jira", kind: "work", id: "DEMO-7" } }))["in-progress"].steps, [{ kind: "state", state: "doing" }]);
});

// Every option a person can pick must end in the column it names (#379: In progress was a claim, which left the card in To do).
test("every State menu option the board takes ends in the lane it names", () => {
  const names: Partial<Record<StateKey, string>> = { backlog: "backlog", todo: "todo", "in-progress": "in-progress", done: "done" };
  // The state and lane steps as the host applies them to an Item with no job and no change (a claim or release is a hold, not a column).
  const apply = (start: { state: "todo" | "doing"; backlog?: boolean }, steps: readonly { kind: string; state?: string; lane?: string }[]) => {
    const item = { ...start };
    for (const step of steps) {
      if (step.kind === "state") item.state = step.state as "todo" | "doing";
      if (step.kind === "lane") item.backlog = step.lane === "backlog";
      if (item.state !== "todo") delete item.backlog;
    }
    return item;
  };
  const lane = (item: { state: "todo" | "doing"; backlog?: boolean }, holder?: object) => {
    const index = buildIndex(snapshot({ works: [work(1, { state: item.state, ...(item.backlog ? { backlog: true } : {}), ...(holder ? { holder: holder as never } : {}) })] }));
    return laneOf(index.snapshot.works[0]!, index);
  };
  const starts = [{ state: "todo" as const }, { state: "todo" as const, backlog: true }, { state: "doing" as const }];
  for (const holder of [undefined, { actor: { id: "ana", name: "Ana" } }]) {
    for (const start of starts) {
      const where = start.backlog ? "backlog" : start.state === "doing" ? "in-progress" : "todo";
      const menu = byKey(page({ lane: where as never, hold: holder ? { claim: { why: "held" }, release: {} } : { claim: {} } }, { state: start.state, ...(holder ? { holder: holder as never } : {}) }));
      for (const [key, name] of Object.entries(names)) {
        const option = menu[key as StateKey];
        if (option.why !== undefined || key === "done") continue;
        assert.equal(lane(apply(start, option.steps), holder), name, `${key} from ${where}${holder ? ", held" : ""}`);
      }
    }
  }
  void ref;
});
