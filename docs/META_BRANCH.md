# The meta branch

The format of the data machines share, and how it is written. It is fixed: machines on different versions read it, and it cannot be restored from a backup. A breaking change needs a new format number and a migration ("The format" below).

## Items on a meta branch

For a project whose items live in its own repository, the host is `src/hosts/metaBranch`. It reads one ref, `refs/scopesoup/meta` (a fixed name; the shared settings are on it too), straight from the object store with `git rev-parse`, `git ls-tree` and `git cat-file --batch`. It never checks the branch out, and fetches, and writes more than its log lines, only when writes are switched on ("Writing to the meta branch"). A repository without the ref is an empty project. The cursor of a listing is the meta commit plus the ids it returned, so a listing on an unchanged ref is free.

```
format                  the meta branch's format: a whole number and a line end
settings/settings.json  the project's shared settings: one JSON object
settings/log.jsonl      one line per save of the settings: who changed what
requests/<yyyy-mm>.jsonl  a month's picks asked of the machine that runs an Item's work, and its answers (#156)
records/<host>/<id>.jsonl what Scope Soup keeps of a GitHub or Jira issue (#399)
items/<id>/item.md      what the item is
items/<id>/log.jsonl    what has happened to it
```

Anything else under `items/`, and any `item.md` or `log.jsonl` that is not a regular file (a symlink or submodule entry is never followed), is skipped and named in the read report. A file over 1 MB is not read: an `item.md` over it makes its item malformed, a `log.jsonl` over it counts as one malformed line.

**Records of issues** (#399, `src/hosts/records.ts`; on the meta branch `src/hosts/metaBranch/records.ts`). `records/<host>/<id>.jsonl` holds what GitHub or Jira has no place for, one append-only file per issue in the line format of an Item's log; [`github-mapping.md`](github-mapping.md), "The record", lists the kinds. Both adapters read and write it through one `Records` port and put it into their Items (`applyRecord`), so the board reads one Item whatever its host.
- It is folded in the file's order, which is the order the remote took the lines in: a refused push puts this machine's lines after the others'. A `claimed` line takes the issue when nobody holds it, its own machine does, or the holder's `until` has passed by the line's `at`; one that did not take it is never revived. The newest `vote` and `scope` count, the first verdict on a decision stands unless its Send was taken back (`unsettled`), and a `links` line says what was added and removed (and the parent, `null` for none), so links added on two machines at once both stay.
- A listing (`withRecords`) also names the issues whose record changed since its cursor, so a fetch of the meta branch alone updates the board.
- Lines that could not be pushed wait in the clone and go with a later push. A claim that could not be pushed is not won, and a verdict that could not be is refused; both are taken back in the record, so they count nowhere when they are pushed later.
- `scopesoup item list` and `show` fetch the meta branch and push nothing (`fetchOnly`).
- A GitHub or Jira host that may be written is not made without records (`createHosts`).
- Singleplayer keeps the records on this machine's meta ref. With writes to GitHub or Jira off, nothing is a comment there, so the record holds every line an Item's log would (`question`, `answer`, `assumption`, `blocked`, `merged` too) and is read as the Item's log.

**The shared settings** (`src/hosts/metaBranch/settings.ts`, `src/config/metaSettings.ts`). Every project has the meta ref on every host; a GitHub or Jira project has it for the settings, its drafts and Scope Soup's records of its issues. `settings/settings.json` holds the keys of [`RUNNING.md`](RUNNING.md), "The project's configuration". `settings/log.jsonl` is append-only like an item's log; its lines have the kind `settings` and `changes`, a list of `{ key, from?, to? }` (the dotted path of each changed value). A save is one commit by the writer, with the person who saved as author and as the line's `by`, and the two files as the only changed paths.

**The format** (`src/hosts/metaBranch/format.ts`). `format` is a regular file holding a whole number and an optional line end; a branch without it is format 0. It is raised only for a breaking change; a new log kind or an optional field is not one. This Scope Soup is format 1. A newer format, or an unreadable file, is read only: items are read as usual and every write is refused ("this project's data is from a newer Scope Soup; upgrade"). An older format is written to as it is when every step from it only adds (true for 0 to 1); otherwise writes wait for the migration (`src/hosts/metaBranch/migrate.ts`): one commit on top of the remote's tip, pushed, made only by the machine that holds the merge queue lease (none needed without a remote or with `SCOPESOUP_MERGE_QUEUE=off`). A new branch's first commit carries `format`.

**Ids.** The directory name is the id and the only place it comes from: a letter or digit followed by up to 63 letters, digits, `-` or `_` (`A-12`). So an id has no `.`, no path separator and no leading `-`, and cannot leave `items/<id>/` or be read by git as an option. The same rule applies to `parent` and `blockedBy`. A `sha` in a log line must be a full id: 40 or 64 lower-case hex digits.

**`item.md`** is a header between two lines that are exactly `---`, then the description in markdown.

```
---
id: A-12
title: Add a regression suite
state: doing
labels: tests, core
parent: A-3
blockedBy: A-10, A-11
verification: pnpm check runs the new suite
priority: major
---

The description.
```

The header is not YAML. What it accepts, and nothing more:

- An optional UTF-8 byte order mark; `\n` or `\r\n` line ends.
- Each line is `key: value`: a key is a letter followed by letters and digits; the value is the rest of the line after the first `:`, trimmed, taken literally (no quoting, escapes or multi-line values). Blank lines and lines starting with `#` are ignored.
- `title` and `state` are required. `state` is one of `todo`, `doing`, `waiting`, `done`, `abandoned`.
- `labels`, `blockedBy`, `related` and `conflictsWith` are comma-separated lists (one pair of enclosing `[` `]` allowed); the last three are a person's links (#368).
- `id` is optional and must equal the directory name when present. `parent` is an id. `duplicateOf` is an id: on an `abandoned` item, closed as that one's duplicate; on an open one, a person's Duplicate of link. `verification` is one line. `priority` is `blocker`, `critical`, `major` or `minor` (none counts as `major`). `lane: backlog` puts an open `todo` item in Backlog, where no agent starts it (#221); no `lane` line, or `lane: todo`, is To do.
- An empty `parent:` or `priority:` means none. Other keys are kept in file order and otherwise ignored.
- Any other line, a key given twice, or a value that does not fit its field makes the item malformed. A malformed item is still listed, with state `waiting`, the title `<id>: item.md cannot be read` and `hostState` `malformed: <the problems>`, so a person sees it and agents leave it alone. It never breaks the read of other items.

**`log.jsonl`** is append-only: one JSON object per line, never edited or removed. Every line has:

| Field | Is |
|---|---|
| `at` | ISO 8601 time with a zone. Writers write UTC with `Z`; a reader also accepts an offset. |
| `by` | `{ "who": "robin", "machine": "laptop-a", "agent": false }` (`machine` and `agent` optional). A reader also accepts a bare string, read as `who`. |
| `kind` | A short lower-case word: a letter, then up to 39 of `a-z`, digits, `-`, `_` |

The kinds and their own fields (all optional unless named):

| `kind` | Fields | Folded into |
|---|---|---|
| `created` | For a draft an agent proposed (#339): `proposedBy` (the source Item's ref key, on any host: `github:work:12`), `role` (`triage`, `implementor` or `reviewer`) and `draft` (its id: source and normalized text) | A draft until an `approved` line, while open; its Related link to the source |
| `approving` | A person began approving a draft that moves to GitHub or Jira (#339); `token` (this Approve's); a second line with `to` names the issue right after the move made it, so a retry takes it and a Deny names it. Written and pushed before the move, then read back: while another machine's line is under five minutes old, Approve and Deny are refused | Nothing; a draft its move closed stays one until `approved`, so Approve can finish it |
| `restructuring` | A person's machine decides on a proposed restructuring (#418): `id` (the restructuring's), `until` (time; now when it lets go), `take` (the line's own id), `follows` (the `take` of this machine's line before it, on a line that keeps the restructuring, tells what is done or lets it go), `done` (what is done: the operation's index, and the Item made), `ops` (the person's own version of the list) | Which machine has it, what is done, and the list as it stands, in the file's order: a line while another machine has it counts for nothing, nor one whose `follows` is not the last line that counts. Lines with `follows` are not in the history people read |
| `approved` | A person approved a draft (#339); `to` (the new issue, when it moved to GitHub or Jira) | Clears the draft mark |
| `edited` | `changed` (the fields changed); for a person's To do or Triage move or Start over also `restart` (`todo` or `triage`), `after` (how many work lines the log had, counted in the host's write: Scope Soup's `session` lines and a person's hand-back revisions, each line once) and `via` (the move's words) | A restart holds while the log has exactly `after` work lines; any restart line that holds counts, and of those the newest in fold order says whether the Item starts again as new or at triage (#277) |
| `blocked` | `on` (required): item ids, all of Scope Soup's blockers of the item (empty clears them); `after` (required): how many `blocked` lines the log had when they were decided; written by Scope Soup when a person removes one of them (#298) | The line with the greatest `after`, fold order breaking ties: Scope Soup's blockers, read into `blockedBy` with the header's |
| `claimed` | `until` (time, required); `for` (a person's line that assigns the Item to another person, who then holds it, #370) | The holder |
| `released` | `reason`; `of` (the holder, `who@machine`, when someone else releases a person's hold) | The holder |
| `session` | `role`, `model`, `outcome`, `summary`, `durationMs`; Scope Soup adds `next` (the step that comes next), `reviewer` (a review role's session, #463), `size`, `sessionId`, `costUsd`, and for a triage `ready`, `links` (`conflictsWith A-3: why`) and `paths` (the paths it named) | Another machine's same-files wait, while this machine's agent holds the Item (#296); otherwise nothing (the Rounds table) |
| `scope` | `size` (`small`, `medium` or `large`, required), `paths`; on an issue host Scope Soup adds `person` (whose values they are) | A person's size and paths, in use from then on in place of triage's (#369) |
| `question` | `question` (required), `options` (each `{ label, description }`), `recommendation`, `context`; Scope Soup adds `parked` (why the item is parked), `retry`, `rewrite` (the round), `asks` (the questions asked with a rewrite, one text each), and for a proposed restructuring `proposal` (`id`, `reason`, `ops`, `carried`) | The open questions |
| `answer` | `answer` (required), `to` (the `at` of the question answered), `toBy` (that question's `by`); Scope Soup adds `toQuestion` (that question's text), `toSet` (the park's set, for a question not read back yet), `question` (the question as the answer is recorded, when the line does not name it otherwise) `answers` (each `{ question, answer }`: the answers one line stands for, as a triage rewrite's), and, on the line or on each of its `answers`, `textHash` and `options` (the Item's text and the question's options when it was given), so every machine can reuse the answer. One by an agent (Scope Soup's own) ends the question it names but is no one's answer | The open questions; every machine's answers (#242), a person's only |
| `assumption` | `decisions` (each `question`, `chosen`, `others`, `why`): decisions an implementor took as cheap to change later | The Item's decisions |
| `accepted` / `overturned` | `to` (the `at` of the `assumption` line), `n` (the decision's place in it, from 0); `overturned` adds `answer` and either `item` (the new Item that reworks it) or `work: true` (the change had not merged, so the answer went into the running work) | Settles that decision; the first verdict counts |
| `revision` | `sha` (required, full), `branch` | The change |
| `review` | `sha`, `verdict` (`pass` or `fail`) (required), `findings` | The change's review verdicts |
| `reviewer` | `sha`, `reviewer` (a review role's name), `focus` (a short hash of the role's definition it ran under), `verdict`, `findings` (`must` first), `model` (the one it ran on), `person`: one review role's verdict (#463); the round's own `review` line follows the last role's, with no `model` | Nothing; the restart and the Rounds table read it |
| `check` | `sha`, `verdict` (required), `command`, `findings`, `batch` | The change's `ci` verdicts |
| `merged` | `sha` (required, full), `target` | The change's state |

**The fold.** The order of two machines' lines in the file does not matter, so two laptops' logs merge by keeping both sets of lines; one machine's lines keep its order (it writes them one at a time through its meta ref, and a merge keeps each side's order).

1. Order. Lines are folded ordered by `at` as an instant, then by the writer as text (the `machine`; without one, `by` in canonical form), then by position in the file (#270).
2. Duplicates. A line's identity is its whole parsed content; identical lines are dropped before folding. Revisions with the same `sha` are one revision: the first stays.
3. `merged` counts only for the newest revision. A `merged` for another revision is ignored; a revision after it opens the change again. A `sha` that is not a full id makes its line malformed.
4. Verdicts. A change has the latest `review` per reviewer and the latest `check` per command. A verdict on the newest revision wins; otherwise the latest on an older revision is taken and marked stale.
5. Done. When the newest revision has merged, the item is done whatever `item.md`'s `state` says (the log is mechanical and append-only; the header is edited by hand). The exception is an item whose `item.md` cannot be read: it stays `waiting`. On GitHub, an item whose change has merged shows Done while its issue is still open (`mergedWork` in `src/core/lanes.ts`) and is never started again.
6. Times and actors. Readers map every time to UTC ISO 8601 with milliseconds and one actor for both spellings of the same `who`.
7. Holder. `claimed` requires `until`; one without a valid `until` is malformed, so a dead laptop cannot hold an item forever. A `claimed` takes the item when nobody holds it, when the holder claims again, or when an agent holder's `until` has passed by the line's `at`; otherwise the earlier claim stands. A person's claim never runs out (people have no stall timer): only a `released` line ends it. An agent's holder line has the same `who` and `machine`; a person's (not tied to a machine) the same `who` from any machine. `released` lets go when it is the holder's own, or when a person writes it with `of` naming a person holder. An agent's claim is let go only by that agent.
8. Questions. A `question` is open until an `answer` closes it. An answer's `to` is the `at` of the question; it closes every open question with that `at`, unless it carries `toBy`, and then only those by that writer. An answer without `to` closes the newest open question. An answer may come from an agent: Scope Soup writes one to end a park whose rewrite the description already reads as (#285); it closes the question like any answer, but no machine reads it as a person's answer. A close (`edited` with `state` `done` or `abandoned`) ends the open questions, and at the end of its instant also that instant's questions from other machines; a question that folds while the Item is closed (until an `edited` line with another `state`) is ended at once. One exception: Scope Soup's question with `branch`, asked because the Item is closed (#342), stays open while it is closed and is ended by a reopen. An open question sets the item's `needsDecision`.

There is a change when there is a `revision` line: it has the item's id, the branch of the newest revision that names one, and every revision oldest first. The target is the `merged` line's, else the host's setting (default `main`). Once the change is on main Scope Soup writes `state: done` to the header (#184). The item's `updatedAt` is the newest `at` in its log. The read gives each item its log twice: `history` (in words) and `log` (with fields). A line that is not JSON, lacks a valid `at`, `by` or `kind`, or is a known kind whose fields do not fit is kept with its problem and counted, never fatal. Text from items and logs is data: it is never executed, and nothing from it reaches a path or a git argument without the checks above.

**A conflict.** `items/<id>/item.conflict-<12 hex>.md` is a version of `item.md` put aside because `item.md` was changed on two machines at once; the hex is the start of that version's blob id. The reader does not read it, but an item with one is everyone's turn: `needsDecision`, and its `hostState` says where the other version is. Agents leave it alone.

## Writing to the meta branch

With writes switched on (`SCOPESOUP_META_WRITE=1`), `src/hosts/metaBranch/writer.ts` creates items, edits `item.md` and appends log lines, through the write port (`createWork`, `editWork`, `appendLog`). Each returns the item (whose id may have moved, see below), whether it is shared, pending or local only, and whether the item is in conflict. With writes off, Scope Soup in singleplayer only appends log lines, on this machine's ref (`src/hosts/localLog.ts`, #551); otherwise the host then changes nothing in the repository, not even by a fetch.

**One write, one commit.** The writer builds the new files with `git hash-object`, the changed directories with `git mktree --batch`, the commit with `git commit-tree`, and moves the ref with `git update-ref <ref> <new> <old>`. No checkout, no working directory, no index. When another writer on the machine moved the ref first, the write is planned again from the new value. The ref is never moved while a working copy has it checked out.

- Every changed path must be `items/<id>/item.md`, `log.jsonl` or a conflict file of the item written. A save of the settings changes only the two settings files; a pick's request or answer only that month's `requests/<yyyy-mm>.jsonl`; lines of issues' records only those `records/<host>/<id>.jsonl`. The other exception is `format` in a new branch's first commit and the migration.
- The write first checks the format of the tree it starts from: a newer or unreadable one refuses it.
- `item.md` is written by `serializeItem` so that the reader gives back exactly the same fields, or the value is refused (a line break or other control character, white space the reader would trim, a comma or bracket in a label, a file over 1 MB). An edit writes the whole header in canonical form: known keys in a fixed order, unknown keys kept in their order; comment lines in a hand-written header are not kept.
- A log line is written by `serializeLogLine` (UTC with `Z`, `by` with this machine's name) and must read back as one entry with its required fields, or it is refused. A line is at most 16 KB; an identical line is not written again.
- **Append-only.** A write that changes a log checks that every old line is still there, unchanged, with lines only added at the end.
- **New ids:** the machine's prefix (`SCOPESOUP_META_PREFIX`, one per machine) and one more than the highest number with that prefix on the ref the write read. Two writers on one machine both read the same number; the second one's `update-ref` fails and its write, planned again, takes the next number.
- Commits are made as the configured person (`SCOPESOUP_META_AUTHOR_NAME`, `..._EMAIL`), passed to git directly, never from the machine's git config. Local plumbing runs with hooks, signing and automatic gc off; a push runs the repository's hooks. Nothing may prompt (`GIT_TERMINAL_PROMPT=0`, ssh in batch mode). Writing needs git 2.29 or newer.

**Sharing.** With a remote (`SCOPESOUP_META_REMOTE`, default `origin`; without one, or `none`, writes still work locally):

- After each write the ref is pushed, `<commit>:<ref>`, fast-forward only, never forced; the repository's own hooks run.
- What was last fetched is kept under `refs/scopesoup-remote/<remote>/<ref without refs/>`; a fetch uses the explicit refspec `+<ref>:refs/scopesoup-incoming/<remote>/<...>`, and what it brings is checked before it is taken.
- A refused push is told apart from other failures by asking the remote: if its ref moved, fetch, put the own commits on top, push again, at most five pushes per round. Any other failure is reported, not retried.
- Before reading, the ref is fetched, at most once a minute. A problem with sharing never fails a read; it is in the sharing report.

**Putting own commits on top.** A pushed commit is never rewritten. Scope Soup knows which commits are this machine's own and unshared, and only those are put on top again:

- Every commit the writer makes ends with the trailer `ScopeSoup-Machine: <machine>`.
- `refs/scopesoup-local/shared/<remote>/<ref without refs/>` is the last commit of the local meta ref known to be on the remote.
- The own unshared commits are the first-parent line from that commit to the local tip, each carrying this machine's trailer; one without it stops sharing with a message. The fetched tip must contain the shared commit, else nothing is taken and the fetched commit is set aside under `refs/scopesoup-incoming/...`.
- With no shared commit and no local meta ref, the fetched history is taken as it is. With a local history (the first share from this machine), that history is put on top only if every commit carries this machine's trailer; otherwise the histories are unrelated and Scope Soup refuses.

Each own commit, oldest first, is made again on top of the fetched one as a three-way merge, keeping its author and message:

- A path only one side changed takes that side's version.
- `log.jsonl` (an item's, the settings', or a month's `requests`) changed on both sides: both sets of lines, the other side's as they are, then this side's new lines in the order written.
- `item.md` changed on both sides, differently: a real conflict. The other side's version stays in `item.md`, this side's goes to `item.conflict-<blob>.md`. Neither is lost, and the item is everyone's turn.
- **Resolving.** While the item is in conflict an edit is refused unless it names the versions it settles (`editWork(..., { resolveConflict: { supersedes: [blob ids] } })`). That edit writes `item.md` and removes only those versions; one that arrived after the person looked stays.
- `settings/settings.json` changed on both sides: the values this side's save changed are made again on the other side's settings, so saves of different keys both merge. The loader refuses settings that do not validate and keeps the last good ones.
- A conflict file one side removed is removed. Any other file changed on both sides is not Scope Soup's to merge: nothing is pushed and the problem is reported.
- **An id taken on both sides** (two machines with one prefix). An item whose create is among this machine's own unshared commits and whose id the other side has used for another item is created again under the next free id with that prefix; its files move, and the `id:`, `parent:` and `blockedBy:` lines of this machine's own new items follow. Only such an item can move, and two items are never merged into one. The sharing report and the write's outcome (`movedFrom`) name the new id; for an hour a write to the old id is refused with the new id named, since the old id is now the other machine's item.
- A commit of this side that removed or changed a log line is refused, and so is a result that would lose any line this machine's own commits wrote.

**A history that lost something.** A fetched ref must contain the commit last fetched, be linear since then (first parents, no merge commit), and no commit along it may remove or change a log line its parent had. If not, it is not taken: the local ref stays as it was, nothing is pushed, the fetched commit stays at `refs/scopesoup-incoming/...`, and the sharing report says so ([`RUNNING.md`](RUNNING.md), "When the meta ref refuses what it fetched"). Reading and writing go on locally. A machine that has fetched nothing yet takes any history as the remote's.

**Accepting a refused history** is `Writer.accept()`, run as `pnpm meta:accept`: it saves the local meta ref under `refs/scopesoup-backup/<time>`, takes the fetched commit as the local, fetched and shared state, puts this machine's own unshared commits on top, and pushes. Lines the accepted history removed stay removed.

**Fixed for good once machines hold real history.** Lines are compared byte for byte, so the writer's key order (`at`, `by`, `kind`, then the fields), its time format, `by` as `{ who, machine, agent }` and the conflict file's name must not change. An item is never deleted or renamed by a write (except by the id rule, before it is shared).

## The orchestrator's progress in the item's log

On a host that keeps a log per item (meta branch), the local store is never the only copy of where an item stands. The orchestrator writes:

- `claimed` and `released` for its own work, when the meta branch has writes on and a remote to share it with. A claim is held while work is under way on this machine (a session, a next step waiting to start, a change queued or with a person) and let go once the Item only waits for a person's answers to questions it posted and its work is pushed (an implementor that asked holds it a few minutes first, for a quick answer, then wraps up): every machine reads those here, a machine that first sees the Item free rebuilds the wait as its own, and whichever machine wins the claim after the answer goes on; one that loses it drops its job without acting (#271). A person's claim is written by `scopesoup item claim` and the hand-back by a `revision` line with `handback: true` and a `released` line ([`RUNNING.md`](RUNNING.md), "Item commands").
- `session` when a session ends, with `next`, the step the item goes to now. No transcript.
- `question` when it puts the item down for a person, with `parked` (why) and the options and recommendation for a decision; for a proposed restructuring, `proposal`; on an abandoned Item, whether to delete its branch, with `branch` and `commits` (#342). When triage lists several decisions, each is its own `question` line, and an answer from the board names its line (`to`).
- `revision` when the branch has a new head after implement, and `review` with the verdict and findings on that head.
- `check`, `revision` and `merged` at merging (level 4), and `revision` and `merged` when the implementing session merged (levels 2 and 3). `check` is `pass` on the merged commit with its batch, and `fail` on the change's commit with the failing check's name or the last lines of the check command in `findings` when a red batch sends it back. A conflict in the batch is not a check and has no line.
