// Settings' Players switch from singleplayer to multiplayer (#127): the remote's shared settings are read first. When they
// name another project or host the switch waits for the person: "Join theirs" backs this clone's meta ref up under
// refs/scopesoup-backup/ and uses the remote's; "Make mine the project's" goes on as before. The same project and host need no
// question. Real repositories: a bare remote with the project's settings, and a clone that played alone.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ref, session, T0 } from "../core/testing.ts";
import { type MetaSettings, metaSettings } from "../config/metaSettings.ts";
import type { ProjectConfig } from "../config/types.ts";
import { writesOffRefusal } from "../hostSetup.ts";
import { git, isolateGitConfig } from "../orchestrator/fixtures/git-env.ts";
import { openStore, type Store } from "../store/store.ts";
import { createServer, type ScopeSoupServer } from "./server.ts";

const restore = isolateGitConfig();
let dir: string;
let origin: string;
let settings: MetaSettings;
const stores: Store[] = [];
const servers: ScopeSoupServer[] = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "scopesoup-players-"));
  origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  settings = metaSettings({ now: () => new Date(T0).toISOString() });
  // The project's settings on the remote: written by a machine that plays multiplayer.
  const team = join(dir, "team");
  git(dir, "clone", "-q", origin, team);
  const first = await settings.save({ repoPath: team, remote: "origin", machine: "laptop-b", by: "Bo", multiplayer: true, update: () => ({ project: "harbour", host: { kind: "metaBranch", write: true } }) });
  assert.ok(first.ok);
});

after(async () => {
  for (const server of servers) await server.stop();
  for (const store of stores) store.close();
  await settings.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  restore();
});

/** A clone that played alone, with its own settings, and its server. */
async function solo(name: string, project: string, write = true, configRefusal?: (config: ProjectConfig) => string | null) {
  const repo = join(dir, name);
  git(dir, "clone", "-q", origin, repo);
  const file = join(dir, `${name}.config.json`);
  writeFileSync(file, JSON.stringify({ version: 4, machineName: name, repoPath: name, multiplayer: false, meta: { authorName: "Test Person", authorEmail: "test.person@example.invalid", prefix: "A" } }, null, 2) + "\n");
  const saved = await settings.save({ repoPath: repo, remote: "origin", machine: name, by: "Ada", multiplayer: false, update: () => ({ project, host: { kind: "metaBranch", write } }) });
  assert.ok(saved.ok);
  const store = openStore(":memory:");
  stores.push(store);
  const server = createServer({ store, now: () => new Date(T0), port: 0, configFile: file, programFound: () => true, sharedSettings: settings, machine: name, ...(configRefusal ? { configRefusal } : {}) });
  servers.push(server);
  const base = (await server.start()).url;
  const post = async (body: unknown) => {
    const response = await fetch(`${base}/api/config`, { method: "POST", headers: { "Content-Type": "application/json", "X-ScopeSoup-Person": "Ada" }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as { errors?: string[]; players?: { mine: { project: string }; theirs: { project: string }; backup: string } } };
  };
  return { repo, file, post, store };
}

test("another project on the remote: the switch asks; Join theirs backs mine up and uses theirs", async () => {
  const s = await solo("laptop-a", "tidepool");
  const mine = git(s.repo, "rev-parse", "refs/scopesoup/meta");
  const asked = await s.post({ multiplayer: true });
  assert.equal(asked.status, 409);
  assert.deepEqual([asked.body.players?.mine.project, asked.body.players?.theirs.project], ["tidepool", "harbour"]);
  const backup = `refs/scopesoup-backup/meta-${mine.slice(0, 12)}`;
  assert.equal(asked.body.players?.backup, backup);
  assert.match(asked.body.errors?.join(" ") ?? "", new RegExp(`its Items that were never shared, leave the board and are kept only in ${backup}`));
  assert.equal(JSON.parse(readFileSync(s.file, "utf8")).multiplayer, false, "nothing switched yet");
  assert.equal(git(s.repo, "rev-parse", "refs/scopesoup/meta"), mine);
  // A join that a later check refuses changes nothing: the ref is replaced only after every check.
  const refused = await s.post({ multiplayer: true, level: 1, players: "join" });
  assert.equal(refused.status, 400);
  assert.equal(git(s.repo, "rev-parse", "refs/scopesoup/meta"), mine);
  assert.equal(git(s.repo, "for-each-ref", "refs/scopesoup-backup/"), "");

  const joined = await s.post({ multiplayer: true, players: "join" });
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.equal(JSON.parse(readFileSync(s.file, "utf8")).multiplayer, true);
  assert.equal(git(s.repo, "rev-parse", "refs/scopesoup/meta"), git(origin, "rev-parse", "refs/scopesoup/meta"));
  assert.equal(git(s.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/scopesoup-backup/"), `${backup} ${mine}`);
  // The writer shares from there without finding commits of its own, or a ref moved by hand.
  const shared = await settings.fetch(s.repo, "origin", "laptop-a", true);
  assert.equal(shared.problem, undefined, shared.problem);
});

test("Make mine the project's switches without replacing anything; the same project needs no question", async () => {
  // First the same project (nothing to ask), while the remote still holds its own: "Make mine" below pushes this clone's on top.
  const same = await solo("laptop-d", "harbour");
  assert.equal((await same.post({ multiplayer: true })).status, 200);

  const s = await solo("laptop-c", "tidepool");
  const mine = git(s.repo, "rev-parse", "refs/scopesoup/meta");
  const theirs = git(origin, "rev-parse", "refs/scopesoup/meta");
  const mineCount = Number(git(s.repo, "rev-list", "--count", mine));
  const theirsCount = Number(git(origin, "rev-list", "--count", theirs));
  const done = await s.post({ multiplayer: true, players: "mine" });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  // The switch shares at once: this clone's commits are put on top of the remote's, and the remote has the result.
  const tip = git(s.repo, "rev-parse", "refs/scopesoup/meta");
  assert.notEqual(tip, mine, "this clone's commits were replayed on top of the remote's");
  assert.equal(tip, git(origin, "rev-parse", "refs/scopesoup/meta"), "pushed");
  git(s.repo, "merge-base", "--is-ancestor", theirs, tip);
  // The two histories are unrelated: all of the remote's commits and all of this clone's (replayed) are in the result.
  assert.equal(Number(git(s.repo, "rev-list", "--count", tip)), theirsCount + mineCount, "nothing of either side is lost");
  assert.equal(JSON.parse(git(s.repo, "show", `${tip}:settings/settings.json`)).project, "tidepool", "this clone's settings are on top");
  assert.equal(git(s.repo, "for-each-ref", "refs/scopesoup-backup/"), "");
});

test("Join theirs waits while an agent session runs, naming the machine", async () => {
  const s = await solo("laptop-e", "tidepool");
  const mine = git(s.repo, "rev-parse", "refs/scopesoup/meta");
  s.store.put(session(1, ref("work", 1)), "sync", T0);
  const refused = await s.post({ multiplayer: true, players: "join" });
  assert.equal(refused.status, 400);
  assert.match(refused.body.errors?.join(" ") ?? "", /Join theirs waits for every agent session to end\. Pause agents on: laptop-e, then try again\./);
  assert.equal(git(s.repo, "rev-parse", "refs/scopesoup/meta"), mine);
});

test("with writes off the switch to multiplayer is refused, says why, and changes nothing (#551)", async () => {
  // The project the remote holds by now, so nothing else asks; and another, where "Make mine the project's" is refused too.
  for (const [name, project, body] of [["laptop-f", "tidepool", {}], ["laptop-g", "harbour", { players: "mine" }]] as const) {
    const s = await solo(name, project, false);
    const file = readFileSync(s.file, "utf8");
    const mine = git(s.repo, "rev-parse", "refs/scopesoup/meta");
    const theirs = git(origin, "rev-parse", "refs/scopesoup/meta");
    const refused = await s.post({ multiplayer: true, ...body });
    assert.equal(refused.status, 400);
    assert.match(refused.body.errors?.join(" ") ?? "", /Writes to the meta branch are off and the project is in multiplayer, which cannot go together.*turn writes on first/);
    assert.deepEqual([readFileSync(s.file, "utf8"), git(s.repo, "rev-parse", "refs/scopesoup/meta"), git(origin, "rev-parse", "refs/scopesoup/meta")], [file, mine, theirs]);
  }
});

test("a host the environment names, with writes off: the switch to multiplayer is refused, and the remote gets nothing (#551)", async () => {
  const environment = (config: ProjectConfig): string | null => writesOffRefusal(config, { from: "environment", meta: { kind: "metaBranch", repoPath: "/srv/meta", write: false, remote: "origin", fetchSeconds: 60 } });
  const s = await solo("laptop-h", "tidepool", true, environment);
  const file = readFileSync(s.file, "utf8");
  const theirs = git(origin, "for-each-ref");
  const refused = await s.post({ multiplayer: true });
  assert.equal(refused.status, 400);
  assert.match(refused.body.errors?.join(" ") ?? "", /Writes to the meta branch are off.*SCOPESOUP_META_WRITE=1 turns writes on/);
  assert.deepEqual([readFileSync(s.file, "utf8"), git(origin, "for-each-ref")], [file, theirs]);
});
