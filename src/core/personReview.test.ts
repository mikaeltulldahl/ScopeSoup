import assert from "node:assert/strict";
import { test } from "node:test";
import { guardedFiles, pathMatches, personCriteriaPrompt, personReviewWhy } from "./personReview.ts";

test("path patterns match as .gitignore reads them (decision 212)", () => {
  // No slash, or only a trailing one: at any depth.
  assert.ok(pathMatches("*.sql", "db/migrations/1.sql"));
  assert.ok(pathMatches("billing/", "src/billing/pay.ts"));
  assert.ok(pathMatches("billing", "src/billing/pay.ts"));
  // A slash at the start or in the middle: from the root.
  assert.ok(pathMatches("/src/billing/", "src/billing/pay.ts"));
  assert.ok(!pathMatches("/billing/", "src/billing/pay.ts"));
  assert.ok(pathMatches("src/*.ts", "src/a.ts"));
  assert.ok(!pathMatches("src/*.ts", "src/core/a.ts"));
  assert.ok(pathMatches("src/**/*.ts", "src/core/deep/a.ts"));
  assert.ok(pathMatches("docs/**", "docs/a/b.md"));
  assert.ok(pathMatches("a?.ts", "lib/ab.ts"));
  assert.ok(!pathMatches("a.ts", "lib/ab.ts"));
  // Blank lines and comments match nothing; a backslash path is read as a slash path.
  assert.ok(!pathMatches("", "a.ts"));
  assert.ok(!pathMatches("# billing", "billing/a.ts"));
  assert.ok(pathMatches("/src/billing/", "src\\billing\\pay.ts"));
  assert.deepEqual(guardedFiles(["*.sql", "/infra/"], ["a.ts", "x/1.sql", "infra/main.tf", "src/infra/x"]), ["x/1.sql", "infra/main.tf"]);
});

test("why a person reviews: the label whatever the setting, always, a guarded path, or the reviewer's word on the project's criterion (decision 212)", () => {
  const setting = { personReviews: "never" as const, personPaths: ["/src/billing/"], personCriteria: "production code" };
  assert.deepEqual(personReviewWhy({ setting, files: ["src/billing/a.ts"], labels: [], reviewerSays: "It is." }), [], "never: paths and words ask for nobody");
  assert.deepEqual(personReviewWhy({ setting, files: [], labels: ["Person-Review"] }), ['the Item has the label "person-review"']);
  assert.deepEqual(personReviewWhy({ setting: { ...setting, personReviews: "always" }, files: [], labels: [] }), ["the project's setting is that a person reviews every change"]);
  const criteria = { ...setting, personReviews: "criteria" as const };
  assert.deepEqual(personReviewWhy({ setting: criteria, files: ["README.md"], labels: [] }), []);
  assert.match(personReviewWhy({ setting: criteria, files: ["src/billing/a.ts"], labels: [] })[0] ?? "", /changes src\/billing\/a\.ts/);
  assert.deepEqual(personReviewWhy({ setting: criteria, files: [], labels: [], reviewerSays: "It changes production code." }), ["the reviewer judged the project's criterion to hold: It changes production code."]);
  assert.deepEqual(personReviewWhy({ setting: { ...criteria, personCriteria: "" }, files: [], labels: [], reviewerSays: "Looks risky." }), [], "no criterion: the reviewer's word alone asks for nobody");
  assert.match(personReviewWhy({ setting: criteria, files: ["src/billing/1.ts", "src/billing/2.ts", "src/billing/3.ts", "src/billing/4.ts"], labels: [] })[0] ?? "", /and 1 more/);
});

test("the reviewer is asked to judge the criterion only at level 4 with criteria in words (decision 212)", () => {
  const setting = { personReviews: "criteria" as const, personPaths: [], personCriteria: "all <production> code" };
  assert.match(personCriteriaPrompt(setting, 4), /<criterion>all &lt;production> code<\/criterion>/);
  assert.equal(personCriteriaPrompt(setting, 3), "");
  assert.equal(personCriteriaPrompt({ ...setting, personReviews: "always" }, 4), "");
  assert.equal(personCriteriaPrompt({ ...setting, personCriteria: " " }, 4), "");
});
