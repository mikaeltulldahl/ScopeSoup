import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "./client.ts";
import { fakeIssues, ISSUES_API } from "./fakeIssues.ts";
import type { FailedRead } from "./pushRights.ts";
import { pushRights } from "./pushRights.ts";
import type { RestComment } from "./rest.ts";

const reply = (login: string, body = "A1: yes", type = "User"): RestComment => ({ id: 1, body, user: { login, type }, created_at: "2026-11-22T09:00:00Z", author_association: "OWNER" });

function setUp(ttl = 1000) {
  const fake = fakeIssues("harbour/tides", [1]);
  const clock = { now: 0 };
  const warned: string[] = [];
  const rights = pushRights(createClient({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: fake.fetch }), () => clock.now, (line) => warned.push(line), ttl);
  const allowed = async (logins: string[]): Promise<{ allowed: string[]; failed: FailedRead | null }> => {
    const rule = await rights.mayAnswer(logins.map((login) => reply(login)), "self");
    return { allowed: logins.filter((login) => rule.may(reply(login))), failed: rule.failed };
  };
  return { fake, clock, warned, rights, allowed };
}

test("push rights: write, maintain and admin answer; read, triage and an unknown login do not (decision 221)", async () => {
  const { fake, rights, allowed } = setUp();
  // `role_name` as GitHub gives it; `permission` is its base, which is what counts.
  for (const [login, role] of [["w", "write"], ["m", "maintain"], ["a", "admin"], ["r", "read"], ["t", "triage"]]) fake.permissions.set(login!, role!);
  assert.deepEqual(await allowed(["w", "m", "a", "r", "t", "nobody"]), { allowed: ["w", "m", "a"], failed: null });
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
  assert.deepEqual(await allowed(["rel", "look"]), { allowed: ["rel"], failed: null });
});

test("push rights: a failed read is reported and waits a while before it is asked again; what was read before is kept for three whiles (decision 221)", async () => {
  const { fake, clock, warned, allowed } = setUp();
  const asked = (): number => fake.calls.filter((call) => call.includes("/collaborators/w/")).length;
  fake.permissions.set("w", "write");
  fake.fail((call) => call.includes("/collaborators/w/"), 502);
  assert.deepEqual(await allowed(["w"]), { allowed: [], failed: { again: 1000, passing: true } });
  // Not asked again before its wait is over, however often it is looked at.
  assert.deepEqual(await allowed(["w"]), { allowed: [], failed: { again: 1000, passing: true } });
  assert.equal(asked(), 1);
  clock.now = 1000;
  assert.deepEqual(await allowed(["w"]), { allowed: ["w"], failed: null });
  assert.equal(asked(), 2);
  // Past the while (read at 1000, kept to 2000), a failed read keeps what was read before.
  clock.now = 2001;
  fake.fail((call) => call.includes("/collaborators/w/"), 502);
  assert.deepEqual(await allowed(["w"]), { allowed: ["w"], failed: { again: 3001, passing: true } });
  clock.now = 3001;
  fake.fail((call) => call.includes("/collaborators/w/"), 502);
  assert.deepEqual(await allowed(["w"]), { allowed: ["w"], failed: { again: 4001, passing: true } });
  // Three whiles after it was read, nothing is kept.
  clock.now = 4001;
  fake.fail((call) => call.includes("/collaborators/w/"), 502);
  assert.deepEqual(await allowed(["w"]), { allowed: [], failed: { again: 5001, passing: true } });
  assert.equal(asked(), 5);
  assert.deepEqual(warned, []);
});

test("push rights: a lasting refusal is said once, and nobody is asked again for the while (decision 221)", async () => {
  const { fake, clock, warned, allowed } = setUp();
  const asked = (): number => fake.calls.filter((call) => call.includes("/collaborators/")).length;
  fake.fail((call) => call.includes("/collaborators/"), 403, { times: 100 });
  assert.deepEqual(await allowed(["x", "y"]), { allowed: [], failed: { again: 1000, passing: false } });
  assert.equal(asked(), 2);
  for (const at of [0, 300, 999]) {
    clock.now = at;
    assert.deepEqual(await allowed(["x", "y"]), { allowed: [], failed: { again: 1000, passing: false } });
  }
  assert.equal(asked(), 2);
  clock.now = 1000;
  assert.deepEqual(await allowed(["x", "y"]), { allowed: [], failed: { again: 2000, passing: false } });
  assert.equal(asked(), 4);
  assert.equal(warned.length, 1);
  assert.match(warned[0]!, /refused to say who has push rights/);
  assert.match(warned[0]!, /only people whose rights were read before count/);
});

test("push rights: after a read went through, the next refusal is said again; a failure other than a 403 is said as not read (decision 221)", async () => {
  const { fake, warned, allowed } = setUp();
  fake.permissions.set("w", "write");
  fake.fail((call) => call.includes("/collaborators/x/"), 403);
  await allowed(["x"]);
  assert.deepEqual(await allowed(["w"]), { allowed: ["w"], failed: null });
  fake.fail((call) => call.includes("/collaborators/y/"), 401);
  await allowed(["y"]);
  assert.equal(warned.length, 2);
  assert.match(warned[0]!, /^GitHub refused to say who has push rights/);
  assert.match(warned[1]!, /^Who has push rights on GitHub could not be read/);
});
