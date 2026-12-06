// The app's page (web/src/app/shell.ts) and a board's place under it (web/src/base.ts). All names are synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import { at, basePath, inFrame, storageKey } from "../web/src/base.ts";
import { NEW_TAB, shownTab, tabFromHash, tabLabels, tabTitle } from "../web/src/app/shell.ts";
import type { AppProject } from "../web/src/app/shell.ts";

const project = (slug: string, name: string, state: AppProject["state"] = "running"): AppProject => ({ slug, name, state, logFile: "x" });

test("a board under the app reaches its own server and keeps its own keys; on its own server nothing changes", () => {
  assert.equal(basePath("/p/tidepool-a1b2c3/"), "/p/tidepool-a1b2c3");
  assert.equal(basePath("/p/tidepool-a1b2c3"), "/p/tidepool-a1b2c3");
  assert.equal(basePath("/"), "");
  assert.equal(basePath("/pages/x"), "");
  assert.equal(at("/api/board", "/p/tidepool-a1b2c3"), "/p/tidepool-a1b2c3/api/board");
  assert.equal(at("/api/board", ""), "/api/board");
  assert.notEqual(storageKey("scopesoup.closedLanes", "/p/a-111111"), storageKey("scopesoup.closedLanes", "/p/b-222222"));
  assert.equal(storageKey("scopesoup.closedLanes", ""), "scopesoup.closedLanes");
});

test("the address names the tab; one not there, or none, shows the first project, and with none the + tab", () => {
  const projects = [project("tidepool-a1b2c3", "tidepool"), project("harbour-d4e5f6", "harbour")];
  assert.equal(tabFromHash("#/harbour-d4e5f6"), "harbour-d4e5f6");
  assert.equal(tabFromHash("#/../x"), null);
  assert.equal(shownTab("harbour-d4e5f6", projects), "harbour-d4e5f6");
  assert.equal(shownTab("gone-000000", projects), "tidepool-a1b2c3");
  assert.equal(shownTab(null, projects), "tidepool-a1b2c3");
  assert.equal(shownTab(NEW_TAB, projects), NEW_TAB);
  assert.equal(shownTab(null, []), NEW_TAB);
});

test("two projects of one name are told apart; the hover says the server's state and the work's", () => {
  const labels = tabLabels([project("tidepool-a1b2c3", "tidepool"), project("tidepool-d4e5f6", "tidepool"), project("harbour-123456", "harbour")]);
  assert.deepEqual([...labels.values()], ["tidepool (a1b2c3)", "tidepool (d4e5f6)", "harbour"]);
  assert.equal(tabTitle(project("a-1", "tidepool"), "paused"), "tidepool: running, paused");
  assert.equal(tabTitle(project("a-1", "tidepool", "failed"), "paused"), "tidepool: stopped with an error");
});

test("a board is in the app only inside its frame: opened on its own it keeps its logo and picker", () => {
  const self = {};
  assert.equal(inFrame({ top: self, self }), false);
  assert.equal(inFrame({ top: {}, self }), true);
  assert.equal(inFrame(undefined), false);
});
