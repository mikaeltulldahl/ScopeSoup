// The Done lane's interval (web/src/doneWindow.ts): remembered in the browser, and the cards it hides. All data is synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DONE_WINDOW, hideOld, readDoneWindow, writeDoneWindow } from "../web/src/doneWindow.ts";

const memory = () => {
  const map = new Map<string, string>();
  return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value), removeItem: (key: string) => void map.delete(key) };
};
const broken = { getItem: (): string | null => { throw new Error("blocked"); }, setItem: (): void => { throw new Error("blocked"); }, removeItem: (): void => { throw new Error("blocked"); } };

test("the interval is remembered in the browser; anything else, or no storage, gives the default (1 week)", () => {
  const storage = memory();
  assert.equal(DEFAULT_DONE_WINDOW, "week");
  assert.equal(readDoneWindow(storage), "week");
  writeDoneWindow(storage, "month");
  assert.equal(readDoneWindow(storage), "month");
  storage.setItem("scopesoup.doneWindow", "fortnight");
  assert.equal(readDoneWindow(storage), "week");
  writeDoneWindow(broken, "day");
  assert.equal(readDoneWindow(broken), "week");
  assert.equal(readDoneWindow(null), "week");
});

test("cards finished longer ago than the interval are hidden and counted; a card with no time stays; all hides nothing", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const hours = (n: number) => new Date(now - n * 3600_000).toISOString();
  const cards = [{ key: "a", since: hours(2) }, { key: "b", since: hours(30) }, { key: "c", since: hours(24 * 6) }, { key: "d", since: hours(24 * 20) }, { key: "e" }];
  const keys = (window: "day" | "week" | "month" | "all") => hideOld(cards, window, now).shown.map((card) => card.key);
  assert.deepEqual(keys("day"), ["a", "e"]);
  assert.deepEqual(keys("week"), ["a", "b", "c", "e"]);
  assert.deepEqual(keys("month"), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(keys("all"), ["a", "b", "c", "d", "e"]);
  assert.equal(hideOld(cards, "day", now).hidden, 3);
  assert.equal(hideOld(cards, "all", now).hidden, 0);
});
