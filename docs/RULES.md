# Rules and levels

What Scope Soup never does on its own, and how much it does at each level. How agents work in a project (tests, commit messages, whether to merge or open a pull request) is the project's own `CLAUDE.md`'s call.

## Core: always on, enforced in code

1. **No real data, no production.** Sessions and checks never run in a path the project marked as real (`realPaths`).
2. **Nothing irreversible without a person.** Tags, releases, repository settings, and deleting branches others own need a person. Scope Soup deletes only branches it made itself, and asks first when one holds work that is not on main.
3. **A stop switch.** Stop ends all running sessions and pauses triage, implementors, review and the merge queue at once. Scope Soup also starts paused after every start-up.
4. **An append-only log.** Every action is an event with who did it and on whose authority. Events are never edited or removed.
5. **People's decisions are surfaced, not made.** When an Item needs a decision, Scope Soup asks with options and a recommendation, and waits; it never takes the recommendation itself. An Item an agent proposes is a draft until a person approves it.

## What sessions are refused

On the command line of every Claude session (`disallowedTools` in `src/orchestrator/providers/claude/command.ts`):

- a force push, deleting a branch on the remote, and skipping a hook;
- from level 4, any `git push`;
- for triage and review, git's `--output`, which writes a file.

These stop mistakes; they are no wall. A session that may run git can get around them, and a role on GitHub Copilot CLI cannot be refused a flag at all. **The guard that holds is branch protection on the remote**: no force pushes and no deletion of the main branch, and from level 4 no direct pushes to it but the merge queue's. After every session Scope Soup checks that the remote's main only moved forward; if not, it pauses the three agent roles.

## Levels

One setting, `level`. Each level includes the ones below; the default is 0.

| Level | Scope Soup does |
|---|---|
| 0 Watch | Shows the work. Starts nothing, writes nothing on its own. |
| 1 Triage | A read-only triage of each Item in To do: ready or not, size, questions, a rewrite of the description, a proposed restructuring. |
| 2 Implement | Runs an implementor per Item in its own clone, which merges as the project's `CLAUDE.md` says. |
| 3 Review | A reviewer reads every built change. Findings go back to the implementor, which merges after approval. |
| 4 Autopilot | Scope Soup merges every reviewed change itself, through its merge queue. |

By default no change waits for a person's approval. At level 4 a project can ask for a person's review of all or some changes (`review.personReviews`, in [`RUNNING.md`](RUNNING.md)). The level limits only what Scope Soup does on its own: a person's pick of an Item's state works at any level.

From level 1, no session starts once a usage window is at its budget, and Scope Soup claims an Item before it starts on it when other machines share the project.

## The merge queue

At level 4 only the merge queue pushes to the main branch for Scope Soup:

- One batch at a time, built in the queue's own clone on the newest main.
- Only the commit the check passed on is pushed, fast-forward, never forced, to `remoteUrl` and nowhere else. Git's hooks run.
- If main moved meanwhile, the batch is built and checked again.
- A failed check or a conflict goes back to the implementor. Scope Soup never resolves a conflict itself.
- Without a check nothing merges; the Item goes to a person.
- After Stop nothing is pushed.

## Two guards against wandering

An agent can fail by running far on a wrong guess. The program checks both of these; the session is not asked to judge itself.

**The fence** (from level 3, before review) compares the change with the triage's paths and size. It stops a change with more than 5 files outside those paths, or more than 300, 1,000 or 3,000 changed lines for a small, medium or large Item (`src/core/fence.ts`). A person then picks "Cut it back" or "Go on as it is". An Item whose triage named no paths is not fenced.

**Progress.** A review round must leave fewer `must` findings than the one before, and the same failure may not come twice in a row. Otherwise the Item goes to a person, also before the round limit (`persistence`).
