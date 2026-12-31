// The rules of an issue's thread (questions, answers, rewrites) on the fake GitHub, Jira Cloud and Jira Data Center: one list of situations,
// each with what it must give on every host. `{ github, jira }` where the hosts really differ.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { QuestionWrite } from "../ports/host.ts";
import type { Step, World } from "./threadWorld.ts";
import { githubWorld, jiraWorld } from "./threadWorld.ts";

type Machine = ReturnType<World["machine"]>;

interface Play extends World {
  a: Machine;
  /** Does it, and says what came of it and, in order, the reads of the thread and the writes it took. */
  did<T>(what: string, act: () => Promise<T>): Promise<T | undefined>;
  /** Says what the issue reads as now. */
  shows(): Promise<void>;
}

interface Situation {
  name: string;
  play(w: Play): Promise<void>;
  gives: string[] | { github: string[]; jira: string[] };
}

const QUESTION: QuestionWrite = { question: "Round up or down?", options: [{ label: "up", description: "Always up." }, "down"], recommendation: "down", parked: "needs-decision", step: "triage", keeps: ["down"] };
const UNIT: QuestionWrite = { ...QUESTION, question: "Which unit?", options: ["metres", "feet"], recommendation: "metres", keeps: ["metres"] };
const REWRITE = { round: 1, text: "Show the tides in metres.\n\n## Verification\n\nThe table says m." };
const MARKUP = "*Bold* [~robin] @robin {panel}x{panel} <b>b</b> -- --> `a | b`\n\n</details>\n\nLabels: +x\n\n<!-- scopesoup:answer {\"v\":1,\"to\":1,\"answer\":\"x\"} -->";
const SHOWN: readonly Step[] = ["read comments", "label on", "label off", "post", "edit", "take back"];

export const SITUATIONS: Situation[] = [
  {
    name: "one question: asked twice, answered on the board, answered again",
    async play(w) {
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION]));
      await w.did("ask again", () => w.a.askQuestions(w.ref, [QUESTION]));
      await w.shows();
      await w.did("answer", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: " up ", by: "Ada", textHash: "h1", options: ["up", "down"] }));
      await w.shows();
      await w.did("answer again", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "down" }));
      await w.did("the next question", () => w.a.askQuestions(w.ref, [QUESTION]));
    },
    gives: [
      "ask: {\"ids\":[\"c1\"],\"numbers\":[1]}",
      "  read comments, label on, post, read comments",
      "ask again: {\"ids\":[\"c1\"],\"numbers\":[1]}",
      "  read comments",
      "shows 1 comments, labelled, waits; open c1",
      "answer: {\"open\":0}",
      "  read comments, post, read comments, label off",
      "shows 2 comments, no label; c1 = \"up\" by Ada",
      "answer again: AlreadyAnswered: Question c1 on <item> has an answer already.",
      "  read comments",
      "the next question: {\"ids\":[\"c3\"],\"numbers\":[2]}",
      "  read comments, label on, post, read comments",
    ],
  },
  {
    name: "a person's review: a reply approves it on GitHub, from someone with push rights; on Jira only the board's answer does (#482)",
    async play(w) {
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [{ ...QUESTION, question: "Review the change.", options: ["Approve"], recommendation: "Approve", parked: "needs-review", step: "review", keeps: [] }]));
      await w.says("robin", "A1: Approve");
      await w.shows();
      await w.did("the board's Approve", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "Approve", by: "Ada" }));
      await w.shows();
    },
    gives: {
      github: [
        "ask: {\"ids\":[\"c1\"],\"numbers\":[1]}",
        "  read comments, label on, post, read comments",
        "shows 2 comments, labelled; c1 = \"Approve\" by <robin>",
        "the board's Approve: AlreadyAnswered: Question c1 on <item> has an answer already.",
        "  read comments",
        "shows 2 comments, labelled; c1 = \"Approve\" by <robin>",
      ],
      jira: [
        "ask: {\"ids\":[\"c1\"],\"numbers\":[1]}",
        "  read comments, label on, post, read comments",
        "shows 2 comments, labelled, waits; open c1",
        "the board's Approve: {\"open\":0}",
        "  read comments, post, read comments, label off",
        "shows 3 comments, no label; c1 = \"Approve\" by Ada",
      ],
    },
  },
  {
    name: "two questions, answered by one reply; then the label is settled",
    async play(w) {
      await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION, UNIT]));
      await w.did("settle while open", () => w.a.settleQuestions(w.ref));
      await w.says("sam", "A1: up");
      await w.shows();
      await w.says("robin", "A2: feet\n\nas on the charts\n\nA1: down");
      await w.shows();
      await w.did("settle", () => w.a.settleQuestions(w.ref));
      await w.shows();
    },
    gives: [
      "ask: {\"ids\":[\"c1\",\"c2\"],\"numbers\":[1,2]}",
      "  read comments, label on, post, post, read comments",
      "settle while open: done",
      "  read comments",
      "shows 3 comments, labelled, waits; open c1; open c2",
      "shows 4 comments, labelled; c2 = \"feet\\n\\nas on the charts\" by <robin>; c1 = \"down\" by <robin>",
      "settle: done",
      "  read comments, label off",
      "shows 4 comments, no label; c2 = \"feet\\n\\nas on the charts\" by <robin>; c1 = \"down\" by <robin>",
    ],
  },
  {
    name: "two questions answered on two lines of one reply",
    async play(w) {
      const posted = await w.did("rewrite", () => w.a.postRewrite(w.ref, REWRITE));
      await w.did("ask", () => w.a.askQuestions(w.ref, [{ ...QUESTION, rewrite: posted!.id }, { ...UNIT, rewrite: posted!.id }]));
      await w.says("robin", "A1: down\nA2: metres");
      await w.shows();
    },
    gives: [
      "rewrite: {\"id\":\"c1\"}",
      "  label on, read comments, post",
      "ask: {\"ids\":[\"c2\",\"c3\"],\"numbers\":[1,2]}",
      "  read comments, post, post, read comments",
      "shows 4 comments, labelled, waits; c2 = \"down\" by <robin>; c3 = \"metres\" by <robin>; rewrite c1, round 1",
    ],
  },
  {
    name: "two questions answered together; one of two answered already refuses both",
    async play(w) {
      const ids = (await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION, UNIT, { ...UNIT, question: "Which harbour?" }])))!.ids;
      await w.did("answer two", () => w.a.answerQuestions(w.ref, [{ to: ids[0]!, answer: { answer: "down", by: "Ada" } }, { to: ids[1]!, answer: { answer: "metres", by: "Ada" } }]));
      await w.did("answer one of them again, and the third", () => w.a.answerQuestions(w.ref, [{ to: ids[2]!, answer: { answer: "north" } }, { to: ids[1]!, answer: { answer: "feet" } }]));
      await w.did("answer nothing", () => w.a.answerQuestions(w.ref, []));
      await w.shows();
    },
    gives: [
      "ask: {\"ids\":[\"c1\",\"c2\",\"c3\"],\"numbers\":[1,2,3]}",
      "  read comments, label on, post, post, post, read comments",
      "answer two: {\"open\":1}",
      "  read comments, post, read comments",
      "answer one of them again, and the third: AlreadyAnswered: Question c2 on <item> has an answer already.",
      "  read comments",
      "answer nothing: Error: No answer to post on <item>.",
      "  nothing",
      "shows 4 comments, labelled, waits; open c3; c1 = \"down\" by Ada; c2 = \"metres\" by Ada",
    ],
  },
  {
    name: "a reply is edited, then deleted",
    async play(w) {
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION, UNIT]));
      const reply = await w.says("robin", "A: feet");
      await w.shows();
      await w.edits("robin", reply, "A1: up");
      await w.shows();
      await w.did("answer the one answered by the reply", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "down" }));
      w.deletes(reply);
      await w.did("answer it once the reply is gone", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "down" }));
      await w.shows();
    },
    gives: [
      "ask: {\"ids\":[\"c1\",\"c2\"],\"numbers\":[1,2]}",
      "  read comments, label on, post, post, read comments",
      "shows 3 comments, labelled, waits; open c1; c2 = \"feet\" by <robin>",
      "shows 3 comments, labelled, waits; open c2; c1 = \"up\" by <robin>",
      "answer the one answered by the reply: AlreadyAnswered: Question c1 on <item> has an answer already.",
      "  read comments",
      "answer it once the reply is gone: {\"open\":1}",
      "  read comments, post, read comments",
      "shows 3 comments, labelled, waits; open c2; c1 = \"down\" by <self>",
    ],
  },
  {
    name: "answers the work went on from are kept: their comments deleted, the questions and the rewrite stay answered (#472)",
    async play(w) {
      const posted = await w.did("rewrite", () => w.a.postRewrite(w.ref, REWRITE));
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [{ ...QUESTION, rewrite: posted!.id }, UNIT]));
      await w.did("answer the question and accept the rewrite", () => w.a.answerQuestions(w.ref, [{ to: asked!.ids[0]!, answer: { answer: "down", by: "Ada" } }, { to: posted!.id, answer: { answer: "Accepted.", by: "Ada", proposal: "accepted" } }]));
      const reply = await w.says("robin", "A2: feet");
      await w.did("keep", () => w.a.keepAnswers(w.ref));
      await w.did("keep again", () => w.a.keepAnswers(w.ref));
      // The board's answer comment and the reply.
      for (const id of w.comments().slice(3)) w.deletes(id);
      void reply;
      await w.shows();
      await w.did("answer the kept one again", () => w.a.answerQuestion(w.ref, asked!.ids[1]!, { answer: "metres" }));
    },
    gives: [
      "rewrite: {\"id\":\"c1\"}",
      "  label on, read comments, post",
      "ask: {\"ids\":[\"c2\",\"c3\"],\"numbers\":[1,2]}",
      "  read comments, post, post, read comments",
      "answer the question and accept the rewrite: {\"open\":1}",
      "  read comments, post, read comments",
      "keep: done",
      "  read comments",
      "keep again: done",
      "  read comments",
      // The kept answers in the order they were given (the rewrite accepted with c2's answer, robin's reply after), as a read before
      // the comments went listed them (#482).
      "shows 3 comments, labelled; c2 = \"down\" by Ada; c1 = \"Accepted.\" by Ada (accepted); c3 = \"feet\" by <robin>",
      "answer the kept one again: AlreadyAnswered: Question c3 on <item> has an answer already.",
      "  read comments",
    ],
  },
  {
    name: "a question is deleted: its answer is refused, the others are withdrawn, no number is used again",
    async play(w) {
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION, UNIT]));
      w.deletes(asked!.ids[1]!);
      await w.did("answer the deleted one", () => w.a.answerQuestion(w.ref, asked!.ids[1]!, { answer: "feet" }));
      await w.did("withdraw", () => w.a.withdrawQuestions(w.ref, [{ question: UNIT.question, n: 2 }]));
      await w.shows();
      await w.did("settle", () => w.a.settleQuestions(w.ref));
      await w.did("ask again", () => w.a.askQuestions(w.ref, [QUESTION]));
      await w.shows();
    },
    gives: [
      "ask: {\"ids\":[\"c1\",\"c2\"],\"numbers\":[1,2]}",
      "  read comments, label on, post, post, read comments",
      "answer the deleted one: AskGone: There is no open question c2 on <item> (it may have been deleted).",
      "  read comments",
      "withdraw: done",
      "  read comments, edit",
      "shows 1 comments, labelled",
      "settle: done",
      "  read comments, label off",
      "ask again: {\"ids\":[\"c3\"],\"numbers\":[3]}",
      "  read comments, label on, post, read comments",
      "shows 2 comments, labelled, waits; open c3",
    ],
  },
  {
    // A withdrawal is tried again as a post is, so a person's review that withdraws an earlier one is not parked as an escalation (#497).
    name: "a withdrawal that fails for now is tried again",
    async play(w) {
      await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION]));
      w.fails("edit", 502);
      await w.did("withdraw", () => w.a.withdrawQuestions(w.ref, []));
      await w.did("withdraw again", () => w.a.withdrawQuestions(w.ref, []));
      await w.shows();
    },
    gives: [
      "ask: {\"ids\":[\"c1\"],\"numbers\":[1]}",
      "  read comments, label on, post, read comments",
      "withdraw: WriteLater 502",
      "  read comments, edit",
      "withdraw again: done",
      "  read comments, edit",
      "shows 1 comments, labelled",
    ],
  },
  {
    name: "a person replies just before the board's answer is posted",
    async play(w) {
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION, UNIT]));
      w.before("post", () => w.says("robin", "A1: up"));
      await w.did("answer otherwise", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "down" }));
      w.before("post", () => w.says("robin", "A2: feet"));
      await w.did("answer the same", () => w.a.answerQuestion(w.ref, asked!.ids[1]!, { answer: "feet" }));
      await w.shows();
    },
    gives: [
      "ask: {\"ids\":[\"c1\",\"c2\"],\"numbers\":[1,2]}",
      "  read comments, label on, post, post, read comments",
      "answer otherwise: AlreadyAnswered: Question c1 on <item> was answered by someone else meanwhile: up",
      "  read comments, post, read comments",
      "answer the same: {\"open\":0}",
      "  read comments, post, read comments, label off",
      "shows 6 comments, no label; c1 = \"up\" by <robin>; c2 = \"feet\" by <robin>",
    ],
  },
  {
    name: "an answer to no question comment",
    async play(w) {
      await w.did("answer", () => w.a.answerQuestion(w.ref, null, { answer: "Try again.", question: "It failed twice. What now?", options: ["Try again.", "Stop."] }));
      await w.shows();
    },
    gives: [
      "answer: {\"open\":0}",
      "  read comments, post, read comments",
      "shows 1 comments, no label; none = \"Try again.\" by <self>",
    ],
  },
  {
    name: "a rewrite without questions: posted twice, checked, accepted",
    async play(w) {
      const labels = { add: ["units"], remove: ["bug"] };
      const posted = await w.did("rewrite", () => w.a.postRewrite(w.ref, { ...REWRITE, labels }));
      await w.did("the same again", () => w.a.postRewrite(w.ref, { ...REWRITE, labels }));
      await w.did("check", () => w.a.checkRewrite(w.ref, posted!.id));
      await w.did("settle", () => w.a.settleQuestions(w.ref));
      await w.shows();
      await w.did("answer it as a question", () => w.a.answerQuestion(w.ref, posted!.id, { answer: "Accept" }));
      await w.did("accept", () => w.a.answerQuestion(w.ref, posted!.id, { answer: "Accept", by: "Ada", proposal: "accepted" }));
      await w.did("check it accepted", () => w.a.checkRewrite(w.ref, posted!.id));
      await w.shows();
      await w.did("the same after its answer", () => w.a.postRewrite(w.ref, { ...REWRITE, labels }));
      await w.did("other labels", () => w.a.postRewrite(w.ref, REWRITE));
    },
    gives: [
      "rewrite: {\"id\":\"c1\"}",
      "  label on, read comments, post",
      "the same again: {\"id\":\"c1\"}",
      "  read comments",
      "check: done",
      "  read comments",
      "settle: done",
      "  read comments",
      "shows 1 comments, labelled, waits; rewrite c1, round 1",
      "answer it as a question: AskGone: There is no open question c1 on <item> (it may have been deleted).",
      "  read comments",
      "accept: {\"open\":0}",
      "  read comments, post, read comments, label off",
      "check it accepted: AlreadyAnswered: The rewrite of round 1 on <item> has an answer already.",
      "  read comments",
      "shows 2 comments, no label; c1 = \"Accept\" by Ada (accepted)",
      "the same after its answer: {\"id\":\"c3\"}",
      "  label on, read comments, post",
      "other labels: {\"id\":\"c4\"}",
      "  read comments, post",
    ],
  },
  {
    name: "a rewrite with questions: as recommended it still waits, otherwise it does not",
    async play(w) {
      const posted = await w.did("rewrite", () => w.a.postRewrite(w.ref, REWRITE));
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [{ ...QUESTION, rewrite: posted!.id }, { ...UNIT, rewrite: posted!.id }]));
      await w.did("ask the same without the rewrite", () => w.a.askQuestions(w.ref, [QUESTION]));
      await w.did("answer that", () => w.a.answerQuestion(w.ref, w.comments().at(-1)!, { answer: "up" }));
      await w.did("answer as recommended", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "down" }));
      await w.shows();
      const second = await w.did("round 2", () => w.a.postRewrite(w.ref, { ...REWRITE, round: 2 }));
      const again = await w.did("its question", () => w.a.askQuestions(w.ref, [{ ...QUESTION, rewrite: second!.id }]));
      await w.did("answer round 1's other question", () => w.a.answerQuestion(w.ref, asked!.ids[1]!, { answer: "metres" }));
      await w.did("answer round 2's as recommended", () => w.a.answerQuestion(w.ref, again!.ids[0]!, { answer: "down: always" }));
      await w.shows();
      const third = await w.did("round 3", () => w.a.postRewrite(w.ref, { ...REWRITE, round: 3 }));
      const last = await w.did("its question", () => w.a.askQuestions(w.ref, [{ ...UNIT, rewrite: third!.id }]));
      await w.did("answer otherwise", () => w.a.answerQuestion(w.ref, last!.ids[0]!, { answer: "feet" }));
      await w.shows();
    },
    gives: [
      "rewrite: {\"id\":\"c1\"}",
      "  label on, read comments, post",
      "ask: {\"ids\":[\"c2\",\"c3\"],\"numbers\":[1,2]}",
      "  read comments, post, post, read comments",
      "ask the same without the rewrite: {\"ids\":[\"c4\"],\"numbers\":[3]}",
      "  read comments, post, read comments",
      "answer that: {\"open\":2}",
      "  read comments, post, read comments",
      "answer as recommended: {\"open\":1}",
      "  read comments, post, read comments",
      "shows 6 comments, labelled, waits; open c3; c4 = \"up\" by <self>; c2 = \"down\" by <self>",
      "round 2: {\"id\":\"c7\"}",
      "  read comments, post",
      "its question: {\"ids\":[\"c8\"],\"numbers\":[4]}",
      "  read comments, post, read comments",
      "answer round 1's other question: {\"open\":1}",
      "  read comments, post, read comments",
      "answer round 2's as recommended: {\"open\":0}",
      "  read comments, post, read comments",
      "shows 10 comments, labelled, waits; c4 = \"up\" by <self>; c2 = \"down\" by <self>; c3 = \"metres\" by <self>; c8 = \"down: always\" by <self>; rewrite c7, round 2",
      "round 3: {\"id\":\"c11\"}",
      "  read comments, post",
      "its question: {\"ids\":[\"c12\"],\"numbers\":[5]}",
      "  read comments, post, read comments",
      "answer otherwise: {\"open\":0}",
      "  read comments, post, read comments, label off",
      "shows 13 comments, no label; c4 = \"up\" by <self>; c2 = \"down\" by <self>; c3 = \"metres\" by <self>; c8 = \"down: always\" by <self>; c12 = \"feet\" by <self>; rewrite c11, round 3",
    ],
  },
  {
    name: "a rewrite's question names the answers that keep it: a link's Reject and a duplicate's close keep it waiting (#475)",
    async play(w) {
      const link: QuestionWrite = { question: "Blocked by #2?", options: ["Accept", "Reject"], recommendation: "Accept", parked: "needs-decision", step: "triage" };
      const duplicate: QuestionWrite = { question: "Duplicate of #3?", options: ["Accept", "Reject", "Close 1 as a duplicate of 3"], recommendation: "Accept", parked: "needs-decision", step: "triage" };
      const posted = await w.did("rewrite", () => w.a.postRewrite(w.ref, REWRITE));
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [
        { ...link, rewrite: posted!.id, keeps: ["Accept", "Reject"] },
        { ...duplicate, rewrite: posted!.id, keeps: ["Accept", "Close 1 as a duplicate of 3", "Reject"] },
      ]));
      await w.did("reject the link", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "Reject" }));
      await w.did("close as the duplicate", () => w.a.answerQuestion(w.ref, asked!.ids[1]!, { answer: "Close 1 as a duplicate of 3" }));
      await w.shows();
      const second = await w.did("round 2", () => w.a.postRewrite(w.ref, { ...REWRITE, round: 2 }));
      const again = await w.did("its question", () => w.a.askQuestions(w.ref, [{ ...link, rewrite: second!.id, keeps: ["Accept", "Reject"] }]));
      await w.did("answer otherwise", () => w.a.answerQuestion(w.ref, again!.ids[0]!, { answer: "Not sure yet" }));
      await w.shows();
    },
    gives: [
      "rewrite: {\"id\":\"c1\"}",
      "  label on, read comments, post",
      "ask: {\"ids\":[\"c2\",\"c3\"],\"numbers\":[1,2]}",
      "  read comments, post, post, read comments",
      "reject the link: {\"open\":1}",
      "  read comments, post, read comments",
      "close as the duplicate: {\"open\":0}",
      "  read comments, post, read comments",
      "shows 5 comments, labelled, waits; c2 = \"Reject\" by <self>; c3 = \"Close 1 as a duplicate of 3\" by <self>; rewrite c1, round 1",
      "round 2: {\"id\":\"c6\"}",
      "  read comments, post",
      "its question: {\"ids\":[\"c7\"],\"numbers\":[3]}",
      "  read comments, post, read comments",
      "answer otherwise: {\"open\":0}",
      "  read comments, post, read comments, label off",
      "shows 8 comments, no label; c2 = \"Reject\" by <self>; c3 = \"Close 1 as a duplicate of 3\" by <self>; c7 = \"Not sure yet\" by <self>; rewrite c6, round 2",
    ],
  },
  {
    name: "the description changes under a rewrite; the rewrite is deleted",
    async play(w) {
      const posted = await w.did("rewrite", () => w.a.postRewrite(w.ref, REWRITE));
      w.describes("Show the tides by day.");
      await w.did("check", () => w.a.checkRewrite(w.ref, posted!.id));
      await w.did("the same again", () => w.a.postRewrite(w.ref, REWRITE));
      await w.did("check it still", () => w.a.checkRewrite(w.ref, posted!.id));
      w.deletes(posted!.id);
      await w.did("check the deleted one", () => w.a.checkRewrite(w.ref, posted!.id));
      await w.shows();
    },
    gives: [
      "rewrite: {\"id\":\"c1\"}",
      "  label on, read comments, post",
      "check: BodyChanged: The description of <item> changed on <host> since the rewrite of round 1 was written.",
      "  read comments",
      "the same again: {\"id\":\"c1\"}",
      "  read comments",
      "check it still: BodyChanged: The description of <item> changed on <host> since the rewrite of round 1 was written.",
      "  read comments",
      "check the deleted one: AskGone: The rewrite comment c1 on <item> is gone (it may have been deleted).",
      "  read comments",
      "shows 0 comments, labelled",
    ],
  },
  {
    name: "the description changes before the rewrite is posted: the comment is of the text the triage read (#543)",
    async play(w) {
      w.describes("Show the tides.\n\nPer harbour.");
      const same = await w.did("rewrite, nothing changed", () => w.a.postRewrite(w.ref, { ...REWRITE, original: "Show the tides.\nPer harbour." }));
      await w.did("check", () => w.a.checkRewrite(w.ref, same!.id));
      const posted = await w.did("round 2, made from another text", () => w.a.postRewrite(w.ref, { ...REWRITE, round: 2, original: "Show the tides." }));
      await w.did("check round 2", () => w.a.checkRewrite(w.ref, posted!.id));
      await w.did("round 2 again", () => w.a.postRewrite(w.ref, { ...REWRITE, round: 2, original: "Show the tides." }));
    },
    gives: [
      "rewrite, nothing changed: {\"id\":\"c1\"}",
      "  label on, read comments, post",
      "check: done",
      "  read comments",
      "round 2, made from another text: {\"id\":\"c2\"}",
      "  read comments, post",
      "check round 2: BodyChanged: The description of <item> changed on <host> since the rewrite of round 2 was written.",
      "  read comments",
      "round 2 again: {\"id\":\"c2\"}",
      "  read comments",
    ],
  },
  {
    name: "a rewrite the work went on past does not wait again when its question comment is deleted (#543)",
    async play(w) {
      const posted = await w.did("rewrite", () => w.a.postRewrite(w.ref, REWRITE));
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [{ ...QUESTION, rewrite: posted!.id }]));
      await w.did("answer otherwise", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "up" }));
      await w.did("keep", () => w.a.keepAnswers(w.ref));
      w.deletes(asked!.ids[0]!);
      await w.shows();
      const next = await w.did("round 2", () => w.a.postRewrite(w.ref, { ...REWRITE, round: 2 }));
      await w.shows();
      const again = await w.did("ask in round 2", () => w.a.askQuestions(w.ref, [{ ...UNIT, rewrite: next!.id }]));
      await w.did("answer as recommended", () => w.a.answerQuestion(w.ref, again!.ids[0]!, { answer: "metres" }));
      w.deletes(again!.ids[0]!);
      await w.shows();
    },
    gives: [
      "rewrite: {\"id\":\"c1\"}",
      "  label on, read comments, post",
      "ask: {\"ids\":[\"c2\"],\"numbers\":[1]}",
      "  read comments, post, read comments",
      "answer otherwise: {\"open\":0}",
      "  read comments, post, read comments, label off",
      "keep: done",
      "  read comments",
      "shows 2 comments, no label",
      "round 2: {\"id\":\"c4\"}",
      "  label on, read comments, post",
      "shows 3 comments, labelled, waits; rewrite c4, round 2",
      "ask in round 2: {\"ids\":[\"c5\"],\"numbers\":[2]}",
      "  read comments, post, read comments",
      "answer as recommended: {\"open\":0}",
      "  read comments, post, read comments",
      "shows 4 comments, labelled, waits; rewrite c4, round 2",
    ],
  },
  {
    name: "an implementor's decisions are no question",
    async play(w) {
      await w.did("decisions", () => w.a.postAssumptions(w.ref, [{ question: "Metres or feet?", chosen: "metres", others: ["feet"], why: "SI." }]));
      await w.did("settle", () => w.a.settleQuestions(w.ref));
      await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION]));
      await w.shows();
    },
    gives: [
      "decisions: {\"id\":\"c1\"}",
      "  post",
      "settle: done",
      "  read comments",
      "ask: {\"ids\":[\"c2\"],\"numbers\":[1]}",
      "  read comments, label on, post, read comments",
      "shows 2 comments, labelled, waits; open c2",
    ],
  },
  {
    name: "the second question's post fails, and both are asked again",
    async play(w) {
      w.before("post", async () => w.before("post", async () => w.fails("post", 502)));
      await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION, UNIT]));
      await w.did("ask again", () => w.a.askQuestions(w.ref, [QUESTION, UNIT]));
      await w.shows();
    },
    gives: [
      "ask: WriteLater 502",
      "  read comments, label on, post, post",
      "ask again: {\"ids\":[\"c1\",\"c2\"],\"numbers\":[1,2]}",
      "  read comments, post, read comments",
      "shows 2 comments, labelled, waits; open c1; open c2",
    ],
  },
  {
    // A post the host took though it answered 502, and a retry whose read does not show it yet (#486): here another machine asks between
    // the read and the post, which leaves the same two copies.
    name: "a question posted twice: the later copy goes",
    async play(w) {
      w.before("post", () => w.machine("laptop-b").askQuestions(w.ref, [QUESTION]));
      await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION]));
      await w.shows();
    },
    gives: [
      "ask: {\"ids\":[\"c1\"],\"numbers\":[1]}",
      "  read comments, label on, read comments, post, read comments, post, read comments, take back",
      "shows 1 comments, labelled, waits; open c1",
    ],
  },
  {
    name: "writes that fail, for good and for now",
    async play(w) {
      w.fails("label on", 403);
      await w.did("ask, the label refused", () => w.a.askQuestions(w.ref, [QUESTION]));
      w.fails("label on", 502);
      await w.did("rewrite, the label not now", () => w.a.postRewrite(w.ref, REWRITE));
      w.fails("post", 403);
      await w.did("rewrite, the comment refused", () => w.a.postRewrite(w.ref, REWRITE));
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION]));
      w.fails("post", 502);
      await w.did("answer, not now", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "up" }));
      w.fails("label off", 502);
      await w.did("answer, the label not now", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "up" }));
      await w.did("settle", () => w.a.settleQuestions(w.ref));
      await w.shows();
    },
    gives: [
      "ask, the label refused: refused 403",
      "  read comments, label on",
      "rewrite, the label not now: WriteLater 502",
      "  label on",
      "rewrite, the comment refused: refused 403",
      "  label on, read comments, post",
      "ask: {\"ids\":[\"c1\"],\"numbers\":[1]}",
      "  read comments, post, read comments",
      "answer, not now: refused 502",
      "  read comments, post",
      "answer, the label not now: refused 502",
      "  read comments, post, read comments, label off",
      "settle: done",
      "  read comments, label off",
      "shows 2 comments, no label; c1 = \"up\" by <self>",
    ],
  },
  {
    name: "a post the host took before it failed is found again",
    async play(w) {
      w.fails("post", 502, "applied");
      await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION]));
      await w.did("ask again", () => w.a.askQuestions(w.ref, [QUESTION]));
      w.fails("post", 502, "applied");
      await w.did("rewrite", () => w.a.postRewrite(w.ref, REWRITE));
      await w.did("rewrite again", () => w.a.postRewrite(w.ref, REWRITE));
      await w.shows();
    },
    gives: {
      github: [
        "ask: WriteLater 502",
        "  read comments, label on, post",
        "ask again: {\"ids\":[\"c1\"],\"numbers\":[1]}",
        "  read comments",
        "rewrite: WriteLater 502",
        "  read comments, post",
        "rewrite again: {\"id\":\"c2\"}",
        "  read comments",
        "shows 2 comments, labelled, waits; open c1; rewrite c2, round 1",
      ],
      jira: [
        "ask: WriteLater 502",
        "  read comments, label on, post",
        "ask again: {\"ids\":[\"c2\"],\"numbers\":[1]}",
        "  read comments, post, read comments",
        "rewrite: WriteLater 502",
        "  read comments, post",
        "rewrite again: {\"id\":\"c4\"}",
        "  read comments, post",
        "shows 4 comments, labelled, waits; open c2; rewrite c4, round 1",
      ],
    },
  },
  {
    name: "another machine's comments",
    async play(w) {
      const b = w.machine("laptop-b");
      const asked = await w.did("a asks", () => w.a.askQuestions(w.ref, [QUESTION]));
      await w.did("b asks the same and one more", () => b.askQuestions(w.ref, [QUESTION, UNIT]));
      await w.did("b answers a's", () => b.answerQuestion(w.ref, asked!.ids[0]!, { answer: "up" }));
      await w.did("a answers it too", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: "down" }));
      const posted = await w.did("a's rewrite", () => w.a.postRewrite(w.ref, REWRITE));
      await w.did("b's, the same", () => b.postRewrite(w.ref, REWRITE));
      await w.did("b rejects it", () => b.answerQuestion(w.ref, posted!.id, { answer: "Reject", proposal: "rejected" }));
      await w.did("a checks it", () => w.a.checkRewrite(w.ref, posted!.id));
      await w.shows();
    },
    gives: [
      "a asks: {\"ids\":[\"c1\"],\"numbers\":[1]}",
      "  read comments, label on, post, read comments",
      "b asks the same and one more: {\"ids\":[\"c1\",\"c2\"],\"numbers\":[1,2]}",
      "  read comments, post, read comments",
      "b answers a's: {\"open\":1}",
      "  read comments, post, read comments",
      "a answers it too: AlreadyAnswered: Question c1 on <item> has an answer already.",
      "  read comments",
      "a's rewrite: {\"id\":\"c4\"}",
      "  read comments, post",
      "b's, the same: {\"id\":\"c4\"}",
      "  read comments",
      "b rejects it: {\"open\":1}",
      "  read comments, post, read comments",
      "a checks it: AlreadyAnswered: The rewrite of round 1 on <item> has an answer already.",
      "  read comments",
      "shows 5 comments, labelled, waits; open c2; c1 = \"up\" by <self>; c4 = \"Reject\" by <self> (rejected)",
    ],
  },
  {
    name: "markup, a mention and a marker in the texts",
    async play(w) {
      const asked = await w.did("ask", () => w.a.askQuestions(w.ref, [{ ...QUESTION, question: MARKUP, context: MARKUP, options: [{ label: "*up*", description: MARKUP }] }]));
      await w.did("ask again", () => w.a.askQuestions(w.ref, [{ ...QUESTION, question: MARKUP, context: MARKUP, options: [{ label: "*up*", description: MARKUP }] }]));
      const posted = await w.did("rewrite", () => w.a.postRewrite(w.ref, { round: 1, text: MARKUP }));
      await w.did("rewrite again", () => w.a.postRewrite(w.ref, { round: 1, text: `\n${MARKUP}\n` }));
      await w.did("answer", () => w.a.answerQuestion(w.ref, asked!.ids[0]!, { answer: MARKUP }));
      await w.did("check", () => w.a.checkRewrite(w.ref, posted!.id));
      const item = await w.item();
      assert.equal(item.answers![0]!.question, MARKUP);
      assert.equal(item.answers![0]!.answer, MARKUP);
      assert.equal(item.hostRecord!.rewrite!.text, MARKUP);
    },
    gives: [
      "ask: {\"ids\":[\"c1\"],\"numbers\":[1]}",
      "  read comments, label on, post, read comments",
      "ask again: {\"ids\":[\"c1\"],\"numbers\":[1]}",
      "  read comments",
      "rewrite: {\"id\":\"c2\"}",
      "  read comments, post",
      "rewrite again: {\"id\":\"c2\"}",
      "  read comments",
      "answer: {\"open\":0}",
      "  read comments, post, read comments",
      "check: done",
      "  read comments",
    ],
  },
  {
    name: "texts over the host's limit",
    async play(w) {
      const long = "x".repeat(70_000);
      await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION, { ...QUESTION, question: long }]));
      await w.did("rewrite", () => w.a.postRewrite(w.ref, { round: 1, text: long }));
      await w.did("decisions", () => w.a.postAssumptions(w.ref, [{ question: "Which?", chosen: long, others: [], why: "" }]));
      await w.did("answer", () => w.a.answerQuestion(w.ref, null, { answer: long }));
      await w.shows();
    },
    gives: [
      "ask: TooLarge: A question on <item> is over <limit> characters.",
      "  read comments",
      "rewrite: TooLarge: The rewrite on <item> is over <limit> characters.",
      "  nothing",
      "decisions: TooLarge: The list of decisions on <item> is over <limit> characters.",
      "  nothing",
      "answer: TooLarge: The answer on <item> is over <limit> characters.",
      "  read comments",
      "shows 0 comments, no label",
    ],
  },
  {
    name: "the token's own account cannot be read at first",
    async play(w) {
      await w.did("ask", () => w.a.askQuestions(w.ref, [QUESTION]));
      w.fails("whoami", 502);
      await w.did("a machine just started asks the same", () => w.machine("b").askQuestions(w.ref, [QUESTION]));
      w.fails("whoami", 502);
      await w.did("one settles", () => w.machine("c").settleQuestions(w.ref));
      const posted = await w.did("rewrite", () => w.a.postRewrite(w.ref, REWRITE));
      w.fails("whoami", 502);
      await w.did("one posts the same rewrite", () => w.machine("d").postRewrite(w.ref, REWRITE));
      w.fails("whoami", 502);
      await w.did("one checks it", () => w.machine("e").checkRewrite(w.ref, posted!.id));
      w.fails("whoami", 502);
      await w.did("one answers the question", () => w.machine("f").answerQuestion(w.ref, w.comments()[0]!, { answer: "up" }));
      await w.shows();
    },
    gives: [
      "ask: {\"ids\":[\"c1\"],\"numbers\":[1]}",
      "  read comments, label on, post, read comments",
      "a machine just started asks the same: WriteLater 502",
      "  nothing",
      "one settles: refused 502",
      "  nothing",
      "rewrite: {\"id\":\"c2\"}",
      "  read comments, post",
      "one posts the same rewrite: WriteLater 502",
      "  nothing",
      "one checks it: refused 502",
      "  nothing",
      "one answers the question: refused 502",
      "  nothing",
      "shows 2 comments, labelled, waits; open c1; rewrite c2, round 1",
    ],
  },
  {
    name: "a rewrite that proposes nothing, posted before its questions: nothing waits for a person until they are there (#637)",
    async play(w) {
      const { body } = await w.item();
      const posted = await w.did("the description as it is", () => w.a.postRewrite(w.ref, { round: 1, text: body!, original: body! }));
      await w.shows();
      await w.did("its question", () => w.a.askQuestions(w.ref, [{ ...QUESTION, rewrite: posted!.id }]));
      await w.shows();
    },
    gives: [
      "the description as it is: {\"id\":\"c1\"}",
      "  label on, read comments, post",
      "shows 1 comments, labelled; rewrite c1, round 1",
      "its question: {\"ids\":[\"c2\"],\"numbers\":[1]}",
      "  read comments, post, read comments",
      "shows 2 comments, labelled, waits; open c2; rewrite c1, round 1",
    ],
  },
];

/** Plays it: `lines` in words every host shares, `raw` all that was sent and came back. */
export async function play(world: World, situation: Situation): Promise<{ lines: string[]; raw: string[] }> {
  const lines: string[] = [];
  const raw: string[] = [];
  const seen: string[] = [];
  const neutral = (text: string): string => {
    for (const id of world.comments()) if (!seen.includes(id)) seen.push(id);
    let out = text;
    for (const [n, id] of seen.entries()) out = out.replaceAll(id, `c${n + 1}`);
    const { words } = world;
    return out.replaceAll(words.item, "<item>").replaceAll(words.host, "<host>").replaceAll(words.robin, "<robin>").replaceAll(words.self, "<self>").replaceAll(words.limit, "<limit>");
  };
  let from = 0;
  const w: Play = {
    ...world,
    a: world.machine("laptop-a"),
    async did(what, act) {
      from = world.requests.length;
      let result: Awaited<ReturnType<typeof act>> | undefined;
      let said: string;
      try {
        result = await act();
        raw.push(`${what}: ${JSON.stringify(result)}`);
        const { at: _at, ...rest } = (result ?? {}) as { at?: string };
        said = result === undefined ? "done" : JSON.stringify(rest);
      } catch (error) {
        const { name, message } = error as Error;
        raw.push(`${what}: ${name}: ${message}`);
        // The host's own words name its paths; the status is enough.
        said = /^(GitHub|Jira) \d+ on /.test(message) ? `${name === "WriteLater" ? name : "refused"} ${message.split(" ")[1]}` : `${name}: ${message}`;
      }
      const requests = world.requests.slice(from);
      raw.push(...requests.map((each) => `  ${each.raw}`));
      lines.push(neutral(`${what}: ${said}`), `  ${requests.filter((each) => SHOWN.includes(each.step)).map((each) => each.step).join(", ") || "nothing"}`);
      return result;
    },
    async shows() {
      const item = await world.item();
      raw.push(`shows ${JSON.stringify({ questions: item.openQuestions, answers: item.answers, record: item.hostRecord, assumptions: item.assumptions, needsDecision: item.needsDecision, labels: item.labels })}`);
      lines.push(neutral([
        `shows ${world.comments().length} comments, ${world.labelled() ? "labelled" : "no label"}${item.needsDecision ? ", waits" : ""}`,
        ...(item.openQuestions ?? []).map((each) => `open ${each.id}`),
        ...(item.answers ?? []).map((each) => `${each.to ?? "none"} = ${JSON.stringify(each.answer)} by ${each.by}${each.proposal ? ` (${each.proposal})` : ""}`),
        ...(item.hostRecord?.rewrite ? [`rewrite ${item.hostRecord.rewrite.id}, round ${item.hostRecord.rewrite.round}`] : []),
      ].join("; ")));
    },
  };
  await situation.play(w);
  return { lines, raw };
}

for (const [name, world] of [["GitHub", githubWorld], ["Jira Cloud", () => jiraWorld("cloud")], ["Jira Data Center", () => jiraWorld("datacenter")]] as const) {
  describe(`the thread's rules on ${name}`, () => {
    for (const situation of SITUATIONS) {
      test(situation.name, async () => {
        const { gives } = situation;
        assert.deepEqual((await play(world(), situation)).lines, Array.isArray(gives) ? gives : name === "GitHub" ? gives.github : gives.jira);
      });
    }
  });
}
