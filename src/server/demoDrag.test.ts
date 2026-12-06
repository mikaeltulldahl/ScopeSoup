// The board's drag on the demo's own To do (#372): the board as the server draws it (the divider, held Items), every
// card dragged with the drag model over the whole lane, and every slot it offered dropped through the server. The slot drawn,
// the place sent and the order the server then shows must be the same.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createConfigLoader } from "../config/loader.ts";
import { metaSettings } from "../config/metaSettings.ts";
import type { BoardView, CardView, LaneView } from "../core/views.ts";
import type { WorkItem } from "../model/types.ts";
import { shownVoteOff, votePick, withShown } from "../../web/src/drag.ts";
import type { Shown } from "../../web/src/drag.ts";
import { cancelPending, duePending, queueAfterWaiting, UNDO_MS } from "../../web/src/stateMenu.ts";
import type { Pending } from "../../web/src/stateMenu.ts";
import { openStore } from "../store/store.ts";
import type { DragEvent, DragState, Measured } from "../../web/src/dragModel.ts";
import { IDLE, reduce, SLOP } from "../../web/src/dragModel.ts";
import { demoConfigOptions, demoItemsHost, seedDemo, writeDemoConfig } from "./demo.ts";
import { createServer } from "./server.ts";

const HEIGHT = 40;
const GAP = 8;

/** To do measured as the board draws it: its cards in the server's order, HEIGHT high, GAP apart. */
const measured = (cards: CardView[]): Measured[] => [
  { lane: "todo", ordered: true, closed: false, gap: GAP, items: cards.map((card, index) => ({ key: card.key, top: index * (HEIGHT + GAP), height: HEIGHT, ...(card.band !== undefined ? { band: card.band } : {}) })) },
];

/** Every slot the drag model offers `card` while the pointer goes up to the top of the lane and down past its end, one pixel at a time. */
function offered(cards: CardView[], card: CardView): (string | null)[] {
  let state: DragState = IDLE;
  const send = (event: DragEvent) => (state = reduce(state, event).state);
  const y = cards.indexOf(card) * (HEIGHT + GAP) + HEIGHT / 2;
  const at = (pointer: number) => send({ type: "move", x: 400, y: pointer, over: { lane: "todo", y: pointer } });
  send({ type: "down", keys: [card.key], grabbed: card.key, from: "todo", x: 400, y, touch: false, layout: measured(cards) });
  at(y + SLOP);
  const seen = new Set<string | null>();
  const note = () => {
    assert.equal(state.phase, "dragging");
    if (state.phase === "dragging" && state.target.kind === "slot") seen.add(state.target.slot.before);
  };
  note();
  const end = cards.length * (HEIGHT + GAP) + HEIGHT;
  for (let pointer = y + SLOP; pointer >= -HEIGHT; pointer--) at(pointer), note();
  for (let pointer = -HEIGHT; pointer <= end; pointer++) at(pointer), note();
  return [...seen];
}

/** The demo's server as `pnpm demo` starts it (level 4: To do has its divider), with what the tests send it. */
async function demoServer() {
  const store = openStore(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-demo-drag-"));
  const settings = metaSettings();
  seedDemo(store, new Date(), dir);
  const configFile = await writeDemoConfig(dir, settings);
  const loader = createConfigLoader(configFile, undefined, { shared: settings });
  const server = createServer({
    store,
    port: 0,
    configFile,
    ...demoConfigOptions(dir, settings),
    machine: "demo",
    items: demoItemsHost(store),
    planning: () => {
      const loaded = loader.load().config;
      return loaded ? { bugLabels: loaded.bugLabels, level: loaded.level } : { bugLabels: ["bug"] };
    },
  });
  const base = (await server.start()).url;
  const headers = { "Content-Type": "application/json", "X-ScopeSoup-Person": "mira" };
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.text());
  };
  return {
    store,
    lanes: async (): Promise<LaneView[]> => ((await (await fetch(`${base}/api/board`, { headers })).json()) as BoardView).lanes,
    todo: async (): Promise<CardView[]> => ((await (await fetch(`${base}/api/board`, { headers })).json()) as BoardView).lanes.find((lane) => lane.lane === "todo")!.cards,
    place: (key: string, before: string | null) => post("/api/item/place", { ref: key, before, lane: "todo" }),
    vote: (key: string, direction: "up" | "down") => post("/api/item/vote", { ref: key, direction }),
    stop: async () => {
      await server.stop();
      await settings.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

test("the demo's To do: every slot the drag offers each card is where the server then puts it, and only slots in its band", async () => {
  const { todo, place, stop } = await demoServer();
  try {
    const start = await todo();
    const keys = start.map((card) => card.key);
    // The owner's board: a divider with cards below it, every card with a band, rising down the lane. The parent #55 waits on its open
    // children in Blocked (decision 175), not in To do.
    assert.ok(start.some((card) => card.band! >= 32) && start.some((card) => card.band! < 32), keys.join(" "));
    assert.ok(!start.some((card) => card.label === "#55"));
    const bands = start.map((card) => card.band!);
    assert.deepEqual(bands, [...bands].sort((a, b) => a - b), "bands rise down the lane as it is drawn");
    let drops = 0;
    for (const card of start) {
      const rest = keys.filter((key) => key !== card.key);
      const home = keys[keys.indexOf(card.key) + 1] ?? null;
      const slots = offered(start, card);
      const mates = start.filter((each) => each.band === card.band && each !== card).map((each) => each.key);
      // Alone in its band: the slot stays home. Otherwise each place among the cards of its band, and no other.
      const inBand = rest.flatMap((key, index) => (mates.includes(key) || mates.includes(rest[index - 1] ?? "") ? [key] : []));
      if (mates.length === 0) assert.deepEqual(slots, [home], card.label);
      else assert.deepEqual(new Set(slots), new Set([...inBand, ...(mates.includes(rest[rest.length - 1]!) ? [null] : [])]), card.label);
      for (const before of slots) {
        if (before === home) continue;
        await place(card.key, before);
        const at = before === null ? rest.length : rest.indexOf(before);
        assert.deepEqual((await todo()).map((each) => each.key), [...rest.slice(0, at), card.key, ...rest.slice(at)], `${card.label} above ${before}`);
        await place(card.key, home);
        assert.deepEqual((await todo()).map((each) => each.key), keys, `${card.label} back above ${home}`);
        drops++;
      }
    }
    assert.ok(drops > 0);
  } finally {
    await stop();
  }
});

test("owner's case: a drag, then a vote during its Undo wait: the drop goes to the server first, so only the voted card and its neighbour swap", async () => {
  const { todo, place, vote, stop } = await demoServer();
  const key = (label: string) => `demo:work:${label}`;
  const order = async () => (await todo()).map((card) => card.label).filter((label) => ["#41", "#87", "#52"].includes(label));
  try {
    // The owner's start: 41, 87, 52.
    await place(key("52"), key("46"));
    assert.deepEqual(await order(), ["#41", "#87", "#52"]);
    // Drag 41 down one place (the board shows 87, 41, 52), then Vote up on 52. The board sends the waiting drop before the vote:
    // only 52 and 41 swap.
    await place(key("41"), key("52"));
    await vote(key("52"), "up");
    assert.deepEqual(await order(), ["#87", "#52", "#41"]);
    // What the owner saw: the vote sent while the drop still waited acts on the server's 41, 87, 52, so 52 passes 87; then the drop
    // ("41 above 52") holds already, and all three moved: 41, 52, 87.
    await place(key("41"), key("87"));
    await place(key("52"), key("87"));
    assert.deepEqual(await order(), ["#41", "#52", "#87"]);
    await place(key("87"), key("52"));
    assert.deepEqual(await order(), ["#41", "#87", "#52"]);
    await vote(key("52"), "up");
    await place(key("41"), key("52"));
    assert.deepEqual(await order(), ["#41", "#52", "#87"], "the old order of the requests gives the owner's result");
    // The mirror: from 41, 87, 52, drag 52 up one (52 above 87), then Vote down on 41: 52, 41, 87.
    await place(key("87"), key("52"));
    assert.deepEqual(await order(), ["#41", "#87", "#52"]);
    await place(key("52"), key("87"));
    await vote(key("41"), "down");
    assert.deepEqual(await order(), ["#52", "#41", "#87"]);
  } finally {
    await stop();
  }
});

test("the board's vote waits its Undo wait like a drop: one place as the board shows it, queued after what waits (Card.tsx)", () => {
  const card = readFileSync(new URL("../../web/src/Card.tsx", import.meta.url), "utf8");
  const vote = card.slice(card.indexOf("export function VoteButtons"), card.indexOf("export function TriageButton"));
  assert.match(vote, /votePick\(lanes, itemKey, direction\)/);
  assert.match(vote, /queueChange\(/);
  assert.doesNotMatch(vote, /postVote\(/, "never sent past the Undo wait");
  // On the board a press with no place shown sends nothing (the vote is the Item page's), and the buttons' off state is read from
  // the order as drawn.
  assert.match(vote, /if \(!pick\) return;/);
  assert.match(card, /<VoteButtons itemKey=\{card\.key\} off=\{card\.voteOff\} small board \/>/);
  assert.match(readFileSync(new URL("../../web/src/Overview.tsx", import.meta.url), "utf8"), /voteOff: shownVoteOff\(\[lane\], card\.key, card\.voteOff\)/);
});

test("a vote waits its Undo wait like a drop: Undo sends nothing, and a vote then a drop reach the server in order (#372)", async () => {
  const { lanes, todo, place, stop } = await demoServer();
  const key = (label: string) => `demo:work:${label}`;
  const order = async () => (await todo()).map((card) => card.label).filter((label) => ["#41", "#87", "#52", "#46"].includes(label));
  type Waiting = Pending & { shown: Shown };
  // What the board does with what waits: sent in order, each as its place.
  const sendAll = async (list: readonly Waiting[]) => {
    for (const change of list) await place(change.shown.key, change.shown.before ?? null);
  };
  try {
    await place(key("52"), key("46"));
    assert.deepEqual(await order(), ["#41", "#87", "#52", "#46"]);
    // Vote up on 52: the board shows 41, 52, 87 at once; Undo within the wait sends nothing, so the server's order stays.
    const board = await lanes();
    const voted = votePick(board, key("52"), "up")!;
    assert.equal(voted.text, "#52 voted up");
    assert.deepEqual(withShown(board, [voted.shown]).find((lane) => lane.lane === "todo")!.cards.map((card) => card.label).filter((label) => ["#41", "#87", "#52", "#46"].includes(label)), ["#41", "#52", "#87", "#46"]);
    let wait = queueAfterWaiting<Waiting>([], [{ id: 1, text: voted.text, shown: voted.shown }], 1000);
    await sendAll(wait.send);
    wait = { send: [], pending: cancelPending(wait.pending, 1) };
    await sendAll(duePending(wait.pending, 1000 + UNDO_MS).due);
    assert.deepEqual(await order(), ["#41", "#87", "#52", "#46"], "Undo of a vote: the server's order unchanged");
    // Vote up on 52, then (in its wait) drag 41 to last of the four: the vote is sent first, then the drop, and the server ends
    // where the board showed it.
    wait = queueAfterWaiting<Waiting>([], [{ id: 2, text: voted.text, shown: voted.shown }], 2000);
    const shownAfterVote = withShown(board, [voted.shown]);
    const drop: Shown = { key: key("41"), lane: "todo", before: shownAfterVote.find((lane) => lane.lane === "todo")!.cards[shownAfterVote.find((lane) => lane.lane === "todo")!.cards.findIndex((card) => card.label === "#46") + 1]!.key };
    wait = queueAfterWaiting<Waiting>(wait.pending, [{ id: 3, text: "#41 → below #46", shown: drop }], 2500);
    assert.deepEqual(wait.send.map((each) => each.id), [2], "the vote goes when the drop is made");
    await sendAll(wait.send);
    await sendAll(duePending(wait.pending, 2500 + UNDO_MS).due);
    assert.deepEqual(await order(), ["#52", "#87", "#46", "#41"]);
  } finally {
    await stop();
  }
});

test("the board's vote buttons follow the order as drawn while a vote or a drop waits, not the server's older order (#372)", async () => {
  const { lanes, stop } = await demoServer();
  const key = (label: string) => `demo:work:${label}`;
  try {
    const board = await lanes();
    const todoOf = (all: readonly LaneView[]) => all.find((lane) => lane.lane === "todo")!;
    const card52 = todoOf(board).cards.find((card) => card.key === key("52"))!;
    assert.ok(card52.why, "52 has vote buttons");
    // Votes down on 52 wait until the board shows no place below it in its band: ▼ is off there, while the server's state, from
    // its order, still has it on (the owner's case: the press fell through to a vote the server refused).
    let shown: Shown[] = [];
    for (let pick = votePick(board, key("52"), "down"); pick; pick = votePick(withShown(board, shown), key("52"), "down")) shown = [...shown, pick.shown];
    assert.ok(shown.length > 0);
    const drawn = withShown(board, shown);
    assert.equal(card52.voteOff?.down, undefined, "the server still has ▼ on");
    assert.ok(shownVoteOff([todoOf(drawn)], key("52"), card52.voteOff)?.down, "the board has it off");
    assert.equal(shownVoteOff([todoOf(drawn)], key("52"), card52.voteOff)?.up, undefined);
    // A drop of the card above it to last of the band waits too: 52 has a place below again.
    const cards = todoOf(drawn).cards;
    const at = cards.findIndex((card) => card.key === key("52"));
    const above = cards[at - 1]!;
    assert.equal(above.band, cards[at]!.band);
    const dropped = withShown(drawn, [{ key: above.key, lane: "todo", before: cards[at + 1]?.key ?? null, ...(above.band !== undefined ? { band: above.band } : {}) }]);
    assert.equal(shownVoteOff([todoOf(dropped)], key("52"), card52.voteOff)?.down, undefined);
    assert.ok(shownVoteOff([todoOf(dropped)], above.key, undefined)?.down);
  } finally {
    await stop();
  }
});

test("an Item a person holds in To do has a place number and vote buttons, and its vote moves it (#372)", async () => {
  const { store, todo, vote, stop } = await demoServer();
  try {
    const before = await todo();
    const pick = before.find((card) => card.position !== undefined && card.why && !card.heldBy)!;
    const item = store.get<WorkItem>({ host: "demo", kind: "work", id: pick.key.split(":").at(-1)! })!;
    store.put({ ...item, holder: { actor: { id: "ana@laptop-a", name: "ana on laptop-a" }, until: new Date(Date.now() + 3600_000).toISOString() } }, "demo", new Date().toISOString());
    const cards = await todo();
    const held = cards.find((card) => card.key === pick.key)!;
    assert.ok(held.position !== undefined, "numbered");
    assert.ok(held.why, "vote buttons");
    assert.doesNotMatch(held.why, /ready to start/);
    assert.equal(held.band, pick.band, "being held is not a band: To do has one order");
    // A vote that has a place in its band moves it one place.
    const band = cards.filter((card) => card.band === held.band);
    const at = band.findIndex((card) => card.key === held.key);
    const direction = at > 0 ? "up" : at < band.length - 1 ? "down" : undefined;
    assert.equal(held.voteOff?.up !== undefined, at === 0);
    assert.equal(held.voteOff?.down !== undefined, at === band.length - 1);
    if (direction) {
      await vote(held.key, direction);
      const after = (await todo()).filter((card) => card.band === held.band).map((card) => card.key);
      assert.equal(after.indexOf(held.key), at + (direction === "up" ? -1 : 1));
    }
  } finally {
    await stop();
  }
});
