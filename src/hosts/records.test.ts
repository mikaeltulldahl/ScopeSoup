// What an issue's record says (records.ts): the fold of claims, votes, verdicts and deleted questions in the file's order, a person's
// verdicts and votes from two machines, and the listing that follows the records. All names are synthetic.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LogRecord, Ref, WorkItem } from "../model/types.ts";
import type { WorkPort } from "../ports/host.ts";
import { AlreadyAnswered, WriteLater } from "../ports/host.ts";
import { memoryRecords } from "./memoryRecords.ts";
import { applyRecord, besideHost, foldRecord, keepDeleted, liveClaim, recordFile, recordIn, recordOf, recordWrites, withRecords, writeVerdicts } from "./records.ts";

const ONE: Ref = { host: "github", kind: "work", id: "1" };
const T = (minutes: number): string => new Date(Date.parse("2026-11-22T09:00:00Z") + minutes * 60_000).toISOString();
const line = (minutes: number, machine: string, kind: string, fields: Record<string, unknown> = {}): LogRecord => ({ at: T(minutes), by: { who: "scopesoup", agent: true, machine }, kind, fields });
const work = (id: string, more: Partial<WorkItem> = {}): WorkItem => ({ ref: { ...ONE, id }, title: `Tide table ${id}`, state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: T(0), ...more });

describe("the claim that stands", () => {
  const claimed = (minutes: number, machine: string, until: number): LogRecord => line(minutes, machine, "claimed", { until: T(until) });
  const holder = (lines: LogRecord[], at = 50): string | undefined => liveClaim(foldRecord(ONE, lines), Date.parse(T(at)))?.machine;

  test("the first line in the file takes the Item, whatever the clocks say; one refused then is not revived by the holder's release", () => {
    assert.equal(holder([claimed(5, "b", 100), claimed(1, "a", 100)]), "b");
    assert.equal(holder([claimed(5, "b", 100), claimed(6, "a", 100), line(7, "b", "released")]), undefined);
    assert.equal(holder([claimed(5, "b", 100), line(6, "a", "released")]), "b", "only its own machine lets go");
  });

  test("a renewal lasts longer, and a claim after the holder's ran out takes the Item", () => {
    assert.equal(foldRecord(ONE, [claimed(1, "a", 30), claimed(20, "a", 90)]).claim?.until, T(90));
    assert.equal(holder([claimed(1, "a", 30), claimed(30, "b", 100)]), "b");
    assert.equal(holder([claimed(1, "a", 30)]), undefined);
    assert.equal(holder([claimed(1, "a", 30), claimed(30, "b", 100), claimed(31, "a", 200)]), "b");
  });

  test("it makes an open Item doing, and leaves one in Backlog there (#221, #543); beside an assignee the person is the holder", () => {
    const record = foldRecord(ONE, [claimed(1, "a", 100)]);
    const read = (item: WorkItem) => { const { state, backlog, holder } = applyRecord(item, record, true, Date.parse(T(5))); return [state, backlog, holder]; };
    const holder = { actor: { id: "scopesoup@a", name: "scopesoup on a", bot: true }, until: T(100) };
    assert.deepEqual(read(work("1")), ["doing", undefined, holder]);
    assert.deepEqual(read(work("1", { backlog: true })), ["todo", true, holder]);
    assert.equal(applyRecord(work("1", { holder: { actor: { id: "kim", name: "Kim" } } }), record, true, Date.parse(T(5))).holder?.actor.id, "kim");
    assert.equal(applyRecord(work("1", { state: "done" }), record, false, Date.parse(T(5))).holder, undefined);
    // Behind the person, or on a closed issue, its machine still reads it, to let it go (#543).
    assert.deepEqual(applyRecord(work("1", { holder: { actor: { id: "kim", name: "Kim" } } }), record, true, Date.parse(T(5))).claimBehind, holder);
    assert.deepEqual(applyRecord(work("1", { state: "done" }), record, false, Date.parse(T(5))).claimBehind, holder);
    assert.deepEqual([applyRecord(work("1"), record, true, Date.parse(T(5))).claimBehind, applyRecord(work("1", { state: "done" }), record, false, Date.parse(T(100))).claimBehind], [undefined, undefined]);
  });
});

test("a claim whose push lost to the machine that has the Item names it; one that could not be shared for another reason is said to wait (#565)", async () => {
  const remote = memoryRecords(() => T(0));
  const [a, b] = [remote.machine("laptop-a"), remote.machine("laptop-b")];
  const on = (records: typeof a) => recordWrites({ records, now: () => Date.parse(T(0)), assignee: async () => undefined });
  // Laptop-a's claim lands first, and every push of laptop-b is refused, though each brings the others' lines.
  let first = true;
  const racing: typeof b = { ...b, append: async (lines) => {
    if (first) await on(a).claim(ONE, { until: T(60) });
    first = false;
    await b.append(lines);
    return { shared: "pending", problem: "the remote kept moving" };
  } };
  assert.deepEqual(await on(racing).claim(ONE, { until: T(60) }), { won: false, why: "scopesoup on laptop-a claimed it first" });
  assert.equal(liveClaim(recordIn(await a.read("now"), ONE), Date.parse(T(1)))?.machine, "laptop-a");
  await assert.rejects(on(racing).claim({ ...ONE, id: "2" }, { until: T(60) }), /could not be shared with the other machines \(the remote kept moving\)/);
});

test("the newest vote counts, 0 clears it; lines folded into a field are not in the log", () => {
  assert.equal(foldRecord(ONE, [line(1, "a", "vote", { vote: 2 }), line(1, "b", "vote", { vote: -1.5 })]).vote, -1.5);
  const cleared = foldRecord(ONE, [line(1, "a", "vote", { vote: 2 }), line(2, "a", "session", { role: "triage" }), line(3, "a", "vote", { vote: 0 })]);
  assert.deepEqual([cleared.vote, cleared.log.map((each) => each.kind)], [undefined, ["session"]]);
});

test("the host's own parent wins over the one in the record, so an Item never shows two", () => {
  const record = foldRecord(ONE, [line(1, "a", "links", { add: { related: ["8"] }, parent: "7" })]);
  const item = applyRecord(work("1"), record, true, 0);
  assert.deepEqual([item.parent?.id, item.parentInLog, item.links?.map((link) => [link.type, link.item.id])], ["7", true, [["related", "8"]]]);
  const nested = applyRecord(work("1", { parent: { ...ONE, id: "9" } }), record, true, 0);
  assert.deepEqual([nested.parent?.id, nested.parentInLog], ["9", undefined]);
});

test("links changed on two machines that have not read each other's both stand, and a change that changes nothing writes no line", async () => {
  const remote = memoryRecords(() => T(0));
  const [a, b] = [remote.machine("a"), remote.machine("b")];
  const writes = (records: typeof a) => recordWrites({ records, now: () => 0, assignee: async () => undefined });
  const add = (id: string) => ({ add: [{ ...ONE, id }], remove: [] });
  b.online = false;
  await writes(a).logLinks(ONE, { links: { related: add("2"), duplicateOf: add("4") }, parent: "7" });
  await writes(b).logLinks(ONE, { links: { related: add("3"), duplicateOf: add("5") } });
  b.online = true;
  const record = recordIn(await b.read("now"), ONE);
  assert.deepEqual([record.links.get("related"), record.links.get("duplicateOf"), record.parent], [["2", "3"], ["5"], "7"]);
  assert.equal(await writes(a).logLinks(ONE, { links: { related: add("3") }, parent: "7" }), "7");
  assert.equal(remote.of(ONE).length, 2);
  await writes(a).logLinks(ONE, { links: { related: { add: [], remove: [{ ...ONE, id: "2" }] } }, parent: null });
  const after = recordIn(await b.read("now"), ONE);
  assert.deepEqual([after.links.get("related"), after.parent], [["3"], undefined]);
});

test("a deleted question is kept once, with the highest number used", async () => {
  const remote = memoryRecords(() => T(0));
  const records = remote.machine("a");
  await keepDeleted(records, ONE, [{ question: "Which unit?", n: 2 }], 2);
  await keepDeleted(records, ONE, [{ question: "Which unit?", n: 2 }], 2);
  assert.equal(remote.of(ONE).length, 1);
  const record = recordIn(await records.read(), ONE);
  assert.deepEqual([record.deleted, record.asked], [[{ question: "Which unit?", n: 2 }], 2]);
});

test("verdicts: one on a decision that is gone or settled refuses them all; of two people at once the first stands and the other is told", async () => {
  const remote = memoryRecords(() => T(0));
  const [a, b] = [remote.machine("a"), remote.machine("b")];
  const found = ["50-0", "50-1"].map((id) => ({ id, at: T(0), question: "Metres?", chosen: "yes", others: [], why: "" })) as never;
  const accept = (by: string) => ({ verdict: "accepted" as const, at: T(1), by });
  await assert.rejects(writeVerdicts(a, ONE, found, [{ id: "50-0", settled: accept("Ada") }, { id: "51-0", settled: accept("Ada") }]), AlreadyAnswered);
  assert.deepEqual(remote.of(ONE), []);
  // b reads before a writes, and writes after.
  const append = b.append;
  b.append = async (lines) => {
    await writeVerdicts(a, ONE, found, [{ id: "50-0", settled: accept("Ada") }]);
    return append(lines);
  };
  await assert.rejects(writeVerdicts(b, ONE, found, [{ id: "50-0", settled: { ...accept("Bo"), verdict: "overturned", answer: "Feet." } }]), (error) => error instanceof AlreadyAnswered && /was accepted by Ada meanwhile/.test(error.message));
  assert.equal(recordIn(await b.read(), ONE).verdicts.get("50-0")?.verdict, "accepted");
});

describe("verdicts that cannot stand", () => {
  const found = ["50-0", "50-1"].map((id) => ({ id, at: T(0), question: "Metres?", chosen: "yes", others: [], why: "" })) as never;
  const pick = (id: string, by: string) => ({ id, settled: { verdict: "accepted" as const, at: T(1), by } });

  test("offline they are refused with nothing written; when the push fails, the lines are taken back and count nowhere later", async () => {
    const remote = memoryRecords(() => T(0));
    const [a, b] = [remote.machine("a"), remote.machine("b")];
    a.online = false;
    await assert.rejects(writeVerdicts(a, ONE, found, [pick("50-0", "Ada")]), WriteLater);
    a.online = true;
    await a.read("now");
    assert.deepEqual(remote.of(ONE), []);

    const append = a.append;
    a.append = async (lines) => {
      a.online = false;
      return append(lines);
    };
    await assert.rejects(writeVerdicts(a, ONE, found, [pick("50-0", "Ada")]), WriteLater);
    a.append = append;
    a.online = true;
    await a.read("now");
    assert.deepEqual(remote.of(ONE).map((line) => line.kind), ["accepted", "unsettled"]);
    // Nobody's: the other machine can settle it, and so can this one.
    assert.equal((await writeVerdicts(b, ONE, found, [pick("50-0", "Bo")])).verdicts.get("50-0")?.by, "Bo");
    assert.equal((await writeVerdicts(a, ONE, found, [pick("50-1", "Ada")])).verdicts.get("50-1")?.by, "Ada");
  });

  test("two sends at once on one machine: one stands whole, and the other is refused whole", async () => {
    const remote = memoryRecords(() => T(0));
    const a = remote.machine("a");
    const sent = await Promise.allSettled([
      writeVerdicts(a, ONE, found, [pick("50-0", "Ada")]),
      writeVerdicts(a, ONE, found, [pick("50-0", "Bo"), pick("50-1", "Bo")]),
    ]);
    assert.deepEqual(sent.map((each) => each.status), ["fulfilled", "rejected"]);
    assert.ok(sent[1]!.status === "rejected" && sent[1]!.reason instanceof AlreadyAnswered);
    const { verdicts } = recordIn(await a.read(), ONE);
    assert.deepEqual([...verdicts].map(([id, each]) => [id, each.by]), [["50-0", "Ada"]]);
  });
});

test("a listing also names the Items whose record changed, reads everything again when the cursor's state is not known, and loses no line written meanwhile", async () => {
  const remote = memoryRecords(() => T(0));
  const [a, b] = [remote.machine("a"), remote.machine("b")];
  const items = [work("1"), work("2")];
  const asked: (string | undefined)[] = [];
  let during: (() => Promise<unknown>) | undefined;
  const plain: WorkPort = {
    async listWork(since) {
      asked.push(since);
      await during?.();
      return since ? { items: [], cursor: "c2", unchanged: true } : { items, cursor: "c1" };
    },
    getWork: async (ref) => applyRecord({ ...items.find((each) => each.ref.id === ref.id)! }, recordIn(await b.read("none"), ref), true, 0),
  };
  const port = withRecords(plain, b, "github");
  const vote = (id: string, value: number) => besideHost(a, () => 0).votes.setVotes([{ item: { ...ONE, id }, vote: value }], "Ada");
  const first = await port.listWork();
  assert.equal(first.items.length, 2);
  const quiet = await port.listWork(first.cursor);
  assert.deepEqual([quiet.items, quiet.unchanged], [[], true]);
  await vote("2", 4);
  // Another vote lands while the host is read: it is in the next listing at the latest.
  during = async () => {
    during = undefined;
    await vote("1", 5);
    await b.read("now");
  };
  const second = await port.listWork(quiet.cursor);
  assert.deepEqual([second.items.map((item) => [item.ref.id, item.vote]), second.unchanged], [[["2", 4]], undefined]);
  assert.deepEqual((await port.listWork(second.cursor)).items.map((item) => [item.ref.id, item.vote]), [["1", 5]]);
  assert.equal((await port.listWork(JSON.stringify({ host: "c1", records: "gone" }))).items.length, 2);
  assert.deepEqual(asked, [undefined, "c1", "c2", "c2", undefined]);
});

test("a record's path names its host and issue; a ref that is no plain name has none", () => {
  assert.equal(recordFile({ host: "jira", kind: "work", id: "DEMO-7" }), "records/jira/DEMO-7.jsonl");
  assert.deepEqual(recordOf("records/jira/DEMO-7.jsonl"), { host: "jira", id: "DEMO-7" });
  assert.equal(recordFile({ host: "github", kind: "work", id: "../1" }), null);
  assert.equal(recordOf("records/github/a/1.jsonl"), null);
});
