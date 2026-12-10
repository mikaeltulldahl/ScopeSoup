# Scope Soup: feature map

For someone deciding whether to try it. Grouped by the problem it addresses. Written from the code at version 0.10.5 (`package.json`); `README.md` and `docs/` were read only as hints. Each line: **name as the UI or CLI shows it**, what you get, and one file as evidence. "(?)" marks what I could not confirm in code. Paths are relative to the repository root.

Words on the board come from a theme (the picker offers "Default", "Plain" and "Graveyard Shift"), so a lane or the "Your turn" list can read differently. Names below are the Default theme's.

## 1. Losing track of parallel agent work, and of what needs me

- **Your turn** (top of the Overview) — one list of what waits for a person (questions, rewrites, restructurings, decisions, Item drafts), with the lanes below it. `evidence: web/src/Overview.tsx`
- **Lanes: Backlog, To do, Blocked, In progress, In review, Merge queue, Done** — every Item sits in one lane worked out from its state, sessions and change; each card has a one-line reason and whose turn it is. `evidence: src/core/lanes.ts`
- **Done lane's interval** (overview) — a drop-down on the Done lane (1 day, 1 week, 1 month, all; default 1 week) hides the Items finished longer ago than that, by the Item's last change, and the lane says how many are hidden; the choice is the viewer's own, kept in this browser. The board carries the 100 newest done Items. `evidence: web/src/doneWindow.ts`
- **Who are you?** (picker at the top) — no login and no account: you type your name so the event log can put it on what you do and your claims show as yours; "Your turn" shows what waits for you, other people's turns are named ("bob's turn"). `evidence: web/src/PersonPicker.tsx`
- **Status line** (Runners, Usage, Sync, Shared state) — which machines are online and busy, how full each usage window is, when the board last synced, and a warning when shared state has not reached the remote; after 30 minutes of failed rounds it is a notice naming the machine, since when and the last error (decision 160). `evidence: web/src/StatusLine.tsx`
- **Item page** — one page per Item with its description, state, assignee, Rounds (one row per agent step), Change with review verdicts, Files changed, Check (the merge-queue batch it went in, pass or fail, and its commit), CI Runs when there are any, and Log in plain words. `evidence: web/src/Item.tsx`
- **Relationships and children** (Item page) — one card lists every link of the Item from both sides (Parent, Child, Blocked by, Blocks, Related, Duplicate of, Conflicts with) with who made it; a person adds, edits and removes any, and makes a New child item. A parent waits until its children are done, then is worked on for what is left. Items that would wait on each other are refused, or named with a link to remove when the host made them so. A triage only proposes links, answered on its own Item. `evidence: src/core/links.ts`
- **Rounds** — a clear view of the work each agent did on the Item: one row per session with role, model, attempt, what happened and what it used: its share of the plan's windows (a rise split by tokens, decision 228; under 0.1 % reads "<0.1 %"), premium requests on Copilot, dollars only on an API key; opening to what it did. `evidence: web/src/Item.tsx`
- **Talk to a session** — ask an Item's earlier session (a first look, implementor or reviewer) a follow-up as one resumed turn; the reply is shown on the board and moves nothing. Refused while a session runs on the Item. Not a chat: for a conversation, run your own Claude Code session and take the Item (`scopesoup item claim`), while agents work on other Items. `evidence: src/orchestrator/chat.ts`
- **Items** (list) — all Items with search and filters (State, Priority, Whose turn, Label, Held by, Has a change, Done in the last days) and the views "All", "Recently viewed", "Created by me", "Waiting for an answer", "Recently done"; filters live in the URL so a view can be bookmarked. `evidence: web/src/ItemList.tsx`
- **Activity** — timeline of what happened, newest first, grouped by day, filterable by Item, person or agent, and kind. `evidence: web/src/History.tsx`
- **Rewind** (button at the end of the Overview's status line) — with Items on the meta branch: the Overview as it was, rebuilt from the Items at each commit of the meta branch that changed one, with a time bar, a list of what each step did and who, and agents at work; "Clean view" leaves only the board and a line of what happened, without names, for recording the screen. `evidence: web/src/Replay.tsx`
- **Commits** — main-branch and Item-branch commits with a lane graph; a main commit is linked to the Item that merged it. `evidence: src/core/commitLinks.ts`
- **Stop** and per-lane **Pause / Resume** — one button pauses triage, implementors, review and the merge queue and ends running sessions; each lane's own Pause lets running sessions finish their step. Scope Soup starts paused after every start-up. `evidence: src/store/control.ts`
- **Resume all** banner — names what is paused and resumes it in one click. `evidence: web/src/main.tsx`
- **Desktop notification when idle on answers** — one notification per stretch of waiting when everything ready is waiting for an answer (Windows, macOS, Linux tools). `evidence: src/orchestrator/answerWait.ts`
- **Progress bars** — running steps and checks show a bar against the mean of earlier runs, capped at 99 %, with a "likely stuck" tag when far over. `evidence: web/src/Progress.tsx`
- **Restart safety** — after a restart or a lost local database, jobs are rebuilt from each Item's log and git; a session whose process is gone is started again as its step. `evidence: src/orchestrator/recover.ts`
- **Keep the machine awake** — on Windows, stops sleep while sessions run or work waits (config `keepAwake`, default true); no effect elsewhere. `evidence: src/orchestrator/keepAwake.ts`

## 2. Sessions colliding, same files, landing changes safely

- **Own workspace per Item** — each Item's sessions work in a git worktree (reused across Items) or, for a submodule project, a pool of clones; never in your own checkout, and a path in `realPaths` is refused. `evidence: src/orchestrator/slots.ts`
- **Setup command / Watched files** — a command (usually a script the onboarding skill writes) sets up each fresh worktree or clone, and again when a watched file (lockfiles by default) changes. `evidence: src/orchestrator/setup.ts`
- **Items that change the same files wait** — triage names the paths an Item will touch; an Item overlapping a busy one waits until that one is done; one linked to a busy Item with an accepted `conflictsWith` link waits until that one is done, or a person removes the link. `evidence: src/core/sameFiles.ts`
- **Resources** (Settings, Merge queue page) — limited things (license seats, an emulator, a phone on USB, a test database) taken as units before a session or check starts; a shared one is counted across machines on the remote. `evidence: src/orchestrator/resources.ts`
- **Level 4 Autopilot: Merge queue** — Scope Soup merges reviewed changes itself: newest main merged in, check command run on that exact chain, only the checked commit pushed, fast-forward only. Needs a check command and the remote's URL. `evidence: src/orchestrator/queueDriver.ts`
- **A person's review before the merge queue** (level 4) — after the agent reviewer approves, a change waits for a person when the Item has the label `person-review`, or the project's setting says always, or by its criteria: a changed file matches its path patterns (any case; a moved file at both paths), or the reviewer judges its criterion in words to hold. Approve (on the board, or a reply on the GitHub question comment from a person with push rights; on Jira on the board only) hands it to the queue; findings go back to the implementor, then review, then the person again (Settings: "A person reviews an approved change before the merge queue"). `evidence: src/core/personReview.ts`
- **Batches with flake rerun and bisect** — several ready changes are checked as one chain; a red check reruns only the failed files, then bisects to the change that broke it and sends only that one back. `evidence: src/queue/README.md`
- **Batch size from measurements** — the queue sizes batches (min 2, max 12 by default) from its own timings once it has 10 outcomes. `evidence: src/config/defaults.ts`
- **Merge queue page** — Queued, Checking, Recently finished, "Flakes and problems", "Recent flaky tests", who holds the merge lease, and "Resume the queue" when it paused itself. `evidence: web/src/Queue.tsx`
- **Merging checked by the project's CI on GitHub** — config `mergeQueue.ci: "github"` opens a pull request per batch and waits for every check on that commit instead of running the check command; needs a GitHub host with writes on. `evidence: src/config/types.ts`
- **One machine merges at a time** — a lease on `refs/scopesoup/merge-queue` of the remote, taken by fast-forward push. `evidence: src/orchestrator/mergeQueue.ts`
- **Reviewer** (level 3) — a second agent reads each finished change; `must` findings go back to the implementor, and `should` findings either get fixed first or become a draft after the merge (Settings: "A review's "should" findings on a change it approves"). `evidence: prompts/review.md`
- **Focused reviewers** (level 3) — the project's review roles in the shared settings, each with its own focus in words or in a file read from the main branch and optionally its own model, review each revision one after another; all must approve, and the findings of all go back as one round. Serial roles see the earlier reviews, parallel ones only the Item and the change. The Rounds table has a row per role (Settings: Reviewers). `evidence: src/orchestrator/reviewers.ts`
- **Main branch only moves forward** — after every session Scope Soup compares the remote main with what it saw; a force push or rewrite pauses triage, implementors and review. `evidence: src/orchestrator/mainGuard.ts`
- **Commands sessions may not run** — every Claude session is refused a force push, deleting a remote branch and a skipped hook in their ordinary spellings (also after `git -C <folder>`); from level 4 also any `git push`; triage and review also git's `--output`. They stop mistakes; branch protection is the guard that holds. On a Copilot role flags cannot be refused, and Settings says so ("Runs on Copilot."). `evidence: src/orchestrator/providers/claude/command.ts`
- **Branch protection note** — a dismissible warning when a GitHub remote's main branch has no protection. `evidence: src/server/branchProtection.ts`
- **Open in my diff tool** — opens an Item's change in the diff tool named by your global git config; the repository's own config is ignored. `evidence: src/orchestrator/diffTool.ts`
- **Owed pushes notice** — work that could not be pushed after an Item closed stays on a list, shows as a notice on the board, and is retried every 30 minutes. `evidence: src/orchestrator/owedPushes.ts`

## 3. Scope creep, and agents running far on a wrong guess

- **Levels 0 to 4 (Watch, Triage, Implement, Review, Autopilot)** — you pick how much it does on its own; a level whose needs are missing (the agent program, the check command) cannot be picked, and each level can be lowered again. `evidence: src/config/levels.ts`
- **Backlog vs To do** — new Items land in Backlog, where no agent starts them; you move them to To do (or choose "Create in To do"). A Backlog card has a "Triage now" button for one read-only triage, with Undo for 5 seconds; it reads "Triage asked" until the triage starts. `evidence: web/src/NewItem.tsx`
- **Triage** — a read-only first look per Item: ready or not, a size, the paths it will touch, open questions, blockers, and optionally a rewritten description or a restructuring. `evidence: prompts/triage.md`
- **Implement anyway** — overrules a triage's "not ready" verdict at any level; History records who did. `evidence: web/src/stateMenu.ts`
- **Proposed restructuring** — triage may propose new Items, edits, links (parents too) and closes, on the Item and any others, as one checked list; you Accept, Edit, Reject or stop it, and nothing is written before. One machine carries it out; if it stops halfway, any other can finish or stop it. `evidence: src/orchestrator/restructure.ts`
- **Triage: rewrite of the description** — a proposed rewrite is shown as a diff to Accept, Edit or Reject. `evidence: web/src/Item.tsx`
- **The fence** — before review the program compares the real change with the triage's paths and size (300, 1000 or 3000 changed lines; 5 files outside the paths); a change well beyond that stops and asks whether to cut it back or go on, with a proposed split. People's changes are not fenced. `evidence: src/core/fence.ts`
- **Decided by the implementor** — cheap-to-change decisions the implementor took itself are listed with Accept or Overturn, each answer moving on to the next open decision; an overturn goes into the running work, or after a merge makes a new Item. `evidence: web/src/Assumptions.tsx`
- **Triage again** — an Item's triage is redone when what it read changed (its text, a blocker done, commits on the paths it named), within a share of usage (default 5 %) and before its work starts; age alone does not trigger it. `evidence: src/core/retriage.ts`
- **Models: Triage, Implement, Review** (Settings) — a model per role (defaults opus, sonnet, opus), an "Effort" setting, and "By size" models for the implementor chosen from triage's size, stepping up one model after two send-backs by review. `evidence: src/config/defaults.ts`
- **Draft Items** — separate work that triage, the implementor or the reviewer found becomes a draft Item on the meta branch, in Backlog and in Your turn, with its own page and a link to the Item it came from; on GitHub or Jira nothing reaches the host before you press Approve (or Deny). `evidence: src/orchestrator/drafts.ts`
- **Persistence** — config number (1 to 5) for failed attempts per step and review-and-fix rounds before an Item goes to a person; file only. `evidence: src/config/persistence.ts`
- **Allowed commands per role** — each role's `allowedTools` (read-only for triage and review; edit, write and git for the implementor) and extra MCP servers per role, shown read-only in Settings. `evidence: src/config/defaults.ts`

## 4. Asking me only what I must decide

- **Questions with options and a recommendation** — an agent stops on an expensive or irreversible choice with a question, two or three options and the one it recommends; you pick or write "Other", and the step that asked resumes. `evidence: prompts/implement.md`
- **Several questions, one at a time** — a counter, arrows and numbered dots; picks are kept in your browser until you press "Send"; "Send N answers" sends the ones ready. `evidence: web/src/Stepper.tsx`
- **Start over** — on an Item parked on a question, drops the work so far and begins at triage instead of answering. `evidence: web/src/Item.tsx`
- **Questions about other Items** — an agent's question or rewrite about another Item is written on that Item by Scope Soup once nothing runs on it, nobody holds it and it is not a draft. `evidence: src/orchestrator/aboutOthers.ts`
- **Answers reused** — a reworded question about the same decision on an unchanged Item reuses the earlier answer. `evidence: src/core/answerReuse.ts`
- **Hold for a quick answer** — an implementor that asked keeps its place while its session's prompt cache stays warm: about 58 minutes with the default 1-hour cache, 3 with 5 minutes (setting `promptCacheTtl`, passed to each session); the card says how long is left. After that its session wraps up, pushes the work and releases the Item. `evidence: src/orchestrator/cycle.ts`
- **New triage waits from / New work waits from** (Settings) — no new triage starts while 2, and no new work while 5, things wait for a person (defaults); work under way and your answers' steps go on. `evidence: src/core/waitingCaps.ts`
- **Cards ordered by a score** — To do goes by priority, bug label, how much it unblocks, already started, size and age; "Vote up" and "Vote down" or a drag changes an Item's place. `evidence: src/orchestrator/score.ts`

## 5. Usage limits (Claude 5-hour and weekly windows)

- **Usage page** — for the account: how full each window is now by who used it (before the readings, "Outside Scope Soup", this project, then each other project on the machine), a plot over 5 hours, 1 day, week or 30 days split the same way, and a forecast of when a window is used up; then this project's part: what runs now, "N of M at once" and its use by role. `evidence: web/src/Usage.tsx`
- **Budget of the 5-hour window / Budget of the weekly window** (draggable marker on each meter of the Usage tab, the only place) — a share of the window's even pace (default 80 %, up to 200 % or no cap), set once for every project on the machine; no session starts once a window is at it, so the rest is kept for your own use. `evidence: src/orchestrator/usageCheck.ts`
- **One pace for the projects on a machine** — the projects share the newest reading, the budgets, the count of running sessions and Copilot's month through a small store in Scope Soup's home, so N projects together start no more than the pace allows. `evidence: src/orchestrator/machineStore.ts`
- **At most, at once** (Settings) — ceiling on parallel sessions of every role of this project on this machine (default 1); pacing stays below it to fit the budgets. `evidence: src/orchestrator/pacing.ts`
- **Stops when the limit is hit or paid extra usage is drawn** — waits for the reset after a rejection; if the reading says overage is being drawn it stops running sessions too until a person looks. `evidence: src/orchestrator/usageCheck.ts`
- **Usage from the sessions themselves** — readings come from `rate_limit_event` lines in Claude's stream; with none yet, one session is started to get a reading. Each rise between readings is split by the tokens that every Claude Code session on this machine used, read from Claude Code's own transcripts; the share of sessions that are not Scope Soup's (a person, another machine) is shown as "Outside Scope Soup". `evidence: src/core/usage.ts`
- **Monthly allowance for Copilot** — a role on Copilot (no windows) is paced against a monthly request count the config sets (`monthlyRequests`, `resetDay`). `evidence: src/core/allowanceBudget.ts`
- **Effort** (Settings, per role) — lower effort uses less of the windows; the UI says so beside the control. `evidence: web/src/Settings.tsx`

## 6. Working with my existing tracker and team

- **Items on a meta branch** — the default home for Items: a text file and an append-only log per Item on `refs/scopesoup/meta`, shared through the remote, readable without Scope Soup. `evidence: src/hosts/metaBranch/index.ts`
- **Connect to GitHub Issues** (Settings) — makes existing issues the backlog (read live; writes only with writes on), with labels, questions and answers on issues Scope Soup works on, and offers to move Items you tick. `evidence: web/src/Connect.tsx`
- **Connect to Jira** (Settings) — a Jira Cloud or Data Center project as the backlog, optionally narrowed by a JQL filter and components for new Items; issues outside the filter are not read or touched. `evidence: src/hosts/jira/index.ts`
- **Move back to the meta branch** (Settings) — moves the open Items back to Scope Soup's own Items; GitHub to Jira (or back) goes through the meta branch. `evidence: web/src/Settings.tsx`
- **`scopesoup item import github`** — one-time import of open issues (optionally closed ones and comments) into Items, with `--on-github leave|label|close` and `--dry-run`; an issue is never imported twice. `evidence: src/items/cli.ts`
- **`scopesoup item new / claim / handback / release / list / show`** — file, hold, hand back (the branch `scopesoup/<id>` is fetched, then reviewed, checked and merged like an agent's change) and read Items from a terminal or a Claude Code session. `evidence: src/items/cli.ts`
- **`scopesoup item assign <id> --to NAME`** — give an Item to someone, who then holds it as if they claimed it, so Scope Soup does not start it; a person's hold is replaced, an agent's is refused. `evidence: src/items/cli.ts`
- **Assignee and Done** (Item page) — an "Assignee" dropdown (Unassigned, me, other people, "Someone new…") gives the Item to a person, who gets the branch and commands to work on it; **Done** hands it back for review. Scope Soup leaves a held Item alone. A person's hold never expires, and shows "quiet for a while: ask, or release it". `evidence: web/src/Item.tsx`
- **State menu with Undo** — move an Item to Triage, Backlog, To do, Blocked, In progress, In review, Merge queue, Done or Abandoned, each saying why it cannot be picked; a pick waits about 5 seconds with an Undo toast. Cards also drag between lanes (Alt+arrows, Ctrl or Shift+click for several). `evidence: web/src/stateMenu.ts`
- **Players: Singleplayer / Multiplayer** (Settings) — singleplayer pushes nothing under `refs/scopesoup/`; multiplayer shares Items, settings, merge lease and optionally images through the remote. `evidence: web/src/Settings.tsx`
- **Claims across machines** — before starting an Item on a shared host Scope Soup claims it (a `claimed` line on the meta branch, for GitHub and Jira issues too), so two machines do not start the same one. `evidence: src/orchestrator/hostActions.ts`
- **Set up this machine** (banner) — a machine that joins a project whose host is GitHub or Jira, and lacks the token or email, is told what is missing and gets a dialog; no agent starts until it is set up. `evidence: web/src/Connect.tsx`
- **Settings that save at once** — project settings (level, check, models, setup) are one commit on the meta ref, in effect on other machines at their next fetch; "History" in Settings says who changed what. `evidence: web/src/Settings.tsx`
- **Label on Items an AI made or rewrote** (Settings) — an optional label (for example `ai-generated`) on Items from a restructuring, a draft, an overturned decision or a triage rewrite. `evidence: src/config/types.ts`
- **Images agents attach** — images from a session show on the Item; optionally pushed to the remote (Settings: "Push images to the remote") and deleted a set number of days after the Item closes. `evidence: src/orchestrator/media.ts`
- **GitHub Copilot CLI as a role's agent** — a role can run on Copilot instead of Claude (config `roles.<role>.provider`). `evidence: src/orchestrator/providers/copilot/index.ts`
- **Merged Items are closed on the host** — after a merge the issue is closed on GitHub or Jira when writes are on; with writes off the board says to close it by hand. `evidence: src/orchestrator/mergedClose.ts`

## 7. Trying it safely and leaving

- **Level 0 start** — a project onboarded starts at level 0, where it shows work and starts no agent; nothing starts until you raise the level and press Resume. `evidence: src/config/defaults.ts`
- **`scopesoup demo`** (from a release) or **`pnpm demo`** (from a clone) — on port 4320, the board over an in-memory store of made-up data, with a throwaway config folder; no agent runs and the chat gets canned replies. `evidence: src/server/demo.ts`
- **`/scopesoup:scopesoup-onboard`** (Claude Code plugin) — asks three things (where the clone is, the backlog today and from now on, this machine's prefix), shows one summary, acts on one yes, writes this machine's config outside the repository, checks it, and for a new project writes shared settings (level 0) and a setup script on a branch `scopesoup/onboard`. It never commits in your clone. `evidence: plugins/scopesoup/skills/scopesoup-onboard/SKILL.md`
- **Joining a project** — the same skill detects `refs/scopesoup/meta` on the remote and writes only this machine's file. `evidence: plugins/scopesoup/skills/scopesoup-onboard/SKILL.md`
- **`/scopesoup:scopesoup-offboard`** and **`scopesoup offboard`** — says first that Stop or level 0 is not leaving, then lists everything left in five groups (work in progress, Items, on GitHub, in the project, on this machine), asks one yes per group, exports Items to Markdown first, and leaves history and your checkout alone. Shows the plan unless `--remove` names groups; refuses while the board answers. `evidence: src/offboard/cli.ts`
- **Stop using Scope Soup** (Settings page) — the same list read-only, with the reversible step first. `evidence: web/src/StopUsing.tsx`
- **Manifest** — what Scope Soup creates outside its config folder is recorded, so offboarding can list it. `evidence: src/config/manifest.ts`
- **`scopesoup config:check`** — validates this machine's config and says which key belongs in the shared or private file. `evidence: src/config/check.ts`
- **Version panel: Check now / Upgrade / Go back** — checks releases once a day (turn off with `SCOPESOUP_UPDATE_CHECK=off`), upgrades only on your click after pausing and waiting for running work, comes back paused, and can switch back. `evidence: web/src/Version.tsx`
- **Windows `.exe` installer** — `scopesoup-<version>-win-x64.exe` sets up Scope Soup's home with its own Node, no admin rights. `evidence: src/exe/setup.ts`

## 8. Other

- **`scopesoup open`** — starts Scope Soup in the background if it is not running and opens the board in your browser. `evidence: src/open.ts`
- **`scopesoup shortcut`** — makes a Start menu shortcut (`--desktop`, `--startup` too) that does `open`; Windows. `evidence: src/shortcut.ts`
- **Board listens on 127.0.0.1 only** — it refuses another address unless `SCOPESOUP_ALLOW_LAN` is set, since there is no login. `evidence: src/server/server.ts`
- **Project name and colour** — rename in place (double-click the name); the tab title and icon take the project's colour. `evidence: web/src/ProjectHeader.tsx`
- **Open checkout folder button** — a folder icon in the header opens your own checkout in the file manager. `evidence: web/src/ProjectHeader.tsx`
- **Theme picker** — Default, Plain, Graveyard Shift; kept in the browser, only words and looks change. `evidence: web/src/theme.ts`
- **Board on a phone** — lanes stack and collapse on a narrow screen (layout only; the board is reachable from a phone only if you allow LAN access). `evidence: web/src/Overview.tsx`
- **Abandon / Reopen** — an Item is abandoned or reopened from the last row of its page. `evidence: web/src/Item.tsx`
- **Delete an image** — removes an Item's image here and on the remote after a confirm. `evidence: web/src/Item.tsx`

## Not a feature / does not do

- **No login or permissions** — everyone at a board is trusted; the name picker is not authentication. `evidence: web/src/main.tsx` (banner "People are equals here")
- **Not a hosted service** — it runs on your machine, on `claude` (and optionally Copilot CLI) with your own sign-in; a Claude subscription is assumed. `evidence: src/orchestrator/providers/claude/command.ts`
- **Does not work in your own clone** — it keeps its own worktrees and clones and refuses `realPaths`. `evidence: src/orchestrator/paths.ts`
- **Does not resolve merge conflicts itself** — a conflict or failed check goes back to the implementor's session, or to a person. `evidence: src/orchestrator/queueMerge.ts` (?) (stated in `docs/RULES.md`; I did not trace every path)
- **Does not merge below level 4** — at levels 2 and 3 the implementing session merges as your `CLAUDE.md` says; Scope Soup only checks that main moved forward. `evidence: src/orchestrator/cycle.ts`
- **Does not merge without a check** — level 4 cannot be picked without a check command (or GitHub CI) and the remote's URL. `evidence: src/config/levels.ts`
- **Does not replace your tracker or CI** — GitHub Issues and Jira stay the source of truth if you connect them; the check is your own command or your GitHub checks. `evidence: src/hosts/github/index.ts`
- **No Trello or other tracker import** — only GitHub Issues import is built. `evidence: src/items/cli.ts`
- **No offboarding export to GitHub issues** — Items export only as Markdown files. `evidence: src/offboard/cli.ts` (?) (stated in `docs/ONBOARDING.md`; not found in code either way)
- **Does not file work without you** — agent-proposed Items stay drafts until Approve. `evidence: src/orchestrator/drafts.ts`
- **Does not rewrite history, force-push or delete others' branches** — sessions are refused force pushes, and offboarding keeps merged commits, closed issues and comments. `evidence: src/offboard/cli.ts`
- **Does not read your usage from Anthropic's account** — it reads only the rate-limit lines of its own sessions' streams, so there is no reading before a session has run. `evidence: src/orchestrator/providers/claude/index.ts`
- **No "dry run" mode for agents** — the only dry run is `scopesoup item import github --dry-run`; when a host is read-only the orchestrator's writes are no-ops (`dryActions`), not a mode you pick. `evidence: src/main.ts`
- **Not run for real on many projects** — the README lists most of the board, Jira, Copilot and several-people as "built and tested, not yet run on a real project". `evidence: README.md`

## Notes where code and docs differ

- `src/core/lanes.ts` says lanes are "derived, never dragged", but the board lets you drag cards between lanes and the drop sends the State menu's steps. Followed the code. `evidence: web/src/drag.ts`
- `docs/RULES.md` and `README.md` say the merge queue is the only writer of main at level 4; the code enforces that for sessions by refusing any `git push` there. `evidence: src/orchestrator/providers/claude/command.ts`
- `src/core/settingsWords.ts` still treats keys starting with `reserve` as percentages; no setting starts with it any more. Harmless leftover. `evidence: src/core/settingsWords.ts`
