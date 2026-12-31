// Accept of a triage's rewrite on the meta branch while another machine changes the description (#695). The machines are clones of one
// temporary repository. Names are synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ItemPage } from "../core/views.ts";
import { DEFAULT_META_REF } from "../hosts/metaBranch/adapter.ts";
import type { RunGit } from "../hosts/metaBranch/git.ts";
import { gitIn } from "../hosts/metaBranch/git.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import { cloneTestRepo, createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { Ref } from "../model/types.ts";
import { writeProposedRewrites } from "../orchestrator/aboutOthers.ts";
import { loadJobs, parkSet, saveJobs } from "../orchestrator/jobs.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import { createServer } from "./server.ts";

const AT = "2026-11-22T09:00:00.000Z";
const OLD = "Heights and times.";
const REWRITE = "Heights and times, by day.";
const THEIRS = "Heights and times, in metres.";

interface Site {
  /** Presses Accept on laptop-a. */
  accept: () => Promise<{ status: number; code?: string }>;
  /** Sends a request about the Item to laptop-a. */
  post: (path: string, body: Record<string, unknown>) => Promise<{ status: number; code?: string }>;
  /** Laptop-a's board reads what its clone has. */
  read: () => Promise<void>;
  store: Store;
  ref: string;
  /** Changes the description on laptop-b, and shares it. */
  theyEdit: () => Promise<unknown>;
  /** Laptop-a's line in the Item's log that asks about the rewrite, as its tick writes it; laptop-b has it. */
  ask: () => Promise<void>;
  /** A person on laptop-b rejects the rewrite, and shares it. */
  theyReject: () => Promise<unknown>;
  /** What runs once, before laptop-a's next push, and after its next read of the Item for the check. */
  once: { push?: () => Promise<unknown>; read?: () => Promise<unknown> };
  offline: () => void;
  /** Laptop-a's fetch and push. */
  share: () => Promise<unknown>;
  /** An Item's file on the remote. */
  file: (name: string) => string;
  names: () => string[];
  /** How many commits the remote's meta branch has. */
  commits: () => number;
  page: () => Promise<ItemPage>;
}

async function on(run: (site: Site) => Promise<void>): Promise<void> {
  const origin = createTestRepo();
  origin.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  origin.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  const once: Site["once"] = {};
  const taken = async (what: "push" | "read"): Promise<void> => {
    const now = once[what];
    delete once[what];
    await now?.();
  };
  const machine = (name: string, idPrefix: string) => {
    const clone = cloneTestRepo(origin);
    const network: RunGit = async (args, input, env) => {
      if (name === "laptop-a" && args.includes("push")) await taken("push");
      return gitIn(clone.dir)(args, input, env);
    };
    // A clock that stands still: a poll fetches once a minute, so none does after the first.
    return { clone, host: createMetaBranchHost({ network, repoDir: clone.dir, allowWrites: true, person: { name: "Ada", email: "ada@example.invalid" }, machine: name, idPrefix, now: () => AT }) };
  };
  const [a, b] = [machine("laptop-a", "A"), machine("laptop-b", "B")];
  const store = openStore(":memory:");
  const sync = createSync({ store, hosts: [a.host], intervalMs: 60_000, useWatch: false });
  const work = { ...a.host.work!, getWork: async (ref: Ref) => {
    const got = await a.host.work!.getWork(ref);
    await taken("read");
    return got;
  } };
  const server = createServer({ store, port: 0, machine: "laptop-a", items: { host: "metaBranch", write: a.host.write!, work }, syncNow: () => sync.refreshNow() });
  try {
    const { url } = await server.start();
    const { work: item } = await a.host.write!.createWork!({ title: "Show the tides", body: OLD });
    await sync.refreshNow();
    await b.host.writer!.share();
    const ref = `metaBranch:work:${item.id}`;
    store.tx(() => saveJobs(store, { ...loadJobs(store), [ref]: {
      item, workspace: "w", branch: `scopesoup/${item.id}`, failures: 0, fixRounds: 0, startedAt: AT,
      triage: { ready: true, size: "small", paths: [], rewrite: REWRITE },
      at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at: AT }, ask: { is: "rewrite", rewrite: { original: OLD, text: REWRITE, questions: [], round: 1 } } },
    } }));
    const post: Site["post"] = async (path, body) => {
      const response = await fetch(`${url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify({ ref, ...body }) });
      const { error } = (await response.json()) as { error?: { code: string } };
      return { status: response.status, ...(error ? { code: error.code } : {}) };
    };
    await run({
      once, post, store, ref,
      read: () => sync.refreshNow(),
      accept: () => post("/api/rewrite", { parkedAt: AT, answers: [], action: "accept" }),
      theyEdit: () => b.host.write!.editWork!(item, { body: THEIRS }),
      ask: async () => {
        await a.host.write!.appendLog!(item, { kind: "question", by: { who: "scopesoup", agent: true }, fields: { question: "Triage, round 1.", parked: "needs-decision", set: parkSet(loadJobs(store)[ref]!), rewrite: 1 } });
        await sync.refreshNow();
        await b.host.writer!.share();
      },
      theyReject: () => b.host.write!.appendLog!(item, { kind: "answer", by: { who: "Bo", agent: false }, fields: { answer: "Rejected the triage's rewrite.", toQuestion: "Triage, round 1.", toSet: parkSet(loadJobs(store)[ref]!) } }),
      offline: () => void a.clone.git(["remote", "set-url", "origin", `${origin.dir}-gone`]),
      share: async () => {
        a.clone.git(["remote", "set-url", "origin", origin.dir]);
        await a.host.writer!.share();
      },
      file: (name) => origin.git(["cat-file", "-p", `${DEFAULT_META_REF}:items/${item.id}/${name}`]),
      names: () => origin.git(["ls-tree", "--name-only", `${DEFAULT_META_REF}:items/${item.id}`]).split("\n"),
      commits: () => Number(origin.git(["rev-list", "--count", DEFAULT_META_REF])),
      page: async () => (await (await fetch(`${url}/api/item?ref=${ref}`)).json()) as ItemPage,
    });
  } finally {
    await server.stop();
    await a.host.stop();
    await b.host.stop();
    store.close();
    for (const each of [a.clone, b.clone, origin]) each.cleanup();
  }
}

/** Both texts are there: one in `item.md`, the other put aside. */
function keptBoth(site: Site): void {
  const aside = site.names().find((name) => name.startsWith("item.conflict-"));
  assert.ok(aside, "one version is put aside");
  const texts = [site.file("item.md"), site.file(aside)];
  for (const text of [THEIRS, REWRITE]) assert.ok(texts.some((each) => each.includes(text)), text);
}

test("Accept is refused for a description that another machine shared since this one's last fetch, and nothing is written", () => on(async (site) => {
  await site.theyEdit();
  assert.deepEqual(await site.accept(), { status: 409, code: "BODY_CHANGED" });
  assert.match(site.file("item.md"), new RegExp(THEIRS));
  assert.deepEqual(site.names(), ["item.md"], "no line of an answer");
  assert.equal((await site.page()).item.body?.trim(), THEIRS);
}));

test("Accept is refused for a description that a fetch brings between the check and the write", () => on(async (site) => {
  site.once.read = async () => {
    await site.theyEdit();
    await site.share();
  };
  assert.deepEqual(await site.accept(), { status: 409, code: "BODY_CHANGED" });
  assert.match(site.file("item.md"), new RegExp(THEIRS));
  assert.deepEqual(site.names(), ["item.md"], "no line of an answer");
}));

test("an Accept whose push meets another machine's new description puts the Item in conflict, with both texts", () => on(async (site) => {
  site.once.push = site.theyEdit;
  assert.equal((await site.accept()).status, 200);
  keptBoth(site);
  const { conflict, actor } = await site.page();
  assert.equal(conflict?.aside.length, 1);
  assert.equal(actor, "anyone");
}));

test("Accept works offline; a description changed elsewhere meanwhile puts the Item in conflict once both are shared", () => on(async (site) => {
  site.offline();
  assert.equal((await site.accept()).status, 200);
  assert.equal((await site.page()).item.body?.trim(), REWRITE);
  await site.theyEdit();
  await site.share();
  keptBoth(site);
}));

// The page was opened before the other machine's text was read here: `was` is the description it showed.
const MINE = "Heights and times, for Ada.";
const FROM_PAGE: Record<string, [string, Record<string, unknown>]> = {
  "an edit of the Item": ["/api/item/edit", { body: MINE }],
  "a person's own version of the triage's rewrite": ["/api/rewrite", { parkedAt: AT, answers: [], action: "edit", text: MINE }],
  "a person's own version of another triage's rewrite": ["/api/proposed-rewrite", { at: AT, action: "edit", text: MINE }],
};
const propose = ({ store, ref }: Site): void => writeProposedRewrites(store, { [ref]: { askedBy: "triage of A-9", from: "metaBranch:work:A-9", original: OLD, text: REWRITE, at: AT } });

for (const [name, [path, body]] of Object.entries(FROM_PAGE)) {
  test(`${name} is refused on a page that showed an older description, and taken on one that shows the newest`, () => on(async (site) => {
    propose(site);
    await site.theyEdit();
    await site.share();
    await site.read();
    assert.deepEqual(await site.post(path, { ...body, was: OLD }), { status: 409, code: "BODY_CHANGED" });
    assert.match(site.file("item.md"), new RegExp(THEIRS));
    assert.equal((await site.post(path, { ...body, was: THEIRS })).status, 200);
    assert.match(site.file("item.md"), new RegExp(MINE));
  }));
}

test("an edit of the Item is refused for a description that this machine fetched and its board has not read; taken, it is one commit with its log line", () => on(async (site) => {
  await site.theyEdit();
  await site.share();
  assert.deepEqual(await site.post("/api/item/edit", { body: MINE, was: OLD }), { status: 409, code: "BODY_CHANGED" });
  assert.match(site.file("item.md"), new RegExp(THEIRS));
  assert.deepEqual(site.names(), ["item.md"], "no line of an edit");
  const before = site.commits();
  assert.equal((await site.post("/api/item/edit", { body: MINE, was: THEIRS })).status, 200);
  assert.match(site.file("log.jsonl"), /"kind":"edited"/);
  assert.equal(site.commits(), before + 1, "no save is written in half");
}));

test("Accept of another triage's rewrite is refused for a description that this machine fetched and its board has not read", () => on(async (site) => {
  propose(site);
  await site.theyEdit();
  await site.share();
  assert.deepEqual(await site.post("/api/proposed-rewrite", { at: AT, action: "accept" }), { status: 409, code: "BODY_CHANGED" });
  assert.match(site.file("item.md"), new RegExp(THEIRS));
}));

test("Accept of another triage's rewrite whose push meets another machine's new description puts the Item in conflict, with both texts", () => on(async (site) => {
  propose(site);
  site.once.push = site.theyEdit;
  assert.equal((await site.post("/api/proposed-rewrite", { at: AT, action: "accept" })).status, 200);
  keptBoth(site);
}));

test("Accept is refused for a rewrite that a person rejected on another machine since this one's last fetch", () => on(async (site) => {
  await site.ask();
  await site.theyReject();
  assert.deepEqual(await site.accept(), { status: 409, code: "ALREADY_ANSWERED" });
  assert.match(site.file("item.md"), new RegExp(OLD));
  assert.equal(site.file("log.jsonl").match(/"kind":"answer"/g)?.length, 1);
}));
