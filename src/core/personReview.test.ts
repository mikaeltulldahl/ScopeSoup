import assert from "node:assert/strict";
import { test } from "node:test";
import { approves, guardedFiles, pathMatches, personCriteriaPrompt, personReviewWhy } from "./personReview.ts";

test("path patterns match from the root or at any depth, a file or a folder with everything under it (decision 212)", () => {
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
  // With a criterion in words set, nobody waits only when the reviewer was asked it and said no (it fails closed since the reviewer's review).
  assert.deepEqual(personReviewWhy({ setting: criteria, files: ["README.md"], labels: [], reviewerSays: "no", askedCriterion: "production code" }), []);
  assert.match(personReviewWhy({ setting: criteria, files: ["src/billing/a.ts"], labels: [] })[0] ?? "", /changes src\/billing\/a\.ts/);
  // The reviewer was asked the criterion as it is now (decision 212): its word decides; "no" is that it does not hold.
  const asked = { askedCriterion: "production code" };
  assert.deepEqual(personReviewWhy({ setting: criteria, files: [], labels: [], reviewerSays: "It changes production code.", ...asked }), ["the reviewer judged the project's criterion to hold: It changes production code."]);
  assert.deepEqual(personReviewWhy({ setting: criteria, files: [], labels: [], reviewerSays: "No.", ...asked }), []);
  // It fails closed: not asked, asked another text, or no answer is a person's review.
  assert.deepEqual(personReviewWhy({ setting: criteria, files: [], labels: [], ...asked }), ["the reviewer did not say whether the project's criterion holds"]);
  assert.deepEqual(personReviewWhy({ setting: criteria, files: [], labels: [], reviewerSays: "no" }), ["the reviewer was not asked the project's criterion as it is now"]);
  assert.deepEqual(personReviewWhy({ setting: criteria, files: [], labels: [], reviewerSays: "no", askedCriterion: "test code" }), ["the reviewer was not asked the project's criterion as it is now"]);
  assert.deepEqual(personReviewWhy({ setting: { ...criteria, personCriteria: "" }, files: [], labels: [], reviewerSays: "Looks risky." }), [], "no criterion: the reviewer's word alone asks for nobody");
  assert.match(personReviewWhy({ setting: criteria, files: ["src/billing/1.ts", "src/billing/2.ts", "src/billing/3.ts", "src/billing/4.ts"], labels: [] })[0] ?? "", /and 1 more/);
});

test("the reviewer is asked to judge the criterion only at level 4 with criteria in words (decision 212)", () => {
  const setting = { personReviews: "criteria" as const, personPaths: [], personCriteria: "all <production> code" };
  assert.match(personCriteriaPrompt(setting, 4), /<criterion>all &lt;production> code<\/criterion>/);
  assert.match(personCriteriaPrompt(setting, 4), /set `person` to "no"/);
  assert.equal(personCriteriaPrompt(setting, 3), "");
  assert.equal(personCriteriaPrompt({ ...setting, personReviews: "always" }, 4), "");
  assert.equal(personCriteriaPrompt({ ...setting, personCriteria: " " }, 4), "");
});

test("path patterns never under-match quietly: any case, a [...] class, a doubled slash (decision 212)", () => {
  assert.ok(pathMatches("/src/Billing/", "src/billing/Pay.ts"));
  assert.ok(pathMatches("*.SQL", "db/1.sql"));
  assert.ok(pathMatches("db/[0-9]*.sql", "db/1_init.sql"));
  assert.ok(!pathMatches("db/[0-9]*.sql", "db/init.sql"));
  assert.ok(pathMatches("db/[!0-9]*.sql", "db/init.sql"));
  assert.ok(pathMatches("src//billing/", "src/billing/pay.ts"));
  assert.ok(pathMatches("/src/billing/", "src//billing/pay.ts"));
  // An unclosed bracket is itself.
  assert.ok(pathMatches("a[b", "a[b"));
});

test("a pattern with many stars is matched in time, not by backtracking (decision 212)", () => {
  const started = Date.now();
  assert.ok(!pathMatches("*a*a*a*a*a*a*a*a*b", "a".repeat(40)));
  assert.ok(!pathMatches(`${"**/".repeat(40)}x`, `${"a/".repeat(60)}y`));
  assert.ok(pathMatches(`${"**/".repeat(40)}y`, `${"a/".repeat(60)}y`));
  assert.ok(Date.now() - started < 200, `${Date.now() - started} ms`);
});

test("Approve is the option, in any case and with a trailing dot; more words are findings (decision 212)", () => {
  for (const yes of ["Approve", "approve", "APPROVE.", "Approve!", " Approve: into the merge queue ", "approve: into the merge queue."]) assert.ok(approves(yes), yes);
  for (const no of ["Approve: but rename the function", "Approve, but rename it", "Approved with changes", "", undefined, "Do not approve"]) assert.ok(!approves(no), String(no));
});
