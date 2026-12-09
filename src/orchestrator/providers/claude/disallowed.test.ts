// What the deny rules refuse, read as Claude Code documents its Bash rules: a `*` matches any text, a rule matches the whole command,
// a trailing ` *` also matches the bare command and a trailing `:*` is a prefix. Checked against a real session too (docs/TRIALS.md).

import assert from "node:assert/strict";
import { test } from "node:test";
import { disallowedTools } from "./command.ts";

function matches(rule: string, command: string): boolean {
  const inner = /^Bash\((.*)\)$/.exec(rule)?.[1];
  if (inner === undefined) return false;
  const prefix = /^(.*):\*$/.exec(inner);
  if (prefix && !(prefix[1] ?? "").includes("*")) return command === prefix[1] || command.startsWith(`${prefix[1]} `);
  const body = inner.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  const bare = inner.endsWith(" *") && inner.indexOf("*") === inner.length - 1 ? inner.slice(0, -2) : null;
  return new RegExp(`^${body}$`, "s").test(command) || command === bare;
}

const refused = (level: number, role: "implement" | "review", command: string) => disallowedTools(level, role).some((rule) => matches(rule, command));

const ALWAYS_REFUSED = [
  "git push --force origin main", "git push origin main --force", "git -C . push origin main --force", "git push origin main --force-with-lease",
  "git push -f origin main", "git push origin main -f", "git push -uf origin main", "git push origin +main", "git push origin +HEAD:main",
  "git push origin --delete main", "git push origin -d topic", "git push origin :main", "git push --mirror origin", "git push --prune origin",
  "git commit -n -m x", "git commit -m x -n", "git commit -nm x", "git commit -anm x", "git -C . commit -n -m x",
  "git commit --no-verify -m x", "git rebase --no-verify main", "git -c core.hooksPath=/dev/null commit -m x", "git -C . -c core.hookspath= commit -m x",
];

const ALLOWED = [
  "git push origin main", "git -C . push origin main", "git push -u origin scopesoup/7", "git push --follow-tags origin main",
  "git push origin HEAD:refs/heads/scopesoup/7", "git push --dry-run origin main", "git commit -m \"Say why a push is refused\"",
  "git commit -am x", "git commit --no-edit", "git commit -F ../msg.txt", "git -C . commit -m \"Push the button\"", "git -C . log -n 2",
  "git config core.hooksPath", "git config --get remote.origin.url", "git rebase origin/main", "git fetch origin", "git diff --output=d.txt HEAD~1",
];

test("below level 4 an implementor may push and commit, but not force, delete a remote branch or skip a hook, in the ordinary spellings", () => {
  for (const level of [2, 3]) {
    for (const command of ALWAYS_REFUSED) assert.ok(refused(level, "implement", command), `refused at level ${level}: ${command}`);
    for (const command of ALLOWED) assert.ok(!refused(level, "implement", command), `allowed at level ${level}: ${command}`);
  }
});

test("from level 4 no session pushes, whatever comes before push; other git commands stay allowed", () => {
  for (const command of ["git push", "git push origin main", "git -C . push origin main", "git -c push.default=current push", "git --no-pager push origin main", ...ALWAYS_REFUSED]) {
    assert.ok(refused(4, "implement", command), command);
  }
  for (const command of ALLOWED.filter((each) => !/^git (-C \. )?push /.test(each))) assert.ok(!refused(4, "implement", command), command);
});

test("triage and review may read with git, but git writes no file for them", () => {
  for (const command of ["git log -n 1 --output=out.txt", "git show --output=out.txt HEAD", "git diff HEAD~1 --output out.txt"]) {
    assert.ok(refused(3, "review", command), command);
  }
  for (const command of ["git log -n 1 --oneline", "git diff --stat HEAD~1", "git show HEAD", "git status --short"]) assert.ok(!refused(3, "review", command), command);
});

test("no rule ends in a lone `:*`, which Claude Code reads as a prefix of every command after it", () => {
  for (const level of [0, 4]) for (const rule of disallowedTools(level, "implement")) assert.doesNotMatch(rule, /[^*]:\*\)$/, rule);
});
