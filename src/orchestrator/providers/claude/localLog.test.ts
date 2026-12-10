// Reading Claude Code's transcripts for the split of the windows (decision 228): the format, incremental reading, and that no
// message content is ever decoded. Synthetic transcripts in a temporary folder.

import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { lazyLocalLog } from "./lazyLocalLog.ts";
import { localLogIn, logsFolder, requestOnLine } from "./localLog.ts";
import { priceOf, weigh } from "./prices.ts";

const SECRET = "SECRET-CONTENT-7f3a";
const T = Date.parse("2026-11-20T10:00:00.000Z");
const iso = (minutes: number) => new Date(T + minutes * 60_000).toISOString();
const DAY = 24 * 3600_000;

/** An assistant line as Claude Code writes it, with content that must never be read. */
const assistant = (session: string, minutes: number, id: string, usage: Record<string, number>, model = "claude-sonnet-5-5"): string => JSON.stringify({
  parentUuid: "p-1", isSidechain: false, cwd: `C:/made-up/${SECRET}`, sessionId: session, type: "assistant", uuid: `u-${id}`, timestamp: iso(minutes),
  message: {
    id, type: "message", role: "assistant", model,
    content: [
      { type: "text", text: `${SECRET} with "quotes", braces {[ and a \\ backslash` },
      // A tool's input is an object: keys like the ones read must not be taken from it.
      { type: "tool_use", id: "t-1", name: "Agent", input: { model: "claude-fable-5-2", timestamp: iso(-9999), usage: { output_tokens: 1e9 }, note: SECRET } },
    ],
    stop_reason: "tool_use", usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, service_tier: "standard", ...usage },
  },
  requestId: "r-1",
}) + "\n";
const user = (session: string, minutes: number): string => JSON.stringify({ type: "user", sessionId: session, timestamp: iso(minutes), message: { role: "user", content: [{ type: "tool_result", content: `"type":"assistant" "usage" ${SECRET}` }] } }) + "\n";

function folder(): { root: string; projects: string; done(): void } {
  const root = mkdtempSync(join(tmpdir(), "scopesoup-locallog-"));
  const projects = join(root, "projects");
  mkdirSync(join(projects, "C--made-up-project"), { recursive: true });
  return { root, projects, done: () => rmSync(root, { recursive: true, force: true }) };
}

describe("reading the transcripts", { concurrency: 4 }, () => {
  test("the config folder is CLAUDE_CONFIG_DIR's, else the home folder's", () => {
    assert.equal(logsFolder({ CLAUDE_CONFIG_DIR: join("x", "conf") }), join("x", "conf", "projects"));
    assert.ok(logsFolder({}).endsWith(join(".claude", "projects")));
  });

  test("an assistant line gives its time, session and price-weighted tokens; tool inputs and other lines give nothing", () => {
    const line = assistant("s-1", 0, "m-1", { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 2000, cache_read_input_tokens: 50_000 });
    const found = requestOnLine(Buffer.from(line.trimEnd()), "s-1")!;
    assert.equal(found.id, "m-1");
    assert.equal(found.request.at, T);
    assert.equal(found.request.session, "s-1");
    const price = priceOf("claude-sonnet-5-5");
    assert.equal(found.request.weight, (1000 * price.input + 100 * price.output + 2000 * price.cacheWrite + 50_000 * price.cacheRead) / 1e6);
    assert.equal(requestOnLine(Buffer.from(line.trimEnd()), "another-session"), undefined);
    assert.equal(requestOnLine(Buffer.from(user("s-1", 0).trimEnd()), "s-1"), undefined);
    assert.equal(requestOnLine(Buffer.from("not json"), "s-1"), undefined);
  });

  test("prices: by family, an unknown model as the middle one; only the ratio matters", () => {
    assert.ok(weigh("claude-opus-5-5", { input: 0, output: 1000, cacheWrite: 0, cacheRead: 0 }) > weigh("claude-haiku-5-5", { input: 0, output: 1000, cacheWrite: 0, cacheRead: 0 }) * 10);
    assert.deepEqual(priceOf("claude-mythos-5-2"), priceOf("claude-fable-5-2"));
    assert.deepEqual(priceOf("some-new-model"), priceOf("claude-sonnet-5-5"));
    assert.deepEqual(priceOf("claude-opus-4-8"), priceOf("claude-opus-5-5"));
  });

  test("sessions, subagents, repeated lines and copies of another session's lines", async () => {
    const { projects, done } = folder();
    try {
      const dir = join(projects, "C--made-up-project");
      const u = { output_tokens: 1000 };
      // One message written as three lines (one per content block), then another; a copy of an older session's line; a user line.
      writeFileSync(join(dir, "s-1.jsonl"), assistant("s-1", 1, "m-1", u) + user("s-1", 1) + assistant("s-1", 1, "m-1", u) + assistant("s-1", 1, "m-1", u) + assistant("s-1", 2, "m-2", u) + assistant("s-0", -60, "m-0", u));
      mkdirSync(join(dir, "s-1", "subagents"), { recursive: true });
      writeFileSync(join(dir, "s-1", "subagents", "agent-a1.jsonl"), assistant("s-1", 3, "m-3", u, "claude-haiku-5-5"));
      writeFileSync(join(dir, "s-1", "subagents", "agent-a1.meta.json"), "{}");
      const log = localLogIn(projects, { now: () => T + 10 * 60_000 });
      assert.equal(await log.refresh(T - DAY), true);
      const requests = [...log.requests()].sort((a, b) => a.at - b.at);
      assert.deepEqual(requests.map((each) => [each.session, each.at]), [["s-1", T + 60_000], ["s-1", T + 120_000], ["s-1", T + 180_000]]);
      assert.equal(requests[2]!.weight, weigh("claude-haiku-5-5", { input: 0, output: 1000, cacheWrite: 0, cacheRead: 0 }));
    } finally {
      done();
    }
  });

  test("reads incrementally: only new bytes, a line cut short is finished later, and old requests drop out of the span", async () => {
    const { projects, done } = folder();
    try {
      const file = join(projects, "C--made-up-project", "s-1.jsonl");
      const u = { input_tokens: 10 };
      writeFileSync(file, assistant("s-1", 0, "m-1", u));
      let now = T;
      const log = localLogIn(projects, { now: () => now });
      await log.refresh(T - DAY);
      assert.equal(log.requests().length, 1);
      // Half a line: not read yet.
      const next = assistant("s-1", 5, "m-2", u);
      appendFileSync(file, next.slice(0, 40));
      now += 60_000;
      await log.refresh(T - DAY);
      assert.equal(log.requests().length, 1);
      appendFileSync(file, next.slice(40));
      now += 60_000;
      await log.refresh(T - DAY);
      assert.deepEqual(log.requests().map((each) => each.at).sort(), [T, T + 5 * 60_000]);
      // The span moves on: the first request is out of it.
      now += 60_000;
      await log.refresh(T + 60_000);
      assert.deepEqual(log.requests().map((each) => each.at), [T + 5 * 60_000]);
      // A file written anew (shorter) is read again from its start.
      writeFileSync(file, assistant("s-1", 7, "m-9", u));
      now += 60_000;
      await log.refresh(T + 60_000);
      assert.deepEqual(log.requests().map((each) => each.at), [T + 7 * 60_000]);
    } finally {
      done();
    }
  });

  test("the provider's log loads its reader at the first refresh and reads CLAUDE_CONFIG_DIR's transcripts", async () => {
    const { root, projects, done } = folder();
    try {
      writeFileSync(join(projects, "C--made-up-project", "s-1.jsonl"), assistant("s-1", 0, "m-1", { input_tokens: 10 }));
      const log = lazyLocalLog({ CLAUDE_CONFIG_DIR: root });
      assert.deepEqual(log.requests(), []);
      assert.equal(await log.refresh(T - DAY), true);
      assert.deepEqual(log.requests().map((each) => each.session), ["s-1"]);
    } finally {
      done();
    }
  });

  test("a transcript not written in the span is not opened, and the folder missing reads as no logs", async () => {
    const { root, projects, done } = folder();
    try {
      const file = join(projects, "C--made-up-project", "old.jsonl");
      writeFileSync(file, assistant("old", -40 * 24 * 60, "m-1", { input_tokens: 10 }));
      const old = new Date(T - 40 * DAY);
      utimesSync(file, old, old);
      const log = localLogIn(projects, { now: () => T });
      assert.equal(await log.refresh(T - 38 * DAY), true);
      assert.equal(log.requests().length, 0);
      assert.equal(await localLogIn(join(root, "nowhere")).refresh(T - DAY), false);
    } finally {
      done();
    }
  });
});

// Alone, not beside the tests above: it replaces `JSON.parse` and `Buffer.prototype.toString` while it runs.
test("a message's content is never decoded: no string the reader parses or decodes holds it", async () => {
  const { projects, done } = folder();
  const seen: string[] = [];
  const parse = JSON.parse;
  const toString = Buffer.prototype.toString;
  JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    seen.push(String(text));
    return parse(text, reviver);
  }) as typeof JSON.parse;
  Buffer.prototype.toString = function (this: Buffer, ...args: Parameters<Buffer["toString"]>) {
    const text = toString.apply(this, args);
    seen.push(text);
    return text;
  } as Buffer["toString"];
  try {
    const dir = join(projects, "C--made-up-project");
    writeFileSync(join(dir, "s-1.jsonl"), user("s-1", 0) + assistant("s-1", 1, "m-1", { output_tokens: 5 }) + user("s-1", 2));
    const log = localLogIn(projects, { now: () => T });
    await log.refresh(T - DAY);
    const requests = log.requests();
    assert.equal(requests.length, 1);
    // Not taken from the tool's input either.
    assert.equal(requests[0]!.at, T + 60_000);
    assert.equal(requests[0]!.weight, weigh("claude-sonnet-5-5", { input: 0, output: 5, cacheWrite: 0, cacheRead: 0 }));
    assert.ok(seen.length > 0);
    assert.deepEqual(seen.filter((text) => text.includes(SECRET)), []);
    assert.ok(!JSON.stringify(requests).includes(SECRET));
  } finally {
    JSON.parse = parse;
    Buffer.prototype.toString = toString;
    done();
  }
});
