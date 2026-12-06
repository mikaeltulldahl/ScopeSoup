import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogRecord, Ref, WorkItem } from "../model/types.ts";
import { holdsBack, mayConflictWith, namedInLog, pathsOverlap, sameFilesAs, sameFilesWords, triageTime, waitsOn } from "./sameFiles.ts";

const ref = (id: string): Ref => ({ host: "fake", kind: "work", id });

test("named paths overlap on the same file, or one inside the other's folder; a glob counts as its folder", () => {
  assert.ok(pathsOverlap(["src/a.ts"], ["./src/a.ts"]));
  assert.ok(pathsOverlap(["src\\core\\a.ts"], ["src/core/"]));
  assert.ok(pathsOverlap(["src/core"], ["src/core/deep/b.ts"]));
  assert.ok(pathsOverlap(["src/core/*.test.ts"], ["src/core/a.ts"]));
  assert.ok(!pathsOverlap(["src/core/a.ts"], ["src/core/b.ts"]), "files side by side do not overlap");
  assert.ok(!pathsOverlap(["src/core"], ["src/corex/a.ts"]));
  assert.ok(!pathsOverlap(["**/*.ts", "*.md", " "], ["src/a.ts", "README.md"]), "a glob at the root names no place");
  assert.ok(!pathsOverlap([], ["src/a.ts"]));
});

test("an Item waits for each busy Item whose paths overlap, never for itself; the card names them", () => {
  const busy = [{ item: ref("A-5"), paths: ["src/a.ts"] }, { item: ref("6"), paths: ["src"] }, { item: ref("7"), paths: ["web"] }];
  assert.deepEqual(sameFilesAs({ item: ref("8"), paths: ["src/a.ts"] }, busy), [ref("A-5"), ref("6")]);
  assert.deepEqual(sameFilesAs({ item: ref("A-5"), paths: ["src/a.ts"] }, busy), [ref("6")]);
  assert.deepEqual(sameFilesAs({ item: ref("9"), paths: [] }, busy), []);
  assert.equal(sameFilesWords([ref("A-5")]), "waits for A-5, which changes the same files");
  assert.equal(sameFilesWords([ref("A-5"), ref("6"), ref("7")]), "waits for A-5, #6 and #7, which change the same files");
});

test("an Item may conflict with a busy Item its conflictsWith links name, from either side (#368)", () => {
  const busy = [{ item: ref("5"), paths: [] }, { item: ref("6"), paths: [] }, { item: ref("7"), paths: [] }];
  const candidate = { item: ref("8"), paths: [] };
  assert.deepEqual(mayConflictWith(candidate, busy, [ref("6"), ref("5"), ref("9")]), [ref("5"), ref("6")]);
  assert.deepEqual(mayConflictWith(candidate, busy, []), []);
  assert.deepEqual(mayConflictWith({ item: ref("5"), paths: [] }, busy, [ref("5")]), [], "never itself");
  assert.equal(sameFilesWords([], [ref("5")]), "waits for #5, which may conflict with it");
  assert.equal(sameFilesWords([ref("A-5")], [ref("6"), ref("7")]), "waits for A-5, which changes the same files, and #6 and #7, which may conflict with it");
});

const line = (at: string, kind: string, fields: Record<string, unknown>): LogRecord => ({ at, by: { who: "scopesoup", machine: "laptop-b", agent: true }, kind, fields });

test("an Item held elsewhere is named by its newest triage line in the log; begun work holds back every candidate (#296)", () => {
  const old = line("2026-11-29T09:00:00.000Z", "session", { role: "triage", ready: true, paths: ["src/old.ts"] });
  const triage = line("2026-11-29T10:00:00.000Z", "session", { role: "triage", ready: true, paths: ["src/a.ts", " "], links: ["conflictsWith github:work:7: both rename it", "blockedBy #3", "nonsense"] });
  const failed = line("2026-11-29T10:05:00.000Z", "session", { role: "triage", outcome: "failed" });
  assert.equal(namedInLog(ref("1"), [failed]), null, "no finished triage");
  assert.equal(triageTime([old, triage, failed]), triage.at);
  assert.deepEqual(namedInLog(ref("1"), [old, triage, failed]), {
    item: ref("1"), paths: ["src/a.ts"], triagedAt: triage.at,
  });
  const begun = namedInLog(ref("1"), [triage, line("2026-11-29T11:00:00.000Z", "session", { role: "implement", outcome: "succeeded" })])!;
  assert.equal(begun.triagedAt, undefined);
  // A failed session is not begun work: that machine's job may still wait at its first implement step.
  assert.equal(namedInLog(ref("1"), [triage, line("2026-11-29T11:00:00.000Z", "session", { role: "implement", outcome: "failed" })])!.triagedAt, triage.at);
  assert.ok(holdsBack(begun, ref("2"), "2026-11-29T09:00:00.000Z"));
  // Not begun: only a candidate triaged later waits; the same instant goes by ref key, an unknown time waits.
  const held = namedInLog(ref("1"), [triage])!;
  assert.ok(holdsBack(held, ref("2"), "2026-11-29T10:30:00.000Z"));
  assert.ok(!holdsBack(held, ref("2"), "2026-11-29T09:30:00.000Z"));
  assert.ok(holdsBack(held, ref("2"), triage.at));
  assert.ok(!holdsBack({ ...held, item: ref("3") }, ref("2"), triage.at));
  assert.ok(holdsBack(held, ref("2"), undefined));
});

test("a person's paths in the log count over the triage's, as another machine reads them (#369)", () => {
  const triage = line("2026-12-01T10:00:00.000Z", "session", { role: "triage", ready: true, paths: ["src/a.ts"] });
  const person: LogRecord = { at: "2026-12-01T10:30:00.000Z", by: { who: "ines", machine: "laptop-a", agent: false }, kind: "scope", fields: { size: "medium", paths: ["web/b.ts"] } };
  const named = namedInLog(ref("1"), [triage, person])!;
  assert.deepEqual(named.paths, ["web/b.ts"]);
  assert.deepEqual(sameFilesAs({ item: ref("2"), paths: ["web/b.ts"] }, [named]), [ref("1")]);
  assert.deepEqual(sameFilesAs({ item: ref("2"), paths: ["src/a.ts"] }, [named]), []);
  // A later triage proposes only: the person's paths stand.
  assert.deepEqual(namedInLog(ref("1"), [triage, person, line("2026-12-01T11:00:00.000Z", "session", { role: "triage", ready: true, paths: ["src/a.ts"] })])!.paths, ["web/b.ts"]);

  // Before any triage, the person's paths are seen too, from when they were set.
  assert.deepEqual(namedInLog(ref("1"), [person]), { item: ref("1"), paths: ["web/b.ts"], triagedAt: person.at });
  // A host's inert text (a zero-width space in a closing word) is not part of a path.
  assert.deepEqual(namedInLog(ref("1"), [line("2026-12-01T10:00:00.000Z", "session", { role: "triage", ready: true, paths: ["src/res​olve"] })])!.paths, ["src/resolve"]);
});

test("a triage time that is not a time sorts after every time, so the order is the same from both machines (#296)", () => {
  const good = "2026-11-29T10:00:00.000Z";
  const bad = "not a time";
  const held = (id: string, at: string) => ({ item: ref(id), paths: ["src/a.ts"], triagedAt: at });
  // Item 1 triaged at a good time, item 2 at a bad one: 1 goes first. Seen from 2's machine, 1 holds 2 back; from 1's, 2 does not hold 1.
  assert.ok(holdsBack(held("1", good), ref("2"), bad));
  assert.ok(!holdsBack(held("2", bad), ref("1"), good));
  // Both bad: by ref key, one way only.
  assert.ok(holdsBack(held("1", bad), ref("2"), bad));
  assert.ok(!holdsBack(held("2", bad), ref("1"), bad));
  // A candidate whose own time is not known is held back by a good time, as a bad one is.
  assert.ok(holdsBack(held("1", good), ref("2"), undefined));
});

test("an Item waits on another through open Items' blockers, also through several; a closed blocker breaks the chain", () => {
  const work = (id: string, blockers: string[], state: WorkItem["state"] = "todo"): WorkItem => ({
    ref: ref(id), title: id, state, hostState: state, labels: [], blockedBy: blockers.map(ref), openChildren: 0, updatedAt: "2026-11-18T10:00:00.000Z",
  });
  const items = [work("1", ["3"]), work("2", []), work("3", ["2"]), work("4", ["5"]), work("5", ["2"], "done"), work("6", ["6"])];
  const on2 = waitsOn(items, ref("2"));
  assert.ok(on2(ref("3")), "a direct blocker");
  assert.ok(on2(ref("1")), "through 3");
  assert.ok(!on2(ref("4")), "5 is done: 4 waits on nothing open that waits on 2");
  assert.ok(!on2(ref("2")) && !on2(ref("7")), "not on itself; an unknown Item waits on nothing");
  assert.ok(!waitsOn(items, ref("1"))(ref("6")), "a ring of its own ends");
});
