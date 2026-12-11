# Scope Soup

[The website](https://mikaeltulldahl.github.io/ScopeSoup/) has a short tour and a recording of a run.

You've probably built this already: a `todo.md` and a loop that hands each line to Claude Code. Most people who run coding agents are writing some version of it right now: a place to keep the todos, and some glue between the todos and the agents.

Scope Soup is that loop, after it met real work. The list became a board of Items and the loop became a scheduler, but the idea is the same. The rest is what my own loop did to me, one case at a time:

| With my own loop | With Scope Soup |
|---|---|
| My agents ran out of work overnight, and I was answering their questions at midnight. | Questions are asked before the work starts, and one Item waiting on you doesn't hold up the others. |
| My orchestrator lost track of its job after a few compactions. | The orchestrator is a program, not a session, so it has nothing to compact. |
| Branches, worktrees, logs and plans piled up faster than I could keep track of them. | Each Item gets one branch, and its page shows everything that was made for it. |
| Parallel agents built bits of each other's work, or sat waiting on each other. | Agents never talk to each other, and Items that touch the same files take turns. |
| Two agents working side by side for a day ended in integration hell. | Each Item is merged on its own, after it passes your check on the newest main. |

It runs on your machine, on your own `claude` sign-in. Nothing is hosted and there is no login. Your issue tracker, CI and editor stay where they are; this is the glue, not a new place to keep tickets. It starts at level 0, where it only shows the board and starts no agent, and you raise the level when you want it to do more.

If your loop runs one session at a time and that is enough, keep your loop.

![The Overview](docs/images/overview.png)

![A run, replayed](docs/images/rewind.gif)


## One Item, from Backlog to merged

An Item is one piece of work: a title, a description, a state. This one is from a small trial repository, and you do two things in it: answer two questions and look at one decision.

1. **Backlog.** You file "Format volume in litres". No agent starts anything in Backlog.
2. **Triage.** You move it to To do. A read-only session reads the Item and the code and reports: ready, size small, three files it expects to touch, and two questions (how to show a negative volume; round before or after picking the unit). Each question comes with options and a recommendation. It also proposes a clearer description, shown as a diff to accept, edit or reject.
3. **Your turn.** The Item appears in the "Your turn" list at the top of the board. You answer; nothing else on the board waits for you.
4. **In progress.** An implementor session works in its own git worktree, on the branch `scopesoup/L-1`, never in your checkout. Another Item that triage says will touch the same files waits until this one is done.
5. **Decisions.** The implementor lists the cheap choices it made without asking ("exactly 1000 L stays in litres"), each with Accept or Overturn. An expensive or irreversible choice stops the session with a question instead.
6. **The fence.** Before review, the real change is compared with triage's size and paths. Here it is 2 files and 20 lines, so it passes. A change far beyond the estimate stops and asks you whether to cut it back or go on.
7. **In review.** A second session reads the change. Findings marked `must` go back to the implementor. Separate work the reviewer found becomes draft Items, which nobody starts until you approve them.
8. **Merge queue.** Scope Soup merges the newest main into the change, runs your check command on that exact commit, and pushes it fast-forward only if the check passed.
9. **Done.**

![An Item page](docs/images/item.png)

The Item page keeps the whole record: each session's step, model, duration and share of your usage windows, the files changed, the check result, and a log in plain words.

## Try it

It runs on Windows. Linux and macOS are experimental.

You can try it without trusting it: the demo runs no agent, a real project starts at a level that only shows the board, and leaving is one command that lists what it will remove.

**Look at the board first.** The demo shows the board on made-up data.

```
git clone https://github.com/mikaeltulldahl/ScopeSoup
cd ScopeSoup
pnpm install
pnpm web:build
pnpm demo
```

Needs Node 22.18 or newer, pnpm and git. `pnpm web:build` is needed once: after `pnpm install` alone the demo starts but serves only the API, and the page says to build the web app. The board opens at http://127.0.0.1:4320 (`PORT` sets another); stop it with Ctrl-C.

**Use it on your repository.** You need git, and `claude` installed and logged in.

1. Install: download `scopesoup-<version>-win-x64.exe` from the [latest release](https://github.com/mikaeltulldahl/ScopeSoup/releases/latest) and run it. It brings its own Node, needs no admin rights, and sets up Scope Soup's home (default `%LOCALAPPDATA%\ScopeSoup`) with the `scopesoup` launcher; add its `bin` folder to your PATH. With Node 22.18 or newer already installed, the release zip from the same page works the same way. On Linux and macOS, install Node 22.18 or newer yourself and use the zip (`docs/RUNNING.md`, "Linux and macOS"). Running from a clone with `pnpm start` is documented in `docs/RUNNING.md` as the developer route; the onboarding skill expects a release install.
2. Onboard: in a Claude Code session in your repository, run `/scopesoup:scopesoup-onboard`. It asks three questions, shows one summary, and acts on one yes. It writes this machine's config outside the repository and never commits in your clone. Install the plugin once, in any Claude Code session: `/plugin marketplace add mikaeltulldahl/scopesoup`, then `/plugin install scopesoup@scopesoup`.
3. Open the board: `scopesoup open`.

A new project starts at level 0 and paused. Nothing runs until you raise the level and press "Resume".

To leave, `scopesoup offboard` lists everything Scope Soup made (work in progress, Items, what is on the remote, what is on this machine) and removes each group only on your yes, after exporting the Items to Markdown. Your history and your checkout are left alone.

## What you need to know

### Levels

You choose how much it does on its own, and can lower the level again at any time.

| Level | Name | What Scope Soup does |
|---|---|---|
| 0 | Watch | Shows the board. Starts nothing. |
| 1 | Triage | Read-only triage of each Item. Changes no code. |
| 2 | Implement | Runs implementors in their own worktrees. The implementing session merges, as your `CLAUDE.md` says. |
| 3 | Review | A reviewer session must approve before that merge. |
| 4 | Autopilot | Scope Soup merges reviewed changes itself, through the merge queue. Needs a check command. |

There is no dry-run mode: a level either starts sessions or it does not. "Stop" ends running sessions and pauses everything; each lane also has its own "Pause". Scope Soup starts paused after every start-up.

At level 4 you can require a person's approval before the queue, for every change or only for changes that match path patterns you set.

### Pacing to your usage

Scope Soup reads the 5-hour and weekly window readings from its own sessions' output. On the Usage page you drag a marker on each window to set a budget. Once a window reaches its budget no new session starts, so the rest is yours. Usage by anything else on the account shows as "Outside Scope Soup".

"At most, at once" caps parallel sessions per project (default 1). Several projects on one machine share one pace. If the limit is hit, it waits for the reset; if paid extra usage is being drawn, it stops running sessions until you look.

Each role has its own model (defaults: triage opus, implement sonnet, review opus) and effort setting.

![The Usage page](docs/images/usage.png)

### People and agents on the same board

A person can take any Item: pick yourself in the Item page's "Assignee" dropdown, or `scopesoup item claim <id>` from a terminal or from your own Claude Code session. Scope Soup leaves a held Item alone. When you push your work to `scopesoup/<id>` and hand it back, it is reviewed, checked and merged like an agent's change.

```
scopesoup item list --free
scopesoup item new --title "..." --claim
scopesoup item claim <id>
scopesoup item handback <id> --note "..."
scopesoup item release <id>
```

From a clone, the same commands are `pnpm item ...`.

Several machines can share one project through the git remote ("Multiplayer" in Settings). An Item is claimed before it is started, so two machines do not start the same one, and one machine merges at a time.

There is no login. Everyone who can reach the board is trusted, and the board listens on 127.0.0.1 only.

### Where Items live

By default, in your repository: a text file and an append-only log per Item on the ref `refs/scopesoup/meta`, readable with plain git and without Scope Soup.

If your backlog is in GitHub Issues or Jira, connect it in Settings and it stays the source of truth. Scope Soup reads the issues, and writes to them only when you turn writes on. `scopesoup item import github` copies issues in once instead.

### What it does not do

- It does not work in your checkout. Sessions get their own worktrees.
- It does not merge without a passing check, and never force-pushes. Sessions are refused force pushes, remote branch deletes and skipped hooks. Branch protection on the remote is still the guard that holds.
- It does not resolve merge conflicts itself. A conflict or a failed check goes back to the implementor, or to you.
- It does not file work on its own. Items an agent proposes stay drafts until you approve them.
- It is not a hosted service and has no accounts.

## Status

Version 0.10. The core loop (triage, implement, review, merge queue on the meta branch) is what has been run most, with real Claude sessions on stand-in projects; it has not yet been run on a real project. Jira, a second agent CLI, several people on one project and the onboarding plugin are built and tested but have not been run for real; the several-people trials ran two Scope Soups on one machine, not two machines.

## More

- [docs/FEATURES.md](docs/FEATURES.md): what it does and does not do, grouped by the problem it addresses.
- [docs/ONBOARDING.md](docs/ONBOARDING.md): what the onboarding skill asks and does, joining a project, raising the level, and offboarding.
- [docs/RUNNING.md](docs/RUNNING.md): install, upgrade, configuration keys, running, Item commands and releases.
- [docs/RULES.md](docs/RULES.md): the rules that always hold, and the levels in full.
- [docs/PEOPLE.md](docs/PEOPLE.md): people taking Items by hand: claiming, handing back, and the same road to main.
- [docs/DESIGN.md](docs/DESIGN.md) and [docs/DECISIONS.md](docs/DECISIONS.md): how it is built, and the decisions behind it.

MIT licence.
