import assert from "node:assert/strict";
import { test } from "node:test";
import { KEYS } from "../store/keys.ts";
import { openStore } from "../store/store.ts";
import { loadSnapshot } from "./snapshot.ts";

test("the snapshot carries the orchestrator's idle reason, and has none when it is empty", () => {
  const store = openStore(":memory:");
  assert.equal("idle" in loadSnapshot(store, new Date().toISOString()), false);
  store.setValue(KEYS.idle, "Nothing would be started because the queue is empty");
  assert.equal(loadSnapshot(store, new Date().toISOString()).idle, "Nothing would be started because the queue is empty");
  store.setValue(KEYS.idle, "");
  assert.equal("idle" in loadSnapshot(store, new Date().toISOString()), false);
  store.close();
});

test("the snapshot carries why nothing is written to a read-only host, and has none while writes are on", () => {
  const store = openStore(":memory:");
  assert.equal("readOnly" in loadSnapshot(store, new Date().toISOString()), false);
  store.setValue(KEYS.readOnly, "Read-only host: nothing is written to it, and finished work stays on its local branch.");
  assert.equal(loadSnapshot(store, new Date().toISOString()).readOnly, "Read-only host: nothing is written to it, and finished work stays on its local branch.");
  store.setValue(KEYS.readOnly, "");
  assert.equal("readOnly" in loadSnapshot(store, new Date().toISOString()), false);
  store.close();
});
