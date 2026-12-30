// Whether the event stream is open (web/src/live.ts), which the status line shows.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isLive, setLive, watchLive } from "../web/src/live.ts";

test("a stream that opened between a component's first draw and its watching is told, and every change after it (#599)", () => {
  // As `useLive`: the state is read for the first draw, and the watching starts later, in an effect.
  const drawn = isLive();
  setLive(true);
  const told: boolean[] = [];
  const stop = watchLive((live) => told.push(live));
  assert.deepEqual([drawn, ...told], [false, true]);
  setLive(false);
  setLive(false);
  setLive(true);
  stop();
  setLive(false);
  assert.deepEqual(told, [true, false, true]);
});

test("the page's useLive watches through it, so the state cannot be missed there", () => {
  // Node has no preact here, so this reads the source.
  const source = readFileSync(new URL("../web/src/api.ts", import.meta.url), "utf8");
  assert.match(source, /useState\(isLive\(\)\);\s+useEffect\(\(\) => watchLive\(set\), \[\]\);/);
});
