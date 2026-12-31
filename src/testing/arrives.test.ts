import assert from "node:assert/strict";
import { test } from "node:test";
import { arrives, signal } from "./arrives.ts";

test("what comes is given on; what never comes fails with its name instead of hanging", async () => {
  const first = signal();
  first.come();
  await arrives("the first press", first.came, 1000);
  await assert.rejects(arrives("the first press", signal().came, 10), /^Error: the first press: not within 10 ms$/);
});
