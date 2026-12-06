// The board's drag on the demo's own To do (#372): the board as the server draws it (the divider, umbrellas, held Items), every
// card dragged with the drag model over the whole lane, and every slot it offered dropped through the server. The slot drawn,
// the place sent and the order the server then shows must be the same.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createConfigLoader } from "../config/loader.ts";
import { metaSettings } from "../config/metaSettings.ts";
import type { BoardView, CardView } from "../core/views.ts";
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
    // The owner's board: a divider with cards below it, an umbrella above it, every card with a band, rising down the lane.
    assert.ok(start.some((card) => card.band! >= 32) && start.some((card) => card.band! < 32), keys.join(" "));
    assert.ok(start.some((card) => card.label === "#55"));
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

test("the board's vote sends the moves that wait before it (Card.tsx, Pending.tsx)", () => {
  const card = readFileSync(new URL("../../web/src/Card.tsx", import.meta.url), "utf8");
  const vote = card.slice(card.indexOf("export function VoteButtons"), card.indexOf("export function TriageButton"));
  assert.ok(vote.indexOf("sendWaiting()") >= 0 && vote.indexOf("sendWaiting()") < vote.indexOf("postVote("), "postVote only after sendWaiting");
  assert.match(vote, /sendWaiting\(\)\s*\.then\(/);
});
