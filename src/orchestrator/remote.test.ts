import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host } from "../ports/host.ts";
import type { Git } from "./process.ts";
import { hostWrites, remoteMismatch, repositoryKey, sameRepository } from "./remote.ts";

test("https, ssh and git@ forms of one repository are the same, whatever the case and a trailing .git", () => {
  const forms = [
    "https://github.example/Owner/Name.git",
    "https://github.example/owner/name",
    "https://user@github.example/owner/name/",
    "git@github.example:Owner/Name.git",
    "ssh://git@github.example/owner/name.git",
    "ssh://git@github.example:2222/OWNER/name",
  ];
  for (const form of forms) assert.equal(repositoryKey(form), "github.example/owner/name", form);
  assert.ok(sameRepository(forms[0] as string, forms[3] as string));
});

test("another owner, name or host is another repository", () => {
  assert.equal(sameRepository("git@github.example:owner/name.git", "git@github.example:fork/name.git"), false);
  assert.equal(sameRepository("git@github.example:owner/name.git", "https://github.example/owner/name-mirror"), false);
  assert.equal(sameRepository("git@github.example:owner/name.git", "git@mirror.example:owner/name.git"), false);
});

test("local paths compare as paths, without case and with either slash", () => {
  assert.ok(sameRepository("C:\\Temp\\Project.git", "c:/temp/project"));
  assert.equal(sameRepository("/tmp/a/project.git", "/tmp/b/project.git"), false);
});

test("remoteMismatch names both addresses when they differ", async () => {
  const git: Git = async () => ({ code: 0, stdout: "git@github.example:fork/name.git\n", stderr: "" });
  assert.equal(await remoteMismatch(git, "/r", "origin", "https://github.example/fork/name"), null);
  const why = await remoteMismatch(git, "/r", "origin", "https://github.example/owner/name");
  assert.match(why ?? "", /git@github\.example:fork\/name\.git/);
  assert.match(why ?? "", /https:\/\/github\.example\/owner\/name/);
});

test("hostWrites: no host that may be written to, or a remote that is not the GitHub repository, is read-only with the reason; a matching remote writes", async () => {
  const git: Git = async () => ({ code: 0, stdout: "git@github.com:owner/name.git\n", stderr: "" });
  const host = (id: string, write: Host["write"]): Host => ({ info: { id } as Host["info"], ...(write ? { write } : {}) });
  const github = host("github", { openChange: async () => ({ host: "github", kind: "change", id: "1" }) } as Host["write"]);
  const readOnly = host("github", undefined);

  const none = await hostWrites([readOnly], "owner/name", git, "/r", "origin");
  assert.deepEqual(none, { off: "Read-only host: nothing is written to it, and what the agents do is not logged." });

  const mismatch = await hostWrites([github], "fork/name", git, "/r", "origin");
  assert.ok("off" in mismatch);
  assert.match(mismatch.off!, /^Read-only host: nothing is written to it \(the remote origin in \/r is git@github\.com:owner\/name\.git, but the configured repository is https:\/\/github\.com\/fork\/name;/);

  assert.deepEqual(await hostWrites([readOnly, github], "owner/name", git, "/r", "origin"), { host: github });
  const meta = host("meta", { appendLog: async () => ({ ok: true }), editWork: async () => ({ ok: true }) } as unknown as Host["write"]);
  assert.deepEqual(await hostWrites([meta], undefined, git, "/r", "origin"), { host: meta }, "a meta branch host that keeps logs writes, with no remote to compare");

  // Writes off in singleplayer (#551): the logs are written, and the board says the rest is not.
  const logOnly = host("github", { appendLog: async () => ({ ok: true }) } as unknown as Host["write"]);
  assert.deepEqual(await hostWrites([logOnly], "fork/name", git, "/r", "origin"), { host: logOnly, off: "Writes to GitHub are off: Scope Soup changes no Item there. What it logs of the work stays on this machine." });
});
