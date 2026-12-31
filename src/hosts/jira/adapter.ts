// The Jira host: one Jira project (Cloud or Data Center) as a host of work items. It writes only with `allowWrites`
// (write.ts). With `conventions`, Scope Soup's questions, answers, rewrites and decisions (conventions.ts) and its records (../records.ts)
// are read into each item. Jira has no pull requests: a Jira project's changes stay on its git remote.

import type { Actor, Priority, Ref, WorkItem } from "../../model/types.ts";
import { refKey } from "../../model/types.ts";
import type { Capability, Cursor, Host, HostInfo, Page, WorkPort, WritePort } from "../../ports/host.ts";
import { WorkGone } from "../../ports/host.ts";
import type { Deployment, FetchLike, JiraClient } from "./client.ts";
import { createJiraClient, JiraError } from "./client.ts";
import type { JiraScope } from "./map.ts";
import { actorOf, DEFAULT_ABANDONED_RESOLUTIONS, DEFAULT_BACKLOG_STATUS, DEFAULT_BLOCKS_LINK, DEFAULT_PRIORITIES, ISSUE_FIELDS, isoTime, issueToWork, itemsJql, jqlString, jqlTime, PROPERTY_PREFIX, projectOf, textOf, workRef } from "./map.ts";
import type { JiraComment, JiraIssue, JiraProperty, JiraUser } from "./rest.ts";
import type { Records, RecordsView } from "../records.ts";
import { besideHost, recordIn, withRecords } from "../records.ts";
import { rewriteLooks } from "../rewriteLooks.ts";
import type { JiraRead } from "./conventions.ts";
import { applyJiraThread, COMMENT_PROPERTY, HANDBACK_KIND, readJiraThread } from "./conventions.ts";
import type { TransitionTarget } from "./write.ts";
import { createJiraWrite, issueInFilter, DEFAULT_CHILD_ISSUE_TYPE, DEFAULT_DUPLICATE_LINK, DEFAULT_ISSUE_TYPE, DEFAULT_RELATES_LINK, DEFAULT_RESOLUTIONS, DEFAULT_TRANSITIONS, descriptionSha, JIRA_COMMENT_LIMIT } from "./write.ts";

export interface JiraConfig {
  site: string;
  /** The project key, `DEMO`. */
  project: string;
  /**
   * A JQL condition ANDed with the project: which issues are Items. Issues outside it are not read, shown or touched. A function is
   * asked at each read and write, so a change in Settings holds from the next one.
   */
  filter?: string | (() => string | undefined);
  /** The component names new Items get; a function is asked at each create. */
  components?: string[] | (() => string[] | undefined);
  /** Called when an Item just created does not match the filter (or the project read): its key and why. Default: `log`. */
  onOutsideFilter?: (key: string, reason: string) => void;
  deployment: Deployment;
  /** Passed in by the caller from SCOPESOUP_JIRA_TOKEN; the adapter never reads the environment. */
  token: string;
  /** Cloud only: the account's email. */
  email?: string;
  /** The host id used in refs. Default "jira". */
  id?: string;
  fetchImpl?: FetchLike;
  /** Milliseconds since the epoch. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Jira priority name -> Scope Soup priority. Default `DEFAULT_PRIORITIES`. */
  priorities?: Record<string, Priority>;
  /** Resolutions that make a done issue abandoned. Default `DEFAULT_ABANDONED_RESOLUTIONS`. */
  abandonedResolutions?: string[];
  /** The link type read as "blocked by". Default "Blocks". */
  blocksLink?: string;
  /** Read Scope Soup's comments into each item: more requests per changed issue. */
  conventions?: boolean;
  /** Must be true for the host to get a write port. */
  allowWrites?: boolean;
  /** Scope Soup's records of the issues, on the project's meta branch. They need the conventions; without them there is no log, claim, vote or verdict. */
  records?: Records;
  /** The issue type of a new Item. Default "Task". */
  issueType?: string;
  /** The issue type of a split's child, created under its parent. Default "Sub-task". */
  childIssueType?: string;
  /** The transition (or the status it goes to) Scope Soup uses per target; defaults `DEFAULT_TRANSITIONS`. */
  transitions?: Partial<Record<TransitionTarget, string>>;
  /** The resolution a transition's screen gets, when it asks for one; defaults `DEFAULT_RESOLUTIONS`. */
  resolutions?: Partial<Record<"done" | "abandoned" | "duplicate", string>>;
  /** The link type of Related. Default "Relates". */
  relatesLink?: string;
  /** The link type from a duplicate to its original. Default "Duplicate". */
  duplicateLink?: string;
  /** About the most a comment Scope Soup posts may hold. Default `JIRA_COMMENT_LIMIT`. */
  commentLimit?: number;
  /**
   * People whose answers and `A1:` replies count, by account id (Cloud) or user name (Data Center), besides the project's assignable
   * users, which are asked of Jira every few minutes.
   */
  answerers?: string[];
  /** Where a problem that does not stop the host is said (a failed `/myself` or assignable-user read). Default `console.warn`. */
  log?: (line: string) => void;
}

/** One comment as read, with Scope Soup's properties on it. Its text is data: people and agents wrote it. */
export interface JiraThreadComment {
  id: string;
  author: Actor;
  /** ISO 8601. */
  created: string;
  markdown: string;
  simplified: string[];
  /** The comment's properties whose key starts with `scopesoup`, by key. */
  properties: Record<string, unknown>;
}

export interface JiraHost extends Host {
  info: HostInfo;
  work: WorkPort;
  /** An issue's comments with Scope Soup's properties on them, as read. */
  thread(ref: Ref): Promise<JiraThreadComment[]>;
  /** The same through the trust rule, as the conventions read it. */
  read(ref: Ref): Promise<JiraRead>;
  /** The project's assignable users (asked every five minutes). */
  people(): Promise<Actor[]>;
  write?: WritePort;
  /** What reading the issue's description simplified, as of its last read (node or macro names); empty when nothing. */
  simplified(id: string): string[];
  stats(): { sent: number; retried: number };
}

/** JQL compares `updated` to the minute, so each listing asks from this much before the cursor and gets the newest again. */
const OVERLAP_MS = 2 * 60_000;

/**
 * What changing the filter `from` to `to` does to the open issues of the project: the keys that would become Items (`added`) and the
 * keys that would stop being Items (`removed`). A filter Jira cannot read throws Jira's own message.
 */
export async function filterChange(client: JiraClient, project: string, from: string | undefined, to: string | undefined): Promise<{ added: string[]; removed: string[] }> {
  const open = async (filter: string | undefined): Promise<Set<string>> =>
    new Set((await client.search<JiraIssue>(`${itemsJql({ project, filter })} AND statusCategory != Done ORDER BY updated ASC, key ASC`, ["summary"])).map((issue) => issue.key).filter((key) => projectOf(key) === project));
  const [before, after] = [await open(from), await open(to)];
  return { added: [...after].filter((key) => !before.has(key)), removed: [...before].filter((key) => !after.has(key)) };
}

const notFound = (error: unknown): boolean => error instanceof JiraError && error.status === 404;
const ours = (key: string): boolean => key === PROPERTY_PREFIX || key.startsWith(`${PROPERTY_PREFIX}.`);

export function createJiraHost(config: JiraConfig): JiraHost {
  const client: JiraClient = createJiraClient({
    site: config.site, deployment: config.deployment, token: config.token,
    ...(config.email ? { email: config.email } : {}),
    ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    ...(config.now ? { now: config.now } : {}),
    ...(config.sleep ? { sleep: config.sleep } : {}),
  });
  const now = config.now ?? Date.now;
  const liveFilter = (): string | undefined => (typeof config.filter === "function" ? config.filter() : config.filter) || undefined;
  const scope: JiraScope = {
    host: config.id ?? "jira",
    site: client.site,
    project: config.project,
    // Asked each time: the filter is a live setting.
    get filter() { return liveFilter(); },
    deployment: config.deployment,
    priorities: config.priorities ?? DEFAULT_PRIORITIES,
    abandonedResolutions: config.abandonedResolutions ?? DEFAULT_ABANDONED_RESOLUTIONS,
    blocksLink: config.blocksLink ?? DEFAULT_BLOCKS_LINK,
    relatesLink: config.relatesLink ?? DEFAULT_RELATES_LINK,
    duplicateLink: config.duplicateLink ?? DEFAULT_DUPLICATE_LINK,
    backlogStatus: config.transitions?.backlog ?? DEFAULT_BACKLOG_STATUS,
  };
  const api = client.api;
  let me: { actor: Actor; timeZone: string } | null = null;
  const simplifiedByKey = new Map<string, string[]>();

  const log = config.log ?? ((line: string) => console.warn(line));
  /** The token's own account, read once: the last good answer is kept, so one failed read never drops it. */
  async function myself(): Promise<{ actor: Actor; timeZone: string }> {
    if (me) return me;
    const user = await client.get<JiraUser>(`${api}/myself`);
    me = { actor: actorOf(user), timeZone: user.timeZone || "UTC" };
    return me;
  }

  const commentLimit = config.commentLimit ?? JIRA_COMMENT_LIMIT;
  const records = config.conventions ? config.records : undefined;
  const info: HostInfo = {
    id: scope.host,
    capabilities: new Set<Capability>(config.allowWrites ? ["work", "write"] : ["work"]),
    whoami: async () => (await myself()).actor,
    commentLimit,
    ...(records && config.allowWrites ? { claimMachine: records.machine } : {}),
  };
  /** The sha256 of each issue's description as last read: is a rewrite's original still the description? */
  const bodyShas = new Map<string, string>();

  const toWork = (issue: JiraIssue): WorkItem => {
    bodyShas.set(issue.key, descriptionSha(issue.fields.description));
    const { item, simplified } = issueToWork(scope, issue);
    if (simplified.length > 0) simplifiedByKey.set(issue.key, simplified);
    else simplifiedByKey.delete(issue.key);
    return item;
  };

  /** The filter of the last listing: when it changed since, the next listing is a full one and names the Items that left. */
  let listedFilter = scope.filter;

  const plainWork: WorkPort = {
    async listWork(since?: Cursor): Promise<Page<WorkItem>> {
      const filter = scope.filter;
      const project = itemsJql({ project: scope.project, filter });
      const changed = filter !== listedFilter;
      // The open issues the old filter had and the new one does not: they leave the store, as if gone.
      const removed = changed ? (await filterChange(client, scope.project, listedFilter, filter)).removed.map((key) => workRef(scope, key)) : [];
      let jql: string;
      if (since && !changed) {
        const from = new Date(Date.parse(since) - OVERLAP_MS).toISOString();
        jql = `${project} AND updated >= ${jqlString(jqlTime(from, (await myself()).timeZone))} ORDER BY updated ASC, key ASC`;
      } else {
        // The first listing and a full pass: what is open. Closed issues come in through `updated` from then on.
        jql = `${project} AND statusCategory != Done ORDER BY updated ASC, key ASC`;
      }
      const issues = await client.search<JiraIssue>(jql, ISSUE_FIELDS);
      const items = issues.filter((issue) => projectOf(issue.key) === scope.project).map(toWork);
      let cursor = since ?? "";
      for (const item of items) if (item.updatedAt > cursor) cursor = item.updatedAt;
      // Nothing to take a time from: start a minute back, for a clock that runs ahead of Jira's.
      if (!cursor) cursor = new Date(now() - 60_000).toISOString();
      listedFilter = filter;
      return { items, cursor, ...(removed.length > 0 ? { removed } : {}) };
    },

    async getWork(ref: Ref): Promise<WorkItem | null> {
      let issue: JiraIssue;
      try {
        issue = await client.get<JiraIssue>(`${api}/issue/${encodeURIComponent(ref.id)}?fields=${ISSUE_FIELDS.join(",")}`);
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
      // A moved issue still answers on its old key, with its new key (unconfirmed, research section 1).
      if (issue.key !== ref.id) throw new WorkGone(`${ref.id} was moved on Jira to ${issue.key}.`, issue.key);
      // An issue outside the filter is not an Item: as if it were not there.
      if (!(await issueInFilter(client, scope, issue.key))) return null;
      return toWork(issue);
    },
  };

  /** Scope Soup's properties of an entity: the key list, then each of ours. */
  async function propertiesAt(path: string): Promise<Record<string, unknown>> {
    const list = await client.get<{ keys?: { key: string }[] }>(path);
    const found: Record<string, unknown> = {};
    for (const { key } of list.keys ?? []) {
      if (!ours(key)) continue;
      found[key] = (await client.get<JiraProperty>(`${path}/${encodeURIComponent(key)}`)).value;
    }
    return found;
  }

  const thread = async (ref: Ref): Promise<JiraThreadComment[]> => threadAs(ref, await selfId());

  /** The thread, with the token's own account as read once for it (null: not known). */
  async function threadAs(ref: Ref, self: string | null): Promise<JiraThreadComment[]> {
    const key = encodeURIComponent(ref.id);
    // `expand=properties` on the comment list saves a request per comment where Jira honours it (unconfirmed on both); a
    // comment that comes back without `properties` has them read one by one. So does Scope Soup's own comment that comes back with
    // an empty list, in case Jira answers the expand with `[]` for every comment.
    const comments = await client.paged<JiraComment>(`${api}/issue/${key}/comment?expand=properties`, "comments");
    const read: JiraThreadComment[] = [];
    for (const comment of comments) {
      let properties: Record<string, unknown>;
      const mine = self !== null && actorOf(comment.author).id.toLowerCase() === self;
      if (Array.isArray(comment.properties) && (comment.properties.length > 0 || !mine)) {
        properties = {};
        for (const property of comment.properties) if (ours(property.key)) properties[property.key] = property.value;
      } else {
        properties = await propertiesAt(`${api}/comment/${encodeURIComponent(comment.id)}/properties`);
      }
      const text = textOf(scope, comment.body);
      read.push({ id: comment.id, author: actorOf(comment.author), created: isoTime(comment.created), markdown: text.markdown, simplified: text.simplified, properties });
    }
    return read;
  }

  /** The token's own account, lower case, or null when it cannot be read yet (then only people's answers count, and it is said). */
  async function selfId(): Promise<string | null> {
    try {
      return (await myself()).actor.id.toLowerCase();
    } catch (error) {
      log(`Jira: could not read the token's own account (/myself), so Scope Soup's own comments do not count this time: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * Who may answer: the project's assignable users (unconfirmed path: `GET /user/assignable/search?project=KEY`, on both
   * deployments) and the configured `answerers`, lower case. Read again after five minutes; a failed read keeps the last good list.
   */
  const configured = new Set((config.answerers ?? []).map((id) => id.toLowerCase()));
  let assignable: { users: Actor[]; at: number } | null = null;
  /** The project's assignable users, read again after five minutes; a failed read keeps the last good list (and says why it failed). */
  async function readAssignable(): Promise<string | null> {
    if (assignable && now() - assignable.at <= 5 * 60_000) return null;
    try {
      const users = await client.get<JiraUser[]>(`${api}/user/assignable/search?project=${encodeURIComponent(scope.project)}&maxResults=1000`);
      assignable = { users: (Array.isArray(users) ? users : []).map((user) => actorOf(user)), at: now() };
      return null;
    } catch (error) {
      if (assignable) assignable.at = now();
      return error instanceof Error ? error.message : String(error);
    }
  }
  async function answerers(): Promise<Set<string>> {
    const problem = await readAssignable();
    if (problem !== null) log(`Jira: could not read who may be assigned in ${scope.project}, so only host.answerers may answer until it can: ${problem}`);
    return new Set([...configured, ...(assignable?.users ?? []).map((user) => user.id.toLowerCase())]);
  }
  /** Who may be assigned in the project, for the board's Claim (the picked person by account id, user name or display name). */
  async function people(): Promise<Actor[]> {
    const problem = await readAssignable();
    if (!assignable) throw new Error(`could not read who may be assigned in ${scope.project}: ${problem ?? "no answer"}`);
    return assignable.users;
  }

  /**
   * Who was the issue's assignee just before each moment, lower case ("" for nobody), from its changelog (`expand=changelog`;
   * unconfirmed: the shape, and that Cloud names people by account id and Data Center by user name in `from` and `to`).
   */
  async function assigneeAt(ref: Ref): Promise<(at: string) => string> {
    type History = { created?: string; items?: { field?: string; fieldId?: string; from?: string | null; to?: string | null }[] };
    const issue = await client.get<JiraIssue & { changelog?: { histories?: History[] } }>(`${api}/issue/${encodeURIComponent(ref.id)}?fields=assignee&expand=changelog`);
    const changes = (issue.changelog?.histories ?? []).flatMap((history) =>
      (history.items ?? []).filter((item) => item.fieldId === "assignee" || item.field === "assignee").map((item) => ({ at: Date.parse(isoTime(history.created ?? "")), from: (item.from ?? "").toLowerCase(), to: (item.to ?? "").toLowerCase() })),
    ).filter((change) => !Number.isNaN(change.at)).sort((a, b) => a.at - b.at);
    const current = issue.fields.assignee ? actorOf(issue.fields.assignee).id.toLowerCase() : "";
    return (at) => {
      // A change at the very same moment counts as after it: a hand-back is posted before its author is unassigned.
      const before = changes.filter((change) => change.at < Date.parse(at)).pop();
      return before ? before.to : changes[0] ? changes[0].from : current;
    };
  }

  const isHandback = (comment: JiraThreadComment): boolean => {
    const property = comment.properties[COMMENT_PROPERTY] as { v?: unknown; kind?: unknown } | undefined;
    return property?.v === 1 && property.kind === HANDBACK_KIND;
  };

  /** One issue through the trust rule; the token's account is asked once per read (and kept once known, `myself`). */
  async function read(ref: Ref): Promise<JiraRead> {
    const self = await selfId();
    const comments = await threadAs(ref, self);
    const may = await answerers();
    // A person's hand-back counts from whoever was the assignee when it was posted, or one named in `answerers`. The changelog is
    // read only for an issue that has one.
    let handbackFrom: ((comment: JiraThreadComment) => boolean) | undefined;
    if (comments.some((comment) => isHandback(comment) && comment.author.id.toLowerCase() !== self)) {
      let holderAt: (at: string) => string = () => "";
      try {
        holderAt = await assigneeAt(ref);
      } catch (error) {
        log(`Jira: could not read the changelog of ${ref.id}, so a person's hand-back there does not count this time: ${error instanceof Error ? error.message : String(error)}`);
      }
      handbackFrom = (comment) => {
        const id = comment.author.id.toLowerCase();
        return configured.has(id) || holderAt(comment.created) === id;
      };
    }
    return readJiraThread(ref, comments, self, (id) => may.has(id), handbackFrom);
  }

  /** Issues with an open question: read again each listing, so a deleted question comment is seen. */
  const parked = new Set<string>();
  /**
   * The issues a listing found gone, with where each was moved to. Every listing names them, until the issue is read again: the poll
   * that saw it gone can still fail, and then its page is lost. Removing what is removed already does nothing.
   */
  const gone = new Map<string, string | undefined>();
  const looks = rewriteLooks();
  /** The issue is not there any more. */
  const forget = (id: string, movedTo?: string): void => {
    parked.delete(id);
    looks.setWaiting(id, false);
    looks.looked(id);
    gone.set(id, movedTo);
  };
  const recordsHere = async (): Promise<RecordsView | null> => (await records?.read("none")) ?? null;
  const fill = (item: WorkItem, read: JiraRead, view: RecordsView | null): WorkItem => {
    const filled = applyJiraThread(item, read, recordIn(view, item.ref), (sha) => !!sha && bodyShas.get(item.ref.id) === sha, now());
    if ((filled.openQuestions?.length ?? 0) > 0) parked.add(item.ref.id);
    else parked.delete(item.ref.id);
    looks.setWaiting(item.ref.id, !parked.has(item.ref.id) && filled.state !== "done" && filled.state !== "abandoned" && filled.hostRecord?.rewrite !== undefined);
    gone.delete(item.ref.id);
    return filled;
  };

  // With the conventions, every listed or fetched issue gets its comments read: a comment bumps the issue's
  // `updated` [known], so a new answer lists its issue.
  const commented: WorkPort = config.conventions
    ? {
      async listWork(since) {
        const page = await plainWork.listWork(since);
        const listed = new Set(page.items.map((item) => item.ref.id));
        const items = [...page.items];
        for (const id of new Set([...parked, ...looks.next()])) {
          if (listed.has(id)) continue;
          const ref = workRef(scope, id);
          try {
            const item = await plainWork.getWork(ref);
            if (item) items.push(item);
            else {
              forget(id);
            }
          } catch (error) {
            if (!(error instanceof WorkGone)) throw error;
            forget(id, error.movedTo);
          }
        }
        const threads: JiraRead[] = [];
        for (const item of items) threads.push(await read(item.ref));
        const view = await recordsHere();
        for (const [index, item] of items.entries()) {
          fill(item, threads[index]!, view);
          looks.looked(item.ref.id);
        }
        if (gone.size === 0) return { ...page, items };
        const removed = [...(page.removed ?? []), ...[...gone.keys()].map((id) => workRef(scope, id))];
        const movedTo = Object.fromEntries([...gone].flatMap(([id, to]) => (to ? [[refKey(workRef(scope, id)), to]] : [])));
        return { ...page, items, removed, movedTo: { ...page.movedTo, ...movedTo } };
      },
      async getWork(ref) {
        const item = await plainWork.getWork(ref);
        if (!item) return null;
        const waited = parked.has(ref.id) || looks.isWaiting(ref.id);
        const filled = fill(item, await read(ref), await recordsHere());
        // What waited is gone, and this read may not be stored: the polls bring it.
        if (waited && !parked.has(ref.id) && !looks.isWaiting(ref.id)) looks.soon(ref.id);
        return filled;
      },
    }
    : plainWork;
  const work = records ? withRecords(commented, records, scope.host) : commented;

  const write = config.allowWrites
    ? createJiraWrite({
      client, scope,
      settings: {
        issueType: config.issueType ?? DEFAULT_ISSUE_TYPE,
        childIssueType: config.childIssueType ?? DEFAULT_CHILD_ISSUE_TYPE,
        transitions: { ...DEFAULT_TRANSITIONS, ...config.transitions },
        resolutions: { ...DEFAULT_RESOLUTIONS, ...config.resolutions },
        relatesLink: config.relatesLink ?? DEFAULT_RELATES_LINK,
        duplicateLink: config.duplicateLink ?? DEFAULT_DUPLICATE_LINK,
        commentLimit,
        get components() { return (typeof config.components === "function" ? config.components() : config.components) ?? []; },
      },
      onOutsideFilter: config.onOutsideFilter ?? ((key, reason) => log(`Jira: ${key} ${reason}`)),
      self: async () => (await myself()).actor.id,
      read,
      missed: (ref) => looks.soon(ref.id),
      now,
      ...(records ? { records } : {}),
    })
    : undefined;
  // The conventions' writes are read back only with the conventions on.
  if (write && !config.conventions) {
    for (const name of ["askQuestions", "answerQuestion", "answerQuestions", "postRewrite", "checkRewrite", "settleQuestions", "keepAnswers", "postAssumptions"] as const) delete write[name];
  }

  // The labels the triage may propose: every label on the site (Cloud's `GET /label`; Data Center has no such list [known]).
  if (scope.deployment === "cloud") work.labels = async () => (await client.paged<string>(`${api}/label`, "values")).map((name) => ({ name }));

  return {
    info,
    work,
    ...(write ? { write } : {}),
    ...(records ? besideHost(records, now) : {}),
    thread,
    read,
    people,
    simplified: (id) => simplifiedByKey.get(id) ?? [],
    stats: () => client.stats(),
  };
}
