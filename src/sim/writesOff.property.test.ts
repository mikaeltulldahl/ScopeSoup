// Runs with writes to the project's host off, in singleplayer (#551): the agents work, the Items' logs are kept on this machine, and
// nothing is changed on the host. Random runs on the meta branch and on the fake GitHub, with the rules of rules.ts and githubRules.ts as
// this mode reads them (`WRITES_OFF_RULES`), and one scripted run on each from triage to a merged change and a lost store.
//
// Seeds 1 to 6 on each host with 80 random steps, 1 to 30 with SCOPESOUP_LONG=1; every third seed at level 4. The meta branch's long runs
// lose the store too. On GitHub they do not, as in github.property.test.ts, whose long worlds are not sorted out either.
// SCOPESOUP_SIM_SEED=17 plays that seed alone; SCOPESOUP_SIM_TRACE=1 prints every step.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkItem } from "../model/types.ts";
import type { RunOptions, RunResult } from "./play.ts";
import { optionsFor, pasteable, play, shrink } from "./play.ts";
import { SimWorld } from "./world.ts";

const LONG = process.env.SCOPESOUP_LONG === "1";
const ONE = process.env.SCOPESOUP_SIM_SEED ? Number(process.env.SCOPESOUP_SIM_SEED) : undefined;
const TRACE = process.env.SCOPESOUP_SIM_TRACE === "1";
const SEEDS = LONG ? 30 : 6;

const HOSTS = ["metaBranch", "github"] as const;
type On = (typeof HOSTS)[number];

const optionsOn = (on: On, seed: number): RunOptions => ({
  ...optionsFor(seed, false, 80), ...(seed % 3 === 0 ? { level: 4 } : {}), ...(on === "github" ? { on } : LONG ? { long: true } : {}), writesOff: true, trace: TRACE,
});

describe("writes off", { concurrency: 1 }, () => {
  for (const on of HOSTS) {
    it(`random runs on ${on} keep the rules`, async (t) => {
      const first = new Map<string, RunResult>();
      const seen = new Map<string, number>();
      let merges = 0;
      for (const seed of ONE !== undefined ? [ONE] : Array.from({ length: SEEDS }, (_, i) => i + 1)) {
        const result = await play(seed, optionsOn(on, seed));
        merges += result.merges;
        for (const failure of result.failures) if (!first.has(failure.rule)) first.set(failure.rule, result);
        for (const [what, count] of result.seen) seen.set(what, (seen.get(what) ?? 0) + count);
      }
      t.diagnostic(`${merges} merges, ${seen.get("answered") ?? 0} answers, ${seen.get("lose-store") ?? 0} lost stores`);
      const parts: string[] = [];
      for (const [rule, result] of first) parts.push(result.reports.get(rule)!, `shrunk:\n${pasteable(result, rule, await shrink(result, rule))}`);
      if (parts.length > 0) assert.fail(parts.join("\n\n"));
      if (ONE === undefined) {
        assert.ok(merges > 0, "the runs never merged a change");
        assert.ok((seen.get("answered") ?? 0) > 0, "the runs never answered a question");
        if (LONG && on === "metaBranch") assert.ok((seen.get("lose-store") ?? 0) > 0, "the long runs never lost the store");
      }
    });

    it(`on ${on}, a run from triage to a merged change: every step is in the log here, nothing on the host changed, and a lost store is read back`, async () => {
      const w = new SimWorld({ items: 1, level: 4, slots: 1, ...(on === "github" ? { on } : {}), writesOff: true });
      await w.init(1);
      const id = w.items()[0]!.ref.id;
      const onHost = (): string => (on === "github" ? JSON.stringify([...w.github!.fake.issues.values()].map(({ title, body, labels, state }) => ({ title, body, labels, state }))) : w.remote.files.get(id)!.itemMd);
      const before = onHost();
      const tick = async (): Promise<void> => {
        await w.apply({ kind: "clock", ms: 5000 });
        await w.apply({ kind: "tick" });
      };
      const item = (): WorkItem => w.items()[0]!;
      // An Item of the meta branch reads as done once its change merged; an issue stays open until a person closes it.
      const over = (): boolean => (on === "github" ? item().merged !== undefined : item().state === "done");
      const outputs = {
        triage: { ready: true, size: "small", paths: ["src/a.ts"], questions: [{ question: "Which unit?", options: [{ label: "m", text: "metres" }, { label: "ft", text: "feet" }], recommendation: "m" }] },
        implement: { done: true, summary: "Built it.", decisions: [{ question: "Which name?", chosen: "this one", others: ["that one"], why: "it is short" }] },
        review: { verdict: "approve", findings: [] },
      };
      const steps: string[] = [];
      for (let n = 0; n < 40 && !over(); n++) {
        const live = w.liveFor(id);
        if (live) {
          const { session, request } = w.runner.live.get(live)!;
          steps.push(session.role);
          if (session.role === "implement") w.git.branches.set(request.branch, w.git.commit([w.git.branches.get(request.branch) ?? w.git.main], ["src/a.ts"], `work on ${id}`, "agent"));
          w.runner.end(live, "succeeded", steps.filter((role) => role === "triage").length > 1 && session.role === "triage" ? { ...outputs.triage, questions: [] } : outputs[session.role as keyof typeof outputs]);
        } else if (w.queue.waiting.has(w.key(id))) await w.apply({ kind: "queue", item: id, merge: true });
        else if (item().needsDecision) await w.apply({ kind: "answer", item: id, v: 0 });
        await tick();
      }
      assert.ok(over(), `merged: ${steps.join(", ")}`);
      assert.deepEqual(steps, ["triage", "triage", "implement", "review"], "the answer starts triage again");
      const kinds = (item().log ?? []).map((line) => line.kind);
      for (const kind of ["question", "answer", "session", "revision", "assumption", "review", "merged"]) assert.ok(kinds.includes(kind), `${kind} is in the log: ${kinds.join(", ")}`);
      assert.equal(kinds.filter((kind) => kind === "session").length, 4);
      assert.equal(onHost(), before);
      if (on === "github") {
        assert.deepEqual(w.github!.touched, []);
        assert.equal([...w.github!.fake.comments.values()].flat().length, 0);
      }

      const { state, merged, log, assumptions } = item();
      assert.equal(state, on === "github" ? "todo" : "done");
      await w.apply({ kind: "lose-store" });
      // A lost store pauses the agents: a person resumes them.
      await w.apply({ kind: "switch", to: "resume" });
      for (let n = 0; n < 3; n++) await tick();
      assert.deepEqual({ state: item().state, merged: item().merged, log: item().log, assumptions: item().assumptions }, { state, merged, log, assumptions });
      assert.equal(w.liveFor(id), undefined, "merged work is not started again");
    });
  }

  // Writes switched on while a question from the log waits: people read the comments then, so it is asked there, whatever the store still knows.
  for (const lost of [false, true]) for (const rewrite of [false, true]) {
    it(`a ${rewrite ? "rewrite" : "question"} from the log is asked on GitHub once writes are on${lost ? ", also after a lost store" : ""}`, async () => {
      const w = new SimWorld({ items: 1, level: 4, slots: 1, on: "github", writesOff: true });
      await w.init(1);
      const id = w.items()[0]!.ref.id;
      const item = (): WorkItem => w.items()[0]!;
      const tick = async (n = 1): Promise<void> => {
        for (let i = 0; i < n; i++) {
          await w.apply({ kind: "clock", ms: 60_000 });
          await w.apply({ kind: "sync" });
          await w.apply({ kind: "tick" });
        }
      };
      const comments = (): string[] => [...w.github!.fake.comments.values()].flat().map((comment) => comment.body ?? "");
      await tick(2);
      const asked = { question: "Which unit?", options: [{ label: "m", text: "metres" }, { label: "ft", text: "feet" }], recommendation: "m" };
      w.runner.end(w.liveFor(id)!, "succeeded", { ready: true, size: "small", paths: ["src/a.ts"], questions: rewrite ? [] : [asked], ...(rewrite ? { rewrite: "Measure the tide in metres." } : {}) });
      await tick();
      assert.equal(item().needsDecision, true);
      assert.deepEqual(comments(), []);

      await w.turnWritesOn();
      if (lost) await w.loseStore();
      await w.apply({ kind: "switch", to: "resume" });
      await tick(4);
      // The log has a rewrite's round and not its text, so with the store gone the triage writes it again.
      if (lost && rewrite) return assert.equal(w.runner.live.get(w.liveFor(id)!)?.session.role, "triage");
      assert.equal(comments().length, 1, "asked there once");
      assert.match(comments()[0]!, rewrite ? /Measure the tide in metres/ : /Which unit\?/);
      assert.equal(item().needsDecision, true);
      assert.equal(w.liveFor(id), undefined, "it waits for the answer");

      await w.apply({ kind: "answer", item: id, v: 0 });
      await tick(3);
      assert.equal(item().needsDecision, undefined);
      assert.notEqual(w.liveFor(id), undefined, "the answer starts the Item again");
      // Asked and answered: a store lost now does not ask it again.
      await w.loseStore();
      await w.apply({ kind: "switch", to: "resume" });
      await tick(3);
      assert.equal(comments().filter((body) => /scopesoup:(question|rewrite) /.test(body)).length, 1);
      assert.equal(item().needsDecision, undefined);
    });
  }
});
