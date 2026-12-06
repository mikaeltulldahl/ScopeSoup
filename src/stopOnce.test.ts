// Stopping once: the app's "quit" line and its input closing right after must not exit before a slow stop has finished.

import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { quitOnInput, stopOnce } from "./stopOnce.ts";

/** A stop whose loop takes `ms` to finish its tick, noting each step as src/main.ts takes it. */
function slowStop(ms: number) {
  const steps: string[] = [];
  let runs = 0;
  const stopper = stopOnce(async (reason) => {
    runs++;
    steps.push(`stopping (${reason})`);
    await new Promise((done) => setTimeout(done, ms));
    steps.push("loop stopped", "sessions ended", "stopped event written", "store closed");
  });
  return { stopper, steps, runs: () => runs };
}

test("a quit line, then the input closing: one clean stop runs to its end before the exit", async () => {
  const { stopper, steps, runs } = slowStop(80);
  const input = new PassThrough();
  const exits: { code: number; after: string[] }[] = [];
  let ended!: () => void;
  const exited = new Promise<void>((done) => (ended = done));
  quitOnInput(input, stopper, (code) => {
    exits.push({ code, after: [...steps] });
    ended();
  }, (reason) => (reason === "upgrade" ? 75 : 0));
  input.write("quit\n");
  input.end();
  await exited;
  await new Promise((done) => setImmediate(done));
  assert.equal(runs(), 1);
  assert.ok(exits.length >= 1);
  for (const exit of exits) {
    assert.equal(exit.code, 0);
    assert.deepEqual(exit.after, ["stopping (quit)", "loop stopped", "sessions ended", "stopped event written", "store closed"]);
  }
});

test("a quit while an upgrade stops keeps the upgrade's restart code", async () => {
  const { stopper, steps } = slowStop(50);
  const upgrade = stopper.stop("upgrade");
  const input = new PassThrough();
  let code = -1;
  let ended!: () => void;
  const exited = new Promise<void>((done) => (ended = done));
  quitOnInput(input, stopper, (given) => {
    code = given;
    ended();
  }, (reason) => (reason === "upgrade" ? 75 : 0));
  input.end("quit\n");
  await Promise.all([upgrade, exited]);
  assert.equal(code, 75);
  assert.equal(steps.at(-1), "store closed");
  assert.equal(stopper.reason(), "upgrade");
});

test("a line that only contains quit does not stop it", async () => {
  const { stopper, runs } = slowStop(1);
  const input = new PassThrough();
  quitOnInput(input, stopper, () => undefined, () => 0);
  input.write("do not quit now\n");
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(runs(), 0);
});
