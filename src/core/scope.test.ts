// An Item's size and paths in use, and a later triage's proposal (#369). Synthetic lines.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LogRecord } from "../model/types.ts";
import { personScope, readScope, scopeInUse, scopeProposal } from "./scope.ts";

const triage = (at: string, size: string, paths: string[]): LogRecord => ({ at, by: { who: "scopesoup", machine: "laptop-a", agent: true }, kind: "session", fields: { role: "triage", ready: true, size, paths } });
const person = (at: string, size: string, paths: string[], who = "ines"): LogRecord => ({ at, by: { who, machine: "laptop-b", agent: false }, kind: "scope", fields: { size, paths } });

describe("size and paths", () => {
  test("triage's count at once; none before a triage", () => {
    assert.deepEqual(scopeInUse([]), { paths: [], from: "none" });
    assert.deepEqual(scopeInUse([triage("2026-12-01T09:00:00Z", "large", ["src/a"])]), { size: "large", paths: ["src/a"], from: "triage" });
    // This machine's own answer goes before the log's (its line may not be read back yet).
    assert.deepEqual(scopeInUse([], { size: "small", paths: ["src/b"] }), { size: "small", paths: ["src/b"], from: "triage" });
    assert.equal(scopeProposal([triage("2026-12-01T09:00:00Z", "large", ["src/a"])]), undefined);
  });

  test("a person's line counts from then on; a later triage that differs is a proposal until a person's line takes it", () => {
    const log = [triage("2026-12-01T09:00:00Z", "large", ["src/a"]), person("2026-12-01T10:00:00Z", "medium", ["src/a", "src/b"])];
    assert.deepEqual(scopeInUse(log, { size: "large", paths: ["src/a"] }), { size: "medium", paths: ["src/a", "src/b"], from: "person" });
    // The triage before the person's line is no proposal: they saw it.
    assert.equal(scopeProposal(log), undefined);
    const again = [...log, triage("2026-12-01T11:00:00Z", "large", ["src/a"])];
    assert.deepEqual(scopeInUse(again), { size: "medium", paths: ["src/a", "src/b"], from: "person" });
    assert.deepEqual(scopeProposal(again), { size: "large", paths: ["src/a"], at: "2026-12-01T11:00:00Z" });
    // The same values again (paths in another order): nothing to propose.
    assert.equal(scopeProposal([...log, triage("2026-12-01T11:00:00Z", "medium", ["src/b", "src/a"])]), undefined);
    // Accept: a person's line with triage's values.
    const accepted = [...again, person("2026-12-01T12:00:00Z", "large", ["src/a"], "jonas")];
    assert.deepEqual(scopeInUse(accepted), { size: "large", paths: ["src/a"], from: "person" });
    assert.equal(scopeProposal(accepted), undefined);
    assert.equal(personScope(accepted)?.who, "jonas");
  });

  test("on an issue host the person is a field of Scope Soup's line", () => {
    const line: LogRecord = { at: "2026-12-01T10:00:00Z", by: { who: "scopesoup", agent: true }, kind: "scope", fields: { size: "small", paths: [], person: "mira" } };
    assert.deepEqual(personScope([line]), { size: "small", paths: [], at: "2026-12-01T10:00:00Z", who: "mira" });
  });

  test("a person's values are checked", () => {
    assert.deepEqual(readScope("medium", [" src/a ", "src/a", ""]), { size: "medium", paths: ["src/a"] });
    assert.deepEqual(readScope("small", undefined), { size: "small", paths: [] });
    assert.match((readScope("huge", []) as { problem: string }).problem, /small, medium, large/);
    assert.match((readScope("small", "src") as { problem: string }).problem, /a list/);
    assert.match((readScope("small", Array.from({ length: 51 }, (_, n) => `p${n}`)) as { problem: string }).problem, /At most 50/);
  });
});
