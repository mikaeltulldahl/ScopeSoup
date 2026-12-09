import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "./client.ts";
import { fakeIssues, ISSUES_API } from "./fakeIssues.ts";
import { pushRights } from "./pushRights.ts";
import type { RestComment } from "./rest.ts";

const reply = (login: string, body = "A1: yes", type = "User"): RestComment => ({ id: 1, body, user: { login, type }, created_at: "2026-11-22T09:00:00Z", author_association: "OWNER" });

function setUp(ttl = 1000) {
  const fake = fakeIssues("harbour/tides", [1]);
  const clock = { now: 0 };
  const warned: string[] = [];
  const rights = pushRights(createClient({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch }), () => clock.now, (line) => warned.push(line), ttl);
  const allowed = async (logins: string[]): Promise<{ allowed: string[]; failed: boolean }> => {
    const rule = await rights.mayAnswer(logins.map((login) => reply(login)), "self");
    return { allowed: logins.filter((login) => rule.may(reply(login))), failed: rule.failed };
  };
  return { fake, clock, warned, rights, allowed };
}

test("push rights: write, maintain and admin answer; read, triage and an unknown login do not (decision 221)", async () => {
  const { fake, rights, allowed } = setUp();
  // `role_name` as GitHub gives it; `permission` is its base, which is what counts.
  for (const [login, role] of [["w", "write"], ["m", "maintain"], ["a", "admin"], ["r", "read"], ["t", "triage"]]) fake.permissions.set(login!, role!);
  assert.deepEqual(await allowed(["w", "m", "a", "r", "t", "nobody"]), { allowed: ["w", "m", "a"], failed: false });
  const rule = await rights.mayAnswer([reply("plain", "Just a comment."), reply("self"), reply("w", "A1: yes", "Bot")], "self");
  assert.equal(rule.may(reply("w", "A1: yes", "Bot")), false);
  // Neither a plain comment's author nor the token's own login nor a bot is asked.
  assert.deepEqual(fake.calls.filter((call) => /plain|self|Bot/.test(call)), []);
});

test("push rights: a custom repository role counts by its base permission (decision 221)", async () => {
  const { fake, allowed } = setUp();
  fake.permissions.set("rel", "release-manager");
  fake.customBase.set("release-manager", "write");
  fake.permissions.set("look", "auditor");
  fake.customBase.set("auditor", "read");
  assert.deepEqual(await allowed(["rel", "look"]), { allowed: ["rel"], failed: false });
});

test("push rights: a failed read is reported, keeps what was read before, and is asked again; a refusal is said once (decision 221)", async () => {
  const { fake, clock, warned, allowed } = setUp();
  fake.permissions.set("w", "write");
  fake.fail((call) => call.includes("/collaborators/w/"), 502);
  assert.deepEqual(await allowed(["w"]), { allowed: [], failed: true });
  // Asked again: now it counts.
  assert.deepEqual(await allowed(["w"]), { allowed: ["w"], failed: false });
  // Past the while, a failed read keeps what was read before.
  clock.now = 1001;
  fake.fail((call) => call.includes("/collaborators/w/"), 502);
  assert.deepEqual(await allowed(["w"]), { allowed: ["w"], failed: true });
  assert.deepEqual(warned, []);
  // A refusal that is no outage is said once, however often it comes.
  fake.fail((call) => call.includes("/collaborators/"), 403, { times: 2 });
  assert.deepEqual(await allowed(["x", "y"]), { allowed: [], failed: true });
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /refused to say who has push rights/);
});
