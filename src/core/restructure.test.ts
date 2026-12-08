// The check of a restructuring's operations (decision 179): what is refused and why, and the order of what is written. Names are synthetic.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DoneOp, Hierarchy, OpLinkType, RestructureOp } from "../model/restructure.ts";
import { asOps, begunIn, opsWords } from "../model/restructure.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { itemTextHash } from "./answerReuse.ts";
import type { StructureNow } from "./restructure.ts";
import { checkOps, doneOps, newMarker, restructuringDecided, restructuringNow } from "./restructure.ts";

const ref = (id: string): Ref => ({ host: "h", kind: "work", id });
const work = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({ ref: ref(id), title: `Item ${id}`, body: `Text ${id}.`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: "2026-11-18T09:00:00Z", ...over });
const seen = (id: string): string => itemTextHash(work(id));
const create = (item: string): RestructureOp => ({ op: "create", item, title: `New ${item}`, description: "", verification: "" });
const link = (item: string, type: OpLinkType, to: string, op: "link" | "unlink" = "link"): RestructureOp => ({ op, item, type, to });
const WORKS = ["1", "2", "3", "4"].map((id) => work(id));
const check = (ops: RestructureOp[], over: Partial<StructureNow> = {}) => checkOps(ops, { subject: ref("1"), works: WORKS, done: [], ...over });
const whys = (ops: RestructureOp[], over: Partial<StructureNow> = {}): string[] => {
  const result = check(ops, over);
  return "problems" in result ? result.problems.map((each) => `${each.op}: ${each.why}`) : [];
};
const plan = (ops: RestructureOp[], over: Partial<StructureNow> = {}) => {
  const result = check(ops, over);
  if ("problems" in result) assert.fail(JSON.stringify(result.problems));
  return result.plan;
};
const refused = (ops: RestructureOp[], why: RegExp, over: Partial<StructureNow> = {}): void => {
  const said = whys(ops, over);
  assert.equal(said.length, 1, JSON.stringify(said));
  assert.match(said[0]!, why);
};

describe("the check of a restructuring", () => {
  test("every Item it names must be there, and each has at most one operation of a kind; every reason is given at once", () => {
    const said = whys([{ op: "edit", item: "99", seen: "x", title: "T" }, link("new-1", "parent", "98"), create("new-1"), create("new-1"), { op: "close", item: "97" }]);
    assert.deepEqual(said.map((each) => each.split(":")[0]), ["0", "1", "3", "4"]);
    refused([create("2")], /^0: "2" is an existing Item/);
    refused([{ op: "close", item: "2" }, { op: "close", item: "2" }], /^1: .*two operations of this kind/);
    refused([link("2", "related", "2")], /linked to itself/);
    refused([link("2", "related", "3"), link("3", "related", "2", "unlink")], /^1: .*both added and removed/);
    refused([create("new-1"), { op: "close", item: "new-1" }], /leave it out/);
    refused([create("new-1"), { op: "edit", item: "new-1", seen: "", title: "T" }], /its text goes in the operation that makes it/);
  });

  test("no loop of parents, no ring of waiting, and one parent each, also through Items outside the list (decision 106)", () => {
    const under = [work("1"), work("2", { parent: ref("1") }), work("3", { blockedBy: [ref("2")] }), work("4")];
    refused([link("1", "parent", "2")], /^0: .*under .* already/, { works: under });
    refused([link("2", "parent", "4")], /^0: .*has a parent already, .*1/, { works: under });
    refused([link("2", "blockedBy", "3")], /^0: .*wait on each other for good/, { works: under });
    refused([create("a"), create("b"), link("a", "blockedBy", "b"), link("b", "blockedBy", "a")], /^3: .*wait on each other for good/);
    refused([link("3", "parent", "4"), link("3", "blockedBy", "4")], /^0: .*wait on each other for good/);
    refused([link("3", "parent", "2")], /^0: .*a parent waits on its children/, { works: under });
    // What the list itself takes away is no problem, whatever its order: the parent turned around, the dependency turned around.
    assert.deepEqual(plan([link("1", "parent", "2"), link("2", "parent", "1", "unlink")], { works: under }).links, [1, 0], "removed before added");
    plan([link("2", "blockedBy", "3"), link("3", "blockedBy", "2", "unlink")], { works: under });
  });

  test("a closed Item, a newer text and an Item someone works on are not changed; links to them are fine", () => {
    refused([{ op: "edit", item: "2", seen: seen("2"), title: "T" }], /is closed \(done\)/, { works: [work("1"), work("2", { state: "done" })] });
    refused([{ op: "edit", item: "2", seen: "older", title: "T" }], /changed after this was proposed/);
    const held = (item: WorkItem): string | undefined => (item.ref.id === "2" ? "it is held by Grace" : undefined);
    refused([{ op: "edit", item: "2", seen: seen("2"), title: "T" }], /cannot be edited now: it is held by Grace\.$/, { held });
    refused([{ op: "close", item: "2" }], /cannot be closed now: it is held by Grace\.$/, { held });
    plan([link("2", "blockedBy", "3"), link("3", "parent", "2")].slice(0, 1), { held });
    // Closed already: nothing is left to do.
    assert.deepEqual(plan([{ op: "close", item: "2" }], { works: [work("1"), work("2", { state: "abandoned" })], held }).closes, []);
  });

  test("a duplicate is of an Item that stays", () => {
    refused([{ op: "close", item: "2", duplicateOf: "2" }], /duplicate of itself/);
    refused([{ op: "close", item: "2", duplicateOf: "3" }, { op: "close", item: "3" }], /^0: .*is closed itself/);
    plan([create("new-1"), { op: "close", item: "2", duplicateOf: "new-1" }]);
  });

  test("an Item is a duplicate of at most one: a second one is refused, not put in the place of the first (#390)", () => {
    const second = (other: string): RegExp => new RegExp(`^1: .*2.* is a duplicate of .*${other}.* already: an Item has at most one`);
    refused([link("2", "duplicateOf", "3"), link("2", "duplicateOf", "4")], second("3"));
    refused([link("2", "duplicateOf", "3"), { op: "close", item: "2", duplicateOf: "4" }], second("3"));
    for (const there of [{ links: [{ type: "duplicateOf" as const, item: ref("3") }] }, { duplicateOf: ref("3") }]) {
      const works = [work("1"), work("2", there), work("3"), work("4")];
      refused([create("new-1"), link("2", "duplicateOf", "4")], second("3"), { works });
      refused([create("new-1"), { op: "close", item: "2", duplicateOf: "4" }], second("3"), { works });
      // The same one again, and another in its place.
      plan([link("2", "duplicateOf", "3"), { op: "close", item: "2", duplicateOf: "3" }], { works });
      plan([link("2", "duplicateOf", "4"), link("2", "duplicateOf", "3", "unlink"), { op: "close", item: "2", duplicateOf: "4" }], { works });
    }
    // Two Items may be duplicates of one.
    plan([link("2", "duplicateOf", "4"), link("3", "duplicateOf", "4")]);
  });

  test("the order of the list does not matter: parents before their children, and the triaged Item closed last", () => {
    const made = plan([{ op: "close", item: "1" }, { op: "close", item: "2" }, create("leaf"), create("top"), link("leaf", "parent", "top"), link("top", "parent", "4"), { op: "edit", item: "1", seen: seen("1"), title: "T" }, { op: "edit", item: "3", seen: seen("3"), title: "T" }]);
    assert.deepEqual(made, { creates: [{ op: 3, parent: "4" }, { op: 2, parent: "top" }], edits: [6, 7], links: [4, 5], closes: [1, 0] });
  });
});

describe("the order of edits that move text", () => {
  const edit = (item: string, description: string): RestructureOp => ({ op: "edit", item, seen: seen(item), description });
  test("an Item that gets text is written before the one that gives it, along a chain and whichever was triaged; reworded, the one that loses less goes first", () => {
    assert.deepEqual(plan([edit("2", "See 1."), edit("1", "Text 1.\nText 2.")]).edits, [1, 0]);
    assert.deepEqual(plan([edit("1", "See 2."), edit("2", "Text 1.\nText 2.")]).edits, [1, 0]);
    // 1 gives to 2, which gives to 3.
    assert.deepEqual(plan([edit("2", "Text 1."), edit("1", "Moved on, to 2."), edit("3", "Text 3.\nText 2.")]).edits, [2, 0, 1]);
    assert.deepEqual(plan([edit("2", "Less."), edit("3", "Text 3.\n\nWhat 2 said, in other words.")]).edits, [1, 0]);
    assert.equal(plan([edit("2", "Text 3."), edit("3", "Text 2.")]).edits.length, 2, "a swap still has an order");
  });
});

describe("what a host's issue types allow", () => {
  const hierarchy: Hierarchy = { of: "Jira project DEMO", top: "Task", below: { Epic: ["Task", "Story"], Story: ["Sub-task"], Task: ["Sub-task"], "Sub-task": [] }, needsParent: ["Sub-task"] };
  const typed = { hierarchy, works: [work("1", { issueType: "Task" }), work("2", { issueType: "Sub-task", parent: ref("1") }), work("3", { issueType: "Epic" }), work("4", { issueType: "Story" })] };
  test("a parent that does not fit is refused with the host's reason; one that fits is taken, for new Items too", () => {
    refused([create("new-1"), link("new-1", "parent", "2")], /^1: .*2 is a Sub-task, and Jira project DEMO has no issue type below Sub-task\.$/, typed);
    refused([link("1", "parent", "4")], /is a Task, which cannot be under .*, a Story: in Jira project DEMO only Sub-task can\.$/, typed);
    refused([link("2", "parent", "1", "unlink")], /is a Sub-task, which always has a parent/, typed);
    // Two levels of new Items under a Task: the first is a Sub-task then, and nothing goes below it.
    refused([create("a"), create("b"), link("a", "parent", "1"), link("b", "parent", "a")], /^3: "New a" is a Sub-task/, typed);
    plan([create("a"), create("b"), link("a", "parent", "3"), link("b", "parent", "a"), link("2", "parent", "1", "unlink"), link("2", "parent", "4")], typed);
  });
});

describe("what is done already", () => {
  const ops: RestructureOp[] = [create("new-1"), { op: "edit", item: "2", seen: seen("2"), description: "Newer." }, create("new-2"), link("new-1", "parent", "2")];
  test("new Items are found by their marker line, whatever became of them, and edits by their text; only with this restructuring's id and Item", () => {
    const proposal = { id: "abc12345", reason: "", ops };
    const marked = (id: string, line: string, over: Partial<WorkItem> = {}): WorkItem => work(id, { body: `Text.\n\n${line}`, ...over });
    const found = (works: WorkItem[], done?: DoneOp[]): DoneOp[] => doneOps(works, ref("1"), { ...proposal, ...(done ? { done } : {}) });
    assert.deepEqual(found(WORKS), []);
    assert.deepEqual(found([...WORKS.filter((each) => each.ref.id !== "2"), work("2", { body: "Newer." }), marked("9", newMarker(ref("1"), "abc12345", "new-1"), { title: "Renamed", state: "abandoned" })]), [{ op: 0, made: ref("9") }, { op: 1 }]);
    assert.deepEqual(found([marked("9", newMarker(ref("1"), "abc12345", "new-2", true))]), [{ op: 2, made: ref("9") }]);
    assert.deepEqual(found([marked("9", newMarker(ref("1"), "ffffffff", "new-1")), marked("10", newMarker(ref("3"), "abc12345", "new-1")), marked("11", `"${newMarker(ref("1"), "abc12345", "new-1")}"`)]), []);
    assert.deepEqual(found([marked("9", newMarker(ref("1"), "abc12345", "new-1"))], [{ op: 0, made: ref("8") }]), [{ op: 0, made: ref("8") }], "what was recorded stands");
  });

  test("an edit is found by its text as a host's format gives it back; another sign, case or word is another text", () => {
    const made = (body: string, description: string): boolean => doneOps([work("2", { body })], ref("1"), { id: "abc12345", reason: "", ops: [{ op: "edit", item: "2", seen: seen("2"), description }] }).length === 1;
    assert.ok(made("* one\r\n* **two** `x_y`\n\nMore, f\u200bixed.", "- one\n- __two__ x_y\n\n\nMore, fixed."));
    assert.ok(made("Head\n\n1. a", "## Head\n1. a"));
    for (const other of ["More: fixed", "More, fixed?", "more, fixed", "More, not fixed"]) assert.equal(made("More, fixed", other), false, other);
    assert.equal(made("Use a-b and x_y.", "Use a b and xy."), false);
  });

  test("what is done is not checked or planned again, and a link names the Item that was made", () => {
    const works = [...WORKS.filter((each) => each.ref.id !== "2"), work("2", { body: "Changed again by a person." }), work("9")];
    assert.deepEqual(plan(ops, { works, done: [{ op: 0, made: ref("9") }, { op: 1 }] }), { creates: [{ op: 2 }], edits: [], links: [3], closes: [] });
  });
});

test("a list from triage or a person is read whole or named as wrong; `#` before an id is taken off", () => {
  const read = asOps([{ op: "edit", item: "#2", description: " New. " }, { op: "link", item: "#2", type: "parent", to: "#1" }, { op: "close", item: "3", duplicateOf: "#2" }]);
  assert.ok("ops" in read);
  assert.deepEqual(read.ops.map((op) => op.item), ["2", "2", "3"]);
  assert.equal(opsWords(read.ops), "1 edit, 1 link change, 1 close");
  for (const bad of [undefined, [], [{ op: "edit", item: "2" }], [{ op: "close" }], [{ op: "link", item: "2", type: "blocks-ish", to: "1" }]]) assert.ok("problem" in asOps(bad), JSON.stringify(bad));
});

describe("a restructuring begun on some machine (decision 183)", () => {
  const at = (minute: number): string => `2026-11-18T09:${String(minute).padStart(2, "0")}:00Z`;
  const begins = (machine: string, minute: number, until: number, fields: Record<string, unknown> = {}) => ({ at: at(minute), kind: "restructuring", by: { who: `ada on ${machine}`, machine }, fields: { id: "abc12345", until: at(until), take: `${machine}${minute}`, ...fields } });
  const OPS: RestructureOp[] = [create("new-1"), create("new-2")];

  test("the line the remote took first stands until it runs out or is let go, whatever the clocks say; one that did not take it counts for nothing", () => {
    const taken = (...lines: ReturnType<typeof begins>[]): string[] => begunIn(lines).map((each) => `${each.machine} until ${each.until.slice(14, 16)}, done ${each.done.map((done) => done.op).join()}`);
    assert.deepEqual(taken(begins("b", 1, 6), begins("a", 0, 5, { done: [{ op: 0 }] })), ["b until 06, done "]);
    assert.deepEqual(taken(begins("a", 0, 5, { done: [{ op: 0 }] }), begins("b", 5, 10, { done: [{ op: 1 }] })), ["b until 10, done 0,1"]);
    assert.deepEqual(taken(begins("a", 0, 5), begins("a", 1, 1, { done: [{ op: 0, made: ref("9") }] }), begins("b", 2, 7)), ["b until 07, done 0"]);
    // A line that keeps it counts right after its machine's last one only, also when the machine in between let it go.
    assert.deepEqual(taken(begins("a", 0, 5), begins("a", 7, 12, { follows: "a0" })), ["a until 12, done "]);
    assert.deepEqual(taken(begins("a", 0, 5), begins("b", 5, 10), begins("b", 6, 6, { follows: "b5" }), begins("a", 7, 12, { follows: "a0" })), ["b until 06, done "]);
    assert.deepEqual(taken(begins("a", 0, 5), begins("b", 1, 6, { id: "ffffffff" })), ["a until 05, done ", "b until 06, done "]);
    assert.deepEqual(begunIn([{ ...begins("a", 0, 5), by: { who: "ada" } }, begins("a", 0, 5, { until: "later" })]), []);
  });

  test("the person's own version stands on every machine, and what is done is of that list", () => {
    const proposal = { id: "abc12345", reason: "", ops: [...OPS, create("new-3")] };
    const item = work("1", { openQuestions: [{ question: "", options: [], at: at(0), by: { who: "scopesoup", agent: true }, proposal }], restructurings: begunIn([begins("a", 1, 6), begins("a", 1, 6, { ops: OPS }), begins("a", 2, 2, { done: [{ op: 1 }] })]) });
    assert.deepEqual(restructuringNow(item), { ...proposal, ops: OPS, done: [{ op: 1 }] });
    assert.deepEqual(restructuringNow(item, { ...proposal, done: [{ op: 0 }] })?.done, [{ op: 1 }], "a job that has the old list");
    assert.deepEqual(restructuringNow(item, { ...proposal, ops: OPS, done: [{ op: 0 }] })?.done, [{ op: 0 }, { op: 1 }]);
    assert.deepEqual(restructuringNow(item, { ...proposal, id: "ffffffff" }), { ...proposal, id: "ffffffff" });
  });

  test("it is decided when its question was asked and is open no more; a close alone ends no list that closes its own Item", () => {
    const question = { at: at(0), by: { who: "scopesoup", agent: true }, kind: "question", fields: { proposal: { id: "abc12345" } } };
    const answer = { at: at(1), by: { who: "ada", agent: false }, kind: "answer", fields: { to: at(0), proposal: "rejected" } };
    const open = { question: "", options: [], at: at(0), by: { who: "scopesoup", agent: true }, proposal: { id: "abc12345", reason: "", ops: OPS } };
    assert.equal(restructuringDecided(work("1"), "abc12345"), undefined, "never asked there");
    assert.equal(restructuringDecided(work("1", { log: [question], openQuestions: [open] }), "abc12345"), undefined);
    assert.deepEqual(restructuringDecided(work("1", { log: [question, answer] }), "abc12345"), { by: "ada", as: "rejected", line: answer });
    assert.deepEqual(restructuringDecided(work("1", { log: [question] }), "abc12345"), {}, "started over");
    assert.equal(restructuringDecided(work("1", { log: [question], state: "abandoned" }), "abc12345"), undefined);
    assert.deepEqual(restructuringDecided(work("1", { answers: [{ subject: ref("1"), answer: "Accepted.", by: "ada", at: at(1), to: "77" }] }), "abc12345", "77"), { by: "ada" });
  });
});
