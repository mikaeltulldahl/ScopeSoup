# Design

What Scope Soup is: a server program with a web board that runs a software project's work loop with coding agents, for one person or a small team. It keeps work moving on its own, shows everything in one place, and asks people only for what needs them.

This page is the map. How a part behaves in detail is in its code and tests; the format of the data machines share is in [`META_BRANCH.md`](META_BRANCH.md).

## Parts

```
            +--------------------- one process ----------------------+
 browser <--| server (HTTP, SSE)                                      |
            |    ^                                                    |
            |    | events                                             |
            |  store (SQLite: tables + append-only events)            |
            |    ^                         ^                          |
            |    |                         |                          |
            |  sync (poll hosts)        orchestrator (tick loop)      |
            |    |                         |        |                 |
            +----|-------------------------|--------|-----------------+
                 v                         v        v
           host adapters             queue engine   agent runner
           (GitHub, ...)             (pure)         (claude -p children)
```

| Directory | Holds | May import |
|---|---|---|
| `src/model` | The host-neutral types | nothing |
| `src/ports` | The interfaces a host adapter implements | `model` |
| `src/core` | Pure rules: lanes, turns, estimates, readiness | `model` |
| `src/queue` | The batch engine: chain, batch size, flake rerun, bisect. Pure: `(state, input) -> (state, effects)` | `model` |
| `src/store` | SQLite behind an interface; tables plus the events table | `model` |
| `src/hosts/<name>` | One adapter per host | `model`, `ports` |
| `src/orchestrator` | The tick loop, the agent runner, the usage check | everything above |
| `src/server` | HTTP, SSE, the status endpoint | everything above |
| `src/app` | The app: one address for every project, a process per project behind it | everything above |
| `src/sim` | The lifecycle simulator: the real tick, store, sync and server against fakes, with rules checked after every step | everything above |
| `web` | The board (Preact), built with Vite | only the server's HTTP API |

`model`, `core`, `queue` and `store` never import a host. A test checks it (`src/core/boundaries.test.ts`).

## Model

Defined in `src/model/types.ts`. The work item is the root; everything else hangs off it.

| Object | Is |
|---|---|
| Work item | A piece of work with a state, dependencies, an optional verification and a priority |
| Change | A proposed set of commits for one or more items, with revisions |
| Verdict | One judgement of one revision in one dimension (review, risk, check) |
| Run | One execution of a check on one commit (a host's CI run, or Scope Soup's own) |
| Batch | Changes tested together, with the probes of a bisect |
| Session | One agent run on an item or a change, live or finished |
| Turn | Who must act next on an item, and why |
| Budget | The usage windows, what is used and what may be used |

## Hosts

A host is where Items live: the project's meta branch, GitHub Issues or Jira. Ports are split by capability (`src/ports/host.ts`), so a host that lacks one does not implement that port.

- Hosts are polled. A host's event is only a hint: the core always refetches, so a missed one costs only delay.
- An adapter holds no project's conventions. Scope Soup's own conventions on GitHub (comment markers, `Q1:`/`A1:` replies, labels) are a layer on top ([`github-mapping.md`](github-mapping.md)).
- What GitHub or Jira has no place for is in Scope Soup's records on the meta branch, so every project has that branch.

A project changes host from Settings, always by way of the meta branch, so going from GitHub to Jira is two moves. A move writes the new Items first and switches the shared `host` last, so one that breaks halfway can be tried again.

## Store

One SQLite file (`src/store`), written only by the process itself.

- Plain tables are the source of truth. The append-only `events` table is written in the same transaction as each state change; its number is the SSE event id. Events are never read to compute state.
- The store is a cache of what matters. The Items' logs hold where each Item stands, so deleting `data/` loses no Item and no answer: the first tick rebuilds each job and its answers from the log (`src/orchestrator/recover.ts`).
- Raw agent streams go to files, one per session.

## Orchestrator

A deterministic program; an LLM never supervises. Each tick:

1. Reconciles: running sessions, stalls, the host's state.
2. Loads and validates the configuration; a bad reload keeps the last good one.
3. Asks whether usage allows more work (`src/orchestrator/pacing.ts`).
4. Picks ready Items and starts sessions in free slots, as the level and the switches allow.

**Roles.** Triage, implement and review are the three points where a model judges. Each is a prompt (`prompts/<role>.md`), a JSON schema for the answer, a list of allowed tools and a turn limit. A prompt holds the Item as data, the project's `CLAUDE.md` to follow, what happened earlier on the Item, and the answer to give. There is no role for fixing: review findings and failed merges resume the implementor's own session.

**The job** (`src/orchestrator/jobs.ts`) is where one Item stands. It is stored as one case (`Job.at`), so an impossible mix of states cannot be stored, and it changes only through the named moves in that file. What an Item waits for is one function, `waitsFor` (`src/core/waits.ts`), which the tick and the board both use.

**Agent providers.** Everything specific to one agent CLI is behind `AgentProvider` (`src/orchestrator/agent.ts`), in `src/orchestrator/providers/<name>/`. A test fails if anything else names a CLI, its flags or its event format.

**Sessions** run in worktrees that are reused like a pool, or in a pool of full clones for a submodule project. The runner records every child process and kills whole process trees on stop. It fetches main before every session.

**Several machines** share a project through the meta branch. A machine claims an Item before it works on it, and lets the claim go while the Item only waits for a person's answer. Whichever machine wins the claim afterwards goes on.

## Asking people

An agent stops for a person by giving a question with options and a recommendation, by a rewrite of the Item's description (triage only), by a proposed restructuring of Items (triage only), or by drafting a new Item. All of them wait on the board; on GitHub and Jira the questions are comments too.

- An answer resumes the step that asked. An answer to triage's questions starts triage again.
- An answer given on an unchanged Item is reused when the same question comes again.
- A restructuring is a list of operations that is checked and accepted whole (`src/core/restructure.ts`). Each operation is recorded as it is done, so an interrupted one can be finished.
- A page that is out of date is refused (409) rather than overwriting something newer.

## Board

Preact, with hash routes (`web/src/route.ts`), fed by `GET /api/status` and server-sent events. Text from Items is parsed into plain data and built into elements, so no HTML in an Item reaches the page.

There is no login: the board listens on localhost only, and a picker names the person, who is recorded on what they do. The people on a project are equals: anyone may answer a question or release anyone's hold.

## The simulator

`src/sim` plays random but repeatable runs of the real program against a fake clock, host, git and agents, and checks its rules after every step. A failure prints a seed to replay and a shrunk test to paste. `pnpm test` plays a few seeds; `pnpm test:long` many more.
