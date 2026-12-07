import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { pairKey, publicCodeWarning } from "./publicCode.ts";
import type { PublicCodeCase } from "./publicCode.ts";

const GITHUB: PublicCodeCase = { tracker: { kind: "github", repo: "harbour/issues" }, trackerVisibility: "private", code: "harbour/tides", codeVisibility: "public", mode: "multiplayer" };
const JIRA: PublicCodeCase = { ...GITHUB, tracker: { kind: "jira", site: "harbour.example", project: "TIDE" }, trackerVisibility: "unknown" };

describe("when the warning is given", () => {
  test("a private GitHub tracker beside a public code repository", () => {
    assert.ok(publicCodeWarning(GITHUB));
  });
  test("a tracker that could not be read is not known to be public", () => {
    assert.match(publicCodeWarning({ ...GITHUB, trackerVisibility: "unknown" }) ?? "", /is not known to be public/);
  });
  test("a Jira project, which is never known to be public", () => {
    assert.ok(publicCodeWarning(JIRA));
  });
  test("never when the tracker is public", () => {
    assert.equal(publicCodeWarning({ ...GITHUB, trackerVisibility: "public" }), undefined);
  });
  test("never when the code repository is private or unknown", () => {
    assert.equal(publicCodeWarning({ ...GITHUB, codeVisibility: "private" }), undefined);
    assert.equal(publicCodeWarning({ ...GITHUB, codeVisibility: "unknown" }), undefined);
    assert.equal(publicCodeWarning({ ...JIRA, codeVisibility: "unknown" }), undefined);
  });
  test("never when the code repository is not on GitHub", () => {
    assert.equal(publicCodeWarning({ ...JIRA, code: null }), undefined);
  });
  test("never for the same repository, whatever its case", () => {
    assert.equal(publicCodeWarning({ ...GITHUB, tracker: { kind: "github", repo: "harbour/tides" } }), undefined);
    assert.equal(publicCodeWarning({ ...GITHUB, tracker: { kind: "github", repo: "Harbour/Tides" } }), undefined);
  });
});

describe("what the warning says", () => {
  test("multiplayer: the records go to the meta branch of the code repository", () => {
    assert.equal(
      publicCodeWarning(GITHUB),
      `GitHub Issues of "harbour/issues" is private, but the code repository "harbour/tides" is public. Scope Soup keeps its records of the issues (the log of what was done with agents' summaries, links, votes and claims) on the meta branch of "harbour/tides", and its commits, branch names and pull requests carry text based on the issues. Anyone can read all of that.`,
    );
  });
  test("singleplayer: the records stay on this machine, what is sent to the code repository does not", () => {
    assert.equal(
      publicCodeWarning({ ...JIRA, mode: "singleplayer" }),
      `Jira project "TIDE" on "harbour.example" is not known to be public, but the code repository "harbour/tides" is public. The records stay on this machine, but the commits, branch names and pull requests Scope Soup sends to "harbour/tides" carry text based on the issues. Anyone can read that.`,
    );
  });
});

test("a pair is named by both, without regard to case", () => {
  assert.equal(pairKey(GITHUB.tracker, "harbour/tides"), pairKey(GITHUB.tracker, "Harbour/Tides"));
  assert.notEqual(pairKey(GITHUB.tracker, "harbour/tides"), pairKey(GITHUB.tracker, "harbour/other"));
  assert.notEqual(pairKey(GITHUB.tracker, "harbour/tides"), pairKey(JIRA.tracker, "harbour/tides"));
});
