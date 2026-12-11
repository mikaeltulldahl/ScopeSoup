# Scope Soup: feature map

For someone deciding whether to try it, grouped by the problem it addresses. Written from the code at version 0.10.5. Names are as the UI or CLI shows them. "(?)" marks what could not be confirmed in code.

Names below are the Default theme's; the theme picker changes board words.

## 1. Losing track of parallel agent work, and of what needs me

- **Your turn** (top of the Overview): one list of what waits for a person (questions, rewrites, restructurings, decisions, Item drafts).
- **Lanes: Backlog, To do, Blocked, In progress, In review, Merge queue, Done**: every Item sits in one lane; each card gives a one-line reason and whose turn it is.
- **Done lane's interval**: hide Items finished longer ago than 1 day, 1 week (default), 1 month or show all; kept per browser.
- **Who are you?** (picker): no login; you type a name so your actions carry it, and "Your turn" shows what waits for you.
- **Status line**: machines online, usage windows, last sync, and a warning when shared state has not reached the remote.
- **Item page**: description, state, assignee, Rounds, Change with review verdicts, Files changed, Check result, CI runs, and a plain-words Log.
- **Relationships and children**: link Items (Parent, Child, Blocked by, Blocks, Related, Duplicate of, Conflicts with) and create child Items. A parent waits for its children; circular waits are refused.
- **Rounds**: one row per agent session with role, model, attempt, outcome and usage.
- **Talk to a session**: ask an Item's earlier session a follow-up; the reply shows on the board and moves nothing. Refused while a session runs on the Item.
- **Items list**: search, filters and views such as "Waiting for an answer"; filters live in the URL.
- **Activity**: timeline, newest first, filterable by Item, person or agent, and kind.
- **Rewind**: replays the Overview from meta branch history; "Clean view" hides names for screen recording.
- **Commits**: main and Item-branch commits in a graph; a main commit links to the Item that merged it.
- **Stop** and per-lane **Pause / Resume**: Stop pauses everything and ends running sessions; a lane's Pause lets running sessions finish. Starts paused after every start-up, with a "Resume all" banner.
- **Desktop notification** when everything ready is waiting for an answer (Windows, macOS, Linux).
- **Progress bars**: running steps and checks against earlier runs, with a "likely stuck" tag.
- **Restart safety**: after a restart or lost local database, jobs are rebuilt from each Item's log and git.
- **Keep the machine awake** (Windows, `keepAwake`, default true): no sleep while sessions run or work waits.

## 2. Sessions colliding, same files, landing changes safely

- **Own workspace per Item**: sessions work in a git worktree (or a clone pool for submodule projects), never in your checkout; a path in `realPaths` is refused.
- **Setup command / Watched files**: prepares each fresh workspace, and again when a watched file changes.
- **Items that change the same files wait**: an Item whose triaged paths overlap a busy Item (or that has an accepted `conflictsWith` link to one) waits.
- **Resources**: limited things (license seats, an emulator, a phone on USB, a test database) are taken before a session or check starts; shared ones are counted across machines.
- **Level 4 Autopilot: Merge queue**: merges reviewed changes itself. Merges newest main in, runs the check command on that exact chain, pushes only the checked commit, fast-forward only. Needs a check command and the remote's URL.
- **A person's review before the merge queue** (level 4): after the agent reviewer approves, a change waits for a person when the Item has the label `person-review`, the project says always, or its path patterns or written criterion match. Approve on the board or, on GitHub, by reply to the question comment from a person with push rights (Jira: board only).
- **Batches with flake rerun and bisect**: ready changes are checked as one chain; a red check reruns failed files, then bisects and sends back only the change that broke it. Batch size (default 2 to 12) adapts to measured timings.
- **Merge queue page**: queued, checking and finished batches, flaky tests, the merge lease holder, and "Resume the queue".
- **Merging checked by GitHub CI**: `mergeQueue.ci: "github"` opens a pull request per batch and waits for its checks; needs a GitHub host with writes on.
- **One machine merges at a time**: a lease on `refs/scopesoup/merge-queue` of the remote.
- **Reviewer** (level 3): a second agent reads each finished change; `must` findings go back to the implementor, `should` findings are fixed or become a draft.
- **Focused reviewers** (level 3): several review roles, each with its own focus and optionally model, must all approve.
- **Main branch only moves forward**: a force push or rewrite of remote main pauses triage, implementors and review; a note warns when GitHub main has no branch protection.
- **Commands sessions may not run**: force push, deleting a remote branch and skipped hooks; from level 4 any `git push`. These stop mistakes; branch protection is the real guard. Not enforceable on Copilot roles.
- **Open in my diff tool**: opens an Item's change in the diff tool from your global git config.
- **Owed pushes notice**: work that could not be pushed is listed and retried every 30 minutes.

## 3. Scope creep, and agents running far on a wrong guess

- **Levels 0 to 4 (Watch, Triage, Implement, Review, Autopilot)**: you pick how much it does on its own; a level whose needs are missing cannot be picked, and any level can be lowered.
- **Backlog vs To do**: new Items land in Backlog, where no agent starts them; move them to To do or choose "Create in To do". "Triage now" on a Backlog card runs one read-only triage.
- **Triage**: read-only first look: ready or not, a size, paths it will touch, open questions, blockers, optionally a rewritten description or a restructuring.
- **Implement anyway**: overrules a "not ready" triage at any level; History records who.
- **Proposed restructuring**: triage may propose new Items, edits, links and closes as one list; you Accept, Edit, Reject or stop it, and nothing is written before.
- **Triage: rewrite of the description**: shown as a diff to Accept, Edit or Reject.
- **The fence**: before review, the change is compared with triage's paths and size (300, 1000 or 3000 changed lines; 5 files outside the paths); one well beyond stops and asks. People's changes are not fenced.
- **Decided by the implementor**: cheap decisions the implementor took are listed to Accept or Overturn.
- **Triage again**: redone when what it read changed, within a share of usage (default 5 %) and before work starts.
- **Models: Triage, Implement, Review** (Settings): a model per role (defaults opus, sonnet, opus), "Effort", and "By size" implementor models that step up one model after two send-backs.
- **Draft Items**: separate work an agent found becomes a draft in Backlog; on GitHub or Jira nothing reaches the host before you press Approve.
- **Persistence**: config number (1 to 5) for failed attempts and review rounds before an Item goes to a person; file only.
- **Allowed commands per role**: `allowedTools` and extra MCP servers per role, read-only in Settings.

## 4. Asking me only what I must decide

- **Questions with options and a recommendation**: an agent stops on an expensive or irreversible choice with two or three options and its pick; you choose or write "Other", and the step resumes.
- **Several questions, one at a time**: stepper; "Send N answers" sends the ready ones.
- **Start over**: on an Item parked on a question, drops the work and begins at triage.
- **Questions about other Items**: written on that Item once it is idle and unheld.
- **Answers reused**: a reworded question about the same decision on an unchanged Item reuses the earlier answer.
- **Hold for a quick answer**: an implementor that asked keeps its place while its prompt cache is warm (about 58 minutes by default; `promptCacheTtl`), then wraps up and releases the Item.
- **New triage waits from / New work waits from** (Settings): no new triage while 2, and no new work while 5, things wait for a person (defaults).
- **Cards ordered by a score**: priority, bug label, how much it unblocks, size and age; "Vote up", "Vote down" or a drag changes the place.

## 5. Usage limits (Claude 5-hour and weekly windows)

- **Usage page**: each window by who used it, a plot up to 30 days, a forecast of when a window runs out, and use by role.
- **Budget of the 5-hour / weekly window**: a share of the window's even pace (default 80 %, up to 200 % or no cap), set once per machine by the marker on the Usage page; no session starts once a window is at it.
- **One pace for the projects on a machine**: projects share readings, budgets, running-session count and Copilot's month.
- **At most, at once** (Settings): ceiling on parallel sessions of this project on this machine (default 1).
- **Stops at the limit or on paid extra usage**: waits for the reset after a rejection; if overage is being drawn it also stops running sessions until a person looks.
- **Usage from the sessions themselves**: readings come from the rate-limit lines of Claude's stream; with none yet, one session is started to get it.
- **Monthly allowance for Copilot**: Copilot roles are paced against `monthlyRequests` and `resetDay`.
- **Effort** (Settings, per role): lower effort uses less of the windows.

## 6. Working with my existing tracker and team

- **Items on a meta branch**: the default home for Items: a text file and an append-only log per Item on `refs/scopesoup/meta`, shared through the remote and readable without Scope Soup.
- **Connect to GitHub Issues** (Settings): existing issues become the backlog (writes only with writes on).
- **Connect to Jira** (Settings): a Jira Cloud or Data Center project as the backlog, optionally narrowed by a JQL filter; issues outside it are not read or touched.
- **Move back to the meta branch** (Settings): also the route between GitHub and Jira.
- **`scopesoup item import github`**: one-time import of open issues (optionally closed ones and comments), with `--on-github leave|label|close` and `--dry-run`; never imports an issue twice.
- **`scopesoup item new / claim / handback / release / assign / list / show`** (terminal or Claude Code session): file, hold, hand back (`scopesoup/<id>` is reviewed, checked and merged like an agent's change), release, assign and read Items.
- **Assignee and Done** (Item page): give an Item to a person, who gets the branch and commands; **Done** hands it back for review. Scope Soup leaves a held Item alone; a person's hold never expires.
- **State menu with Undo**: move an Item to any state, with a 5-second Undo. Cards also drag between lanes.
- **Players: Singleplayer / Multiplayer** (Settings): singleplayer pushes nothing under `refs/scopesoup/`; multiplayer shares Items, settings and merge lease through the remote.
- **Claims across machines**: an Item is claimed before starting, so two machines do not start the same one.
- **Set up this machine** (banner): a machine missing the host token or email is told so; no agent starts until set up.
- **Settings that save at once**: one commit on the meta ref; "History" in Settings says who changed what.
- **Label on Items an AI made or rewrote** (Settings): optional label (for example `ai-generated`).
- **Images agents attach**: shown on the Item; optionally pushed to the remote and deleted after a set number of days.
- **GitHub Copilot CLI as a role's agent**: a role can run on Copilot instead of Claude (`roles.<role>.provider`).
- **Merged Items are closed on the host**: the issue is closed on GitHub or Jira when writes are on; otherwise the board says to close it by hand.

## 7. Trying it safely and leaving

- **Level 0 start**: an onboarded project shows work and starts no agent until you raise the level and press Resume.
- **`scopesoup demo`** (release) or **`pnpm demo`** (clone): port 4320, made-up data in memory, throwaway config; no agent runs and chat gives canned replies.
- **`/scopesoup:scopesoup-onboard`** (Claude Code plugin): asks three things, shows one summary, acts on one yes; writes this machine's config outside the repository and, for a new project, shared settings (level 0) and a setup script on a branch. Never commits in your clone.
- **Joining a project**: the same skill detects `refs/scopesoup/meta` and writes only this machine's file.
- **`/scopesoup:scopesoup-offboard`** and **`scopesoup offboard`** (also a read-only "Stop using Scope Soup" page in Settings): Stop or level 0 is not leaving. lists everything left in five groups, asks one yes per group, exports Items to Markdown first, leaves history and your checkout alone. Shows the plan only; acts on the groups named with `--remove`, and only after Scope Soup is stopped. What Scope Soup creates outside its config folder is recorded so offboarding can list it.
- **`scopesoup config:check`**: validates this machine's config and says which key belongs in the shared or private file.
- **Version panel: Check now / Upgrade / Go back**: checks daily for a new release (off: `SCOPESOUP_UPDATE_CHECK=off`); upgrades only on your click, after pausing and waiting for running work.
- **Windows `.exe` installer**: `scopesoup-<version>-win-x64.exe`, own Node, no admin rights.

## 8. Other

- **`scopesoup open`**: starts Scope Soup in the background if needed and opens the board.
- **`scopesoup shortcut`**: Start menu shortcut (`--desktop`, `--startup` too); Windows.
- **Board listens on 127.0.0.1 only** unless `SCOPESOUP_ALLOW_LAN` is set.
- **Project name and colour**: rename in place; the tab takes the colour. A header button opens your checkout folder.
- **Theme picker**: Default, Plain, Graveyard Shift; kept in the browser.
- **Board on a phone**: lanes stack on a narrow screen; needs LAN access allowed.
- **Abandon / Reopen**: from the last row of an Item's page.

## Not a feature / does not do

- **No login or permissions**: everyone at a board is trusted.
- **Not an agent harness**: it runs no models or tools itself; each session is your own `claude -p` (or Copilot CLI) with your usual settings and `CLAUDE.md`, plus the role's model, effort and tool limits.
- **Not a hosted service**: runs on your machine on `claude` (optionally Copilot CLI) with your own sign-in; a Claude subscription is assumed.
- **Does not resolve merge conflicts itself**: a conflict or failed check goes back to the implementor's session or a person. (?)
- **Does not merge below level 4**: at levels 2 and 3 the implementing session merges as your `CLAUDE.md` says; Scope Soup only checks that main moved forward.
- **Does not merge without a check**: level 4 needs a check command (or GitHub CI) and the remote's URL.
- **Does not replace your tracker or CI**: GitHub Issues and Jira stay the source of truth if connected.
- **No offboarding export to GitHub issues**: Items export only as Markdown. (?)
- **Does not file work without you**: agent-proposed Items stay drafts until Approve.
- **Does not rewrite history, force-push or delete others' branches.**
- **Does not read your usage from Anthropic's account**: only from its own sessions' rate-limit lines.
- **No "dry run" mode for agents**: only `scopesoup item import github --dry-run`.
- **Not run for real on many projects**: the README lists most of the board, Jira, Copilot and several-people as "built and tested, not yet run on a real project".
