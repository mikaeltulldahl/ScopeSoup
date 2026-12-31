// Rules across machines (multiRules.ts) built by hand: the bad state, to show the rule fires, and the state next to it that is right.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkItem } from "../model/types.ts";
import type { Job } from "../orchestrator/jobs.ts";
import { atStep } from "../orchestrator/jobs.ts";
import type { MultiAction } from "./multi.ts";
import { playMulti } from "./multi.ts";
import type { MachineObs, MultiObs } from "./multiRules.ts";
import { MULTI_RULES } from "./multiRules.ts";
import { WRAP_UP } from "../orchestrator/tick.ts";
import type { Action, Ledger } from "./world.ts";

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

  it("fires when a session on another machine is not told the answer, and holds for a held implementor's wrap-up (#282)", () => {
    assert.match(rule.check(obs([machine("laptop-a", { ledger: answered }), machine("laptop-b", { started: [implement()] })], []), {}) ?? "", /not told the answer "This one."/);
    assert.equal(rule.check(obs([machine("laptop-a", { ledger: answered }), machine("laptop-b", { started: [implement({ resume: "agent-1", message: WRAP_UP })] })], []), {}), null);
  });

  it("reads an answer with quotation marks in it as the session does", () => {
    const quoted = ledger({ answers: [{ step: 2, item: KEY, text: 'Accept\n\n> It is related to A-2 "Item 2".' }] });
    const told = (history: string): string | null => rule.check(obs([machine("laptop-a", { ledger: quoted }), machine("laptop-b", { started: [implement({ vars: { history } })] })], []), {});
    assert.equal(told('A person answered: Accept > It is related to A-2 "Item 2".'), null);
    assert.match(told('A person answered: Accept > It is related to A-2 "Item 3".') ?? "", /not told the answer/);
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

  it("fires when a smaller size leaves the question open, unless the board said so", () => {
    const set = (message: string, log: string[]) => firesOf("M16", obs([machine("laptop-a"), machine("laptop-b", { ledger: ledger({ requests: [{ step: 2, path: "/api/item/scope", body: { size: "small" }, status: 200, response: { message }, item: "A-1" }] }) })], log, 2));
    assert.match(set("Ada set it.", [split, size("small")]) ?? "", /the question laptop-a asked, whether to split it, is still open/);
    assert.equal(set("Ada set it. It stays held for a split: the remote did not answer.", [split, size("small")]), null);
    assert.equal(set("Ada set it.", [split, size("small"), person(2, "answer", { answer: "Size set to small.", toSet: "1@x" })]), null);
  });
});

describe("on GitHub, the rules across machines read what a person did there, and what still waits for the records (#543)", () => {
  const issue = { ...item, ref: { host: "github", kind: "work", id: "A-1" } as const };
  const GH = "github:work:A-1";
  const gh = (over: Partial<MachineObs> & { name: string }): MachineObs => machine(over.name, { items: [issue], ...over });
  const on = (machines: MachineObs[], log: string[], step = 1, over: Partial<MultiObs> = {}): MultiObs => ({ ...obs(machines, log, step), host: "github", ...over });
  const triage = (step: number) => ({ step, request: { ...started(step).request, subject: issue.ref } });
  const asking: Job = { ...parked, item: issue.ref };

  it("M9: a size a person set on the other board is theirs, though the line names Scope Soup as its writer", () => {
    const a = gh({ name: "laptop-a", jobs: { [GH]: { ...asking, at: atStep("triage") } }, started: [triage(2)] });
    const b = gh({ name: "laptop-b" });
    const went = on([{ ...a, started: [triage(2)] }, b], [claimed(0, "laptop-a")], 2);
    const then = (...lines: string[]): string | null => fires(went, on([a, b], [claimed(0, "laptop-a"), ...lines], 3));
    assert.equal(then(line(1, "laptop-b", "scope", { size: "small", paths: [], person: "Ada" })), null);
    assert.match(then(line(1, "laptop-b", "scope", { size: "small", paths: [] })) ?? "", /laptop-a went on after the last person's input on it \(step 0\), and laptop-b wrote a scope line on it too/, "a triage's size");
    assert.match(then(line(1, "laptop-b", "scope", { size: "small", paths: [], person: "Ada" }), line(1, "laptop-b", "revision", { sha: "b1" })) ?? "", /laptop-b wrote a revision line on it too/, "and it went on itself");
  });

  it("M9: a claim let go while the records' remote was down stands there until this machine's next sync, and no longer", () => {
    const held = [claimed(0, "laptop-b")];
    const b = (ticks: number, over: Partial<MachineObs> = {}) => gh({ name: "laptop-b", jobs: { [GH]: asking }, onlineTicks: ticks, ...over });
    const kept = /A-1 only waits for a person's answers on laptop-b/;
    assert.equal(fires(on([b(3, { releasing: [GH] })], held), on([b(4, { releasing: [GH] })], held), on([b(9, { releasing: [GH] })], held)), null);
    assert.match(fires(on([b(3)], held), on([b(4)], held)) ?? "", kept, "no release written");
    assert.match(fires(on([b(3, { releasing: [GH] })], held), on([b(4)], held), on([b(5)], held)) ?? "", kept, "it synced, and the release did not go out");
    assert.match(fires(on([b(3, { releasing: ["github:work:A-2"] })], held), on([b(4, { releasing: ["github:work:A-2"] })], held)) ?? "", kept, "another Item's release");
  });

  it("M9: a person's deletion of a rewrite that waits is their input, and one machine goes on after it", () => {
    const deleted = (body: object) => ledger({ requests: [{ step: 3, path: "/api/item/delete-comment", item: "A-1", body: { comment: 50000, asked: false, ...body }, status: 200, response: {}, onGithub: true }] });
    const a = (over: Partial<MachineObs> = {}) => gh({ name: "laptop-a", jobs: { [GH]: asking }, ...over });
    const b = (over: Partial<MachineObs> = {}) => gh({ name: "laptop-b", ...over });
    const log = [claimed(0, "laptop-a"), line(1, "laptop-a", "released"), claimed(2, "laptop-b")];
    const first = on([a({ started: [triage(2)] }), b()], log.slice(0, 2), 2);
    const after = (body: object, more: Partial<MachineObs> = {}) => on([a({ started: [triage(2)], ledger: deleted(body), ...more }), b({ started: [triage(4)] })], log, 4);
    assert.equal(fires(first, after({ rewrite: true })), null);
    assert.match(fires(first, after({ rewrite: false })) ?? "", /laptop-a went on after the last person's input on it \(step 0\), and laptop-b started a triage session on it too, at step 4/, "another comment");
    const both = on([a({ started: [triage(2), triage(5)], ledger: deleted({ rewrite: true }) }), b({ jobs: { [GH]: asking }, started: [triage(4)] })], log, 5);
    assert.match(fires(first, after({ rewrite: true }, { jobs: {} }), both) ?? "", /laptop-b went on after the last person's input on it \(step 3\), and laptop-a started a triage session on it too, at step 5/);
  });

  it("M9: a deleted comment counts as that decision only when its rewrite still waits", async () => {
    // Two rounds of a triage: the first rewrite (50000) was answered, and the second (50003) waits.
    const act = (a: Action): MultiAction => ({ m: 0, kind: "act", a });
    const deletes = async (v: number): Promise<unknown> => {
      let body: unknown;
      await playMulti(1, { machines: 2, items: 1, level: 4, slots: 1, steps: 80, profile: "calm", on: "github", inspect: (world) => { body = world.machines[0]!.world.ledger.requests.find((r) => r.path === "/api/item/delete-comment")?.body; } }, undefined, [
        act({ kind: "tick" }), act({ kind: "end", item: "1001", v: 2 }), act({ kind: "tick" }), act({ kind: "answer", item: "1001", v: 5 }), act({ kind: "tick" }), act({ kind: "tick" }),
        act({ kind: "end", item: "1001", v: 0 }), act({ kind: "tick" }), act({ kind: "on-github", item: "1001", act: "delete-comment", v }),
      ], "M9");
      return body;
    };
    assert.deepEqual(await deletes(7), { ref: GH.replace("A-1", "1001"), comment: 50000, asked: false, rewrite: false });
    assert.deepEqual(await deletes(4), { ref: GH.replace("A-1", "1001"), comment: 50003, asked: false, rewrite: true });
  });

  it("M1: only one machine still has an answer whose comment a person deleted from a closed issue", () => {
    const has = (state: "done" | "todo", answers: string[]) => (name: string) => gh({ name, items: [{ ...issue, state }], answers: answers.map((answer) => ({ subject: issue.ref, answer })) as unknown as MachineObs["answers"] });
    const end = (state: "done" | "todo", stands: boolean, deleted = !stands): string | null => firesOf("M1", on([has(state, ["yes 0"])("laptop-a"), has(state, [])("laptop-b")], [], 9, { final: true, answerStands: () => stands, answerDeleted: () => deleted }));
    assert.equal(end("done", false), null);
    assert.match(end("done", true) ?? "", /act on different answers on A-1: only laptop-a has \["yes 0"\], only laptop-b \[\]/, "its comment stands: laptop-b missed it");
    assert.match(end("done", false, false) ?? "", /act on different answers on A-1/, "it was never posted");
    assert.match(end("todo", false) ?? "", /act on different answers on A-1/, "an open issue is read again");
  });
});

const on = (m: number, a: Action): MultiAction => ({ m, kind: "act", a });

it("G1: seed 930003, shrunk: another machine took an Item whose claim here had run out, asked a person and let go, before this one restarted (#543)", async () => {
  const result = await playMulti(930003, { machines: 3, items: 4, level: 3, slots: 2, steps: 150, profile: "normal" }, undefined, [
    on(0, { kind: "tick" }), on(0, { kind: "clock", ms: 10_800_000 }),
    on(2, { kind: "tick" }), on(2, { kind: "end", item: "A-1", v: 837869 }), on(2, { kind: "tick" }),
    on(0, { kind: "restart" }), on(0, { kind: "tick" }),
  ], "G1");
  assert.deepEqual(result.failures.filter((f) => f.rule === "G1").map((f) => f.message), []);
});

it("E4: seed 7010 at level 4, shrunk: the other machine's implementor merged untold, and this machine had run a session on the Item (#543)", async () => {
  const result = await playMulti(7010, { machines: 2, items: 4, level: 4, slots: 2, steps: 150, profile: "calm", long: false, personReviews: true, reviewers: "parallel" }, undefined, [
    on(0, { kind: "tick" }), on(0, { kind: "end", item: "A-1", v: 981999 }), on(1, { kind: "tick" }), on(1, { kind: "end", item: "A-4", v: 192707 }),
    on(0, { kind: "tick" }), on(0, { kind: "clock", ms: 1860000 }), on(0, { kind: "tick" }), on(1, { kind: "sync" }),
    on(0, { kind: "clock", ms: 10800000 }), on(1, { kind: "tick" }), on(1, { kind: "end", item: "A-1", v: 407599 }), on(0, { kind: "sync" }),
    on(0, { kind: "tick" }), on(0, { kind: "tick" }), on(0, { kind: "tick" }),
    // The machine that merged says so.
    on(1, { kind: "tick" }), on(1, { kind: "tick" }), on(1, { kind: "tick" }),
  ], "E4");
  assert.deepEqual(result.failures.filter((f) => f.rule === "E4").map((f) => f.message), []);
});

it("A3: seed 7012 at level 4, shrunk: another machine holds the Item, so the job parked on a question here goes until the Item is free (#543)", async () => {
  const result = await playMulti(7012, { machines: 3, items: 4, level: 4, slots: 1, steps: 150, profile: "calm", long: false, personReviews: true }, undefined, [
    on(1, { kind: "tick" }), on(2, { kind: "tick" }), on(2, { kind: "end", item: "A-2", v: 345950 }), on(2, { kind: "tick" }), { m: 1, kind: "fetch" },
    on(1, { kind: "end", item: "A-1", v: 982988 }), on(1, { kind: "answer", item: "A-2", v: 601586 }), on(0, { kind: "sync" }),
    { m: 0, kind: "offline", steps: 12 }, on(1, { kind: "tick" }), on(2, { kind: "tick" }), on(1, { kind: "sync" }), on(1, { kind: "tick" }),
    on(1, { kind: "tick" }), on(1, { kind: "sync" }), on(2, { kind: "answer", item: "A-1", v: 430711 }), on(2, { kind: "tick" }),
    { m: 1, kind: "fetch" }, on(1, { kind: "sync" }), on(0, { kind: "tick" }), on(1, { kind: "tick" }), on(0, { kind: "tick" }),
    on(0, { kind: "end", item: "A-2", v: 18227 }), on(0, { kind: "tick" }), { m: 1, kind: "fetch" }, on(0, { kind: "clock", ms: 60000 }),
    on(0, { kind: "tick" }), on(0, { kind: "end", item: "A-2", v: 235607 }), on(0, { kind: "tick" }), on(0, { kind: "clock", ms: 10800000 }),
    on(1, { kind: "tick" }), on(0, { kind: "tick" }),
    // The Item is free again, and the job is rebuilt from its log.
    on(1, { kind: "tick" }), on(0, { kind: "tick" }), on(0, { kind: "tick" }),
  ], "A3");
  assert.deepEqual(result.failures.filter((f) => f.rule === "A3").map((f) => f.message), []);
});

it("G1: seed 7109, shrunk: the Item was moved to Backlog on another machine's board while this one was down (#543)", async () => {
  const result = await playMulti(7109, { machines: 2, items: 3, level: 2, slots: 2, steps: 150, profile: "normal", long: false, personReviews: true }, undefined, [
    on(0, { kind: "tick" }), on(1, { kind: "lane", item: "A-1", to: "backlog" }), on(0, { kind: "restart" }), on(0, { kind: "tick" }),
  ], "G1");
  assert.deepEqual(result.failures.filter((f) => f.rule === "G1").map((f) => f.message), []);
});

it("F3: seed 7050, shrunk: the claim a tick renews reads that the Item was closed on another machine, and the next tick ends its job (#543)", async () => {
  const result = await playMulti(7050, { machines: 2, items: 4, level: 4, slots: 1, steps: 150, profile: "rough", long: false }, undefined, [
    on(0, { kind: "tick" }), on(1, { kind: "tick" }), on(0, { kind: "close", item: "A-2", state: "done" }), on(1, { kind: "clock", ms: 10800000 }),
    on(1, { kind: "tick" }), on(1, { kind: "tick" }),
  ], "F3");
  assert.deepEqual(result.failures.filter((f) => f.rule === "F3").map((f) => f.message), []);
});

it("M7: seed 7122, shrunk: two sessions each propose a draft, and one tick files both (#543)", async () => {
  const result = await playMulti(7122, { machines: 2, items: 4, level: 4, slots: 1, steps: 150, profile: "calm", long: false }, undefined, [
    on(1, { kind: "tick" }), on(0, { kind: "tick" }), on(0, { kind: "end", item: "A-2", v: 276816 }), on(1, { kind: "slots", to: 2 }),
    on(0, { kind: "tick" }), on(1, { kind: "tick" }), on(1, { kind: "end", item: "A-1", v: 27011 }), on(1, { kind: "end", item: "A-4", v: 960866 }),
    on(1, { kind: "tick" }),
  ], "M7");
  assert.deepEqual(result.failures.filter((f) => f.rule === "M7").map((f) => f.message), []);
});

it("M7: drafts that sessions proposed may appear, several in one tick, and nothing else beside them (#543)", () => {
  const remote = (...ids: string[]) => new Map(ids.map((id) => [id, { itemMd: "", log: "" }]));
  const at = (ids: string[], a: string[] = [], b: string[] = []): MultiObs => ({ ...obs([machine("laptop-a", { ledger: ledger({ drafts: new Set(a) }) }), machine("laptop-b", { ledger: ledger({ drafts: new Set(b) }) })], [], 1), remote: remote(...ids) });
  const [one, two] = ["Follow-up of A-1", "Follow-up of A-2"] as const;
  const before = at(["A-1", "A-2"], [one], [two]);
  assert.equal(firesOf("M7", before, at(["A-1", "A-2", "DA-1", "DB-1"], [one], [two])), null);
  const appeared = /Item\(s\) appeared on the meta remote with no person's request/;
  assert.match(firesOf("M7", before, at(["A-1", "A-2", "A-3", "A-4"], [one], [two])) ?? "", appeared, "Items, not drafts");
  assert.match(firesOf("M7", at(["A-1", "A-2"]), at(["A-1", "A-2", "DA-1", "DB-1"])) ?? "", appeared, "nobody proposed them");
  assert.match(firesOf("M7", before, at(["A-1", "A-2", "DA-1", "DA-2", "DB-1", "DB-2"], [one], [two])) ?? "", /^2 Item/, "each made twice");
});

it("B7: seed 7116, shrunk: a triage proposes the text another board accepted while it ran (#664)", async () => {
  const result = await playMulti(7116, { machines: 2, items: 3, level: 3, slots: 2, steps: 150, profile: "normal", long: false, reviewers: "parallel" }, undefined, [
    { m: 0, kind: "act", a: { kind: "tick" } }, { m: 0, kind: "act", a: { kind: "end", item: "A-2", v: 772580 } }, { m: 0, kind: "act", a: { kind: "tick" } }, { m: 1, kind: "act", a: { kind: "tick" } },
    { m: 0, kind: "act", a: { kind: "answer", item: "A-2", v: 576026 } }, { m: 0, kind: "act", a: { kind: "tick" } }, { m: 1, kind: "act", a: { kind: "sync" } },
    { m: 0, kind: "act", a: { kind: "clock", ms: 10800000 } }, { m: 1, kind: "act", a: { kind: "tick" } }, { m: 0, kind: "act", a: { kind: "end", item: "A-2", v: 508004 } },
    { m: 1, kind: "act", a: { kind: "end", item: "A-2", v: 25850 } }, { m: 1, kind: "act", a: { kind: "tick" } }, { m: 1, kind: "act", a: { kind: "answer", item: "A-2", v: 114171 } },
    { m: 0, kind: "act", a: { kind: "tick" } }, { m: 1, kind: "act", a: { kind: "tick" } }, { m: 1, kind: "act", a: { kind: "answer", item: "A-2", v: 909050 } }, { m: 0, kind: "fetch" },
    { m: 1, kind: "act", a: { kind: "tick" } }, { m: 1, kind: "act", a: { kind: "end", item: "A-2", v: 690852 } }, { m: 1, kind: "act", a: { kind: "tick" } }, { m: 0, kind: "act", a: { kind: "tick" } },
    { m: 0, kind: "act", a: { kind: "answer", item: "A-2", v: 43354 } }, { m: 0, kind: "act", a: { kind: "tick" } }, { m: 1, kind: "act", a: { kind: "answer", item: "A-2", v: 227148 } },
    { m: 0, kind: "act", a: { kind: "end", item: "A-2", v: 138835 } }, { m: 0, kind: "act", a: { kind: "tick" } },
    { m: 0, kind: "act", a: { kind: "tick" } },
  ], "B7");
  assert.deepEqual(result.failures.map((f) => f.message), []);
});
