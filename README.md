# Scope Soup

I run several Claude Code sessions at once, and I kept losing track of them: two editing the same file, one that turned a bug fix into a refactor, three waiting on a question I hadn't seen.

Scope Soup is the board I built to stop that. It runs on your machine, starts Claude Code sessions on your own subscription, and keeps one list of what is waiting for you.

It's free (MIT) and starts out only watching; you decide when it may do more. Tried on Windows 11 only.

If you run one Claude session at a time, you probably don't need this.

![The board: a "Your turn" list, the lanes and a status line (made-up data)](docs/images/overview.png)

## How it works

You write the work down as items, or point Scope Soup at your Jira or GitHub issues. Each item then goes through the same steps on the board, while you do something else:

1. **You** file "Add multiplication" on a small calculator and drag it from Backlog to To do.
2. **A first read:** is it clear, how big is it, which files will it touch? This one hid a decision, so it asked: "Should × follow standard precedence, so 2+3×4 gives 14, or chain left to right like + and −, so it gives 20?" It recommended left to right; one click in **Your turn** answered it.
3. **An agent builds it** in its own working copy, on its own branch. Small choices it made on its own ("× or `*` in the code?") are listed for you to accept or overturn later.
4. **A second agent reviews it.** It sent back a gap in the keypad layout, and it noticed an older bug (a digit typed after = was appended to the result). That became a draft item, filed only when you press Approve.
5. **It lands.** Once you allow it, your tests run on the newest main and the change is merged. Before that, the session follows your `CLAUDE.md`, for example by opening a pull request.

Each step is a Claude Code session on your subscription, and the item's page shows what each one did. That whole run took a few minutes and about five cents on the smallest model. When one item needs you, only that item waits; the others keep going.

## What it changes

| What goes wrong | What Scope Soup does |
|---|---|
| "I lose track of what the sessions are doing." | **Your turn** is one list of what waits for a person: questions, rewrites, decisions. Below it, every item sits in a lane with a one-line reason. |
| "Two sessions edit the same files." | Each item gets its own working copy, never yours. A first read names the files an item will touch; an item that overlaps a busy one waits until that one is done, and the card says why. |
| "A session quietly grew the scope." | The first read sizes the item. If the change grows well past that size, it stops and asks you: "Cut it back" or "Go on as it is", with a proposed split. Things an agent finds on the side become drafts; nothing is filed until you press Approve. |
| "I hit my usage limit." | It paces agents inside the 5-hour and weekly windows and keeps a reserve for your own use. |

Agents start only items you moved from Backlog to To do.

## You and agents together

You can take an item yourself (`scopesoup item claim`), work on it in your own Claude Code session and hand a branch back, while agents work on others. The board is not a chat.

## Try the demo

Made-up data in a throwaway folder, no agent runs. From a release (needs Node and git):

```
scopesoup demo     # http://127.0.0.1:4320
```

Or from a clone (also needs pnpm):

```
pnpm install
pnpm web:build
pnpm demo          # http://127.0.0.1:4320
```

## Where it sits

- Your tickets stay where they are. Scope Soup reads the Jira or GitHub Issues you point it at (while it only watches, it writes nothing to Jira; from level 1 it writes comments, labels and status changes, and only once you turn on writes for the Jira host). Or keep items in the repository itself, with no extra service.
- Your CI, editor and Claude Code stay as they are. The check is your own command or your GitHub checks.
- Nothing is hosted and there is no login.
- What it pushes: a branch per item, and merges once you let it merge. With several people, items, settings and locks are also shared through the remote, under `refs/scopesoup/`.

## Safe on a real project

The onboarding plugin asks three questions and acts on one yes. Then:

- It starts out only watching. You raise it yourself, one step at a time: Watch, Triage, Implement, Review, Autopilot.
- It never works in your own clone.
- Up to Review, a session merges the way your `CLAUDE.md` says, or opens a pull request. At Autopilot, Scope Soup merges: only a commit your check command passed on, as a fast-forward.
- It never force-pushes, and its sessions are refused force pushes and skipped hooks.
- One Stop button ends everything it runs.

## Install

Needs: Claude Code signed in with a Claude subscription, and git. Then Node 22.18 or newer and pnpm, or the `scopesoup-<version>-win-x64.exe` from a release, which brings its own Node (no admin rights). A GitHub project also needs a token that can read the repository.

In a Claude Code session in the project:

```
/plugin marketplace add mikaeltulldahl/scopesoup
/plugin install scopesoup@scopesoup
/scopesoup:scopesoup-onboard
```

`scopesoup open` opens the board. To leave and remove what it created: `/scopesoup:scopesoup-offboard`.

## Status

I wrote this quickly, mostly with Claude, so don't take it on trust. The core loop (first read, implement, review, merge after a check) has run for real only on a stand-in project. Jira, GitHub Issues, several people on one project and the onboarding plugin are built and tested, not yet run on a real project. Details: [`docs/TRIALS.md`](docs/TRIALS.md).

## Reading on

- [`docs/FEATURES.md`](docs/FEATURES.md): the full reference list of features, grouped by problem.
- [`docs/RUNNING.md`](docs/RUNNING.md): install, configure, run, where the data lives.
- [`docs/TRIALS.md`](docs/TRIALS.md): what has been run.
- [`docs/research/`](docs/research/README.md): the tools I looked at before building this, compared.

License: MIT ([`LICENSE`](LICENSE)).
