// The log of an Item whose host Scope Soup may not write to (src/hosts/localLog.ts, #551), and what the orchestrator reads from it: the lines go to this machine's records or the Item's own log,
// the Item reads back with them, and the host gets no write. GitHub and Jira (Cloud and Data Center) over their fakes; synthetic data.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LogRecord, Ref, WorkItem } from "../model/types.ts";
import type { Host } from "../ports/host.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { createGitHubHost } from "../hosts/github/index.ts";
import { writable } from "../hosts/jira/testHost.ts";
import { readyItems } from "./candidates.ts";
import { parkedOf } from "./jobs.ts";
import { jobFromHost, askedWhileWritesOff } from "./recover.ts";
import { logInRecords, logLinesOnly, readBeforeWritesSwitched, withLogLines } from "../hosts/localLog.ts";
import { memoryRecords } from "../hosts/memoryRecords.ts";
import { foldRecord } from "../hosts/records.ts";

const AGENT = { who: "scopesoup", agent: true };
const ADA = { who: "Ada", agent: false };
const T = (minutes: number): string => new Date(Date.parse("2026-11-22T09:00:00Z") + minutes * 60_000).toISOString();
const SHA = "a".repeat(40);

/** `on`: the same project once writes are on. */
interface World { host: Host; on(): Host; item: Ref; writes(): string[] }

const worlds: Record<string, () => World> = {
  GitHub() {
    const fake = fakeIssues("harbour/tides", [1]);
    const records = memoryRecords().machine("laptop-a");
    const made = createGitHubHost({ token: "test-token", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: false, conventions: true, records });
    const on = (): Host => createGitHubHost({ token: "test-token", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records });
    return { host: logInRecords(made, records), on, item: { host: "github", kind: "work", id: "1" }, writes: () => fake.calls.filter((call) => !call.startsWith("GET ") && !call.includes("graphql")) };
  },
  ...Object.fromEntries((["cloud", "datacenter"] as const).map((deployment) => [`Jira ${deployment}`, (): World => {
    const { fake, records, another, ref } = writable(deployment);
    const own = records.machine("laptop-a");
    return { host: logInRecords(another("laptop-a", { allowWrites: false, records: own }), own), on: () => another("laptop-a", { records: own }), item: ref("DEMO-1"), writes: () => fake.calls.filter((call) => call.method !== "GET" && !/search/.test(call.path)).map((call) => `${call.method} ${call.path}`) };
  }])),
};

for (const [name, make] of Object.entries(worlds)) {
  describe(`${name} with writes off`, () => {
    test("the write port only adds log lines", () => {
      const { host } = make();
      assert.deepEqual(Object.keys(host.write!).sort(), ["appendLog", "appendLogs"]);
      assert.equal(host.info.logOnly, true);
      assert.equal(host.info.machine, "laptop-a");
    });

    test("a question, its answer, a decision with its verdict, a session and a merge read back as the Item's; the host gets no write", async () => {
      const { host, item, writes } = make();
      const before = (await host.work!.getWork(item))!;
      const read = async (): Promise<WorkItem> => (await host.work!.getWork(item))!;
      await host.write!.appendLog!(item, { kind: "question", by: AGENT, at: T(1), fields: { question: "Metres?", options: [], parked: "needs-decision", set: "1@x" } });
      const asked = await read();
      assert.deepEqual([asked.needsDecision, asked.openQuestions?.map((each) => each.question)], [true, ["Metres?"]]);
      await host.write!.appendLogs!(item, [
        { kind: "answer", by: ADA, at: T(2), fields: { answer: "yes", to: T(1), toSet: "1@x", toQuestion: "Metres?" } },
        { kind: "assumption", by: AGENT, at: T(3), fields: { assumption: "Which name? tide", decisions: [{ question: "Which name?", chosen: "tide", others: ["wave"], why: "it is short" }] } },
        { kind: "session", by: AGENT, at: T(4), fields: { role: "implement", outcome: "succeeded", summary: "Built it." } },
        { kind: "revision", by: AGENT, at: T(5), fields: { sha: SHA, branch: "scopesoup/1" } },
      ]);
      const built = await read();
      assert.deepEqual([built.needsDecision, built.openQuestions, built.assumptions?.length], [undefined, undefined, 1]);
      assert.deepEqual(built.log?.map((line) => line.kind), ["question", "answer", "assumption", "session", "revision"]);
      await host.write!.appendLog!(item, { kind: "accepted", by: ADA, at: T(6), fields: { to: T(3), n: 0 } });
      await host.write!.appendLog!(item, { kind: "merged", by: AGENT, at: T(7), fields: { sha: SHA, target: "main" } });
      const merged = await read();
      assert.ok(merged.assumptions?.[0]?.settled, "accepted");
      assert.deepEqual([merged.merged?.sha, merged.merged?.reopened], [SHA, undefined]);
      // It stays as the host has it: a person closes it there.
      assert.deepEqual([merged.state, merged.hostState, merged.title, merged.body], [before.state, before.hostState, before.title, before.body]);
      assert.deepEqual(writes(), []);
      // The list says the same.
      const listed = (await host.work!.listWork()).items.find((each) => each.ref.id === item.id);
      assert.deepEqual(listed?.log, merged.log);
    });

    test("merged and still open there: not started again, with the store lost, and with writes on since", async () => {
      const { host, on, item } = make();
      await host.write!.appendLogs!(item, [
        { kind: "revision", by: AGENT, at: T(1), fields: { sha: SHA, branch: `scopesoup/${item.id}` } },
        { kind: "merged", by: AGENT, at: T(2), fields: { sha: SHA, target: "main" } },
      ]);
      for (const from of [host, on()]) {
        const read = { ...(await from.work!.getWork(item))!, state: "todo" as const };
        const { ready, held } = readyItems([read], [], {}, T(3));
        assert.deepEqual([ready.length, held[0]?.reason], [0, "its change is merged; waiting for the host to close the item"]);
      }
    });

    test("once writes are on, an open question in the log still parks the Item, until it went on", async () => {
      const { host, on, item } = make();
      await host.write!.appendLogs!(item, [
        { kind: "question", by: AGENT, at: T(1), fields: { question: "Metres?", options: ["yes", "no"], parked: "needs-decision", set: `1@${T(1)}` } },
        { kind: "session", by: AGENT, at: T(1), fields: { role: "triage", outcome: "succeeded", summary: "One question." } },
      ]);
      const read = (await on().work!.getWork(item))!;
      assert.equal(read.log, undefined);
      const parked = parkedOf(jobFromHost(read)!);
      assert.deepEqual([parked?.as, parked?.reason, parked?.questions], ["needs-decision", "Metres?", undefined]);
      await on().write!.logLine!(item, { kind: "session", fields: { role: "triage", outcome: "succeeded", summary: "Fine.", next: "implement" } });
      assert.equal(askedWhileWritesOff((await on().work!.getWork(item))!), undefined);
    });

    test("once writes are on, a decision in the log can still be settled, and stays settled when they are off again", async () => {
      const { host, on, item } = make();
      await host.write!.appendLog!(item, { kind: "assumption", by: AGENT, at: T(1), fields: { decisions: [{ question: "Which name?", chosen: "tide", others: [], why: "" }, { question: "Which port?", chosen: "80", others: [], why: "" }] } });
      const open = (await on().work!.getWork(item))!.assumptions!;
      assert.deepEqual(open.map((each) => [each.question, each.settled]), [["Which name?", undefined], ["Which port?", undefined]]);
      await on().write!.settleAssumptions!(item, [{ id: open[0]!.id, settled: { verdict: "accepted", at: T(2), by: "Ada" } }]);
      for (const from of [on(), host]) {
        const read = (await from.work!.getWork(item))!;
        assert.deepEqual(read.assumptions!.map((each) => each.settled?.verdict), ["accepted", undefined], from.info.logOnly ? "writes off" : "writes on");
      }
    });

    test("the first pass after a switch reads every issue again", async () => {
      const { host, on, item } = make();
      await host.write!.appendLog!(item, { kind: "session", by: AGENT, at: T(1), fields: { role: "triage", outcome: "succeeded", summary: "Fine." } });
      const off = { ...(await host.work!.getWork(item))!, state: "todo" as const };
      const now = { ...(await on().work!.getWork(item))!, state: "todo" as const };
      assert.deepEqual([readBeforeWritesSwitched(host, [off]), readBeforeWritesSwitched(on(), [off]), readBeforeWritesSwitched(host, [now]), readBeforeWritesSwitched(on(), [now])], [false, true, true, false]);
    });

    test("a line owed from an earlier time is written once", async () => {
      const { host, item } = make();
      const line = { kind: "session", by: AGENT, at: T(1), fields: { role: "triage", outcome: "succeeded" } };
      await host.write!.appendLog!(item, line);
      await host.write!.appendLog!(item, line);
      assert.deepEqual((await host.work!.getWork(item))!.log?.map((each) => each.at), [T(1)]);
    });
  });
}

test("a host with no log of its own is refused, and one with writes on keeps nothing but the log lines", async () => {
  const { host } = writable("cloud");
  assert.throws(() => logLinesOnly({ ...host, write: undefined } as Host), /keeps no log Scope Soup can write/);
  await assert.rejects(worlds.GitHub!().host.write!.appendLog!({ host: "jira", kind: "work", id: "DEMO-1" }, { kind: "session", by: AGENT, fields: {} }), /is not an item of github/);
});

test("a question asked in a comment while writes were on stays open until a line answers it", () => {
  const item: WorkItem = {
    ref: { host: "github", kind: "work", id: "1" }, title: "Tides", state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: T(0),
    needsDecision: true, openQuestions: [{ id: "c1", at: T(1), by: AGENT, question: "Metres?", options: [] }],
  };
  const line = (minutes: number, kind: string, fields: Record<string, unknown>, by = AGENT): LogRecord => ({ at: T(minutes), by: { ...by, machine: "laptop-a" }, kind, fields });
  const session = line(2, "session", { role: "triage", outcome: "succeeded" });
  assert.deepEqual([withLogLines(item, [session]).needsDecision, withLogLines(item, [session]).openQuestions?.length], [true, 1]);
  const answered = withLogLines(item, [session, line(3, "answer", { answer: "yes", to: T(1) }, ADA)]);
  assert.deepEqual([answered.needsDecision, answered.openQuestions], [undefined, undefined]);
  assert.equal(withLogLines(item, []), item);
});

test("a new revision after the merge opens the change again in the record", () => {
  const line = (minutes: number, kind: string, sha: string): LogRecord => ({ at: T(minutes), by: { ...AGENT, machine: "laptop-a" }, kind, fields: { sha } });
  const item: Ref = { host: "github", kind: "work", id: "1" };
  assert.deepEqual(foldRecord(item, [line(1, "revision", SHA), line(2, "merged", SHA)]).merged, { sha: SHA, target: "main", at: T(2) });
  assert.equal(foldRecord(item, [line(1, "merged", SHA), line(2, "revision", "b".repeat(40))]).merged, undefined);
});
