import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "./client.ts";
import { fakeIssues, ISSUES_API } from "./fakeIssues.ts";
import { pushRights } from "./pushRights.ts";
import type { RestComment } from "./rest.ts";

const reply = (login: string, body = "A1: yes", type = "User"): RestComment => ({ id: 1, body, user: { login, type }, created_at: "2026-11-22T09:00:00Z", author_association: "OWNER" });

test("push rights: write, maintain and admin answer; read, triage, an unknown login and a failed read do not, and a failure is asked again (decision 221)", async () => {
  const fake = fakeIssues("harbour/tides", [1]);
  let clock = 0;
  const rights = pushRights(createClient({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch }), () => clock, 1000);
  for (const [login, role] of [["w", "write"], ["m", "maintain"], ["a", "admin"], ["r", "read"], ["t", "triage"]]) fake.permissions.set(login!, role!);
  fake.fail((call) => call.includes("/collaborators/down/"), 502);
  const comments = ["w", "m", "a", "r", "t", "down"].map((login) => reply(login));
  const may = await rights.mayAnswer([...comments, reply("plain", "Just a comment."), reply("self"), reply("w", "A1: yes", "Bot")], "self");
  assert.deepEqual(comments.filter((each) => may(each)).map((each) => each.user!.login), ["w", "m", "a"]);
  assert.equal(may(reply("w", "A1: yes", "Bot")), false);
  // Neither a plain comment's author nor the token's own login nor a bot is asked.
  assert.deepEqual(fake.calls.filter((call) => /plain|self|Bot/.test(call)), []);
  fake.clear();
  // Kept a while: only the failed one is asked again; after the while, each is.
  fake.permissions.set("down", "write");
  assert.ok((await rights.mayAnswer([reply("down")], "self"))(reply("down")));
  assert.deepEqual(fake.calls.map((call) => call.split("/collaborators/")[1]), ["down/permission"]);
  clock = 1001;
  fake.permissions.set("w", "read");
  assert.equal((await rights.mayAnswer([reply("w")], "self"))(reply("w")), false);
});
