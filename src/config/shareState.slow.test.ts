// The notice for a machine whose state is not shared (decision 160), with a real writer and git: a remote that refuses its pushes,
// and one that cannot be reached. All names are synthetic.

import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { buildBoard } from "../core/board.ts";
import type { ShareState } from "../core/snapshot.ts";
import { snapshot } from "../core/testing.ts";
import { git, isolateGitConfig } from "../orchestrator/fixtures/git-env.ts";
import { openStore } from "../store/store.ts";
import { metaSettings } from "./metaSettings.ts";
import { recordShare } from "./shareState.ts";

const restore = isolateGitConfig();
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  restore();
});

function project(): { dir: string; origin: string; a: string } {
  const dir = mkdtempSync(join(tmpdir(), "scopesoup-share-state-"));
  dirs.push(dir);
  const origin = join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  const a = join(dir, "a", "repo");
  git(dir, "clone", "-q", origin, a);
  return { dir, origin, a };
}

const T0 = "2026-12-03T09:00:00.000Z";
const later = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const unshared = (share: ShareState | undefined, at: string) => buildBoard({ ...snapshot({}), ...(share ? { share } : {}) }, new Date(at)).unshared;

describe("not shared with the remote", { concurrency: 2 }, () => {
  for (const kind of ["refuses pushes", "cannot be reached"] as const) {
    test(`a remote that ${kind}: the notice after 30 minutes, with the error; it goes on the first good share (#347)`, async () => {
      const { dir, origin, a } = project();
      const settings = metaSettings();
      const store = openStore(":memory:");
      const save = (level: number) => settings.save({ repoPath: a, remote: "origin", machine: "laptop-a", by: "Ada", update: () => ({ project: "tides", level }) });
      try {
        assert.ok((await save(1)).ok);
        let share = recordShare(store, await settings.fetch(a, "origin", "laptop-a"), T0, "laptop-a");
        assert.deepEqual(share, { machine: "laptop-a", lastOkAt: T0 });

        const moved = join(dir, "moved.git");
        if (kind === "refuses pushes") writeFileSync(join(origin, "hooks", "pre-receive"), "#!/bin/sh\necho 'pushes from this machine are refused' >&2\nexit 1\n", { mode: 0o755 });
        else renameSync(origin, moved);
        // The write commits to the local ref and is read back; only sharing it fails.
        const saved = await save(2);
        assert.ok(saved.ok && saved.sharing.state === "pending");
        share = recordShare(store, await settings.fetch(a, "origin", "laptop-a"), later(5), "laptop-a");
        assert.equal(share?.failed?.since, later(5), "since the first failed round");
        assert.equal(unshared(share, later(34)), undefined);
        share = recordShare(store, await settings.fetch(a, "origin", "laptop-a"), later(35), "laptop-a");
        const notice = unshared(share, later(35));
        assert.equal(notice?.machine, "laptop-a");
        assert.equal(notice?.since, later(5));
        assert.ok(notice?.error, "the last error is given");
        assert.equal(notice?.waiting, 1, "the save waits to be shared");
        if (kind === "refuses pushes") assert.match(notice!.error, /refused|rejected|hook/i);

        if (kind === "refuses pushes") rmSync(join(origin, "hooks", "pre-receive"));
        else renameSync(moved, origin);
        share = recordShare(store, await settings.fetch(a, "origin", "laptop-a"), later(36), "laptop-a");
        assert.deepEqual(share, { machine: "laptop-a", lastOkAt: later(36) });
        assert.equal(unshared(share, later(36)), undefined);
        assert.equal(git(origin, "rev-parse", "refs/scopesoup/meta"), git(a, "rev-parse", "refs/scopesoup/meta"));
      } finally {
        await settings.stop();
        store.close();
      }
    });
  }
});
