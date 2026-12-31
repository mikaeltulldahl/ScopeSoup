// Scope Soup's records of GitHub's and Jira's issues on a real meta branch (#399): two machines with a clone each of one origin,
// on the fake GitHub and the fake Jira. What one machine writes leaves nothing on the issue and is the other's after one fetch; votes
// order both boards; of two claims at once one stands; singleplayer pushes nothing. All names are synthetic.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validateConfig } from "../config/validate.ts";
import type { BoardView } from "../core/views.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import { createHostActions } from "../orchestrator/hostActions.ts";
import { personScope } from "../core/scope.ts";
import { claimItem } from "../items/service.ts";
import type { Host } from "../ports/host.ts";
import { createServer } from "./server.ts";
import { restartedSince } from "../orchestrator/recover.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import { writable } from "../hosts/jira/testHost.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { Records } from "../hosts/records.ts";

const META = "refs/scopesoup/meta";
const config = (() => {
  const result = validateConfig({ project: "tides", machineName: "laptop-a", repoPath: "/srv/clone" }, "/srv/scopesoup");
  if (!result.ok) assert.fail(result.errors.join("\n"));
  return result.config;
})();

/** A host with three Items in To do, as each machine makes it. */
interface World {
  items: Ref[];
  host(records: Records): Host;
  comments(item: Ref): number;
  now(): number;
}

const worlds: Record<string, () => Promise<World>> = {
  async GitHub() {
    const fake = fakeIssues("harbour/tides", [1, 2, 3]);
    for (const issue of fake.issues.values()) issue.labels.push({ name: "scopesoup:todo" });
    const now = () => Date.parse(fake.clock);
    return {
      items: ["1", "2", "3"].map((id) => ({ host: "github", kind: "work", id })), now,
      host: (records) => createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch, allowWrites: true, conventions: true, login: "scopesoup-bot", records, now }),
      comments: (item) => fake.comments.get(item.id)?.length ?? 0,
    };
  },
  async Jira() {
    const w = writable("cloud");
    const items: Ref[] = [];
    for (const title of ["Tide table", "Wind rose", "Wave chart"]) items.push((await w.write.createWork!({ title, lane: "todo" })).work);
    return { items, now: () => w.clock.ms, host: (records) => w.another(records.machine, { records }), comments: (item) => w.fake.comments[item.id]?.length ?? 0 };
  },
};

/** One machine: its clone of the origin with the meta branch, the host, and a store synced from it. */
async function machine(origin: TestRepo, name: string, world: World, multiplayer: boolean | (() => boolean) = true) {
  const clone = cloneTestRepo(origin);
  const meta = createMetaBranchHost({
    repoDir: clone.dir, allowWrites: true, remote: "origin", machine: name, idPrefix: name === "laptop-a" ? "A" : "B", person: { name: "Scope Soup", email: "scopesoup@localhost.invalid" },
    now: () => new Date(world.now()).toISOString(), shares: typeof multiplayer === "function" ? multiplayer : () => multiplayer, fetchIntervalMs: 1e12,
  });
  const host = world.host(meta.records!);
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 600_000, useWatch: false, now: () => new Date(world.now()) });
  await sync.refreshNow();
  const server = createServer({ store, port: 0, now: () => new Date(world.now()), votes: () => host.votes });
  const { url } = await server.start();
  const headers = { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" };
  return {
    host, store, sync, meta, git: clone.git,
    actions: createHostActions({ host, git: async () => ({ code: 0, stdout: "", stderr: "" }), config: () => config, store }),
    /** One fetch of the meta branch, then the poll. */
    async fetched(): Promise<void> {
      await meta.writer!.share();
      await sync.refreshNow();
    },
    get: (item: Ref) => store.get<WorkItem>(item)!,
    /** A person takes the Item from the command line. */
    take: async (item: Ref) => {
      const me = await host.info.whoami();
      return claimItem({ kind: item.host as "github" | "jira", host: item.host, who: me.id, work: host.work!, write: host.write!, agentClaim: host.agentClaim!, now: () => new Date(world.now()), mainBranch: "main" }, item.id);
    },
    async post(path: string, body: unknown): Promise<void> {
      const response = await fetch(`${url}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(response.status, 200, await response.clone().text());
    },
    order: async () => ((await (await fetch(`${url}/api/board`, { headers })).json()) as BoardView).lanes.find((lane) => lane.lane === "todo")!.cards.map((card) => card.key).filter((key) => world.items.some((item) => refKey(item) === key)),
    async stop(): Promise<void> {
      sync.stop();
      await server.stop();
      await meta.stop();
      store.close();
      clone.cleanup();
    },
  };
}

function originRepo(): TestRepo {
  const origin = createTestRepo();
  origin.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  return origin;
}

for (const [name, make] of Object.entries(worlds)) {
  describe(`records of ${name} issues on the meta branch`, { concurrency: 2 }, () => {
    test("a session, a review, links, size and paths, a vote and a claim leave no comment, and the other machine has them after one fetch", async () => {
      const world = await make();
      const origin = originRepo();
      const a = await machine(origin, "laptop-a", world);
      const b = await machine(origin, "laptop-b", world);
      try {
        const [one, two, three] = world.items as [Ref, Ref, Ref];
        await a.actions.appendLog(one, "session", { role: "triage", outcome: "succeeded", summary: "Ready.", next: "implement", size: "small" });
        await a.actions.appendLog(one, "review", { sha: "a".repeat(40), verdict: "pass", findings: [] });
        await a.actions.editItem!(one, { links: { related: { add: [two], remove: [] }, conflictsWith: { add: [three], remove: [] } } });
        await a.actions.writeScope!(one, { size: "large", paths: ["src/tides"], person: "Ada" });
        await a.host.votes!.setVotes([{ item: one, vote: 2.5 }], "Ada");
        const until = new Date(world.now() + 3600_000).toISOString();
        assert.deepEqual(await a.actions.claim(one, until, new Date(world.now()).toISOString()), { won: true });
        for (const item of world.items) assert.equal(world.comments(item), 0);
        assert.equal(b.get(one).vote, undefined);

        await b.fetched();
        const seen = b.get(one);
        const kinds = (seen.hostRecord?.log ?? []).map((line) => line.kind);
        for (const kind of ["session", "review", "scope"]) assert.ok(kinds.includes(kind), kinds.join());
        // Jira keeps Related itself, GitHub does not.
        if (name === "GitHub") assert.deepEqual(seen.links?.filter((link) => link.type === "related").map((link) => link.item.id), [two.id]);
        assert.deepEqual(seen.links?.filter((link) => link.type === "conflictsWith").map((link) => link.item.id), [three.id]);
        assert.deepEqual([personScope(seen.hostRecord!.log)?.size, personScope(seen.hostRecord!.log)?.paths], ["large", ["src/tides"]]);
        assert.deepEqual([seen.vote, seen.state, seen.holder?.actor.id, Date.parse(seen.holder?.until ?? "")], [2.5, "doing", "scopesoup@laptop-a", Date.parse(until)]);
        assert.deepEqual(await b.actions.claim(one, until, new Date(world.now()).toISOString()), { won: false, why: "held by scopesoup on laptop-a" });

        // A question is still a comment.
        await a.actions.askQuestions!(two, [{ question: "Metres?", options: ["yes", "no"], parked: "needs-decision", step: "triage" }]);
        assert.equal(world.comments(two), 1);
      } finally {
        await Promise.all([a.stop(), b.stop()]);
        origin.cleanup();
      }
    });

    test("a person's restart counts the work lines of both machines and is read on the other one (#277, #543)", async () => {
      const world = await make();
      const origin = originRepo();
      const a = await machine(origin, "laptop-a", world);
      const b = await machine(origin, "laptop-b", world);
      try {
        const one = world.items[0]!;
        await a.actions.appendLog(one, "session", { role: "triage", outcome: "succeeded", next: "implement" });
        await b.fetched();
        // Shared by laptop-b, and not fetched on laptop-a when its person restarts the Item.
        await b.actions.appendLog(one, "session", { role: "implement", outcome: "succeeded", next: "review" });
        await a.actions.writeRestart!(one, { who: "Ada", agent: false }, "todo", "Put back in To do");
        await b.fetched();
        const line = b.get(one).hostRecord!.log.at(-1)!;
        assert.deepEqual([line.kind, line.by.who, line.by.agent, line.fields.restart, line.fields.after], ["edited", "Ada", false, "todo", 2]);
        assert.deepEqual([restartedSince(a.get(one))?.to, restartedSince(b.get(one))?.to], ["todo", "todo"]);
        assert.equal(world.comments(one), 0);
        await b.actions.appendLog(one, "session", { role: "triage", outcome: "succeeded", next: "implement" });
        await b.fetched();
        assert.equal(restartedSince(b.get(one)), undefined);
      } finally {
        await Promise.all([a.stop(), b.stop()]);
        origin.cleanup();
      }
    });

    test("a vote and a drop on one board order the other machine's, and stay after a sync (#388)", async () => {
      const world = await make();
      const origin = originRepo();
      const a = await machine(origin, "laptop-a", world);
      const b = await machine(origin, "laptop-b", world);
      try {
        const [one, two, three] = world.items.map(refKey) as [string, string, string];
        assert.deepEqual([await a.order(), await b.order()], [[one, two, three], [one, two, three]]);
        await a.post("/api/item/vote", { ref: two, direction: "up" });
        await b.fetched();
        assert.deepEqual([await a.order(), await b.order()], [[two, one, three], [two, one, three]]);
        await b.post("/api/item/place", { ref: three, before: two, lane: "todo" });
        await b.sync.refreshNow();
        await a.fetched();
        assert.deepEqual([await a.order(), await b.order()], [[three, two, one], [three, two, one]]);
      } finally {
        await Promise.all([a.stop(), b.stop()]);
        origin.cleanup();
      }
    });

    test("two machines claim at once: the one whose push the remote took first has it, on both", async () => {
      const world = await make();
      const origin = originRepo();
      const a = await machine(origin, "laptop-a", world);
      const b = await machine(origin, "laptop-b", world);
      try {
        for (const item of world.items) {
          const at = new Date(world.now()).toISOString();
          const until = new Date(world.now() + 3600_000).toISOString();
          const outcomes = await Promise.all([a.actions.claim(item, until, at), b.actions.claim(item, until, at)]);
          assert.deepEqual(outcomes.map((each) => each.won).sort(), [false, true], JSON.stringify(outcomes));
          await Promise.all([a.fetched(), b.fetched()]);
          const holder = `scopesoup@${outcomes[0]!.won ? "laptop-a" : "laptop-b"}`;
          assert.deepEqual([a.get(item).holder?.actor.id, b.get(item).holder?.actor.id], [holder, holder]);
        }
      } finally {
        await Promise.all([a.stop(), b.stop()]);
        origin.cleanup();
      }
    });

    test("a remote that cannot be reached: a claim is not made, and a log line and a vote wait and arrive later", async () => {
      const world = await make();
      const origin = originRepo();
      const a = await machine(origin, "laptop-a", world);
      const b = await machine(origin, "laptop-b", world);
      try {
        const one = world.items[0]!;
        const url = a.git(["remote", "get-url", "origin"]);
        a.git(["remote", "set-url", "origin", `${url}-gone`]);
        const until = new Date(world.now() + 3600_000).toISOString();
        await assert.rejects(a.actions.claim(one, until, new Date(world.now()).toISOString()), /could not be shared with the other machines/);
        await a.actions.appendLog(one, "session", { role: "triage", outcome: "succeeded", summary: "Ready." });
        assert.equal((await a.host.votes!.setVotes([{ item: one, vote: 3 }], "Ada")).shared, "pending");
        assert.deepEqual(a.store.eventsOfKinds(["orchestrator.host_write_failed"], 10), []);
        a.git(["remote", "set-url", "origin", url]);
        await a.fetched();
        await b.fetched();
        assert.deepEqual([b.get(one).vote, b.get(one).hostRecord?.log.map((line) => line.kind), b.get(one).holder], [3, ["session"], undefined]);
      } finally {
        await Promise.all([a.stop(), b.stop()]);
        origin.cleanup();
      }
    });

    test("links and votes written at the same time from two machines: both links stay, and both read the same votes", async () => {
      const world = await make();
      const origin = originRepo();
      const a = await machine(origin, "laptop-a", world);
      const b = await machine(origin, "laptop-b", world);
      try {
        const [one, two, three] = world.items as [Ref, Ref, Ref];
        const conflicts = (item: Ref) => ({ links: { conflictsWith: { add: [item], remove: [] } } });
        await Promise.all([
          a.actions.editItem!(one, conflicts(two)), b.actions.editItem!(one, conflicts(three)),
          a.host.votes!.setVotes([{ item: one, vote: 1 }, { item: two, vote: 2 }], "Ada"), b.host.votes!.setVotes([{ item: one, vote: -1 }, { item: three, vote: 3 }], "Bo"),
        ]);
        await a.fetched();
        await b.fetched();
        await a.fetched();
        const seen = (m: typeof a) => [m.get(one).links?.map((link) => link.item.id).sort(), world.items.map((item) => m.get(item).vote)];
        assert.deepEqual(seen(a), seen(b));
        const [links, votes] = seen(a) as [string[], number[]];
        assert.deepEqual(links, [two.id, three.id].sort());
        assert.ok(votes[0] === 1 || votes[0] === -1, String(votes[0]));
        assert.deepEqual(votes.slice(1), [2, 3]);
      } finally {
        await Promise.all([a.stop(), b.stop()]);
        origin.cleanup();
      }
    });

    test("a person takes nothing while the git remote cannot be reached: an agent elsewhere may have it; in singleplayer they can", async () => {
      const world = await make();
      const origin = originRepo();
      let multiplayer = true;
      const a = await machine(origin, "laptop-a", world, () => multiplayer);
      const b = await machine(origin, "laptop-b", world);
      try {
        const one = world.items[0]!;
        assert.deepEqual(await b.actions.claim(one, new Date(world.now() + 3600_000).toISOString(), new Date(world.now()).toISOString()), { won: true });
        a.git(["remote", "set-url", "origin", `${a.git(["remote", "get-url", "origin"])}-gone`]);
        await assert.rejects(a.take(one), /an agent on another machine may be working on it, and the agents' claims on .* could not be fetched/);
        await b.sync.refreshNow();
        assert.equal(b.get(one).holder?.actor.id, "scopesoup@laptop-b");
        multiplayer = false;
        assert.match((await a.take(one)).message, /Scope Soup will not start it/);
      } finally {
        await Promise.all([a.stop(), b.stop()]);
        origin.cleanup();
      }
    });

    test("a switch from singleplayer to multiplayer with records on both sides: this machine's lines go after the others', and nothing is lost", async () => {
      const world = await make();
      const origin = originRepo();
      let multiplayer = false;
      const a = await machine(origin, "laptop-a", world, () => multiplayer);
      const b = await machine(origin, "laptop-b", world);
      try {
        const [one, two, three] = world.items as [Ref, Ref, Ref];
        const until = new Date(world.now() + 3600_000).toISOString();
        const at = new Date(world.now()).toISOString();
        const conflicts = (item: Ref) => ({ links: { conflictsWith: { add: [item], remove: [] } } });
        // Alone, a does not see b's claim, nor b a's.
        for (const [m, other, vote] of [[b, three, 1], [a, two, 5]] as const) {
          await m.actions.appendLog(one, "session", { role: "triage", outcome: "succeeded", summary: "Ready." });
          await m.actions.editItem!(one, conflicts(other));
          await m.host.votes!.setVotes([{ item: one, vote }], "Ada");
          assert.deepEqual(await m.actions.claim(one, until, at), { won: true });
        }
        multiplayer = true;
        await a.fetched();
        await b.fetched();
        for (const m of [a, b]) {
          const item = m.get(one);
          assert.equal(item.holder?.actor.id, "scopesoup@laptop-b", "the claim the remote had stands");
          assert.deepEqual([item.vote, item.links?.map((link) => link.item.id).sort()], [5, [two.id, three.id].sort()]);
          assert.equal(item.hostRecord?.log.filter((line) => line.kind === "session").length, 2);
        }
        assert.equal((await a.actions.claim(one, until, at)).won, false);
      } finally {
        await Promise.all([a.stop(), b.stop()]);
        origin.cleanup();
      }
    });

    test("singleplayer: the records stay on this machine's meta ref, and nothing is pushed", async () => {
      const world = await make();
      const origin = originRepo();
      const a = await machine(origin, "laptop-a", world, false);
      try {
        const one = world.items[0]!;
        await a.actions.appendLog(one, "session", { role: "triage", outcome: "succeeded", summary: "Ready." });
        assert.equal((await a.host.votes!.setVotes([{ item: one, vote: 3 }], "Ada")).shared, "local");
        assert.deepEqual(await a.actions.claim(one, new Date(world.now() + 3600_000).toISOString(), new Date(world.now()).toISOString()), { won: true });
        await a.fetched();
        assert.deepEqual([a.get(one).vote, a.get(one).holder?.actor.id], [3, "scopesoup@laptop-a"]);
        assert.match(a.git(["ls-tree", "-r", "--name-only", META]), new RegExp(`^records/${one.host}/${one.id}\\.jsonl$`, "m"));
        assert.equal(origin.git(["for-each-ref", "--format=%(refname)"]), "refs/heads/main");
      } finally {
        await a.stop();
        origin.cleanup();
      }
    });
  });
}
