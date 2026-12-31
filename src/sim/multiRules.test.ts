// Rules across machines (multiRules.ts) built by hand: the bad state, to show the rule fires, and the state next to it that is right.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkItem } from "../model/types.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { atStep } from "../orchestrator/jobs.ts";
import { reachedSince } from "./multi.ts";
import type { MachineObs, MultiObs } from "./multiRules.ts";
import { MULTI_RULES, noteTexts } from "./multiRules.ts";
import { WRAP_UP } from "../orchestrator/tick.ts";
import type { Ledger, Request } from "./world.ts";

const T0 = Date.parse("2026-11-18T10:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
const ref = { host: "metaBranch", kind: "work", id: "A-1" } as const;
const KEY = "metaBranch:work:A-1";

function ledger(over: Partial<Ledger> = {}): Ledger {
  return { requests: [], closesAsked: new Map(), duplicatesClosed: new Map(), texts: new Map(), ended: [], answers: [], asksInFair: new Map(), skipped: 0, seen: new Map(), ...over };
}

const item: WorkItem = { ref, title: "Item 1", state: "todo", hostState: "todo", labels: [], blockedBy: [], openChildren: 0, updatedAt: iso(0) };

const parked: Job = {
  item: ref, workspace: "w", branch: "scopesoup/A-1", failures: 0, fixRounds: 0, startedAt: iso(0),
  at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Which one?", at: iso(1) } },
};
const waiting: Job = { ...parked, at: atStep("implement") };

function machine(name: string, over: Partial<MachineObs> = {}): MachineObs {
  return { name, items: [item], answers: [], live: [], events: [], ledger: ledger(), started: [], now: T0 + 2 * 60_000, down: false, jobs: {}, onlineTicks: 0, branches: new Map(), contains: (a, d) => a === d, main: "m".repeat(40), syncedAt: 0, blockers: {}, owing: [], owesJobLines: [], ...over };
}

const line = (minutes: number, machine: string, kind: string, fields: Record<string, unknown> = {}): string =>
  JSON.stringify({ at: iso(minutes), by: { who: "scopesoup", machine, agent: true }, kind, ...fields });
const claimed = (minutes: number, machine: string): string => line(minutes, machine, "claimed", { until: iso(minutes + 120) });

function obs(machines: MachineObs[], log: string[], step = 1): MultiObs {
  return { step, final: false, machines, remote: new Map([["A-1", { itemMd: "", log: log.join("\n") }]]), requestLines: [], picks: [], filed: [], newestWork: new Map() };
}

const started = (step: number) => ({ step, request: { role: "triage" as const, subject: ref, attempt: 1, workspace: "w", branch: "scopesoup/A-1", vars: {} } });

/** Runs M9 over the observations in order with one memo, and returns the first thing it says is wrong. */
function fires(...steps: MultiObs[]): string | null {
  return firesOf("M9", ...steps);
}

function firesOf(id: string, ...steps: MultiObs[]): string | null {
  const rule = MULTI_RULES.find((each) => each.id === id)!;
  const memo = {};
  for (const o of steps) {
    const found = rule.check(o, memo);
    if (found) return found;
  }
  return null;
}

describe("M9: a wait for answers belongs to no machine, and one machine goes on after the answer (#271)", () => {
  it("holds while the line that lets it go waits in the machine's clone, and fires when none does (#589)", () => {
    const log = [claimed(0, "laptop-b"), line(1, "laptop-b", "question", { question: "Which one?", set: "1" })];
    const b = (ticks: number, letGo: string[]) => machine("laptop-b", { jobs: { [KEY]: parked }, onlineTicks: ticks, letGo });
    assert.equal(fires(obs([b(3, [KEY])], log), obs([b(4, [KEY])], log), obs([b(9, [KEY])], log)), null);
    assert.match(fires(obs([b(3, [KEY])], log), obs([b(4, [])], log), obs([b(5, [])], log)) ?? "", /A-1 only waits for a person's answers on laptop-b/);
    assert.match(fires(obs([b(3, ["metaBranch:work:A-2"])], log), obs([b(4, ["metaBranch:work:A-2"])], log)) ?? "", /A-1 only waits/, "another Item's line excuses nothing");
  });

  it("fires when a machine keeps its claim on a job that only waits for answers once it ticked online since", () => {
    const log = [claimed(0, "laptop-b"), line(1, "laptop-b", "question", { question: "Which one?", set: "1" })];
    const b = (ticks: number) => machine("laptop-b", { jobs: { [KEY]: parked }, onlineTicks: ticks });
    assert.equal(fires(obs([machine("laptop-a"), b(3)], log)), null, "the tick that parked may not have let it go yet");
    assert.match(fires(obs([machine("laptop-a"), b(3)], log), obs([machine("laptop-a"), b(4)], log)) ?? "", /A-1 only waits for a person's answers on laptop-b/);
  });

  it("holds when the park let the claim go, while offline, and for a change in the merge queue", () => {
    const released = [claimed(0, "laptop-b"), line(1, "laptop-b", "question", { question: "Which one?", set: "1" }), line(1, "laptop-b", "released")];
    const b = (ticks: number, over: Partial<MachineObs> = {}) => machine("laptop-b", { jobs: { [KEY]: parked }, onlineTicks: ticks, ...over });
    assert.equal(fires(obs([b(3)], released), obs([b(4)], released)), null);
    const held = [claimed(0, "laptop-b")];
    assert.equal(fires(obs([b(3, { down: true })], held), obs([b(4, { down: true })], held)), null);
    const queued: Job = { ...parked, at: { kind: "parked", step: "review", parked: { as: "queued", reason: "In the queue.", at: iso(1) } } };
    assert.equal(fires(obs([b(3, { jobs: { [KEY]: queued } })], held), obs([b(4, { jobs: { [KEY]: queued } })], held)), null);
    // A person's review of the approved change keeps the claim, as the hand-over it comes before does (#462, #482).
    const review: Job = { ...parked, at: { kind: "parked", step: "review", parked: { as: "needs-review", reason: "Review it.", at: iso(1) } } };
    assert.equal(fires(obs([b(3, { jobs: { [KEY]: review } })], held), obs([b(4, { jobs: { [KEY]: review } })], held)), null);
  });

  it("counts no line a machine wrote before the person's answer that the same push brought, and one after it (#589)", () => {
    const asked = line(1, "laptop-b", "question", { question: "Which one?", set: "1" });
    const answer = JSON.stringify({ at: iso(2), by: { who: "robin", machine: "laptop-b", agent: false }, kind: "answer", answer: "This one.", toSet: "1" });
    const next = line(3, "laptop-b", "question", { question: "And then?", set: "2" });
    const b = machine("laptop-b", { jobs: { [KEY]: waiting }, ledger: ledger({ answers: [{ step: 2, item: KEY, text: "This one." }] }) });
    const c = (step?: number) => machine("laptop-c", step ? { started: [{ step, request: { role: "triage", subject: ref, attempt: 1, workspace: "w", branch: "scopesoup/A-1", vars: {} } }] } : {});
    const run = (log: string[]) => fires(obs([b, c()], [], 1), obs([b, c()], log, 2), obs([b, c(3)], log, 3));
    assert.equal(run([asked, answer]), null, "laptop-c is the first to go on");
    const edited = JSON.stringify({ at: iso(2), by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", changed: ["title"] });
    assert.match(run([asked, edited]) ?? "", /laptop-b went on/, "an edit of the title is no input");
    assert.match(run([asked, answer, next]) ?? "", /A-1: laptop-b went on after the last person's input on it \(step 2\), and laptop-c started a triage session on it too, at step 3/);
  });

  it("holds when a machine drops the session it started before a restart made offline was shared, and fires when it goes on with it (#651)", () => {
    const restart = JSON.stringify({ at: iso(1), by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", changed: ["work"], restart: "triage" });
    const move: Request = { step: 1, path: "/api/item/move", body: { to: "triage" }, item: "A-1", status: 200, response: {} };
    const a = (steps: number[], over: Partial<MachineObs> = {}) => machine("laptop-a", { started: steps.map(started), jobs: { [KEY]: waiting }, ...over });
    const b = (...steps: number[]) => machine("laptop-b", { ledger: ledger({ requests: [move] }), started: steps.map(started) });
    const takes = claimed(2, "laptop-a");
    const drops = line(4, "laptop-a", "released");
    const own = claimed(5, "laptop-b");
    const run = (log: string[], steps = [2], over: Partial<MachineObs> = {}) =>
      fires(obs([a([]), b()], [], 1), obs([a([2]), b()], [takes], 2), obs([a([2]), b()], [takes, restart], 3), obs([a(steps, over), b()], [takes, restart, ...log], 4), obs([a(steps, over), b(5)], [takes, restart, ...log, own], 5));
    const wrong = /A-1: laptop-a went on after the last person's input on it \(step 1\), and laptop-b started a triage session on it too, at step 5/;
    assert.equal(run([drops]), null);
    assert.match(run([]) ?? "", wrong, "it still holds the Item");
    assert.match(run([drops], [2], { live: [KEY] }) ?? "", wrong, "its session still runs");
    assert.match(run([line(4, "laptop-a", "session", { role: "triage", outcome: "succeeded" }), drops]) ?? "", wrong, "it took the result");
    assert.match(run([drops], [2, 4]) ?? "", wrong, "it started again once the restart was shared");
    assert.match(fires(obs([a([]), b()], [], 1), obs([a([]), b()], [restart], 2), obs([a([3]), b()], [restart, takes], 3), obs([a([3]), b(5)], [restart, takes, drops, own], 5)) ?? "", wrong, "the restart was shared before it started");
  });

  it("fires for a machine that knew of the restart when it started, whatever reaches the remote later (#665)", () => {
    const restart = (on: string, minutes: number) => JSON.stringify({ at: iso(minutes), by: { who: "robin", machine: on, agent: false }, kind: "edited", changed: ["work"], restart: "triage" });
    const move = (step: number): Request => ({ step, path: "/api/item/move", body: { to: "triage" }, item: "A-1", status: 200, response: {} });
    const at = (name: string, steps: number[], over: Partial<MachineObs> = {}) => machine(name, { started: steps.map(started), jobs: { [KEY]: waiting }, ...over });
    const takes = claimed(2, "laptop-a");
    const drops = line(5, "laptop-a", "released");
    const own = claimed(6, "laptop-b");
    // The restart was made on the machine that starts on it, offline.
    const here = { ledger: ledger({ requests: [move(1)] }) };
    assert.match(fires(
      obs([at("laptop-a", [], here), at("laptop-b", [])], [], 1), obs([at("laptop-a", [2], here), at("laptop-b", [])], [], 2),
      obs([at("laptop-a", [2], here), at("laptop-b", [])], [restart("laptop-a", 1), takes], 3), obs([at("laptop-a", [2], here), at("laptop-b", [])], [restart("laptop-a", 1), takes, drops], 5),
      obs([at("laptop-a", [2], here), at("laptop-b", [6])], [restart("laptop-a", 1), takes, drops, own], 6),
    ) ?? "", /A-1: laptop-a went on after the last person's input on it \(step 1\), and laptop-b started/);
    // The restart was shared before laptop-a started; what comes later is an older answer from a third machine.
    const there = { ledger: ledger({ requests: [move(2)] }) };
    const older = JSON.stringify({ at: iso(1), by: { who: "robin", machine: "laptop-c", agent: false }, kind: "answer", answer: "This one.", toSet: "1" });
    const c = at("laptop-c", [], { ledger: ledger({ answers: [{ step: 1, item: KEY, text: "This one." }] }) });
    const log = [restart("laptop-b", 2), takes];
    assert.match(fires(
      obs([at("laptop-a", []), at("laptop-b", []), c], [], 1), obs([at("laptop-a", []), at("laptop-b", [], there), c], [log[0]!], 2),
      obs([at("laptop-a", [3]), at("laptop-b", [], there), c], log, 3), obs([at("laptop-a", [3]), at("laptop-b", [], there), c], [...log, older], 4),
      obs([at("laptop-a", [3]), at("laptop-b", [], there), c], [...log, older, drops], 5), obs([at("laptop-a", [3]), at("laptop-b", [6], there), c], [...log, older, drops, own], 6),
    ) ?? "", /A-1: laptop-a went on after the last person's input on it \(step 2\), and laptop-b started/);
  });

  it("counts no question about a closed Item's branch as going on, and any other question it does (#589)", () => {
    const both = [machine("laptop-a", { jobs: { [KEY]: waiting } }), machine("laptop-b")];
    const first = [claimed(0, "laptop-a"), line(1, "laptop-a", "session", { role: "triage", outcome: "succeeded" })];
    const asks = (fields: Record<string, unknown>) => fires(obs(both, first, 1), obs(both, [...first, line(2, "laptop-b", "question", { question: "Delete the work, or keep it?", ...fields })], 2));
    assert.equal(asks({ branch: "scopesoup/A-1", commits: 1 }), null);
    assert.match(asks({ set: "1" }) ?? "", /A-1: laptop-a went on .* laptop-b wrote a question line/);
  });

  it("on GitHub reads the claim from the record, and a person's edit or answer there, whose line names Scope Soup, is no machine going on (#543)", () => {
    const here = { ...ref, host: "github", id: "7" };
    const key = "github:work:7";
    const at = (o: MultiObs): MultiObs => ({ ...o, host: "github", remote: new Map([["7", o.remote.get("A-1")!]]) });
    const b = (ticks: number) => machine("laptop-b", { jobs: { [key]: { ...parked, item: here } }, onlineTicks: ticks });
    const held = [claimed(0, "laptop-b")];
    assert.match(fires(at(obs([b(3)], held)), at(obs([b(4)], held))) ?? "", /7 only waits for a person's answers on laptop-b/);
    const then = (kind: string, fields: Record<string, unknown>): string | null => {
      const first = [claimed(0, "laptop-a"), line(1, "laptop-a", "edited", { changed: ["blockedBy"], via: "triage" })];
      const both = [machine("laptop-a", { jobs: { [key]: { ...waiting, item: here } } }), machine("laptop-b")];
      return fires(at(obs(both, first, 1)), at(obs(both, [...first, line(2, "laptop-b", kind, fields)], 2)));
    };
    assert.equal(then("edited", { changed: ["lane"], via: "board" }), null);
    assert.equal(then("answered", { answers: [] }), null);
    assert.match(then("edited", { changed: ["blockedBy"], via: "triage" }) ?? "", /7: laptop-a went on .* laptop-b/);
  });

  it("fires when a second machine goes on after the same answer while the first still holds the Item", () => {
    // laptop-b parked and let go; laptop-a rebuilt the wait from the log. A person answers; laptop-a wins the claim and starts. Then
    // laptop-a parks again and lets go, and laptop-b, which read the old answer, takes the claim and starts its stale job too.
    const answered = ledger({ answers: [{ step: 2, item: KEY, text: "This one." }] });
    const log = [claimed(0, "laptop-b"), line(1, "laptop-b", "released"), claimed(3, "laptop-a")];
    const first = obs([machine("laptop-a", { ledger: answered, started: [started(3)], jobs: { [KEY]: waiting } }), machine("laptop-b", { jobs: { [KEY]: waiting } })], log, 3);
    const relog = [...log, line(4, "laptop-a", "question", { question: "And now?", set: "2" }), line(4, "laptop-a", "released"), claimed(5, "laptop-b")];
    const second = obs([machine("laptop-a", { ledger: answered, started: [started(3)], jobs: { [KEY]: parked } }), machine("laptop-b", { started: [started(5)], jobs: { [KEY]: waiting } })], relog, 5);
    assert.match(fires(first, second) ?? "", /laptop-a went on after the last person's input on it \(step 2\), and laptop-b started a triage session on it too/);
  });

  it("fires when a second machine writes to the Item's log after the same input (a hand-over's merge), and an edit is no new input", () => {
    const answered = ledger({ answers: [{ step: 2, item: KEY, text: "Try again." }] });
    const log = [claimed(3, "laptop-a")];
    const first = obs([machine("laptop-a", { ledger: answered, started: [started(3)], jobs: { [KEY]: waiting } }), machine("laptop-b", { jobs: { [KEY]: waiting } })], log, 3);
    const edited = ledger({ requests: [{ step: 4, path: "/api/item/edit", body: {}, status: 200, response: {}, item: "A-1" }] });
    const merged = obs([machine("laptop-a", { ledger: answered, started: [started(3)], jobs: { [KEY]: waiting } }), machine("laptop-b", { ledger: edited, jobs: { [KEY]: waiting } })], [...log, line(5, "laptop-b", "merged", { sha: "a".repeat(40) })], 5);
    assert.match(fires(first, merged) ?? "", /laptop-a went on after the last person's input on it \(step 2\), and laptop-b wrote a merged line on it too/);
  });

  it("does not count an answer line that ends a question of that machine's as going on (#390)", () => {
    const input = ledger({ answers: [{ step: 2, item: KEY, text: "Go on." }] });
    const run = (asker: string, wrote: string) => {
      const asked = [line(1, asker, "question", { question: "Split it?", set: "1" })];
      const log = [...asked, wrote];
      const a = machine("laptop-a", { jobs: { [KEY]: waiting }, ledger: input });
      return fires(obs([{ ...a, ledger: ledger() }, machine("laptop-b")], asked, 1), obs([a, machine("laptop-b")], log, 2), obs([a, machine("laptop-b", { started: [started(3)], jobs: { [KEY]: waiting } })], log, 3));
    };
    const end = line(2, "laptop-a", "answer", { answer: "Size set to medium: no longer held for a split.", to: iso(1) });
    assert.equal(run("laptop-a", end), null);
    assert.match(run("laptop-c", end) ?? "", /laptop-a went on .* laptop-b started/, "another machine's question");
    assert.match(run("laptop-a", line(2, "laptop-a", "revision", { sha: "a".repeat(40) })) ?? "", /laptop-a went on .* laptop-b started/);
  });

  it("counts a smaller size as a person's input only while the Item waits for a split (#390)", () => {
    const question = line(1, "laptop-a", "question", { question: "Triage: too large for one change.", set: "1" });
    const end = line(2, "laptop-a", "answer", { answer: "Split by hand.", to: iso(1) });
    const sized = ledger({ requests: [{ step: 4, path: "/api/item/scope", body: { size: "small" }, status: 200, response: {}, item: "A-1" }] });
    const at = (step: number, log: string[], a: Partial<MachineObs>, b: Partial<MachineObs> = {}) => obs([machine("laptop-a", { jobs: { [KEY]: waiting }, ...a }), machine("laptop-b", { jobs: { [KEY]: waiting }, ...b })], log, step);
    const run = (log: string[]) => fires(at(3, log, { started: [started(3)] }), at(4, log, { started: [started(3)], ledger: sized }), at(5, log, { started: [started(3)], ledger: sized }, { started: [started(5)] }));
    assert.equal(run([question]), null);
    assert.match(run([question, end]) ?? "", /laptop-a went on .* laptop-b started/);
  });

  it("holds when a person's input comes between, the first machine's claim ran out, or it let the Item go", () => {
    const once = ledger({ answers: [{ step: 2, item: KEY, text: "This one." }] });
    const twice = ledger({ answers: [...once.answers, { step: 4, item: KEY, text: "That one." }] });
    const log = [claimed(0, "laptop-a")];
    const a = (over: Partial<MachineObs> = {}) => machine("laptop-a", { ledger: once, started: [started(3)], jobs: { [KEY]: waiting }, ...over });
    const first = obs([a(), machine("laptop-b")], log, 3);
    const after = obs([a({ ledger: twice }), machine("laptop-b", { started: [started(5)] })], [...log, claimed(4, "laptop-b")], 5);
    assert.equal(fires(first, after), null, "an answer at step 4 is a new turn");
    const lapsed = obs([a(), machine("laptop-b", { started: [started(5)] })], [...log, claimed(130, "laptop-b")], 5);
    assert.equal(fires(first, lapsed), null, "laptop-a's claim ran out unrenewed");
    const gone = obs([a({ jobs: {} }), machine("laptop-b", { started: [started(5)] })], [...log, line(4, "laptop-a", "released"), claimed(5, "laptop-b")], 5);
    assert.equal(fires(first, gone), null, "laptop-a's triage found it blocked and let it go");
    const still = obs([a(), machine("laptop-b", { started: [started(5)] })], [...log, claimed(5, "laptop-b")], 5);
    assert.match(fires(first, still) ?? "", /laptop-b started a triage session on it too/);
  });
});

describe("M10: no work lost across machines (#271)", () => {
  const rule = MULTI_RULES.find((each) => each.id === "M10")!;
  const commits: Record<string, string[]> = { main: [], a1: ["main"], b1: ["main"], a2: ["a1"] };
  const contains = (ancestor: string, descendant: string): boolean => ancestor === descendant || (commits[descendant] ?? []).some((parent) => contains(ancestor, parent));
  const implement = (step: number) => ({ step, request: { role: "implement" as const, subject: ref, attempt: 1, workspace: "w", branch: "scopesoup/A-1", vars: {} } });
  const at = (machines: MachineObs[], newest: string): MultiObs => ({ ...obs(machines, []), newestWork: new Map([["scopesoup/A-1", newest]]) });
  const m = (name: string, head: string | undefined, started: ReturnType<typeof implement>[] = []): MachineObs =>
    machine(name, { started, contains, main: "main", branches: new Map(head ? [["scopesoup/A-1", head]] : []) });

  it("fires when a machine starts the implementor on a branch without the newest work another machine committed", () => {
    assert.match(rule.check(at([m("laptop-a", "a1"), m("laptop-b", "b1", [implement(5)])], "a1"), {}) ?? "", /laptop-b at step 5 starts on scopesoup\/A-1 at b1, which does not hold a1/);
    assert.match(rule.check(at([m("laptop-a", "a1"), m("laptop-b", undefined, [implement(5)])], "a1"), {}) ?? "", /at nothing/);
  });

  it("holds when the branch has that work, or main does", () => {
    assert.equal(rule.check(at([m("laptop-a", "a1"), m("laptop-b", "a2", [implement(5)])], "a1"), {}), null);
    assert.equal(rule.check(at([m("laptop-b", "b1", [implement(5)])], "main"), {}), null);
  });

  it("holds for a held implementor's wrap-up, and for work a person's Abandoned dropped (#282)", () => {
    const wrap = { step: 5, request: { ...implement(5).request, resume: "agent-1", message: WRAP_UP } };
    assert.equal(rule.check(at([m("laptop-a", "a1"), machine("laptop-b", { started: [wrap], contains, main: "main", branches: new Map([["scopesoup/A-1", "b1"]]) })], "a1"), {}), null);
    // laptop-a's work a1, never pushed, was dropped with the Item's job when a person abandoned it (as the meta remote reads); after a
    // reopen laptop-b starts fresh.
    const withState = (o: MultiObs, state: string, pushed?: string): MultiObs => ({ ...o, remote: new Map([["A-1", { itemMd: `---\nid: A-1\ntitle: Item 1\nstate: ${state}\n---\n`, log: "" }]]), ...(pushed ? { remoteBranches: new Map([["scopesoup/A-1", pushed]]) } : {}) });
    const memo = {};
    assert.equal(rule.check(withState(at([m("laptop-a", undefined), m("laptop-b", undefined)], "a1"), "abandoned"), memo), null);
    assert.equal(rule.check(withState(at([m("laptop-a", undefined), m("laptop-b", "b1", [implement(5)])], "a1"), "todo"), memo), null);
    assert.match(rule.check(at([m("laptop-a", undefined), m("laptop-b", "b1", [implement(5)])], "a1"), {}) ?? "", /does not hold a1/, "never abandoned");
    // Pushed before the abandon: the remote's branch has it, so the next session must start on it.
    const pushedMemo = {};
    rule.check(withState(at([m("laptop-a", undefined), m("laptop-b", undefined)], "a1"), "abandoned", "a1"), pushedMemo);
    assert.match(rule.check(withState(at([m("laptop-a", undefined), m("laptop-b", "b1", [implement(5)])], "a1"), "todo", "a1"), pushedMemo) ?? "", /does not hold a1/);
    // A machine that still reads the Item abandoned after the remote's reopen changes nothing: only the remote's state counts.
    const lagging = {};
    rule.check(withState(at([machine("laptop-a", { items: [{ ...item, state: "abandoned" }] }), m("laptop-b", undefined)], "a1"), "todo"), lagging);
    assert.match(rule.check(withState(at([m("laptop-a", undefined), m("laptop-b", "b1", [implement(5)])], "a1"), "todo"), lagging) ?? "", /does not hold a1/);
  });
});

// Found on seed 171: a machine let the Item go and claimed it again within one second, and was then off until that claim ran out.
it("M10 reads a release and a claim of the same second in the file's order (#437)", () => {
  const contains = (a: string, d: string): boolean => a === d;
  const run = { step: 5, request: { role: "implement" as const, subject: ref, attempt: 1, workspace: "w", branch: "scopesoup/A-1", vars: {} } };
  const check = (log: string[]): string | null => firesOf("M10", {
    ...obs([machine("laptop-a", { contains, main: "main" }), machine("laptop-b", { contains, main: "main", started: [run], branches: new Map([["scopesoup/A-1", "b1"]]) })], log),
    newestWork: new Map([["scopesoup/A-1", "a1"]]), newestOn: new Map([["scopesoup/A-1", "laptop-a"]]), remoteBranches: new Map(),
  });
  const released = line(0, "laptop-a", "released");
  assert.equal(check([released, claimed(0, "laptop-a"), claimed(121, "laptop-b")]), null, "its claim ran out with the work under way");
  assert.match(check([claimed(0, "laptop-a"), released, claimed(121, "laptop-b")]) ?? "", /does not hold a1/, "it let go, so it had to push first");
  assert.match(check([claimed(0, "laptop-a"), claimed(119, "laptop-b")]) ?? "", /does not hold a1/, "its claim still stood");
});

describe("M6: answers travel", () => {
  const rule = MULTI_RULES.find((each) => each.id === "M6")!;
  const answered = ledger({ answers: [{ step: 2, item: KEY, text: "This one." }] });
  const implement = (over: object = {}) => ({ step: 3, request: { role: "implement" as const, subject: ref, attempt: 1, workspace: "w", branch: "scopesoup/A-1", vars: {}, ...over } });

  it("holds while the answer is only in the clone of the machine it was given on, and fires for one there that was pushed (#589)", () => {
    const both = ledger({ answers: [{ step: 1, item: KEY, text: "Pushed." }, { step: 2, item: KEY, text: "This one." }] });
    const offline = machine("laptop-a", { ledger: both, down: true, waits: (a) => a.text === "This one." });
    const told = (vars: Record<string, string>) => rule.check(obs([offline, machine("laptop-b", { started: [implement({ vars })] })], []), {});
    assert.equal(told({ history: "Pushed." }), null);
    assert.match(told({}) ?? "", /not told the answer "Pushed."/);
    // Pushed since: the next session is told it.
    assert.match(rule.check(obs([{ ...offline, waits: () => false }, machine("laptop-b", { started: [implement({ vars: { history: "Pushed." } })] })], []), {}) ?? "", /not told the answer "This one."/);
  });

  it("fires when a session on another machine is not told the answer, and holds for a held implementor's wrap-up (#282)", () => {
    assert.match(rule.check(obs([machine("laptop-a", { ledger: answered }), machine("laptop-b", { started: [implement()] })], []), {}) ?? "", /not told the answer "This one."/);
    assert.equal(rule.check(obs([machine("laptop-a", { ledger: answered }), machine("laptop-b", { started: [implement({ resume: "agent-1", message: WRAP_UP })] })], []), {}), null);
  });
});

describe("J2 across machines: a move made offline (#589)", () => {
  const moved = (step: number, shared: string): Request => ({ step, path: "/api/item/edit", body: { ref: KEY, lane: "todo" }, status: 200, response: { shared }, item: "A-1" });

  it("counts from the step it reached the remote, once: not before, and not for a later change of lane", () => {
    const offline = moved(5, "pending");
    const at = (since: number, now: number, reached = new Map([[offline, 20]])) => reachedSince([offline], reached, since, now);
    assert.deepEqual(at(12, 25), [offline], "another machine synced at 12, before the push");
    assert.deepEqual(at(3, 10, new Map([[offline, Infinity]])), [], "it still waits in the clone: nobody else can have read it");
    assert.deepEqual(at(20, 30), [], "read by an earlier sync: a move to To do since then has no person's move");
    const online = moved(5, "shared");
    assert.deepEqual([reachedSince([online], new Map(), 4, 9), reachedSince([online], new Map(), 5, 9)], [[online], []]);
  });
});

describe("M12: a move goes to the machine that holds the Item (#281)", () => {
  const holder = { actor: { id: "scopesoup@laptop-b", name: "scopesoup on laptop-b", bot: true }, until: iso(120) };
  const held = { ...item, holder };
  const moved = (status: number) => ledger({ requests: [{ step: 2, path: "/api/item/move", body: { ref: KEY, to: "todo" }, status, response: {}, item: "A-1" }] });

  it("fires when a board carries out a move itself while another machine's agent holds the Item, and holds when it asks that machine", () => {
    const before = obs([machine("laptop-a", { items: [held] }), machine("laptop-b")], [], 1);
    assert.match(firesOf("M12", before, obs([machine("laptop-a", { items: [held], ledger: moved(200) }), machine("laptop-b")], [], 2)) ?? "", /move to todo on laptop-a's board at step 2 was carried out there, while laptop-b's agent held a live claim/);
    assert.equal(firesOf("M12", before, obs([machine("laptop-a", { items: [held], ledger: moved(202) }), machine("laptop-b")], [], 2)), null);
    const free = obs([machine("laptop-a"), machine("laptop-b")], [], 1);
    assert.equal(firesOf("M12", free, obs([machine("laptop-a", { ledger: moved(200) }), machine("laptop-b")], [], 2)), null, "nobody held it");
  });
});

describe("M11: a To do or Triage move starts the Item again from triage on every machine (#271, #277)", () => {
  const start = (step: number, role: "triage" | "implement" | "review") => ({ step, request: { role, subject: ref, attempt: 1, workspace: "w", branch: "scopesoup/A-1", vars: {} } });
  const moved = (step: number, to = "todo", status = 200) => ledger({ requests: [{ step, path: "/api/item/move", body: { ref: KEY, to }, status, response: {}, item: "A-1" }] });

  it("fires when another machine starts the step the last session named after a person's To do move", () => {
    // laptop-a's person put A-1 back in To do; laptop-b, reading the Item's log again, starts the implement step it last named.
    const before = obs([machine("laptop-a", { ledger: moved(2) }), machine("laptop-b")], [], 2);
    const after = obs([machine("laptop-a", { ledger: moved(2) }), machine("laptop-b", { started: [start(4, "implement")] })], [], 4);
    assert.match(firesOf("M11", before, after) ?? "", /A-1 was put back in To do or Triage \(or started over\) by a person at step 2, and laptop-b started a implement session on it at step 4 with no triage since/);
  });

  it("counts a move made offline from when it reached the remote, and fires for a start after that (#589)", () => {
    const board = (at: number) => machine("laptop-a", { ledger: moved(2), reachedAt: () => at });
    const other = (step?: number) => machine("laptop-b", step ? { started: [start(step, "implement")] } : {});
    assert.equal(firesOf("M11", obs([board(Infinity), other()], [], 2), obs([board(Infinity), other(4)], [], 4)), null, "laptop-b cannot have read it");
    assert.match(firesOf("M11", obs([board(Infinity), other()], [], 2), obs([board(5), other()], [], 5), obs([board(5), other(7)], [], 7)) ?? "", /laptop-b started a implement session on it at step 7/);
  });

  it("counts a move made offline at once on the machine it was made on, and a triage there since (#589)", () => {
    const a = (at: number, ...starts: ReturnType<typeof start>[]) => machine("laptop-a", { ledger: moved(2), reachedAt: () => at, started: starts });
    const first = obs([a(Infinity)], [], 2);
    assert.match(firesOf("M11", first, obs([a(Infinity, start(4, "implement"))], [], 4)) ?? "", /laptop-a started a implement session on it at step 4/);
    assert.equal(firesOf("M11", first, obs([a(Infinity, start(4, "triage"))], [], 4), obs([a(9, start(4, "triage"))], [], 9), obs([a(9, start(4, "triage"), start(10, "implement"))], [], 10)), null);
    // A triage laptop-b started since ends the restart, though it had not read it; one from before does not.
    const b = (...starts: ReturnType<typeof start>[]) => machine("laptop-b", { started: starts });
    const later = (triage: number) => firesOf("M11", obs([a(Infinity), b(...(triage < 2 ? [start(triage, "triage")] : []))], [], 2), obs([a(Infinity), b(start(triage, "triage"))], [], 4), obs([a(9), b(start(triage, "triage"))], [], 9), obs([a(9), b(start(triage, "triage"), start(10, "implement"))], [], 10));
    assert.equal(later(4), null);
    assert.match(later(1) ?? "", /laptop-b started a implement session on it at step 10/);
  });

  it("is behind an answer given offline only once that reached the remote (#589)", () => {
    const given = { step: 3, path: "/api/answer", body: { ref: KEY, answer: "Go on." }, status: 200, response: {}, item: "A-1" };
    const c = (at: number, ledgers: Partial<Ledger>) => machine("laptop-c", { ledger: ledger({ answers: [{ step: 3, item: KEY, text: "Go on." }], ...ledgers }), reachedAt: () => at });
    const run = (at: number, over: Partial<Ledger> = { requests: [given] }) => firesOf("M11", obs([machine("laptop-a", { ledger: moved(2) }), machine("laptop-b")], [], 2), obs([machine("laptop-a", { ledger: moved(2) }), machine("laptop-b", { started: [start(5, "implement")] }), c(at, over)], [], 5));
    assert.match(run(Infinity) ?? "", /laptop-b started a implement session on it at step 5/);
    assert.equal(run(4), null);
  });

  it("fires for a Triage move too", () => {
    const toTriage = obs([machine("laptop-a", { ledger: moved(2, "triage") }), machine("laptop-b", { started: [start(4, "implement")] })], [], 4);
    assert.match(firesOf("M11", obs([machine("laptop-a", { ledger: moved(2, "triage") }), machine("laptop-b")], [], 2), toTriage) ?? "", /laptop-b started a implement session on it at step 4 with no triage since/);
  });

  it("holds after a triage since, a person's later input or hand-back, or a To do made while another machine's agent held the Item", () => {
    const a = (over: Partial<MachineObs> = {}) => machine("laptop-a", { ledger: moved(2), ...over });
    const first = obs([a(), machine("laptop-b")], [], 2);
    const triaged = obs([a(), machine("laptop-b", { started: [start(3, "triage"), start(4, "implement")] })], [], 4);
    assert.equal(firesOf("M11", first, triaged), null, "a triage ran since");
    const answered = obs([a({ ledger: ledger({ ...moved(2), answers: [{ step: 3, item: KEY, text: "Go on." }] }) }), machine("laptop-b", { started: [start(4, "implement")] })], [], 4);
    assert.equal(firesOf("M11", first, answered), null, "a person answered since");
    const handedBack = ledger({ requests: [...moved(2).requests, { step: 3, path: "/api/item/handback", body: { id: "A-1" }, status: 200, response: {}, item: "A-1" }] });
    const reviewed = obs([a({ ledger: handedBack }), machine("laptop-b", { started: [start(4, "review")] })], [], 4);
    assert.equal(firesOf("M11", obs([a({ ledger: handedBack }), machine("laptop-b")], [], 2), reviewed), null, "a person handed it back since");
    const held = [claimed(0, "laptop-b")];
    const stale = obs([a(), machine("laptop-b")], held, 2);
    assert.equal(firesOf("M11", stale, obs([a(), machine("laptop-b", { started: [start(4, "review")] })], held, 4)), null, "laptop-a's board acted on a stale job while laptop-b held the Item");
  });
});

describe("M7: Items with no person's request", () => {
  it("lets one session's drafts appear together, and fires for as many Items that are none (#665)", () => {
    const created = (agent: boolean, draft?: string) => JSON.stringify({ at: iso(1), by: { who: "scopesoup", machine: "laptop-a", agent }, kind: "created", ...(draft ? { draft, proposedBy: KEY, role: "triage" } : {}) });
    const grown = (...logs: string[]): MultiObs => ({ ...obs([machine("laptop-a")], [], 2), remote: new Map([["A-1", { itemMd: "", log: "" }], ...logs.map((log, i) => [`DA-${i + 1}`, { itemMd: "", log }] as const)]) });
    const run = (...logs: string[]) => firesOf("M7", obs([machine("laptop-a")], [], 1), grown(...logs));
    assert.equal(run(created(true, "ab1"), created(true, "ab2"), created(true, "ab3")), null);
    assert.match(run(created(true), created(true)) ?? "", /2 Item\(s\) appeared on the meta remote with no person's request/);
    assert.match(run(created(true, "ab1"), created(true), created(false, "ab2")) ?? "", /2 Item\(s\) appeared/);
  });
});

describe("M5 and a text changed on two machines (#589)", () => {
  const md = (body: string): string => `---\nid: A-1\ntitle: Item 1\nstate: todo\n---\n\n${body}\n`;
  const wrote = (body: string) => ({ texts: new Map([[KEY, { title: "Item 1", body }]]) });
  const end = (body: string, aside: string[], machines: MachineObs[]): MultiObs =>
    ({ ...obs(machines, [], 9), final: true, remote: new Map([["A-1", { itemMd: md(body), log: "", ...(aside.length > 0 ? { aside: new Map(aside.map((text, i) => [`item.conflict-${i}.md`, md(text)])) } : {}) }]]) });
  const check = (o: MultiObs, before: MachineObs[] = []) => {
    const memo = {};
    if (before.length > 0) noteTexts(obs(before, [], 1), memo);
    noteTexts(o, memo);
    return MULTI_RULES.find((rule) => rule.id === "M5")!.check(o, memo);
  };

  it("fires at the end also while the last text is put aside: the fair rounds settle every conflict", () => {
    const b = machine("laptop-b", { ledger: ledger(wrote("Mine.")) });
    assert.equal(check(end("Mine.", [], [b])), null);
    assert.match(check(end("Theirs.", ["Mine."], [b])) ?? "", /"Theirs.", not the last a person wrote or accepted/);
    assert.match(check(end("Theirs.", [], [b])) ?? "", /"Theirs.", not the last a person wrote or accepted \("Mine."/);
  });

  it("takes the same text chosen again as the last one written", () => {
    const [a, b] = [machine("laptop-a", { ledger: ledger(wrote("Theirs.")) }), machine("laptop-b", { ledger: ledger(wrote("Mine.")) })];
    const chosen = machine("laptop-a", { ledger: ledger(wrote("Theirs.")) });
    assert.equal(check(end("Theirs.", [], [chosen, b]), [a, b]), null);
    assert.match(check(end("Mine.", [], [chosen, b]), [a, b]) ?? "", /"Mine.", not the last/);
  });
});

describe("M13: an Accept never writes over a description changed since the rewrite was made (#285)", () => {
  const rewriteJob: Job = { ...parked, at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at: iso(1) }, ask: { is: "rewrite", rewrite: { original: "Old text.", text: "The rewrite.", questions: [], round: 1 } } } };
  const md = (body: string): string => `---\nid: A-1\ntitle: Item 1\nstate: todo\n---\n\n${body}\n`;
  const at = (body: string, machines: MachineObs[], step: number): MultiObs => ({ ...obs(machines, [], step), remote: new Map([["A-1", { itemMd: md(body), log: "" }]]) });
  const accepted = (written: boolean) => ledger({ requests: [{ step: 2, path: "/api/rewrite", body: { ref: KEY, action: "accept" }, status: 200, response: { settled: "accepted", ...(written ? { written: true } : {}) }, item: "A-1" }] });

  it("fires when an Accept writes over a description another board changed, and holds when it wrote over the text the rewrite was made from", () => {
    const board = (over: Partial<MachineObs> = {}) => machine("laptop-b", { jobs: { [KEY]: rewriteJob }, ...over });
    assert.match(firesOf("M13", at("A person's own text.", [board()], 1), at("The rewrite.", [board({ ledger: accepted(true) })], 2)) ?? "", /A-1: laptop-b's board accepted a rewrite at step 2 and wrote it over a description the rewrite was not made from \("A person's own text\."\)/);
    assert.equal(firesOf("M13", at("Old text.", [board()], 1), at("The rewrite.", [board({ ledger: accepted(true) })], 2)), null);
    assert.equal(firesOf("M13", at("A person's own text.", [board()], 1), at("A person's own text.", [board({ ledger: accepted(false) })], 2)), null, "nothing written");
  });
});

describe("M15: work on another machine is waited for (#344)", () => {
  const commits: Record<string, string[]> = { main: [], a1: ["main"], b1: ["main"], a2: ["a1"] };
  const contains = (ancestor: string, descendant: string): boolean => ancestor === descendant || (commits[descendant] ?? []).some((parent) => contains(ancestor, parent));
  const implement = (step: number) => ({ step, request: { role: "implement" as const, subject: ref, attempt: 1, workspace: "w", branch: "scopesoup/A-1", vars: {} } });
  const m = (head: string | undefined): MachineObs => machine("laptop-b", { started: [implement(5)], contains, main: "main", branches: new Map(head ? [["scopesoup/A-1", head]] : []) });
  const revision = line(1, "laptop-a", "revision", { sha: "a1", branch: "scopesoup/A-1" });
  const restart = JSON.stringify({ at: iso(2), by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", restart: "todo", after: 1 });

  it("fires when a session starts on a branch without the revision the log names", () => {
    assert.match(firesOf("M15", obs([m("b1")], [revision])) ?? "", /laptop-b at step 5 starts on scopesoup\/A-1 at b1, which does not hold a1, the revision the Item's log names/);
    assert.match(firesOf("M15", obs([m(undefined)], [revision])) ?? "", /at nothing/);
  });

  it("holds when the branch or main has it, or a person's restart, a close or a reopen came after it", () => {
    assert.equal(firesOf("M15", obs([m("a2")], [revision])), null);
    assert.equal(firesOf("M15", obs([m("b1")], [restart])), null, "no revision named");
    assert.equal(firesOf("M15", obs([m("b1")], [revision, restart])), null);
    const reopened = JSON.stringify({ at: iso(3), by: { who: "robin", machine: "laptop-b", agent: false }, kind: "edited", state: "todo" });
    assert.equal(firesOf("M15", obs([m("b1")], [revision, reopened])), null, "a reopen after it");
    assert.equal(firesOf("M15", obs([machine("laptop-b", { started: [implement(5)], contains: () => true, main: "main" })], [revision])), null);
  });
});

describe("M14: every machine reads the same blockers (#298)", () => {
  const md = "---\nid: A-1\ntitle: Item 1\nstate: todo\n---\n\nText.\n";
  const at = (machines: MachineObs[], log: string[], final = false): MultiObs => ({ ...obs(machines, [], 3), final, remote: new Map([["A-1", { itemMd: md, log: log.map((each) => `${each}\n`).join("") }]]) });
  const blocked = (minutes: number, on: string[], after = 0): string => line(minutes, "laptop-a", "blocked", { on, after });

  it("fires when a machine that just synced reads other blockers than the remote's log says, or still owes one at the end", () => {
    const synced = (blockers: string[]) => machine("laptop-b", { syncedAt: 3, blockers: { [KEY]: blockers } });
    assert.match(firesOf("M14", at([synced([])], [blocked(1, ["A-2"])])) ?? "", /laptop-b synced and reads A-1 blocked by \[\], but the meta remote says \["A-2"\]/);
    assert.equal(firesOf("M14", at([synced(["A-2"])], [blocked(1, ["A-2"])])), null);
    assert.equal(firesOf("M14", at([synced([])], [blocked(1, ["A-2"]), blocked(2, [], 1)])), null, "the newest line cleared it");
    assert.match(firesOf("M14", at([synced(["A-2"])], [], false)) ?? "", /meta remote says \[\]/, "a blocker kept only here");
    assert.equal(firesOf("M14", at([machine("laptop-b", { syncedAt: 2, blockers: { [KEY]: ["A-2"] } })], [])), null, "not just synced");
    assert.match(firesOf("M14", at([machine("laptop-b", { owing: [KEY] })], [], true)) ?? "", /laptop-b still owes the meta remote lines of A-1 at the end/);
  });
});

describe("M16: what a person answered is over on every machine (#437)", () => {
  const set = "1@x";
  const person = (minutes: number, kind: string, fields: Record<string, unknown>): string => JSON.stringify({ at: iso(minutes), by: { who: "Ada", machine: "laptop-b", agent: false }, kind, ...fields });
  const asked = line(1, "laptop-a", "question", { question: "The implementer stopped.", step: "implement", set });
  const ended = line(1, "laptop-a", "session", { role: "implement", outcome: "failed" });
  const answer = person(2, "answer", { answer: "Go on.", toSet: set });
  const split = line(1, "laptop-a", "question", { question: "Triage: too large for one change.", set });
  const size = (value: string): string => person(2, "scope", { size: value, paths: [] });
  const triages = (log: string[], job?: Job) => firesOf("M16", obs([machine("laptop-a"), machine("laptop-b", { started: [started(3)], ...(job ? { jobs: { [KEY]: job } } : {}) })], log, 3));

  it("fires on a triage after the implement step's question was answered, or a smaller size was set for a split", () => {
    assert.match(triages([asked, ended, answer]) ?? "", /laptop-b started a triage .* a person answered the implement step's question/);
    assert.match(triages([split, ended, size("small")]) ?? "", /laptop-b started a triage .* a person set its size to small/);
  });

  it("holds when the answer is for triage, the Item was restarted or closed, a session ran since, or an old triage is taken again", () => {
    assert.equal(triages([line(1, "laptop-a", "question", { question: "Which one?", set }), ended, answer]), null);
    assert.equal(triages([split, ended, answer]), null);
    assert.equal(triages([split, ended, size("large")]), null);
    assert.equal(triages([asked, ended, answer, person(3, "edited", { restart: "triage" })]), null);
    assert.equal(triages([asked, ended, person(3, "edited", { state: "abandoned" }), person(4, "edited", { state: "todo" }), answer]), null);
    assert.equal(triages([asked, ended, answer, line(3, "laptop-a", "session", { role: "implement" })]), null);
    assert.equal(triages([asked, ended, answer], { ...waiting, at: { kind: "triage", run: { is: "running", session: "s1" }, recheck: {} } } as unknown as Job), null);
  });

  it("holds when a restart was there before the question, but not once work came after that restart (#665)", () => {
    const before = line(0, "laptop-a", "session", { role: "implement", outcome: "failed" });
    const restart = (after: number): string => person(1, "edited", { restart: "todo", after });
    assert.equal(triages([before, restart(1), asked, answer]), null);
    assert.match(triages([before, restart(1), asked, ended, answer]) ?? "", /laptop-b started a triage/);
    assert.match(triages([before, restart(0), asked, answer]) ?? "", /laptop-b started a triage/);
  });

  it("fires when a smaller size leaves the question open, unless the board said so", () => {
    const set = (message: string, log: string[]) => firesOf("M16", obs([machine("laptop-a"), machine("laptop-b", { ledger: ledger({ requests: [{ step: 2, path: "/api/item/scope", body: { size: "small" }, status: 200, response: { message }, item: "A-1" }] }) })], log, 2));
    assert.match(set("Ada set it.", [split, size("small")]) ?? "", /the question laptop-a asked, whether to split it, is still open/);
    assert.equal(set("Ada set it. It stays held for a split: the remote did not answer.", [split, size("small")]), null);
    assert.equal(set("Ada set it.", [split, size("small"), person(2, "answer", { answer: "Size set to small.", toSet: "1@x" })]), null);
  });
});
