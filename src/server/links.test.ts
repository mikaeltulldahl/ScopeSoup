// The Item page's relationships and hierarchy (#368, #365): a person adds, changes and removes links of any type and the parent,
// written to the meta branch of a real temporary repository; a triage's proposal shows only on its own Item and, accepted, on both.
// All names and texts are synthetic.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { linkQuestion, rewriteAsks } from "../core/questions.ts";
import type { ItemPage } from "../core/views.ts";
import { createMetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { MetaBranchHost } from "../hosts/metaBranch/index.ts";
import type { TestRepo } from "../hosts/metaBranch/testRepo.ts";
import { createTestRepo } from "../hosts/metaBranch/testRepo.ts";
import type { Ref } from "../model/types.ts";
import type { Store } from "../store/store.ts";
import { openStore } from "../store/store.ts";
import { createSync } from "../sync/index.ts";
import type { Decision, Job } from "../orchestrator/jobs.ts";
import { loadJobs, saveJobs, settledOf } from "../orchestrator/jobs.ts";
import { readLinks } from "../store/links.ts";
import type { ScopeSoupServer } from "./server.ts";
import { createServer } from "./server.ts";

const META = "refs/scopesoup/meta";
let repo: TestRepo;
let host: MetaBranchHost;
let store: Store;
let server: ScopeSoupServer;
let base: string;
let tick = 0;
const clock = (): string => new Date(Date.parse("2026-11-18T09:00:00Z") + 60_000 * tick++).toISOString();

before(async () => {
  repo = createTestRepo();
  repo.commit("refs/heads/main", { "README.md": "The project.\n" }, "2026-11-17T08:00:00Z");
  host = createMetaBranchHost({ repoDir: repo.dir, allowWrites: true, remote: null, person: { name: "Test Person", email: "test.person@example.invalid" }, machine: "laptop-a", idPrefix: "A", now: clock });
  store = openStore(":memory:");
  const sync = createSync({ store, hosts: [host], intervalMs: 60_000, useWatch: false });
  server = createServer({ store, port: 0, items: { host: "metaBranch", write: host.write! }, syncNow: () => sync.refreshNow() });
  base = (await server.start()).url;
});

after(async () => {
  await server.stop();
  await host.stop();
  store.close();
  repo.cleanup();
});

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const page = async (ref: string): Promise<ItemPage> => (await (await fetch(`${base}/api/item?ref=${ref}`)).json()) as ItemPage;
const make = async (title: string, extra: Record<string, unknown> = {}): Promise<string> => {
  const made = await post("/api/items", { title, ...extra });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return made.body.ref as string;
};
const idOf = (ref: string): string => ref.split(":").pop()!;
const header = (ref: string): string => repo.git(["show", `${META}:items/${idOf(ref)}/item.md`]);
const linksOn = async (ref: string): Promise<string[]> => (await page(ref)).links.map((link) => `${link.side} ${link.item.ref.id}${link.kept === "scopesoup" ? " (scopesoup)" : ""}${link.by ? ` by ${link.by}` : ""}`);

test("a person adds, changes and removes every link type; each is on the meta branch and reads from both Items", async () => {
  const a = await make("Tide table");
  const b = await make("Harbour list");
  const c = await make("Wind arrows");
  for (const [type, other] of [["blockedBy", b], ["related", c], ["conflictsWith", b], ["duplicateOf", c]] as const) {
    const added = await post("/api/item/link", { ref: a, add: { type, item: idOf(other) } });
    assert.equal(added.status, 200, JSON.stringify(added.body));
  }
  // Blocks is the other side of Blocked by: written on the other Item.
  assert.equal((await post("/api/item/link", { ref: c, add: { type: "blocks", item: idOf(b) } })).status, 200);
  assert.match(header(a), new RegExp(`^blockedBy: ${idOf(b)}$`, "m"));
  assert.match(header(a), new RegExp(`^related: ${idOf(c)}$`, "m"));
  assert.match(header(a), new RegExp(`^conflictsWith: ${idOf(b)}$`, "m"));
  assert.match(header(a), new RegExp(`^duplicateOf: ${idOf(c)}$`, "m"));
  assert.match(header(b), new RegExp(`^blockedBy: ${idOf(c)}$`, "m"));
  assert.deepEqual(await linksOn(a), [`blockedBy ${idOf(b)} by Ada`, `related ${idOf(c)} by Ada`, `conflictsWith ${idOf(b)} by Ada`, `duplicateOf ${idOf(c)} by Ada`]);
  assert.deepEqual(await linksOn(b), [`blockedBy ${idOf(c)} by Ada`, `blocks ${idOf(a)} by Ada`, `conflictsWith ${idOf(a)} by Ada`]);
  assert.deepEqual(await linksOn(c), [`related ${idOf(a)} by Ada`, `duplicatedBy ${idOf(a)} by Ada`, `blocks ${idOf(b)} by Ada`]);
  assert.deepEqual((await page(a)).canLink?.keeps, ["blockedBy", "blocks", "duplicateOf", "conflictsWith", "related"]);

  // A change is a remove and an add in one request; Related is removed from either Item.
  assert.equal((await post("/api/item/link", { ref: a, remove: { type: "conflictsWith", item: idOf(b) }, add: { type: "related", item: idOf(b) } })).status, 200);
  assert.equal((await post("/api/item/link", { ref: c, remove: { type: "related", item: idOf(a) } })).status, 200);
  assert.equal((await post("/api/item/link", { ref: a, remove: { type: "duplicateOf", item: idOf(c) } })).status, 200);
  assert.deepEqual(await linksOn(a), [`blockedBy ${idOf(b)} by Ada`, `related ${idOf(b)} by Ada`]);
  assert.doesNotMatch(header(a), /duplicateOf|conflictsWith/);
  assert.equal(readLinks(store).length, 3);
});

test("a link or parent that is there already, or a removed one that is not, is answered as unchanged, and nothing is written", async () => {
  const a = await make("Buoy map");
  const b = await make("Lock hours");
  const c = await make("Ferry lines", { parent: idOf(a) });
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "blockedBy", item: idOf(b) } })).body.unchanged, undefined);
  const [tip, seq] = [repo.git(["rev-parse", META]), store.eventsAfter(0, 100_000).at(-1)!.seq];
  for (const [ref, change] of [
    [a, { add: { type: "blockedBy", item: idOf(b) } }],
    [b, { add: { type: "blocks", item: idOf(a) } }],
    [a, { remove: { type: "blockedBy", item: idOf(b) }, add: { type: "blockedBy", item: idOf(b) } }],
    [a, { remove: { type: "related", item: idOf(b) } }],
    [c, { add: { type: "parent", item: idOf(a) } }],
  ] as const) {
    const answered = await post("/api/item/link", { ref, ...change });
    assert.deepEqual([answered.status, answered.body.unchanged, answered.body.message], [200, true, `Nothing changed: the links of ${idOf(ref)} are like that already.`], JSON.stringify(change));
  }
  assert.deepEqual([repo.git(["rev-parse", META]), store.eventsAfter(0, 100_000).at(-1)!.seq], [tip, seq]);
});

test("links that would make a ring, link an Item to itself or name an unknown Item are refused, and nothing is written", async () => {
  const a = await make("Moon phase");
  const b = await make("Sunrise times");
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "blockedBy", item: idOf(b) } })).status, 200);
  const ring = await post("/api/item/link", { ref: b, add: { type: "blockedBy", item: idOf(a) } });
  assert.equal(ring.status, 409);
  assert.match(String((ring.body.error as { message: string }).message), /would make the two wait on each other/);
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "blocks", item: idOf(b) } })).status, 409);
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "related", item: idOf(a) } })).status, 400);
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "related", item: "A-999" } })).status, 404);
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "parentOf", item: idOf(b) } })).status, 400);
  assert.doesNotMatch(header(b), /blockedBy/);
});

test("the parent is a link (decision 175): set when made, added, changed and removed as a link from either side; a second parent, a loop and a ring are refused", async () => {
  const top = await make("First-run screens");
  const other = await make("Settings screens");
  const child = await make("Welcome tour", { parent: idOf(top) });
  const grandchild = await make("Tour illustration", { parent: idOf(child) });
  assert.equal((await post("/api/items", { title: "Orphan", parent: "A-999" })).status, 404);
  assert.match(header(child), new RegExp(`^parent: ${idOf(top)}$`, "m"));
  const sides = async (ref: string): Promise<string[]> => (await page(ref)).links.filter((link) => link.side === "parent" || link.side === "child").map((link) => `${link.side} ${link.item.ref.id}`);
  // The parent and the children show on the Relationships card, with the other links.
  assert.deepEqual(await sides(top), [`child ${idOf(child)}`]);
  assert.deepEqual(await sides(child), [`parent ${idOf(top)}`, `child ${idOf(grandchild)}`]);

  // A loop: the Item under its own grandchild, or under itself.
  const loop = await post("/api/item/link", { ref: top, add: { type: "parent", item: idOf(grandchild) } });
  assert.equal(loop.status, 409, JSON.stringify(loop.body));
  assert.equal((await post("/api/item/link", { ref: top, add: { type: "parent", item: idOf(top) } })).status, 400);
  assert.doesNotMatch(header(top), /^parent:/m);
  // At most one parent: a second one is refused until the first is taken away (an edit of the link does both).
  const second = await post("/api/item/link", { ref: other, add: { type: "child", item: idOf(child) } });
  assert.equal(second.status, 409, JSON.stringify(second.body));
  assert.match(String((second.body.error as { message: string }).message), /at most one parent/);
  assert.equal((await post("/api/item/link", { ref: child, remove: { type: "parent", item: idOf(top) }, add: { type: "parent", item: idOf(other) } })).status, 200);
  assert.deepEqual(await sides(other), [`child ${idOf(child)}`]);
  assert.deepEqual(await sides(top), []);
  // A ring of waits: a parent waits on its open children, so a child blocked by its parent, or a parent of its own blocker, is refused.
  assert.equal((await post("/api/item/link", { ref: child, add: { type: "blockedBy", item: idOf(other) } })).status, 409);
  assert.equal((await post("/api/item/link", { ref: other, add: { type: "blockedBy", item: idOf(top) } })).status, 200);
  const ring = await post("/api/item/link", { ref: top, add: { type: "child", item: idOf(other) } });
  assert.equal(ring.status, 409, JSON.stringify(ring.body));
  assert.match(String((ring.body.error as { message: string }).message), /wait on each other/);
  // Taken away from the parent's side; the edit no longer takes a parent.
  assert.equal((await post("/api/item/link", { ref: other, remove: { type: "child", item: idOf(child) } })).status, 200);
  assert.doesNotMatch(header(child), /^parent:/m);
  assert.equal((await page(child)).item.parent, undefined);
  assert.equal((await post("/api/item/edit", { ref: child, parent: idOf(top) })).status, 400);
});

test("rings through a parent are refused: a new child blocked by its parent or by what waits on it, and a blocker on the parent of a closed child", async () => {
  const top = await make("Quay map");
  const waiting = await make("Quay legend", { blockedBy: [idOf(top)] });
  for (const blocker of [top, waiting]) {
    const refused = await post("/api/items", { title: "Quay icons", parent: idOf(top), blockedBy: [idOf(blocker)] });
    assert.equal(refused.status, 409, idOf(blocker));
    assert.equal((refused.body.error as { code: string }).code, "RING");
  }
  // A closed child holds nothing now, but opened again it would: "child blocked by top" is refused while it is closed too.
  const child = await make("Quay colours", { parent: idOf(top) });
  assert.equal((await post("/api/item/edit", { ref: child, state: "done" })).status, 200);
  assert.equal((await post("/api/item/link", { ref: child, add: { type: "blockedBy", item: idOf(top) } })).status, 409);
});

test("a reopen that would close a ring of waits is refused, naming the Items and a link to remove; without the link it goes through (decision 184)", async () => {
  const a = await make("Chart index");
  const b = await make("Chart borders", { todo: true });
  const c = await make("Chart colours");
  const [idA, idB, idC] = [a, b, c].map(idOf);
  assert.equal((await post("/api/item/link", { ref: a, add: { type: "blockedBy", item: idB } })).status, 200);
  // A parent waits on its children: "B parent of C" is a wait of the ring as a blocker is.
  assert.equal((await post("/api/item/link", { ref: b, add: { type: "child", item: idC } })).status, 200);
  assert.equal((await post("/api/item/edit", { ref: b, state: "done" })).status, 200);
  assert.equal((await post("/api/item/link", { ref: c, add: { type: "blockedBy", item: idA } })).status, 200);
  const before = repo.git(["rev-parse", META]);
  for (const body of [{ ref: b, state: "todo" }, { ref: b, state: "todo", lane: "backlog" }, { ref: b, state: "doing" }]) {
    const refused = await post("/api/item/edit", body);
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.deepEqual(refused.body.error, {
      code: "RING",
      message: `${idB} is not reopened: ${idA}, ${idB} and ${idC} would wait on each other for good (${idA} blocked by ${idB}, ${idB} parent of ${idC}, ${idC} blocked by ${idA}). Remove one of these links, such as "${idC} blocked by ${idA}", then reopen it.`,
    });
  }
  assert.equal(repo.git(["rev-parse", META]), before);
  // The State menu's pick says the same.
  const pick = await post("/api/item/pick", { ref: b, seen: (await page(b)).item.stamp, steps: [{ kind: "state", state: "todo" }, { kind: "lane", lane: "todo" }] });
  assert.equal(pick.status, 409);
  assert.match(String((pick.body.error as { message: string }).message), /would wait on each other for good/);
  assert.equal((await post("/api/item/link", { ref: c, remove: { type: "blockedBy", item: idA } })).status, 200);
  assert.equal((await post("/api/item/edit", { ref: b, state: "todo" })).status, 200);
});

test("a reopen and the link that would close the ring with it, sent at once, are not both written (decision 184)", async () => {
  for (let round = 0; round < 3; round++) {
    const a = await make(`Buoy list ${round}`);
    const b = await make(`Buoy icons ${round}`, { blockedBy: [idOf(a)] });
    const c = await make(`Buoy names ${round}`, { blockedBy: [idOf(b)] });
    assert.equal((await post("/api/item/edit", { ref: b, state: "done" })).status, 200);
    const requests = [() => post("/api/item/link", { ref: a, add: { type: "blockedBy", item: idOf(c) } }), () => post("/api/item/edit", { ref: b, state: "todo" })];
    const got = await Promise.all((round % 2 ? requests.reverse() : requests).map((send) => send()));
    assert.deepEqual(got.map((each) => each.status).sort(), [200, 409]);
  }
});

test("a Parent link is edited into Blocked by the same Item, and back, in one request each", async () => {
  const top = await make("Lock times");
  const child = await make("Lock colours", { parent: idOf(top) });
  const edited = await post("/api/item/link", { ref: child, remove: { type: "parent", item: idOf(top) }, add: { type: "blockedBy", item: idOf(top) } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual(await linksOn(child), [`blockedBy ${idOf(top)} by Ada`]);
  assert.equal((await post("/api/item/link", { ref: child, remove: { type: "blockedBy", item: idOf(top) }, add: { type: "parent", item: idOf(top) } })).status, 200);
  assert.deepEqual(await linksOn(child), [`parent ${idOf(top)}`]);
});

test("a parent the store does not have is removed or changed; another unknown Item is still refused", async () => {
  const gone = await make("Old chart");
  const other = await make("New chart");
  const child = await make("Chart key", { parent: idOf(gone) });
  const forget = (): void => void store.remove({ host: "metaBranch", kind: "work", id: idOf(gone) }, "sync", clock());
  forget();
  assert.equal((await post("/api/item/link", { ref: child, remove: { type: "parent", item: "A-999" } })).status, 404);
  const changed = await post("/api/item/link", { ref: child, remove: { type: "parent", item: idOf(gone) }, add: { type: "parent", item: idOf(other) } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.deepEqual(await linksOn(child), [`parent ${idOf(other)}`]);
  assert.equal((await post("/api/item/link", { ref: child, remove: { type: "parent", item: idOf(other) }, add: { type: "parent", item: idOf(gone) } })).status, 200);
  forget();
  assert.equal((await post("/api/item/link", { ref: child, remove: { type: "parent", item: idOf(gone) } })).status, 200);
  assert.doesNotMatch(header(child), /^parent:/m);
});

test("a refused write leaves the old parent in place, or says exactly what changed", async () => {
  const top = await make("Buoy list");
  const x = await make("Buoy names", { parent: idOf(top) });
  const y = await make("Buoy lights");
  const write = host.write!;
  const edit = write.editWork!;
  const refuse = (id: string, after = 0): void => {
    let seen = 0;
    write.editWork = async (ref, patch) => {
      if (ref.id === id && seen++ >= after) throw new Error(`${id} refused`);
      return edit(ref, patch);
    };
  };
  const message = (answer: { body: Record<string, unknown> }): string => (answer.body.error as { message: string }).message;
  try {
    // Child X to child Y, where Y is refused: X is put back.
    refuse(idOf(y));
    const swapped = await post("/api/item/link", { ref: top, remove: { type: "child", item: idOf(x) }, add: { type: "child", item: idOf(y) } });
    assert.equal(swapped.status, 400);
    assert.match(message(swapped), new RegExp(`${idOf(y)} refused\\. The parent of ${idOf(x)} is ${idOf(top)} again`));
    assert.match(header(x), new RegExp(`^parent: ${idOf(top)}$`, "m"));
    // Parent to Related, where the link is refused after the parent was taken away: the parent is put back, or the answer says it is not.
    const toRelated = { ref: x, remove: { type: "parent", item: idOf(top) }, add: { type: "related", item: idOf(y) } };
    let links = 0;
    write.editWork = async (ref, patch) => {
      if (patch.links && links++ === 0) throw new Error("no related links today");
      return edit(ref, patch);
    };
    assert.match(message(await post("/api/item/link", toRelated)), /no related links today\. The parent of A-\d+ is A-\d+ again/);
    assert.deepEqual(await linksOn(x), [`parent ${idOf(top)}`]);
    refuse(idOf(x), 1);
    assert.match(message(await post("/api/item/link", toRelated)), new RegExp(`The parent of ${idOf(x)} was changed from ${idOf(top)} to none and could not be set back`));
  } finally {
    write.editWork = edit;
  }
});

test("a triage's proposal shows only on its own Item; accepted, the link is written and shows on both, made by triage", async () => {
  const a = await make("Offline table", { body: "Show the last table." });
  const b = await make("Offline harbour");
  const subject = { host: "metaBranch", kind: "work" as const, id: idOf(a) };
  const other = { host: "metaBranch", kind: "work" as const, id: idOf(b) };
  const at = clock();
  const question: Decision = {
    question: `Triage proposes a link: ${idOf(a)} is blocked by ${idOf(b)} "Offline harbour".`,
    options: [{ label: "Accept", description: "The link is kept." }, { label: "Reject", description: "No link." }],
    recommendation: "Accept", context: "Needs the harbour first.",
    link: { type: "blockedBy", item: other, reason: "Needs the harbour first." },
  };
  const job: Job = {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], hidesDecision: false, decision: question, decisions: [question], rewrite: "Show the last table fetched." },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: "Show the last table.", text: "Show the last table fetched.", questions: [question], round: 1 } } },
  };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [a]: job }));

  const asked = await page(a);
  assert.deepEqual(asked.proposals.map((each) => [each.index, each.type, each.item.ref.id, each.reason]), [[0, "blockedBy", idOf(b), "Needs the harbour first."]]);
  assert.deepEqual(asked.links, []);
  assert.deepEqual((await page(b)).proposals, []);

  const accepted = await post("/api/rewrite", { ref: a, parkedAt: at, answers: ["Accept"], action: "accept" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.match(header(a), new RegExp(`^blockedBy: ${idOf(b)}$`, "m"));
  assert.deepEqual(await linksOn(a), [`blockedBy ${idOf(b)} by triage, accepted by Ada`]);
  assert.deepEqual(await linksOn(b), [`blocks ${idOf(a)} by triage, accepted by Ada`]);
  assert.equal((await page(a)).links[0]?.reason, "Needs the harbour first.");
});

test("a link proposal about an Item a person closes is off the board at once, and its place stays; a reopen brings it back (decision 184)", async () => {
  const a = await make("Tide alarm", { body: "Ring at high tide." });
  const b = await make("Alarm sounds");
  const c = await make("Alarm times");
  const [subject, sounds, times] = [a, b, c].map((each) => ({ host: "metaBranch", kind: "work" as const, id: idOf(each) })) as [Ref, Ref, Ref];
  const options = [{ label: "Accept", description: "The link is kept." }, { label: "Reject", description: "No link." }];
  const questions: Decision[] = [
    { question: linkQuestion(subject.id, "blockedBy", sounds.id, "Alarm sounds"), options, recommendation: "Accept", link: { type: "blockedBy", item: sounds } },
    { question: linkQuestion(subject.id, "related", times.id, "Alarm times"), options, recommendation: "Accept", link: { type: "related", item: times } },
  ];
  const texts = questions.map((each) => each.question);
  const reason = rewriteAsks(1, texts);
  const at = clock();
  // The line on the meta branch, as the tick writes it: another machine's board has only this.
  await host.write!.appendLog!(subject, { kind: "question", by: { who: "scopesoup", agent: true }, fields: { question: reason, options: [], parked: "needs-decision", rewrite: 1, asks: texts } });
  const asked = async (): Promise<string[]> => {
    const shown = await page(a);
    return [...shown.questions.map((each) => each.question), ...(shown.parked ? [shown.parked.reason, ...(shown.parked.rewrite?.questions ?? []).map((each) => `${each.index} ${each.question}`)] : [])];
  };
  const state = async (to: string): Promise<void> => assert.equal((await post("/api/item/edit", { ref: b, state: to })).status, 200);
  await state("doing");
  assert.deepEqual(await asked(), [reason]);
  await state("abandoned");
  assert.deepEqual(await asked(), [rewriteAsks(1, [texts[1]!])]);
  await state("todo");
  assert.deepEqual(await asked(), [reason]);

  // A job rebuilt from the log has the line's words and no questions of its own: its reason reads as the line does.
  const rebuilt: Job = {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason, at } },
  };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [a]: rebuilt }));
  await state("abandoned");
  assert.equal((await page(a)).parked?.reason, rewriteAsks(1, [texts[1]!]));
  await state("todo");

  // The machine that asked has the job too.
  const job: Job = {
    item: subject, workspace: "w", branch: `scopesoup/${subject.id}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], hidesDecision: false, decision: questions[0]!, decisions: questions, rewrite: "Ring an hour before high tide." },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason, at }, ask: { is: "rewrite", rewrite: { original: "Ring at high tide.", text: "Ring an hour before high tide.", questions, round: 1 } } },
  };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [a]: job }));
  assert.deepEqual((await page(a)).parked?.rewrite?.questions.map((each) => [each.index, each.question]), [[0, texts[0]], [1, texts[1]]]);
  await state("abandoned");
  const left = await page(a);
  assert.equal(left.parked?.reason, rewriteAsks(1, [texts[1]!]));
  assert.deepEqual(left.parked?.rewrite?.questions.map((each) => [each.index, each.question]), [[1, texts[1]]]);
  assert.deepEqual(left.proposals.map((each) => [each.index, each.item.ref.id]), [[1, times.id]]);

  // A question still asked needs its answer. The one that is gone needs none, and keeps the rewrite.
  assert.equal((await post("/api/rewrite", { ref: a, parkedAt: at, answers: [], action: "accept" })).status, 400);
  const accepted = await post("/api/rewrite", { ref: a, parkedAt: at, answers: ["", "Accept"], action: "accept" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.settled, "accepted");
  assert.match(header(a), new RegExp(`^related: ${times.id}$`, "m"));
  assert.doesNotMatch(header(a), /^blockedBy:/m);
});

/** Parks a triage's rewrite on `subject` with link proposals `links` (each answered Accept or Reject); the moment it parked. */
function parkLinks(subject: string, links: { type: Decision["link"] extends infer L ? L extends { type: infer T } ? T : never : never; item: string }[]): string {
  const at = clock();
  const refOf = (key: string) => ({ host: "metaBranch", kind: "work" as const, id: idOf(key) });
  const questions: Decision[] = links.map((link) => ({
    question: `Triage proposes a link: ${idOf(subject)} ${link.type} ${idOf(link.item)}.`,
    options: [{ label: "Accept", description: "The link is kept." }, { label: "Reject", description: "No link." }],
    recommendation: "Accept", link: { type: link.type, item: refOf(link.item) },
  }));
  const job: Job = {
    item: refOf(subject), workspace: "w", branch: `scopesoup/${idOf(subject)}`, failures: 0, fixRounds: 0, startedAt: at,
    triage: { ready: true, size: "small", paths: [], hidesDecision: false, decision: questions[0]!, decisions: questions, rewrite: "New text." },
    at: { kind: "parked", step: "triage", parked: { as: "needs-decision", reason: "Triage, round 1.", at }, ask: { is: "rewrite", rewrite: { original: "Old text.", text: "New text.", questions, round: 1 } } },
  };
  store.tx(() => saveJobs(store, { ...loadJobs(store), [subject]: job }));
  return at;
}

test("a change to another Item replaces the link, of every type; a remove and add of the same link keep it as it was", async () => {
  const a = await make("Chart legend");
  const b = await make("Chart colours");
  const c = await make("Chart fonts");
  for (const type of ["related", "conflictsWith", "duplicateOf", "blockedBy"] as const) {
    assert.equal((await post("/api/item/link", { ref: a, add: { type, item: idOf(b) } })).status, 200);
    const changed = await post("/api/item/link", { ref: a, remove: { type, item: idOf(b) }, add: { type, item: idOf(c) } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.match(header(a), new RegExp(`^${type}: ${idOf(c)}$`, "m"));
    const records = readLinks(store).filter((link) => link.from === a && link.type === type).map((link) => link.to);
    assert.deepEqual(records, [c], type);
  }
  // Saved with no change: the links stay, and so does who made them and when.
  const before = readLinks(store).filter((link) => link.from === a);
  for (const type of ["related", "blockedBy"] as const) {
    const same = await post("/api/item/link", { ref: a, remove: { type, item: idOf(c) }, add: { type, item: idOf(c) } });
    assert.equal(same.status, 200, JSON.stringify(same.body));
    assert.match(header(a), new RegExp(`^${type}: ${idOf(c)}$`, "m"));
  }
  assert.deepEqual(readLinks(store).filter((link) => link.from === a), before);
});

test("Related and Conflicts with added from the other Item too are kept once, and one remove takes them away", async () => {
  const a = await make("Depth units");
  const b = await make("Depth chart");
  for (const type of ["related", "conflictsWith"] as const) {
    assert.equal((await post("/api/item/link", { ref: a, add: { type, item: idOf(b) } })).status, 200);
    assert.equal((await post("/api/item/link", { ref: b, add: { type, item: idOf(a) } })).status, 200);
    assert.doesNotMatch(header(b), new RegExp(`^${type}:`, "m"));
    assert.equal((await post("/api/item/link", { ref: b, remove: { type, item: idOf(a) } })).status, 200);
    assert.doesNotMatch(header(a), new RegExp(`^${type}:`, "m"));
    assert.deepEqual(await linksOn(a), []);
    assert.deepEqual(await linksOn(b), []);
  }
});

test("proposals on the same field accepted together are all written; a blocker and its Blocks both ways: one is refused, an event says why, and the Item waits for a person", async () => {
  const a = await make("Sounding import", { body: "Old text." });
  const b = await make("Sounding format");
  const c = await make("Sounding units");
  const two = await post("/api/rewrite", { ref: a, parkedAt: parkLinks(a, [{ type: "blockedBy", item: b }, { type: "blockedBy", item: c }]), answers: ["Accept", "Accept"], action: "accept" });
  assert.equal(two.status, 200, JSON.stringify(two.body));
  assert.match(header(a), new RegExp(`^blockedBy: ${idOf(b)}, ${idOf(c)}$`, "m"));
  assert.equal(settledOf(loadJobs(store)[a])?.links, undefined);
  assert.deepEqual(settledOf(loadJobs(store)[a])?.accepted?.map((link) => link.item.id), [idOf(b), idOf(c)]);

  const d = await make("Sounding export", { body: "Old text." });
  const e = await make("Sounding schema");
  const ring = await post("/api/rewrite", { ref: d, parkedAt: parkLinks(d, [{ type: "blockedBy", item: e }, { type: "blocks", item: e }]), answers: ["Accept", "Accept"], action: "accept" });
  assert.equal(ring.status, 200, JSON.stringify(ring.body));
  assert.match(header(d), new RegExp(`^blockedBy: ${idOf(e)}$`, "m"));
  assert.doesNotMatch(header(e), /^blockedBy:/m);
  const settled = settledOf(loadJobs(store)[d]);
  assert.deepEqual(settled?.accepted?.map((link) => `${link.type} ${link.item.id}`), [`blockedBy ${idOf(e)}`]);
  assert.match(settled?.links && "refused" in settled.links ? settled.links.refused : "", /would make the two wait on each other/);
  const refused = store.eventsOfKinds(["orchestrator.link_refused"], 100).filter((event) => event.subject === d);
  assert.equal(refused.length, 1);
  assert.match(String((refused[0]?.data as { reason?: string } | undefined)?.reason), new RegExp(`${idOf(d)} blocks ${idOf(e)}, but it is not written`));
});

test("link requests at the same time take turns: both Related adds are kept, an accept and a page add both write, and a ring is refused", async () => {
  const a = await make("Swell table");
  const b = await make("Swell chart");
  const c = await make("Swell units");
  const both = await Promise.all([
    post("/api/item/link", { ref: a, add: { type: "related", item: idOf(b) } }),
    post("/api/item/link", { ref: a, add: { type: "related", item: idOf(c) } }),
  ]);
  assert.deepEqual(both.map((each) => each.status), [200, 200]);
  assert.match(header(a), new RegExp(`^related: ${idOf(b)}, ${idOf(c)}$`, "m"));

  const d = await make("Swell import", { body: "Old text." });
  const at = parkLinks(d, [{ type: "blockedBy", item: b }]);
  const [accepted, added] = await Promise.all([
    post("/api/rewrite", { ref: d, parkedAt: at, answers: ["Accept"], action: "accept" }),
    post("/api/item/link", { ref: d, add: { type: "blockedBy", item: idOf(c) } }),
  ]);
  assert.deepEqual([accepted.status, added.status], [200, 200], JSON.stringify([accepted.body, added.body]));
  assert.match(header(d), new RegExp(`^blockedBy: (${idOf(b)}, ${idOf(c)}|${idOf(c)}, ${idOf(b)})$`, "m"));

  const e = await make("Swell export");
  const f = await make("Swell schema");
  const ring = await Promise.all([
    post("/api/item/link", { ref: e, add: { type: "blockedBy", item: idOf(f) } }),
    post("/api/item/link", { ref: f, add: { type: "blockedBy", item: idOf(e) } }),
  ]);
  assert.deepEqual(ring.map((each) => each.status).sort(), [200, 409]);
  assert.equal([header(e), header(f)].filter((text) => /^blockedBy:/m.test(text)).length, 1);
});
