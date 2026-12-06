// Scope Soup's conventions on Jira against the fake, Cloud and Data Center: questions, answers and replies, rewrites, decisions,
// claims, the log, the trust rule and inert text.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AlreadyAnswered, BodyChanged } from "../../ports/host.ts";
import { COMMENT_PROPERTY, CLAIM_PROPERTY, LOG_PROPERTY, OVERTURNS_PROPERTY } from "./conventions.ts";
import { NEEDS_DECISION_LABEL } from "./map.ts";
import type { JiraUser } from "./rest.ts";
import type { Writable } from "./testHost.ts";
import { DC_SCOPESOUP, writable } from "./testHost.ts";
import { CLOUD_SCOPESOUP } from "./fixtures.ts";

/** A comment a person (or another account) writes on Jira itself, with properties if given. */
function personSays(w: Writable, key: string, text: string, author: JiraUser, properties?: Record<string, unknown>): string {
  const cloud = w.host.info.id === "jira" && !!author.accountId;
  const id = String(90_000 + Object.values(w.fake.comments).flat().length);
  const body = cloud ? { version: 1, type: "doc", content: text.split("\n\n").map((part) => ({ type: "paragraph", content: [{ type: "text", text: part }] })) } : text;
  (w.fake.comments[key] ??= []).push({ id, author, body, created: new Date(w.clock.ms += 1000).toISOString().replace("Z", "+0000") });
  if (properties) w.fake.commentProperties[id] = properties;
  return id;
}

const ASK = { question: "Round up or down?", options: [{ label: "up", description: "Always up." }, "down"], recommendation: "down", parked: "needs-decision", step: "triage" };

for (const deployment of ["cloud", "datacenter"] as const) {
  const cloud = deployment === "cloud";
  describe(`Jira ${deployment} conventions`, { concurrency: 4 }, () => {
    test("question, a person's A1: reply, resume: the comment with its property, the label on and off", async () => {
      const w = writable(deployment);
      const { host, write, ref, fake } = w;
      const asked = await write.askQuestions!(ref("DEMO-3"), [ASK]);
      assert.deepEqual(asked.numbers, [1]);
      const [id] = asked.ids;
      const property = fake.commentProperties[id!]?.[COMMENT_PROPERTY] as Record<string, unknown>;
      assert.equal(property.kind, "question");
      assert.equal(property.n, 1);
      assert.equal(property.question, "Round up or down?");
      assert.ok(fake.issues.get("DEMO-3")!.fields.labels?.includes(NEEDS_DECISION_LABEL));
      const body = fake.comments["DEMO-3"]![0]!.body;
      // The visible first line names the question; no marker text is on the comment.
      assert.match(JSON.stringify(body), /Q1: Round up or down\?/);
      assert.doesNotMatch(JSON.stringify(body), /scopesoup:/);
      let item = await host.work.getWork(ref("DEMO-3"));
      assert.deepEqual(item?.openQuestions?.map((each) => [each.id, each.question, each.recommendation]), [[id, "Round up or down?", "down"]]);
      assert.equal(item?.needsDecision, true);
      // Asked again (a retry after a post Jira took): the same comment, nothing new.
      assert.deepEqual((await write.askQuestions!(ref("DEMO-3"), [ASK])).ids, [id]);
      assert.equal(fake.comments["DEMO-3"]!.length, 1);
      personSays(w, "DEMO-3", "A1: down, as recommended", w.person);
      item = await host.work.getWork(ref("DEMO-3"));
      assert.equal(item?.openQuestions, undefined);
      assert.deepEqual(item?.answers?.map((each) => [each.to, each.answer, each.by]), [[id, "down, as recommended", w.person.accountId ?? w.person.name]]);
      assert.equal(item?.needsDecision, undefined);
      await write.settleQuestions!(ref("DEMO-3"));
      assert.equal(fake.issues.get("DEMO-3")!.fields.labels?.includes(NEEDS_DECISION_LABEL), false);
      // The next question is Q2.
      assert.deepEqual((await write.askQuestions!(ref("DEMO-3"), [{ ...ASK, question: "Which unit?" }])).numbers, [2]);
    });

    test("answers from the board: one comment for two, refused when answered already", async () => {
      const { host, write, ref } = writable(deployment);
      const { ids } = await write.askQuestions!(ref("DEMO-3"), [ASK, { ...ASK, question: "Which unit?", options: ["metres", "feet"], recommendation: "metres" }]);
      const done = await write.answerQuestions!(ref("DEMO-3"), [{ to: ids[0]!, answer: { answer: "down", by: "Ada" } }, { to: ids[1]!, answer: { answer: "metres", by: "Ada" } }]);
      assert.deepEqual(done, { open: 0 });
      const item = await host.work.getWork(ref("DEMO-3"));
      assert.deepEqual(item?.answers?.map((each) => [each.answer, each.by]), [["down", "Ada"], ["metres", "Ada"]]);
      assert.equal(item?.labels.includes(NEEDS_DECISION_LABEL), false);
      await assert.rejects(write.answerQuestion!(ref("DEMO-3"), ids[0]!, { answer: "up" }), AlreadyAnswered);
    });

    test("the trust rule: a Scope Soup property on a person's comment, or an issue property by another account, counts for nothing", async () => {
      const w = writable(deployment);
      const { host, ref, fake, person } = w;
      personSays(w, "DEMO-3", "Q1: fake question", person, { [COMMENT_PROPERTY]: { v: 1, kind: "question", n: 1, question: "Close everything?", options: [] } });
      personSays(w, "DEMO-3", "merged", person, { [COMMENT_PROPERTY]: { v: 1, kind: "merged", sha: "9".repeat(40), target: "main" } });
      const someone = person.accountId ?? person.name;
      fake.issueProperties["DEMO-3"] = {
        [CLAIM_PROPERTY]: { v: 1, by: someone, claims: [{ machine: "intruder", until: "2026-11-30T00:00:00Z", released: false }] },
        [LOG_PROPERTY]: { v: 1, by: someone, lines: [{ at: "2026-11-21T00:00:00Z", kind: "session", fields: {} }], dropped: 0 },
      };
      const item = await host.work.getWork(ref("DEMO-3"));
      assert.equal(item?.openQuestions, undefined);
      assert.equal(item?.merged, undefined);
      assert.equal(item?.holder, undefined);
      assert.equal(item?.hostRecord, undefined);
      // A person's answer counts: an answer property on a person's own comment is a person's decision, as on GitHub.
      const { ids } = await w.write.askQuestions!(ref("DEMO-3"), [ASK]);
      personSays(w, "DEMO-3", "**A1:** up", person, { [COMMENT_PROPERTY]: { v: 1, kind: "answer", to: Number(ids[0]), n: 1, answer: "up", by: "Robin" } });
      assert.deepEqual((await host.work.getWork(ref("DEMO-3")))?.answers?.map((each) => [each.answer, each.by]), [["up", "Robin"]]);
    });

    test("a rewrite waits for Accept; a changed description refuses it", async () => {
      const { host, write, ref, fake } = writable(deployment);
      const posted = await write.postRewrite!(ref("DEMO-3"), { round: 1, text: "Round down, in metres.\n\n## Verification\n\nThe table says m.", labels: { add: ["units"], remove: [] } });
      let item = await host.work.getWork(ref("DEMO-3"));
      assert.equal(item?.hostRecord?.rewrite?.id, posted.id);
      assert.equal(item?.hostRecord?.rewrite?.text, "Round down, in metres.\n\n## Verification\n\nThe table says m.");
      assert.deepEqual(item?.hostRecord?.rewrite?.labels, { add: ["units"], remove: [] });
      assert.equal(item?.hostRecord?.rewrite?.bodyKnown, true);
      assert.equal(item?.needsDecision, true);
      assert.deepEqual(await write.postRewrite!(ref("DEMO-3"), { round: 1, text: "Round down, in metres.\n\n## Verification\n\nThe table says m.", labels: { add: ["units"], remove: [] } }), posted);
      await write.checkRewrite!(ref("DEMO-3"), posted.id);
      fake.issues.get("DEMO-3")!.fields.description = cloud ? { version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Edited." }] }] } : "Edited.";
      await assert.rejects(write.checkRewrite!(ref("DEMO-3"), posted.id), BodyChanged);
      await write.answerQuestion!(ref("DEMO-3"), posted.id, { answer: "Accept", proposal: "accepted" });
      item = await host.work.getWork(ref("DEMO-3"));
      assert.equal(item?.hostRecord?.rewrite, undefined);
      assert.equal(item?.labels.includes(NEEDS_DECISION_LABEL), false);
    });

    test("an implementor's decisions: a comment, then Accept and Overturn in the overturns property and its text", async () => {
      const { host, write, ref, fake } = writable(deployment);
      const { id } = await write.postAssumptions!(ref("DEMO-3"), [{ question: "Metres or feet?", chosen: "metres", others: ["feet"], why: "SI." }, { question: "Round?", chosen: "down", others: [], why: "" }]);
      let item = await host.work.getWork(ref("DEMO-3"));
      assert.deepEqual(item?.assumptions?.map((each) => [each.id, each.chosen, each.settled]), [[`${id}-0`, "metres", undefined], [`${id}-1`, "down", undefined]]);
      await write.settleAssumptions!(ref("DEMO-3"), [
        { id: `${id}-0`, settled: { verdict: "accepted", at: "2026-11-21T10:00:00Z", by: "Ada" } },
        { id: `${id}-1`, settled: { verdict: "overturned", at: "2026-11-21T10:00:00Z", by: "Ada", answer: "Round up.", item: ref("DEMO-7") } },
      ]);
      item = await host.work.getWork(ref("DEMO-3"));
      assert.deepEqual(item?.assumptions?.map((each) => each.settled?.verdict), ["accepted", "overturned"]);
      assert.deepEqual(item?.assumptions?.[1]?.settled?.item, { host: "jira", kind: "work", id: "DEMO-7" });
      assert.ok(fake.issueProperties["DEMO-3"]?.[OVERTURNS_PROPERTY]);
      assert.match(JSON.stringify(fake.comments["DEMO-3"]![0]!.body), /Overturned by Ada: Round up\. Reworked in DEMO-7\./);
      await assert.rejects(write.settleAssumptions!(ref("DEMO-3"), [{ id: `${id}-0`, settled: { verdict: "accepted", at: "2026-11-21T10:00:00Z", by: "Ada" } }]), AlreadyAnswered);
    });

    test("claims: an issue property; the first live claim wins, a person's assignee wins over any, release takes it out", async () => {
      const w = writable(deployment);
      const { host, write, ref, fake } = w;
      const until = "2026-11-21T11:00:00.000Z";
      assert.deepEqual(await write.claim!(ref("DEMO-3"), { until, shown: "laptop-a" }), { won: true });
      const item = await host.work.getWork(ref("DEMO-3"));
      assert.equal(item?.holder?.actor.id, "scopesoup@laptop-a");
      assert.equal(item?.holder?.until, until);
      assert.deepEqual(await w.another("laptop-b").write!.claim!(ref("DEMO-3"), { until, shown: "laptop-b" }), { won: false, why: "held by scopesoup on laptop-a" });
      // Renewed: the same entry, a later until.
      assert.deepEqual(await write.claim!(ref("DEMO-3"), { until: "2026-11-21T12:00:00.000Z", shown: "laptop-a" }), { won: true });
      assert.equal((fake.issueProperties["DEMO-3"]?.[CLAIM_PROPERTY] as { claims: unknown[] }).claims.length, 1);
      await write.releaseClaim!(ref("DEMO-3"), { shown: "laptop-a" });
      assert.equal((await host.work.getWork(ref("DEMO-3")))?.holder, undefined);
      assert.equal(fake.issueProperties["DEMO-3"]?.[CLAIM_PROPERTY], undefined);
      assert.deepEqual(await write.claim!(ref("DEMO-2"), { until, shown: "laptop-a" }), { won: false, why: "held by Robin Example" });
    });

    test("the log is the hidden issue property, newest last; withdrawn questions keep their numbers", async () => {
      const { host, write, ref, fake } = writable(deployment);
      await write.logLine!(ref("DEMO-3"), { kind: "session", fields: { role: "triage", outcome: "succeeded", summary: "x".repeat(900) } });
      await write.logLine!(ref("DEMO-3"), { kind: "edited", fields: { changed: ["description"], via: "board" } });
      const item = await host.work.getWork(ref("DEMO-3"));
      assert.deepEqual(item?.hostRecord?.log.map((line) => line.kind), ["session", "edited"]);
      assert.equal(String(item?.hostRecord?.log[0]?.fields.summary).length, 500);
      assert.equal(fake.comments["DEMO-3"], undefined, "no comment for the log");
      const { ids } = await write.askQuestions!(ref("DEMO-3"), [ASK, { ...ASK, question: "Which unit?" }]);
      // A person deleted Q1 on Jira: Q2 is withdrawn, and Q1 is kept in the log.
      fake.comments["DEMO-3"] = fake.comments["DEMO-3"]!.filter((comment) => comment.id !== ids[0]);
      await write.withdrawQuestions!(ref("DEMO-3"), [{ question: "Round up or down?", n: 1 }]);
      const after = await host.work.getWork(ref("DEMO-3"));
      assert.equal(after?.openQuestions, undefined);
      assert.deepEqual(after?.hostRecord?.deletedQuestions, ["Round up or down?"]);
      assert.deepEqual((await write.askQuestions!(ref("DEMO-3"), [{ ...ASK, question: "Third?" }])).numbers, [3]);
    });

    test("In progress set on the Scope Soup board is marked in the log; In progress on Jira by itself is left alone (#379)", async () => {
      const { host, write, ref, fake } = writable(deployment);
      // DEMO-3 is In Progress on Jira already: nobody marked it on the board.
      assert.equal((await host.work.getWork(ref("DEMO-3")))?.state, "doing");
      assert.equal((await host.work.getWork(ref("DEMO-3")))?.startedOutside, true);
      // A person's In progress on the board marks it: no `startedOutside`, and the mark is in the log.
      fake.issues.get("DEMO-5")!.fields.status = { name: "To Do", statusCategory: { key: "new" } };
      await write.editWork!(ref("DEMO-5"), { state: "doing" });
      const marked = await host.work.getWork(ref("DEMO-5"));
      assert.equal(marked?.state, "doing");
      assert.equal(marked?.startedOutside, undefined);
      assert.deepEqual(marked?.hostRecord?.log.map((line) => [line.kind, line.fields.state]), [["marked", "doing"]]);
      // Back to To do on the board ends the mark; In progress on Jira again afterwards is not the board's.
      await write.editWork!(ref("DEMO-5"), { state: "todo" });
      fake.issues.get("DEMO-5")!.fields.status = { name: "In Progress", statusCategory: { key: "indeterminate" } };
      assert.equal((await host.work.getWork(ref("DEMO-5")))?.startedOutside, true);
    });

    test("a person's hold on Jira does not move the Item: unmarked it stays todo, marked from the board it stays doing (#379)", async () => {
      const { host, write, ref, fake } = writable(deployment);
      // DEMO-2 is assigned to a person and in a To Do status.
      const held = await host.work.getWork(ref("DEMO-2"));
      assert.deepEqual([held?.state, held?.holder?.actor.bot === true, held?.startedOutside], ["todo", false, undefined]);
      // Marked from the board, then assigned: still doing, no `startedOutside` (a hold has none), the hold is there.
      fake.issues.get("DEMO-5")!.fields.status = { name: "To Do", statusCategory: { key: "new" } };
      await write.editWork!(ref("DEMO-5"), { state: "doing" });
      fake.issues.get("DEMO-5")!.fields.assignee = fake.issues.get("DEMO-2")!.fields.assignee;
      const marked = await host.work.getWork(ref("DEMO-5"));
      assert.deepEqual([marked?.state, marked?.holder !== undefined, marked?.startedOutside], ["doing", true, undefined]);
    });

    test("agent text is inert on Jira: no mention, macro, image or page link is written", async () => {
      const { write, ref, fake } = writable(deployment);
      // As the orchestrator's `inertText` leaves it (hosts do not import the orchestrator): a zero-width space after "@" and in "Fixes".
      const text = "Ask @​pat and [~admin]; run {html}<b>x</b>{html} !https://example.test/i.png! [page] [x|https://example.test]. F​ixes DEMO-1.";
      await write.comment!(ref("DEMO-3"), text);
      const body = fake.comments["DEMO-3"]![0]!.body;
      if (cloud) {
        const json = JSON.stringify(body);
        assert.doesNotMatch(json, /"type":"(mention|inlineCard|media|blockCard)"/);
        assert.doesNotMatch(json, /"type":"link"/);
      } else {
        const wiki = body as string;
        assert.doesNotMatch(wiki, /(^|[^\\])\[~/);
        assert.doesNotMatch(wiki, /(^|[^\\])\{html\}/);
        assert.doesNotMatch(wiki, /(^|[^\\])!https/);
        assert.doesNotMatch(wiki, /(^|[^\\])\[page/);
        assert.match(wiki, /@​pat/);
      }
    });
  });
}

const STRANGER: JiraUser = { accountId: "000000:stranger-0003", displayName: "Someone Else", accountType: "atlassian" };
const DC_STRANGER: JiraUser = { name: "someone", displayName: "Someone Else" };

for (const deployment of ["cloud", "datacenter"] as const) {
  const stranger = deployment === "cloud" ? STRANGER : DC_STRANGER;
  const strangerId = stranger.accountId ?? stranger.name!;
  describe(`Jira ${deployment}: who may answer, forged claims, reads that fail`, { concurrency: 4 }, () => {
    test("only people of the project answer: a stranger's A1: reply, answer property or rewrite decision counts for nothing, unless named in answerers", async () => {
      const w = writable(deployment);
      const { host, write, ref } = w;
      const { ids } = await write.askQuestions!(ref("DEMO-3"), [ASK]);
      personSays(w, "DEMO-3", "A1: up", stranger);
      personSays(w, "DEMO-3", "**A1:** up", stranger, { [COMMENT_PROPERTY]: { v: 1, kind: "answer", to: Number(ids[0]), n: 1, answer: "up", by: "Someone" } });
      let item = await host.work.getWork(ref("DEMO-3"));
      assert.equal(item?.answers, undefined);
      assert.equal(item?.openQuestions?.length, 1);
      const rewrite = await write.postRewrite!(ref("DEMO-1"), { round: 1, text: "New text." });
      personSays(w, "DEMO-1", "Accept", stranger, { [COMMENT_PROPERTY]: { v: 1, kind: "answer", to: Number(rewrite.id), answer: "Accept", proposal: "accepted", by: "Someone" } });
      assert.equal((await host.work.getWork(ref("DEMO-1")))?.hostRecord?.rewrite?.id, rewrite.id, "the rewrite still waits");
      // Named in answerers, the same person's reply counts.
      const named = w.another("laptop-c", { answerers: [strangerId] });
      item = await named.work.getWork(ref("DEMO-3"));
      assert.deepEqual(item?.answers?.map((each) => each.answer), ["up"]);
    });

    test("a claim written with an until far ahead (an edit by anyone who may edit the issue) holds no longer than twice the claim expiry", async () => {
      const { host, fake, ref, clock } = writable(deployment);
      const self = (await host.info.whoami()).id;
      fake.issueProperties["DEMO-3"] = { [CLAIM_PROPERTY]: { v: 1, by: self, claims: [{ machine: "laptop-z", until: "2030-01-01T00:00:00.000Z", released: false, at: "2026-11-21T08:00:00.000Z", nonce: "n" }] } };
      const item = await host.work.getWork(ref("DEMO-3"));
      assert.equal(item?.holder?.actor.id, "scopesoup@laptop-z");
      assert.ok(Date.parse(item!.holder!.until!) <= clock.ms + 4 * 3600_000, item?.holder?.until);
    });

    test("two machines claiming at once: the later write stands, both read it after the wait, and exactly one wins", async () => {
      const w = writable(deployment);
      const { ref } = w;
      let bWrote: () => void = () => {};
      const bHasWritten = new Promise<void>((done) => (bWrote = done));
      let aWrote: () => void = () => {};
      const aHasWritten = new Promise<void>((done) => (aWrote = done));
      // B reads before A writes, writes, and waits until A has written over it before it reads again.
      const b = w.another("laptop-b", { sleep: async () => { bWrote(); await aHasWritten; } });
      let bClaim: Promise<unknown> | undefined;
      const a = w.another("laptop-a", {
        fetchImpl: async (url, init) => {
          if (init?.method === "PUT" && url.includes("/properties/scopesoup.claim") && !bClaim) {
            bClaim = b.write!.claim!(ref("DEMO-3"), { until: "2026-11-21T11:00:00.000Z", shown: "laptop-b" });
            await bHasWritten;
            const answer = await w.fake.fetch(url, init);
            aWrote();
            return answer;
          }
          return w.fake.fetch(url, init);
        },
      });
      const aClaim = await a.write!.claim!(ref("DEMO-3"), { until: "2026-11-21T11:00:00.000Z", shown: "laptop-a" });
      const bOutcome = await bClaim;
      assert.deepEqual(aClaim, { won: true });
      assert.deepEqual(bOutcome, { won: false, why: "scopesoup on laptop-a claimed it first" });
      assert.equal((await w.host.work.getWork(ref("DEMO-3")))?.holder?.actor.id, "scopesoup@laptop-a");
    });

    test("one failed /myself does not drop trust once the account is known; a failure before is said, and the next read counts again", async () => {
      const lines: string[] = [];
      const w = writable(deployment);
      const { write, ref, fake } = w;
      await write.askQuestions!(ref("DEMO-3"), [ASK]);
      const fresh = w.another("laptop-a", { log: (line) => lines.push(line) });
      fake.fail(/\/myself$/, 503, 1);
      assert.equal((await fresh.work.getWork(ref("DEMO-3")))?.openQuestions, undefined);
      assert.match(lines[0] ?? "", /could not read the token's own account/);
      assert.equal((await fresh.work.getWork(ref("DEMO-3")))?.openQuestions?.length, 1);
      fake.fail(/\/myself$/, 503, 5);
      assert.equal((await fresh.work.getWork(ref("DEMO-3")))?.openQuestions?.length, 1);
      assert.equal(lines.length, 1);
    });
  });
}

test("Jira Cloud answering expand=properties with an empty list: Scope Soup's own comments are read one by one and still count", async () => {
  const w = writable("cloud", { emptyExpand: true });
  const { write, ref, host, fake } = w;
  await write.askQuestions!(ref("DEMO-3"), [ASK]);
  const item = await host.work.getWork(ref("DEMO-3"));
  assert.equal(item?.openQuestions?.length, 1);
  assert.ok(fake.calls.some((call) => /\/comment\/\d+\/properties$/.test(call.path)));
});

for (const deployment of ["cloud", "datacenter"] as const) {
  test(`Jira ${deployment}: a hand-back's person counts only on Scope Soup's own comment, with an id and a name; no branch, no hand-back`, async () => {
    const cloud = deployment === "cloud";
    const SHA = "b".repeat(40);
    const app: JiraUser = cloud ? { accountId: "000000:app-0010", displayName: "Some App", accountType: "app" } : { name: "someapp", displayName: "Some App", accountType: "app" };
    const self: JiraUser = cloud ? CLOUD_SCOPESOUP : DC_SCOPESOUP;
    const probe = writable(deployment);
    const robinId = cloud ? probe.person.accountId! : probe.person.name!;
    const w = writable(deployment, { answerers: [robinId, cloud ? app.accountId! : app.name!] });
    const handback = (fields: Record<string, unknown>) => ({ [COMMENT_PROPERTY]: { v: 1, kind: "handback", sha: SHA, ...fields } });
    const handed = async () => (await w.host.work.getWork(w.ref("DEMO-5")))!.handedBack;
    personSays(w, "DEMO-5", "Handed back", self, handback({}));
    personSays(w, "DEMO-5", "Handed back", self, handback({ branch: "" }));
    assert.equal(await handed(), undefined);
    // An answerer's own hand-back counts, but the person it names is not taken: it is hers.
    const robins = personSays(w, "DEMO-5", "Handed back", w.person, handback({ branch: "scopesoup/DEMO-5", person: { id: "kim", name: "Kim" } }));
    assert.deepEqual([(await handed())?.id, (await handed())?.by.name], [robins, "Robin Example"]);
    // An app's never counts, whoever it names.
    personSays(w, "DEMO-5", "Handed back", app, handback({ branch: "scopesoup/DEMO-5", person: { id: "kim", name: "Kim" } }));
    assert.equal((await handed())?.id, robins);
    // Scope Soup's own, naming a person without a name: it reads as Scope Soup's account.
    personSays(w, "DEMO-5", "Handed back", self, handback({ branch: "scopesoup/DEMO-5", person: { id: "kim" } }));
    assert.equal((await handed())?.by.name, "Scope Soup Bot");
    // With both, it is the person's.
    personSays(w, "DEMO-5", "Handed back", self, handback({ branch: "scopesoup/DEMO-5", person: { id: "kim", name: "Kim" } }));
    assert.deepEqual((await handed())?.by, { id: "kim", name: "Kim" });
  });
}
