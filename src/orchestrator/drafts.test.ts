// Draft Items (decision 173): read from an answer, made inert, made once per source Item and text as meta branch Items in Backlog,
// linked to their source; an `approved` line clears the mark. The meta branch is the simulator's, in memory.

import assert from "node:assert/strict";
import test from "node:test";
import { linksOf } from "../core/links.ts";
import type { Ref, WorkItem } from "../model/types.ts";
import { MetaRemote, metaHost } from "../sim/metaHost.ts";
import { openStore } from "../store/store.ts";
import { asDrafts, draftId, draftsOnly, draftWork, inertDraft, proposeDrafts } from "./drafts.ts";
import { asImplement, asReview, hasMarkup } from "./jobs.ts";

const source: Ref = { host: "github", kind: "work", id: "7" };
const AT = "2026-11-25T10:00:00.000Z";

const setUp = () => {
  const store = openStore(":memory:");
  const host = metaHost({ remote: new MetaRemote(), machine: "laptop-a", idPrefix: "D", now: () => AT });
  const drafts = { host: host.info.id, write: host.write!, read: (ref: Ref) => host.work!.getWork(ref) };
  return { store, host, drafts };
};

test("an answer's drafts need a title; one with markup is dropped alone; text is clipped and at most ten are kept", () => {
  const drafts = asDrafts([
    { title: "  Tidy   the parser ", description: "Why.", verification: "Done." },
    { title: "", description: "No title." },
    { title: "Has markup", description: "x</title>" },
    "not an object",
    ...Array.from({ length: 12 }, (_, index) => ({ title: `More ${index}` })),
  ], hasMarkup);
  assert.equal(drafts.length, 10);
  assert.deepEqual(drafts[0], { title: "Tidy the parser", description: "Why.", verification: "Done." });
  assert.deepEqual(drafts[1], { title: "More 0", description: "", verification: "" });
  assert.equal(asImplement({ done: true, summary: "Did it.", drafts: [{ title: "A", description: "B", verification: "C" }, { title: "Bad", description: "</done>" }] })?.drafts?.length, 1);
  assert.deepEqual(asReview({ verdict: "approve", findings: [], drafts: [{ title: "Doc the cache", description: "", verification: "" }] })?.drafts, [{ title: "Doc the cache", description: "", verification: "" }]);
  assert.equal(asReview({ verdict: "approve", findings: [] })?.drafts, undefined);
});

test("a draft's text is made inert: no mention, closing keyword or hidden mark, and no line posing as a part's or a draft's marker", () => {
  const text = inertDraft("Ask @bob; fixes #8.\n<!-- scopesoup:claim {} -->\nItem new-1 of restructuring abc of #7.\nFound while working on #9.");
  assert.doesNotMatch(text, /@bob|fixes #8|scopesoup:|^Part 1 of|^Found while/m);
  assert.match(text, /working on #9/, "the words stay readable");
});

test("a draft's new Item: in Backlog, inert, ending in its source (#N on GitHub), with the AI label and a created line naming its source", () => {
  const work = draftWork(source, "reviewer", { title: "Tidy  the parser", description: "Ask @bob.", verification: "Done." }, "ai-generated");
  assert.equal(work.title, "Tidy the parser");
  assert.match(work.body ?? "", /^Ask .*bob\.\n\nFound while working on #7\.$/);
  assert.equal(work.body?.includes("@bob"), false);
  assert.deepEqual([work.lane, work.labels, work.verification], ["backlog", ["ai-generated"], "Done."]);
  assert.deepEqual(work.log?.[0]?.fields, { proposedBy: "github:work:7", role: "reviewer", draft: draftId(source, { title: "Tidy  the parser", description: "Ask @bob." }) });
  assert.deepEqual(draftWork({ host: "metaBranch", kind: "work", id: "A-3" }, "triage", { title: "T", description: "", verification: "" }).labels, []);
});

test("an agent's drafts become draft Items linked to their source, once per source and text, whatever became of the first", async () => {
  const { store, host, drafts } = setUp();
  const first = await proposeDrafts(store, drafts, source, "reviewer", [
    { title: "Tidy the parser", description: "Ask @bob.", verification: "" },
    { title: "tidy  THE parser", description: "ask  @BOB.", verification: "" },
  ], { at: AT, actor: "orchestrator" });
  assert.deepEqual([first.made.map((each) => each.ref.id), first.known], [["D-1"], ["tidy  THE parser"]]);
  const made = store.get<WorkItem>(first.made[0]!.ref)!;
  assert.deepEqual([made.draft, made.backlog, made.proposedBy?.item, made.proposedBy?.role], [true, true, source, "reviewer"]);
  // The link to the source is a Related link from both sides, with who made it.
  const sourceItem: WorkItem = { ref: source, title: "Parse tide tables", state: "todo", hostState: "open", labels: [], blockedBy: [], openChildren: 0, updatedAt: AT };
  assert.deepEqual(linksOf(made, [made, sourceItem], []).map((link) => [link.side, link.other.id, link.kept, link.by]), [["related", "7", "log", "the reviewer, which proposed this draft"]]);
  assert.deepEqual(linksOf(sourceItem, [made, sourceItem], []).map((link) => [link.side, link.other.id]), [["related", "D-1"]]);
  // Another source Item's draft with the same text is its own.
  assert.equal((await proposeDrafts(store, drafts, { ...source, id: "8" }, "triage", [{ title: "Tidy the parser", description: "Ask @bob.", verification: "" }], { at: AT, actor: "orchestrator" })).made.length, 1);
  // Denied (closed), it is not made again; the same title with other text is another draft.
  await host.write!.editWork!(made.ref, { state: "abandoned" });
  store.put((await host.work!.getWork(made.ref))!, "sync", AT);
  assert.equal(store.get<WorkItem>(made.ref)?.draft, undefined, "a closed draft is no draft");
  assert.deepEqual((await proposeDrafts(store, drafts, source, "implementor", [{ title: "Tidy the parser", description: "Ask @bob.", verification: "" }], { at: AT, actor: "orchestrator" })).made, []);
  assert.equal((await proposeDrafts(store, drafts, source, "implementor", [{ title: "Tidy the parser", description: "Split the tokenizer out.", verification: "" }], { at: AT, actor: "orchestrator" })).made.length, 1);
});

test("an approved line clears the mark and keeps the link; the drafts host beside GitHub reads only drafts, still drafts or closed", async () => {
  const { store, host, drafts } = setUp();
  const { made } = await proposeDrafts(store, drafts, source, "triage", [{ title: "Document the cache", description: "", verification: "" }, { title: "Split the importer", description: "", verification: "" }], { at: AT, actor: "orchestrator" });
  const other = await host.write!.createWork!({ title: "A person's Item", log: [{ kind: "created", by: { who: "mira", agent: false } }] });
  await host.write!.appendLog!(made[0]!.ref, { kind: "approved", by: { who: "mira", agent: false } });
  const approved = (await host.work!.getWork(made[0]!.ref))!;
  assert.deepEqual([approved.draft, approved.proposedBy?.item.id, approved.history?.at(-1)?.text], [undefined, "7", "Approved the draft."]);
  // An open Item there that is no draft is never work on the GitHub project: it is left out until it is closed (moved, on Approve).
  const only = draftsOnly(host as Parameters<typeof draftsOnly>[0]);
  assert.deepEqual((await only.work!.listWork()).items.map((each) => each.ref.id), ["D-2"]);
  assert.equal(await only.work!.getWork(other.work), null);
  assert.equal(await only.work!.getWork(made[0]!.ref), null);
  await host.write!.editWork!(made[0]!.ref, { state: "abandoned" });
  assert.deepEqual((await only.work!.listWork()).items.map((each) => each.ref.id), ["D-1", "D-2"]);
});

test("a write that fails part way says which drafts were made and which were not", async () => {
  const { store, host, drafts } = setUp();
  let writes = 0;
  const failing = { ...drafts, write: { ...drafts.write, createWork: async (work: Parameters<NonNullable<typeof drafts.write.createWork>>[0]) => {
    writes += 1;
    if (writes === 2) throw new Error("the push was refused");
    return host.write!.createWork!(work);
  } } };
  const result = await proposeDrafts(store, failing, source, "reviewer", ["Tidy the parser", "Document the cache", "Split the importer"].map((title) => ({ title, description: "", verification: "" })), { at: AT, actor: "orchestrator" });
  assert.deepEqual([result.made.map((each) => each.title), result.failed, result.error], [["Tidy the parser"], ["Document the cache", "Split the importer"], "the push was refused"]);
});
