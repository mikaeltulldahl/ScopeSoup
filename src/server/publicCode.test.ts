// The board's warning about a tracker that is not public beside a public code repository: what is read and when, what a person puts
// away, and the notice on the board's endpoint. Only fakes: no GitHub or Jira is called.

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Mode, Tracker } from "../core/publicCode.ts";
import type { Visibility } from "../model/types.ts";
import { KEYS } from "../store/keys.ts";
import { openStore, type Store } from "../store/store.ts";
import { createPublicCode, LOOK_AGAIN_UNKNOWN_MS, LOOK_EVERY_MS } from "./publicCode.ts";
import { createServer, type ScopeSoupServer } from "./server.ts";

const GITHUB: Tracker = { kind: "github", repo: "harbour/issues" };
const JIRA: Tracker = { kind: "jira", site: "harbour.example", project: "TIDE" };

function setup(visibility: Record<string, Visibility>, start: { tracker?: Tracker | null; code?: string | null; mode?: Mode } = {}) {
  const state = { tracker: start.tracker === undefined ? GITHUB : start.tracker, code: start.code === undefined ? "harbour/tides" : start.code, mode: start.mode ?? "multiplayer", at: 0, kept: null as string | null, asked: [] as string[] };
  const publicCode = createPublicCode({
    tracker: () => state.tracker,
    code: () => state.code,
    mode: () => state.mode,
    readVisibility: async (repo) => {
      state.asked.push(repo);
      return visibility[repo] ?? "unknown";
    },
    loadPutAway: () => state.kept,
    savePutAway: (value) => { state.kept = value; },
    now: () => state.at,
  });
  return { state, publicCode, visibility };
}

describe("what is read", () => {
  test("a private GitHub tracker beside a public code repository warns, naming both", async () => {
    const { publicCode } = setup({ "harbour/issues": "private", "harbour/tides": "public" });
    const notice = await publicCode.read();
    assert.equal(notice?.tracker, 'GitHub Issues of "harbour/issues"');
    assert.equal(notice?.code, "harbour/tides");
    assert.match(notice?.text ?? "", /meta branch of "harbour\/tides"/);
  });

  test("the same repository warns of nothing and asks GitHub nothing", async () => {
    const { publicCode, state } = setup({ "harbour/tides": "public" }, { tracker: { kind: "github", repo: "Harbour/Tides" } });
    assert.equal(await publicCode.read(), null);
    assert.deepEqual(state.asked, []);
  });

  test("a Jira project warns when the code repository is public, without asking GitHub about Jira", async () => {
    const { publicCode, state } = setup({ "harbour/tides": "public" }, { tracker: JIRA });
    assert.ok(await publicCode.read());
    assert.deepEqual(state.asked, ["harbour/tides"]);
  });

  test("a code repository that cannot be read warns of nothing", async () => {
    const { publicCode } = setup({ "harbour/issues": "private" }, { tracker: JIRA });
    assert.equal(await publicCode.read(), null);
  });

  test("a code repository that is not on GitHub, or a meta branch tracker, warns of nothing and asks nothing", async () => {
    const none = setup({ "harbour/tides": "public" }, { code: null });
    assert.equal(await none.publicCode.read(), null);
    const meta = setup({ "harbour/tides": "public" }, { tracker: null });
    assert.equal(await meta.publicCode.read(), null);
    assert.deepEqual([...none.state.asked, ...meta.state.asked], []);
  });

  test("singleplayer says the records stay on the machine", async () => {
    const { publicCode } = setup({ "harbour/tides": "public" }, { tracker: JIRA, mode: "singleplayer" });
    assert.match((await publicCode.read())?.text ?? "", /The records stay on this machine/);
  });
});

describe("when it is read again", () => {
  test("a read repository is not asked again within the hour, and a repository made public is noticed after it", async () => {
    const { publicCode, state, visibility } = setup({ "harbour/issues": "private", "harbour/tides": "private" });
    assert.equal(await publicCode.read(), null);
    assert.equal(await publicCode.read(), null);
    assert.deepEqual(state.asked, ["harbour/tides"]);
    visibility["harbour/tides"] = "public";
    state.at = LOOK_EVERY_MS - 1;
    assert.equal(await publicCode.read(), null);
    state.at = LOOK_EVERY_MS;
    assert.ok(await publicCode.read());
  });

  test("a failed read is tried again after ten minutes, and nothing is shown or thrown meanwhile", async () => {
    const { publicCode, state, visibility } = setup({});
    assert.equal(await publicCode.read(), null);
    visibility["harbour/tides"] = "public";
    state.at = LOOK_AGAIN_UNKNOWN_MS - 1;
    assert.equal(await publicCode.read(), null);
    state.at = LOOK_AGAIN_UNKNOWN_MS;
    assert.ok(await publicCode.read());
  });

  test("a reader that throws is unknown", async () => {
    const publicCode = createPublicCode({
      tracker: () => JIRA, code: () => "harbour/tides", mode: () => "multiplayer",
      readVisibility: async () => { throw new Error("offline"); }, loadPutAway: () => null, savePutAway: () => undefined, now: () => 0,
    });
    assert.equal(await publicCode.read(), null);
  });
});

describe("putting it away", () => {
  test("stays away for that pair only", async () => {
    const { publicCode, state } = setup({ "harbour/tides": "public", "harbour/other": "public" }, { tracker: JIRA });
    assert.ok(await publicCode.read());
    publicCode.dismiss();
    assert.equal(await publicCode.read(), null);
    // Another code repository, the same tracker: warns.
    state.code = "harbour/other";
    assert.ok(await publicCode.read());
    // Another tracker, the first code repository: warns.
    state.code = "harbour/tides";
    state.tracker = { kind: "jira", site: "harbour.example", project: "OTHER" };
    assert.ok(await publicCode.read());
    // Back to the first pair: still away; putting a second pair away keeps the first.
    state.tracker = JIRA;
    assert.equal(await publicCode.read(), null);
    state.code = "harbour/other";
    publicCode.dismiss();
    assert.equal(await publicCode.read(), null);
    state.code = "harbour/tides";
    assert.equal(await publicCode.read(), null);
  });

  test("a dismissed pair asks GitHub nothing, and a damaged stored value puts nothing away", async () => {
    const { publicCode, state } = setup({ "harbour/tides": "public" }, { tracker: JIRA });
    state.kept = "not json";
    assert.ok(await publicCode.read());
    publicCode.dismiss();
    state.asked.length = 0;
    state.at = LOOK_EVERY_MS * 2;
    assert.equal(await publicCode.read(), null);
    assert.deepEqual(state.asked, []);
  });

  test("with no tracker or code repository there is nothing to put away", () => {
    const { publicCode, state } = setup({}, { tracker: null });
    publicCode.dismiss();
    assert.equal(state.kept, null);
  });
});

describe("setup, before anything is written", () => {
  test("says what connecting this tracker would warn of, even when it was put away", async () => {
    const { publicCode } = setup({ "harbour/tides": "public", "harbour/issues": "private" }, { tracker: null });
    assert.match((await publicCode.before(GITHUB)) ?? "", /^GitHub Issues of "harbour\/issues" is private, but/);
    assert.match((await publicCode.before(JIRA)) ?? "", /^Jira project "TIDE" on "harbour.example" is not known to be public/);
    assert.equal(await publicCode.before({ kind: "github", repo: "harbour/tides" }), null);
  });
});

describe("on the board", () => {
  let store: Store;
  let server: ScopeSoupServer;
  let base: string;
  before(async () => {
    store = openStore(":memory:");
    const publicCode = createPublicCode({
      tracker: () => GITHUB, code: () => "harbour/tides", mode: () => "multiplayer",
      readVisibility: async (repo) => (repo === "harbour/tides" ? "public" : "private"),
      loadPutAway: () => store.getValue(KEYS.publicCodePutAway), savePutAway: (value) => store.setValue(KEYS.publicCodePutAway, value), now: () => 0,
    });
    server = createServer({ store, port: 0, now: () => new Date(0), publicCode });
    base = (await server.start()).url;
  });
  after(async () => {
    await server.stop();
    store.close();
  });

  test("GET /api/public-code gives the notice, and putting it away takes it off, kept in the store", async () => {
    const shown = (await (await fetch(`${base}/api/public-code`)).json()) as { notice: { code: string; text: string } | null };
    assert.equal(shown.notice?.code, "harbour/tides");
    assert.equal((await fetch(`${base}/api/public-code/dismiss`, { method: "POST" })).status, 200);
    assert.deepEqual(await (await fetch(`${base}/api/public-code`)).json(), { notice: null });
    assert.ok(store.getValue(KEYS.publicCodePutAway)?.includes("harbour/tides"));
  });

  test("a server without the check has no notice", async () => {
    const plain = createServer({ store, port: 0, now: () => new Date(0) });
    const url = (await plain.start()).url;
    try {
      assert.deepEqual(await (await fetch(`${url}/api/public-code`)).json(), { notice: null });
    } finally {
      await plain.stop();
    }
  });
});
