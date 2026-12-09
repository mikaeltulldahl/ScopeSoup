# Rules: a small core, and levels

Scope Soup keeps a small core that is always on and enforced in code, because rules written in advance survived only where they guard something irreversible or something only a person may do, and the ones in prose were broken again. How much Scope Soup does on its own is one setting, the `level` (0 to 4). How agents work in a project (tests, commit messages, whether to merge or open a pull request) is the project's own `CLAUDE.md`'s call.

## Core: always on, enforced in code

1. **No real data, no production.** Agent sessions and checks never run against a path the project has marked as real (`realPaths`).
2. **Nothing irreversible without a person.** Tags, releases, repository settings and deleting branches others own need a person. A push to the main branch is revertible: at levels 2 and 3 it is the implementing session's call, and at level 4 only Scope Soup's merge queue pushes there. Scope Soup deletes only branches it made itself (its own batch branches).
3. **A stop switch.** One action, Stop, pauses triage, implementors, review and the merge queue at once and ends all running sessions. The everyday Pause on each of those lanes lets that role's running sessions finish their step (the merge queue's: starts no new merging and lets one under way finish); the others go on. Scope Soup starts paused after every start-up.
4. **An append-only log.** Every action the tool takes is an event with who or what did it and on whose authority. Events are never edited or removed.
5. **People's decisions are surfaced, not made.** An Item an agent proposes is a draft that waits for a person's Approve; agents create none. When an item needs a decision, the tool asks with options and a recommendation and waits. Scope Soup never takes the recommendation itself. This is the one core rule that is parked on judgement; the tool provides the place to put decisions and the list that shows them.

Refused on the command line (Claude Code's deny rules, `disallowedTools` in `src/orchestrator/providers/claude/command.ts`), also with options before the subcommand (`git -C <folder> push`):

- for every session: a force push (`--force`, `--force-with-lease`, `-f`, `-uf`, a `+` refspec, `--mirror`), deleting a branch on the remote (`--delete`, `-d`, `:branch`, `--prune`; Scope Soup deletes the branches it merged itself), and a skipped hook (`--no-verify` on any command, `git commit -n`, `git -c core.hooksPath=...`);
- from level 4, any `git push`;
- for triage and review, git's `--output` option, which writes a file.

These rules stop mistakes in the ordinary spellings; they are no wall. A session that means to get past them can: an implementor may run every git command, and git can start other programs (an alias, a hook, a `-c` option), so in effect it can run programs; a project command it may run (a script, the test command) can push too. A role on GitHub Copilot CLI cannot refuse a flag at all (decision 85). The guard that holds is branch protection on the remote: no force pushes and no deletion of the main branch, and from level 4 no direct pushes to it but the merge queue's. After every session Scope Soup checks that the remote's main moved only fast-forward; if not, it pauses the three agent roles (decision 208).

## Levels

One setting, `level`, says how much Scope Soup does. Each level includes the ones below. The default is 0. The details are in [`RUNNING.md`](RUNNING.md), "Levels".

| Level | Scope Soup does |
|---|---|
| 0 Watch | Shows the work. Starts nothing, writes nothing on its own. |
| 1 Triage | A read-only triage at each Item: ready or not, size, questions, a rewrite of the description, a proposed restructuring. |
| 2 Implement | Runs an implementor per Item in its own clone. The implementor merges when it judges the work done, as the project's `CLAUDE.md` says. |
| 3 Review | A reviewer reads every built change. Findings go back to the implementor; after approval the implementor merges. |
| 4 Autopilot | Scope Soup merges every reviewed change itself, through its merge queue (its switch on the Merge queue lane: Resume and Pause). |

No change waits for a person's approval. A project that wants a person to merge stays below level 4 and says so in its `CLAUDE.md`. The level limits only what Scope Soup does on its own: a person's pick of an Item's state works at any level ([`RUNNING.md`](RUNNING.md), "The State menu").

## Always on with the levels: the usage stop and claims

- **The usage stop.** From level 1 Scope Soup paces to the machine's two budgets, one per window (default 80 % of each window's even pace; set once for every project on the machine, decision 213), and no session starts once a window is at its budget (or full, for a budget above 100 %). The budgets are the usage settings (decision 133).
- **Claims.** When the host is shared with other machines, Scope Soup claims each Item before it starts work on it, so two machines do not start the same Item: a `claimed` line on the meta branch, with writes on and a remote to share it with; for a GitHub or Jira issue in Scope Soup's record of it there. A claim lasts a fixed 120 minutes and is renewed once less than half is left. On a meta branch with no remote nothing is claimed.

## The queue is the only writer of the main branch

At level 4 Scope Soup itself merges reviewed changes on the main branch, always through its merge queue. "The queue is the only writer" means this, and the code enforces each part:

- One queue, one batch at a time, built in the queue's own clone. One waiting change is a batch of one.
- The batch is built on the newest main branch, checked on the tip of that chain, and only that checked commit is pushed. A push is fast-forward only and never forced.
- The check is the project's `checkCommand`, or with `mergeQueue.ci: "github"` every check run and commit status on GitHub for that exact commit.
- When the main branch moved and the push is refused, the queue builds a new chain on the new main branch and checks again. It never pushes a commit the check did not pass.
- A failed check or a conflict goes back to the implementor's session. Scope Soup never resolves a conflict itself.
- Without a check (no `checkCommand`, and not `mergeQueue.ci: "github"`) nothing merges; the item goes to a person.
- No new merging starts while merging is paused (its Pause, Stop, or after a start-up); a merge under way finishes on Pause. After Stop nothing is pushed, and a check that is running is stopped. What the queue decided before is applied to its Items while it is paused, also after Stop and a restart (a start-up turns "stopped" into "paused"): nothing new reaches the main branch by it.
- Nothing is pushed to a remote that is not `remoteUrl`. Git's hooks run as usual.
- People may still push to the main branch. Scope Soup's merging is then refused and starts again from the fetch.

Below level 4 Scope Soup pushes nothing to the main branch; the implementing session does, and Scope Soup only checks that main moved forward.

## Numbers are settings

Batch size, the usage reserve, stall timeouts and similar numbers are settings, never rules. A number edited by hand can carry a `reason`.

## Adding a rule

A new rule should name the failure that caused it (an event, a commit, an issue). A rule added in advance should guard something irreversible or something only a person may do; otherwise wait for the failure.
