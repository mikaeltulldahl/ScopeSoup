// A person's To do or Triage move on a GitHub or Jira Item is in the issue's record (#277, #543), so every machine starts it again
// there. The fake GitHub and the fake Jira; synthetic names.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { writable } from "../hosts/jira/testHost.ts";
import type { MemoryRecords, MemoryRemote } from "../hosts/memoryRecords.ts";
import type { Host } from "../ports/host.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { createHostActions, hostEditOf, SCOPESOUP } from "../orchestrator/hostActions.ts";
import { atStep, loadJobs, saveJobs, stepAt } from "../orchestrator/jobs.ts";
import { jobFromHost } from "../orchestrator/recover.ts";
import { restartedSince } from "../core/restart.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createServer } from "./server.ts";

interface Made {
  host: Host;
  /** The records of the machine whose board it is, and of another. */
  own: MemoryRecords;
  other: MemoryRecords;
  remote: MemoryRemote;
  ref: Ref;
  now?: () => Date;
}

function github(): Made {
  const fake = fakeIssues("harbour/tides", [1]);
  fake.issues.get("1")!.labels.push({ name: "scopesoup:todo" });
  const own = fake.records.machine("laptop-a");
  const host = createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, records: own, login: "scopesoup-bot" });
  return { host, own, other: fake.records.machine("laptop-b"), remote: fake.records, ref: { host: "github", kind: "work", id: "1" } };
}

function jira(): Made {
  const w = writable("cloud");
  const own = w.records.machine("laptop-c");
  return { host: w.host, own, other: w.records.machine("laptop-b"), remote: w.records, ref: { host: "jira", kind: "work", id: "DEMO-3" }, now: () => new Date(w.clock.ms) };
}

async function board({ host, ref, now }: Made) {
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, ...(now ? { now } : {}), setTimer: () => () => {} });
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  const actions = createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => result.config, store });
  const server = createServer({ store, port: 0, ...(now ? { now } : {}), configFile: "/srv/scopesoup/scopesoup.config.json", hostEdit: hostEditOf(host, actions)!, questions: { host: host.info.id, answer: actions.answerQuestion! }, syncNow: () => sync.refreshNow() });
  const base = (await server.start()).url;
  const key = refKey(ref);
  return {
    store, key,
    read: () => sync.refreshNow(),
    item: () => store.get<WorkItem>(ref)!,
    withJob: () => saveJobs(store, { [key]: { item: ref, workspace: "w1", branch: "scopesoup/1", failures: 0, fixRounds: 0, startedAt: "2026-11-18T09:00:00Z", at: atStep("implement") } }),
    async move(to: string) {
      const response = await fetch(`${base}/api/item/move`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "ines" }, body: JSON.stringify({ ref: key, to }) });
      return { status: response.status, text: await response.text() };
    },
    stop: async () => { await server.stop(); store.close(); },
  };
}

const session = (item: Ref, role: string, next: string) => ({ item, kind: "session", by: SCOPESOUP, fields: { role, outcome: "succeeded", next } });

for (const [name, make] of [["GitHub", github], ["Jira", jira]] as const) {
  describe(`a person's restart in the record on ${name}`, () => {
    test("it counts the work lines in the write, another machine starts there, and that machine's next session ends it", async () => {
      const made = make();
      const b = await board(made);
      try {
        await made.own.append([session(made.ref, "triage", "implement")]);
        await b.read();
        b.withJob();
        // Another machine's line that this board has not read is counted too.
        await made.other.append([session(made.ref, "implement", "review")]);
        const moved = await b.move("todo");
        assert.equal(moved.status, 200, moved.text);
        const line = made.remote.of(made.ref).at(-1)!;
        assert.deepEqual([line.kind, line.by.who, line.by.agent, line.fields.restart, line.fields.after, line.fields.via], ["edited", "ines", false, "todo", 2, "Put back in To do"]);
        await b.read();
        assert.equal(restartedSince(b.item())?.to, "todo");
        assert.equal(jobFromHost(b.item()), null, "the work before is over");

        b.withJob();
        assert.equal((await b.move("triage")).status, 200);
        await b.read();
        assert.equal(stepAt(jobFromHost(b.item())!), "triage");

        await made.other.append([session(made.ref, "triage", "implement")]);
        await b.read();
        assert.equal(restartedSince(b.item()), undefined);
        assert.equal(stepAt(jobFromHost(b.item())!), "implement");
      } finally {
        await b.stop();
      }
    });

    for (const to of ["todo", "triage"]) {
      test(`a ${to} move whose restart the tick followed at once is made, and the new job stays`, async () => {
        const made = make();
        const b = await board(made);
        try {
          await made.own.append([session(made.ref, "triage", "implement")]);
          await b.read();
          // The tick reads the restart while the move is still under way, and drops the job; the next one starts the Item.
          const written = made.host.write!.logLine!;
          let fresh = false;
          made.host.write!.logLine = async (item, line) => {
            const outcome = await written(item, line);
            await b.read();
            saveJobs(b.store, fresh ? { [b.key]: { ...loadJobs(b.store)[b.key]!, startedAt: "2026-11-18T10:00:00Z", at: atStep("triage", { is: "running", session: "s2" }) } } : {});
            return outcome;
          };
          for (fresh of [false, true]) {
            b.withJob();
            const moved = await b.move(to);
            assert.equal(moved.status, 200, moved.text);
            const job = loadJobs(b.store)[b.key];
            if (fresh) assert.deepEqual([job?.startedAt, job?.pick], ["2026-11-18T10:00:00Z", undefined]);
            else assert.equal(job?.pick?.to, to === "triage" ? "triage" : undefined);
          }
        } finally {
          await b.stop();
        }
      });
    }

    test("a restart the record does not take is not made, and the board says so", async () => {
      const made = make();
      const b = await board(made);
      try {
        await made.own.append([session(made.ref, "triage", "implement")]);
        await b.read();
        b.withJob();
        made.host.write!.logLine = async () => {
          throw new Error("the record is full");
        };
        const moved = await b.move("todo");
        assert.equal(moved.status, 502);
        assert.match(moved.text, /is not moved: the restart could not be written to its log \(the record is full\)/);
        const job = loadJobs(b.store)[b.key]!;
        assert.deepEqual([stepAt(job), job.pick], ["implement", undefined]);
      } finally {
        await b.stop();
      }
    });
  });
}
