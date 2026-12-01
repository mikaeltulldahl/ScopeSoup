# Research

I looked at these tools before building Scope Soup. Each does part of it well:

| Tool | Does well | Leaves out |
|---|---|---|
| Claude Code's `/ship`, Claude Ship | One change to a reviewed pull request, then fixing its checks and comments | A backlog, triage, a merge queue; one pull request per session ([`ship-command.md`](ship-command.md)) |
| OpenAI Symphony | The orchestrator as a program, per-issue workspaces | Review, merging, a usage budget, a real board; built around one tracker |
| Gas Town | A whole crew of agents with a merge step | AI sessions supervise and merge, which users report as fragile and costly |
| Mergify, Trunk, Zuul | Batching queues with bisect and good queue views | Work items, agents, whose turn it is |
| GitKraken Launchpad | One list across hosts | Batches, agents, anything that acts |
