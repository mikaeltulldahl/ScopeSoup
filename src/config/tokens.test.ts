import assert from "node:assert/strict";
import { test } from "node:test";
import { itemToken, takeTokens, withoutTokens } from "./tokens.ts";
import type { ProjectConfig } from "./types.ts";

const ENV = { PATH: "/bin", SCOPESOUP_CONFIG: "c", SCOPESOUP_GITHUB_TOKEN: "synthetic-g", SCOPESOUP_JIRA_TOKEN: "synthetic-j", SCOPESOUP_UPDATE_TOKEN: "synthetic-u", GH_TOKEN: "the person's own" };

test("Scope Soup's tokens are left out, but for the one kept; everything else stays", () => {
  assert.deepEqual(withoutTokens(ENV), { PATH: "/bin", SCOPESOUP_CONFIG: "c", GH_TOKEN: "the person's own" });
  assert.deepEqual(withoutTokens(ENV, "SCOPESOUP_JIRA_TOKEN"), { PATH: "/bin", SCOPESOUP_CONFIG: "c", SCOPESOUP_JIRA_TOKEN: "synthetic-j", GH_TOKEN: "the person's own" });
  assert.deepEqual(withoutTokens({ ScopeSoup_GitHub_Token: "synthetic-g" }), {});
});

test("taking the tokens leaves the process's environment without them, and gives them to the caller", () => {
  const env = { ...ENV };
  assert.deepEqual(takeTokens(env), ENV);
  assert.deepEqual(env, withoutTokens(ENV));
});

test("the item commands need the token of the host the Items are on, and none on the meta branch", () => {
  const on = (kind?: string): Pick<ProjectConfig, "host"> => (kind ? { host: { kind } } : {}) as Pick<ProjectConfig, "host">;
  assert.equal(itemToken(on("github"), {}), "SCOPESOUP_GITHUB_TOKEN");
  assert.equal(itemToken(on("jira"), { SCOPESOUP_GITHUB_REPO: "acme/widgets" }), "SCOPESOUP_JIRA_TOKEN");
  assert.equal(itemToken(on("metaBranch"), { SCOPESOUP_GITHUB_REPO: "acme/widgets" }), undefined);
  assert.equal(itemToken(on(), { SCOPESOUP_GITHUB_REPO: "acme/widgets" }), "SCOPESOUP_GITHUB_TOKEN");
  assert.equal(itemToken(on(), { SCOPESOUP_GITHUB_REPO: "acme/widgets", SCOPESOUP_META_REPO: "repo" }), undefined);
  assert.equal(itemToken(on(), {}), undefined);
});
