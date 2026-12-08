// A session's result is taken once, with everything it says, or not at all, whenever a person acts during the tick that takes it (#451).
// Each result (a triage's, an implementor's, a reviewer's) with all it can carry, against each of a person's acts, after every awaited call
// of that tick in turn. Small enough to play all of them in the normal run, where the random runs reach these windows seldom.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Session, WorkItem } from "../model/types.ts";
import { writeProposedRewrites } from "../orchestrator/aboutOthers.ts";
import { asImplement, asReview, asTriage } from "../orchestrator/jobs.ts";
import type { Observation } from "./observe.ts";
import { observe } from "./observe.ts";
import { RULES } from "./rules.ts";
import { SimWorld } from "./world.ts";

const ID = "A-1";
const KEY = `metaBranch:work:${ID}`;

const asked = (question: string) => ({ question, options: [{ label: "yes", text: "go ahead" }, { label: "no", text: "leave it" }], recommendation: "yes" });
const drafts = [{ title: "A follow-up", description: "Found on the way.", verification: "It is done." }];
const aboutOthers = [{ item: "A-2", questions: [asked("Should A-2 wait?")] }];
const decisions = [{ question: "Which name?", chosen: "this one", others: ["that one"], why: "it is short" }];
const READY = { ready: true, size: "small", paths: ["src/a.ts"], questions: [] };
const DONE = { done: true, summary: "Built it." };

type Role = "triage" | "implement" | "review";
const RESULTS: Record<string, { role: Role; output: object }> = {
  "a ready triage": { role: "triage", output: { ...READY, drafts, aboutOthers } },
  "a triage that is not ready": { role: "triage", output: { ready: false, notReadyReason: "It is not clear.", size: "small", paths: ["src/a.ts"], questions: [], drafts } },
  "a triage with a rewrite": { role: "triage", output: { ...READY, rewrite: "Rewritten by its own triage.", questions: [asked("Is it wanted?")], drafts } },
  "an implementor that is done": { role: "implement", output: { ...DONE, decisions, drafts, aboutOthers } },
  "an implementor that is done, with a draft only": { role: "implement", output: { ...DONE, drafts } },
  "an implementor that is done, and no more": { role: "implement", output: DONE },
  "an implementor that asks": { role: "implement", output: { done: false, summary: "Half of it.", question: asked("Which half?"), decisions, drafts } },
  "a review that approves": { role: "review", output: { verdict: "approve", findings: [{ severity: "should", text: "Tidy the name." }], drafts } },
  "a review that asks for changes": { role: "review", output: { verdict: "changes", findings: [{ severity: "must", text: "Fix it." }], drafts } },
};

/** What a person does. `text` settles a rewrite another Item's triage proposed: the Item's work goes on as it is. */
const ACTS = {
  text: (w: SimWorld) => w.request("POST", "/api/proposed-rewrite", { ref: KEY, at: "2026-11-18T09:00:00.000Z", action: "accept" }, ID),
  todo: (w: SimWorld) => w.request("POST", "/api/item/move", { ref: KEY, to: "todo" }, ID),
  triage: (w: SimWorld) => w.request("POST", "/api/item/move", { ref: KEY, to: "triage" }, ID),
  "in-review": (w: SimWorld) => w.request("POST", "/api/item/move", { ref: KEY, to: "in-review" }, ID),
  backlog: (w: SimWorld) => w.request("POST", "/api/item/edit", { ref: KEY, lane: "backlog" }, ID),
};

function end(w: SimWorld, role: Role, output: object): string {
  const id = w.liveFor(ID);
  const live = id === undefined ? undefined : w.runner.live.get(id);
  assert.equal(live?.session.role, role, `a ${role} session runs on ${ID}`);
  if (role === "implement") {
    const { branch } = live!.request;
    w.git.branches.set(branch, w.git.commit([w.git.branches.get(branch) ?? w.git.main], ["src/a.ts"], `work on ${ID}`, "agent"));
  }
  w.runner.end(id!, "succeeded", output);
  return id!;
}

/** Ticks until the next step of A-1 runs. */
async function untilLive(w: SimWorld): Promise<void> {
  for (let n = 0; n < 6 && w.liveFor(ID) === undefined; n++) {
    await w.apply({ kind: "clock", ms: 5000 });
    await w.apply({ kind: "tick" });
  }
}

interface Played { status: number; session: string; late: string[]; events: string[]; log: NonNullable<WorkItem["log"]>; draftsMade: number; askedOther: number; sessions: Role[]; wrong: string[] }

/** The tick that takes the result, with the act after `after` of its awaited calls, and the ticks after it. Null: it made fewer calls. */
async function played(result: { role: Role; output: object }, act: keyof typeof ACTS, after: number): Promise<Played | null> {
  const w = new SimWorld({ items: 2, level: 3, slots: 1 });
  await w.init(2);
  await w.apply({ kind: "tick" });
  for (const [role, output] of [["triage", READY], ["implement", DONE]] as const) {
    if (result.role === role) break;
    end(w, role, output);
    // A-2 stays out of the way: one slot, kept for the work under way.
    await w.apply({ kind: "tick" });
    await untilLive(w);
  }
  writeProposedRewrites(w.store, { [KEY]: { askedBy: "triage of A-2", from: "metaBranch:work:A-2", original: (w.items()[0]!.body ?? "").trim(), text: "Accepted from A-2.", at: "2026-11-18T09:00:00.000Z" } });
  const session = end(w, result.role, result.output);
  let status: number | undefined;
  const apply = w.apply.bind(w);
  w.apply = async (action) => {
    if (action.kind !== "start-over") return apply(action);
    status = (await ACTS[act](w)).status;
  };
  const wrong: string[] = [];
  const memo: Record<string, unknown> = {};
  let before = await observe(w, 1, { kind: "sync" }, undefined, w.runner.requests.length);
  const seq = w.store.lastSeq();
  const step = async (action: Observation["action"]): Promise<void> => {
    const started = w.runner.requests.length;
    await w.apply(action);
    const now = await observe(w, 1, action, before, started);
    for (const id of ["B5", "B12"]) {
      const found = RULES.find((rule) => rule.id === id)!.check(now, before, memo);
      if (found) wrong.push(`${id}: ${found}`);
    }
    before = now;
  };
  await step({ kind: "inside-tick", inner: { kind: "start-over", item: ID }, after });
  if (status === undefined) return null;
  for (let n = 0; n < 2; n++) await step({ kind: "tick" });
  const items = (await w.host.work!.listWork()).items;
  // The log as it was written: what the old work said after a person's restart.
  const raw = w.remote.files.get(ID)!.log.trim().split("\n").map((line) => JSON.parse(line) as { kind: string; restart?: string });
  const restart = raw.findIndex((line) => line.restart !== undefined);
  return {
    status, session, wrong,
    late: restart < 0 ? [] : raw.slice(restart).map((line) => line.kind).filter((kind) => ["session", "revision", "review", "assumption", "question"].includes(kind)),
    events: w.store.eventsAfter(seq, 10_000).filter((e) => e.subject === KEY).map((e) => e.kind.replace("orchestrator.", "")),
    log: items.find((each) => each.ref.id === ID)!.log ?? [],
    draftsMade: items.filter((each) => each.draft).length,
    askedOther: (items.find((each) => each.ref.id === "A-2")!.log ?? []).filter((line) => line.kind === "question").length,
    sessions: w.store.list<Session>("session").filter((each) => each.subject.id === ID).map((each) => each.role as Role),
  };
}

test("the results these tests give are read as the agents' are", () => {
  for (const [name, { role, output }] of Object.entries(RESULTS)) assert.ok((role === "triage" ? asTriage : role === "implement" ? asImplement : asReview)(output), name);
});

describe("a result is taken once, whenever a person acts during its tick (#451)", { concurrency: 1 }, () => {
  for (const [name, result] of Object.entries(RESULTS)) {
    test(name, async () => {
      for (const act of Object.keys(ACTS) as (keyof typeof ACTS)[]) {
        let acted = 0;
        for (let after = 1; after < 60; after++) {
          const got = await played(result, act, after);
          if (!got) break;
          if (got.status !== 200) continue;
          acted++;
          const at = `${act} after ${after} (${got.events.join(", ")})`;
          const lines = (kind: string): number => got.log.filter((line) => line.kind === kind).length;
          const own = got.log.filter((line) => line.kind === "session" && line.fields.sessionId === got.session).length;
          assert.deepEqual(got.wrong, [], at);
          // Nothing is done twice.
          assert.ok(own <= 1, `${own} session lines: ${at}`);
          assert.ok(lines("assumption") <= 1, `${lines("assumption")} assumption lines: ${at}`);
          assert.ok(lines("review") <= 1, `${lines("review")} review lines: ${at}`);
          const revisions = got.log.filter((line) => line.kind === "revision").map((line) => line.fields.sha);
          assert.equal(new Set(revisions).size, revisions.length, `a revision line twice: ${at}`);
          assert.ok(got.draftsMade <= 1 && got.askedOther <= 1, `${got.draftsMade} drafts, ${got.askedOther} questions on A-2: ${at}`);
          const questions = got.log.filter((line) => line.kind === "question").map((line) => `${String(line.fields.set)} ${String(line.fields.question)}`);
          assert.equal(new Set(questions).size, questions.length, `a question twice: ${at}`);
          assert.deepEqual(got.late, [], `written after the restart: ${at}`);
          // A result a pick came before is not taken, and has no line.
          const taken = ["step", "needs_decision", "not_ready", "back_to_implement"].some((kind) => got.events.includes(kind));
          if (!taken || got.events.includes("result_dropped")) assert.equal(own, 0, `not taken, with a session line: ${at}`);
          assert.ok(!(got.events.includes("result_dropped") && got.events.includes("line_dropped")), `said twice not to be taken: ${at}`);
          // The work goes on as it is: the result is taken in full, and its step does not run again.
          if (act === "text") {
            assert.equal(own, 1, `no session line: ${at}`);
            assert.equal(got.sessions.filter((role) => role === result.role).length, 1, `its ${result.role} ran again: ${at}`);
            if ("decisions" in result.output) assert.equal(lines("assumption"), 1, `no assumption line: ${at}`);
            if (result.role === "review") assert.equal(lines("review"), 1, `no review line: ${at}`);
            if ("drafts" in result.output) assert.equal(got.draftsMade, 1, `drafts: ${at}`);
          }
        }
        if (act === "text" || act === "todo") assert.ok(acted > 2, `${act} was taken ${acted} times`);
      }
    });
  }
});
