import assert from "node:assert/strict";
import { test } from "node:test";
import { clipLogFields, logBody, logComments } from "./github/conventions.ts";
import type { RestComment } from "./github/rest.ts";
import { appendVerified, lineFrom } from "./logTurn.ts";
import type { LogEntry, OpenLog } from "./logTurn.ts";

/** One log comment, kept as GitHub's body would be (trimmed over the comment limit by `logBody`); `between` runs after each write. */
function comment(between: (body: string | null) => string | null = (body) => body) {
  let body: string | null = null;
  const state = { writes: 0 };
  const read = () => (body === null ? { lines: [], dropped: 0, asked: 0, deleted: [] } : logComments([{ id: 1, body, user: { login: "me" } } as RestComment], "me")[0]!);
  const open = async (): Promise<OpenLog> => {
    const old = read();
    return {
      lines: old.lines.map(({ at, kind, fields }) => ({ at, kind, fields })),
      dropped: old.dropped,
      write: async (lines) => {
        state.writes++;
        body = between(logBody(lines, old.dropped, { asked: old.asked, deleted: old.deleted }));
      },
    };
  };
  return { open, read, state, set: (text: string | null) => (body = text) };
}

const line = (kind: string, fields: Record<string, unknown>, at: string) => (log: readonly LogEntry[]) => lineFrom({ kind, fields }, log, at, clipLogFields);

for (const [name, links, sameAt] of [["no links line", false, false], ["a links line", true, false], ["a links line, every line at the same time", true, true]] as const) {
  test(`a log over the length limit drops its oldest lines and goes on, with ${name}: nothing is taken for lost, and the count is right`, async () => {
    const log = comment();
    let t = Date.parse("2026-01-01T00:00:00Z");
    const at = (): string => new Date(sameAt ? t : (t += 1000)).toISOString();
    if (links) await appendVerified(log.open, line("links", { related: ["3"] }, at()));
    for (let i = 0; i < 400; i++) await appendVerified(log.open, line("session", { summary: `${"x".repeat(450)}${i}` }, at()));
    const end = log.read();
    assert.equal(log.state.writes, 400 + (links ? 1 : 0));
    assert.equal(end.dropped + end.lines.length, 400 + (links ? 1 : 0));
    if (links) assert.equal(end.lines[0]?.kind, "links");
  });
}

test("a log over the length limit keeps both its newest links line and its newest scope line, and takes neither for lost (#369)", async () => {
  const log = comment();
  let t = Date.parse("2026-01-01T00:00:00Z");
  const at = (): string => new Date((t += 1000)).toISOString();
  await appendVerified(log.open, line("links", { related: ["3"] }, at()));
  await appendVerified(log.open, line("scope", { size: "medium", paths: ["src/a"], person: "ines" }, at()));
  for (let i = 0; i < 400; i++) await appendVerified(log.open, line("session", { summary: `${"x".repeat(450)}${i}` }, at()));
  const end = log.read();
  assert.equal(log.state.writes, 402);
  assert.equal(end.dropped + end.lines.length, 402);
  assert.deepEqual(end.lines.slice(0, 2).map((each) => each.kind), ["links", "scope"]);
});

test("a line another write took between the write and its read-back is written again; its own line is made again from the log then", async () => {
  // Another writer puts back the log as it was before this write, with a line of its own, once.
  let stale: string | null = null;
  let once = true;
  const log = comment((body) => {
    if (!once) return body;
    once = false;
    return stale;
  });
  await appendVerified(log.open, line("session", { role: "triage" }, "2026-01-01T00:00:01.000Z"));
  await appendVerified(log.open, line("links", { conflictsWith: ["2"] }, "2026-01-01T00:00:02.000Z"));
  once = true;
  stale = logBody([...log.read().lines.slice(0, 1), { at: "2026-01-01T00:00:03.000Z", kind: "session", fields: { role: "implement" } }], 0);
  const written = await appendVerified(log.open, (lines) => lineFrom({ kind: "links", fields: {}, fieldsFrom: (all) => ({ conflictsWith: [...((all.findLast((each) => each.kind === "links")?.fields.conflictsWith as string[]) ?? []), "4"] }) }, lines, "2026-01-01T00:00:04.000Z", clipLogFields));
  const kinds = log.read().lines.map((each) => `${each.kind} ${JSON.stringify(each.fields)}`);
  assert.deepEqual(kinds, ['session {"role":"triage"}', 'links {"conflictsWith":["2"]}', 'session {"role":"implement"}', 'links {"conflictsWith":["2","4"]}']);
  assert.deepEqual(written?.fields, { conflictsWith: ["2", "4"] });
});

test("a line the same as there writes nothing; a log that keeps losing lines throws after three writes", async () => {
  const log = comment();
  assert.equal(await appendVerified(log.open, () => null), null);
  assert.equal(log.state.writes, 0);
  const lossy = comment(() => null);
  await assert.rejects(appendVerified(lossy.open, line("session", { role: "triage" }, "2026-01-01T00:00:01.000Z")), /lost a session line to other writes 3 times/);
  assert.equal(lossy.state.writes, 3);
});
