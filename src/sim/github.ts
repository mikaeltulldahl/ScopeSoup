// The simulator's GitHub: the real adapter over the fake of GitHub's HTTP interface (src/hosts/github/fakeIssues.ts) with the world's clock,
// a network between the two that breaks, and people who act on GitHub itself and not on the board. What GitHub and the records hold is the
// `GithubSite`, one for every machine; a `SimGithub` is one machine's way to it: its network, its poll and its records' fetches. Every machine
// signs in with the same account, as one person's machines do.

import type { GitHubHost } from "../hosts/github/adapter.ts";
import { createGitHubHost } from "../hosts/github/adapter.ts";
import { FAILED_READ_MS } from "../hosts/github/pushRights.ts";
import { RELATIONSHIPS_MS } from "../hosts/github/relationships.ts";
import type { FetchLike, FetchResponse } from "../hosts/github/client.ts";
import { readMarker } from "../hosts/github/conventions.ts";
import type { FakeIssues, FakeState } from "../hosts/github/fakeIssues.ts";
import { fakeIssues, ISSUES_API } from "../hosts/github/fakeIssues.ts";
import type { RestComment, RestIssue } from "../hosts/github/rest.ts";
import type { MemoryRecords } from "../hosts/memoryRecords.ts";
import { logInRecords } from "../hosts/localLog.ts";
import { foldRecord } from "../hosts/records.ts";
import type { WorkItem } from "../model/types.ts";
import { optionText, refKey } from "../model/types.ts";
import type { Rng } from "./random.ts";

const REPO = "harbour/tides";
const ISSUES = `/repos/${REPO}/issues`;
export const TODO = "scopesoup:todo";
export const NEEDS_DECISION = "scopesoup:needs-decision";
/** Above every number in the texts people and agents write here. */
const FIRST = 1001;

/**
 * What happens to one request: it never arrives (`unsent`); it takes effect and the connection breaks (`lost`) or GitHub answers 502
 * (`lost-502`); GitHub answers 502 without doing it (`busy`); GitHub refuses it and every other for a minute (`limit`); a read is answered as
 * it was before the last write (`behind`).
 */
export type NetworkFault = "unsent" | "lost" | "lost-502" | "busy" | "limit" | "behind";

/** GitHub's copies follow each other within seconds. */
const BEHIND_MS = 10_000;
const LIMIT_S = 60;

/** Who writes on GitHub besides the token's login: a collaborator, who is the board's person too, and someone who may only comment. */
export const MEMBER = "ada-gh";
export const STRANGER = "passer-by";
/** Without push rights, though GitHub calls them a member: a read-only member of the organisation (#482). */
export const READER = "reads-only";
/** An app's account, with write access: it is no person, so it does not answer either. */
export const BOT = "helper[bot]";

export const labelsOf = (issue: RestIssue): string[] => issue.labels.map((label) => (typeof label === "string" ? label : label.name));

/** A question comment of Scope Soup's, as its marker says. */
export interface AskedComment {
  id: number;
  n: number;
  question: string;
  options: string[];
  recommendation?: string;
  withdrawn: boolean;
}

export function askedIn(comment: RestComment, login: string): AskedComment | null {
  const marker = comment.user?.login === login ? readMarker(comment.body) : null;
  if (marker?.kind !== "question") return null;
  const { n, question, options, recommendation, withdrawn } = marker.data as { n?: number; question?: string; options?: Parameters<typeof optionText>[0][]; recommendation?: string; withdrawn?: boolean };
  return { id: comment.id, n: n ?? 0, question: question ?? "", options: (options ?? []).map(optionText), ...(recommendation ? { recommendation } : {}), withdrawn: withdrawn === true };
}

/** One comment as it was posted, and as it was when it went. */
export interface Posted {
  issue: number;
  comment: RestComment;
  step: number;
  /** The machine whose Scope Soup posted it; none for a person's on GitHub. */
  machine?: string;
  /** Deleted, by a person or by Scope Soup (a later copy of a question, #486), at this step. */
  deleted?: number;
}

export interface GithubContext {
  /** The machine's clock. */
  ms: () => number;
  /** That clock minus GitHub's, in milliseconds. */
  skew: number;
  /** A request takes time. */
  pass: (ms: number) => void;
  step: () => number;
  /** Nothing is reachable. */
  down: () => boolean;
  machine: string;
  count: (what: string) => void;
}

/** GitHub and the records' remote, which every machine shares. */
export class GithubSite {
  readonly fake: FakeIssues;
  /** GitHub's clock at the last request. */
  ms: number;
  /** What GitHub held before the last write, whoever made it. */
  before: { at: number; state: FakeState } | null = null;
  /** Every comment ever made, in order. */
  readonly posted: Posted[] = [];
  /** What Scope Soup changed or deleted of other people's, in words. */
  readonly touched: string[] = [];
  /** Each machine's clock minus GitHub's, in milliseconds. */
  readonly skews = new Map<string, number>();
  /** The issues a machine's own write closed: which machine, and its `troubles` at that moment; a reopen takes it out (#459). */
  readonly soupClosed = new Map<string, { machine: string; troubles: number }>();

  constructor(items: number, ms: number) {
    this.ms = ms;
    this.fake = fakeIssues(REPO, Array.from({ length: items }, (_, i) => FIRST + i));
    this.fake.time = () => new Date(this.ms).toISOString();
    this.fake.clock = this.fake.time().replace(/\.\d+Z$/, "Z");
    for (const [index, issue] of [...this.fake.issues.values()].entries()) {
      Object.assign(issue, { title: `Item ${index + 1}`, body: `Do thing ${index + 1}.`, labels: [{ name: TODO }], updated_at: this.fake.clock });
    }
    this.fake.permissions.set(MEMBER, "write");
    this.fake.permissions.set(READER, "read");
    this.fake.permissions.set(BOT, "write");
  }
}

export class SimGithub {
  readonly site: GithubSite;
  readonly fake: FakeIssues;
  readonly records: MemoryRecords;
  private ctx: GithubContext;
  private faults: { how: NetworkFault; after: number }[] = [];
  private limitedUntil = 0;

  get refusing(): boolean {
    return this.ctx.ms() < this.limitedUntil;
  }

  /** As the site has them. */
  readonly posted: Posted[];
  readonly touched: string[];
  /** Ticks the records' remote (git) still cannot be reached while GitHub can. */
  recordsDown = 0;
  /** The records' remote could not be reached when the last tick began: no claim could be shared in it. */
  recordsWereDown = false;
  /** Since the last poll began: a request of Scope Soup's failed or was answered from before a write, or a person changed something here. */
  disturbed = false;
  /** Since the last poll began: every open issue was listed. */
  listedAll = false;
  /** Requests of Scope Soup's that failed, were refused or were answered from before a write. */
  troubles = 0;
  /** Writes that took effect though the connection then broke or GitHub answered 502. */
  landed = 0;
  /** The issues this machine's own write closed, each with `troubles` at that moment. */
  get soupClosed(): Map<string, number> {
    return new Map([...this.site.soupClosed].filter(([, by]) => by.machine === this.ctx.machine).map(([id, by]) => [id, by.troubles]));
  }

  /** Scope Soup's writes are off (#551): one it makes all the same is refused, as for a token that may only read, and noted in `touched`. */
  private readOnly = false;

  constructor(ctx: GithubContext, site: GithubSite) {
    this.ctx = ctx;
    this.site = site;
    site.skews.set(ctx.machine, ctx.skew);
    this.fake = site.fake;
    this.posted = site.posted;
    this.touched = site.touched;
    this.records = this.fake.records.machine(ctx.machine, () => new Date(ctx.ms()).toISOString());
  }

  /** GitHub's clock now. */
  private siteMs(): number {
    return this.ctx.ms() - this.ctx.skew;
  }

  /** Before a write, anybody's: it takes time, and what GitHub had before it is kept. */
  private beforeWrite(): void {
    this.ctx.pass(300);
    this.site.ms = this.siteMs();
    this.site.before = { at: this.site.ms, state: this.fake.state() };
  }

  /** The adapter as a process has it: a new one remembers nothing of what the one before it read. */
  host(writesOff = false): GitHubHost {
    this.readOnly = writesOff;
    if (writesOff) return logInRecords(createGitHubHost({ token: "t", repo: REPO, apiUrl: ISSUES_API, fetchImpl: this.fetch, conventions: true, records: this.records, login: this.fake.login, now: this.ctx.ms }), this.records);
    return createGitHubHost({ token: "t", repo: REPO, apiUrl: ISSUES_API, fetchImpl: this.fetch, allowWrites: true, conventions: true, records: this.records, login: this.fake.login, now: this.ctx.ms });
  }

  /** Every issue as GitHub and the records have it, read by an adapter of its own over a network that works. */
  async read(): Promise<Map<string, WorkItem>> {
    const records = this.fake.records.machine("observer");
    const plain = createGitHubHost({ token: "t", repo: REPO, apiUrl: ISSUES_API, fetchImpl: this.fake.fetch, conventions: true, records, login: this.fake.login, now: this.ctx.ms });
    const host = this.readOnly ? logInRecords(plain, records) : plain;
    const out = new Map<string, WorkItem>();
    for (const id of [...this.fake.issues.keys()]) {
      const item = await host.work.getWork({ host: host.info.id, kind: "work", id });
      if (item) out.set(refKey(item.ref), item);
    }
    this.fake.clear();
    return out;
  }

  fault(how: NetworkFault, after: number): void {
    this.faults.push({ how, after });
  }

  /** The network behaves from here on. How long a rate limit GitHub set still holds, which the adapter waits out as told. */
  mend(): number {
    const left = Math.max(0, this.limitedUntil - this.ctx.ms());
    this.faults = [];
    this.limitedUntil = 0;
    this.recordsDown = 0;
    return left;
  }

  private reachRecords(): void {
    // With writes off the records are this machine's own and never pushed.
    this.records.online = this.readOnly || (!this.ctx.down() && this.recordsDown === 0);
  }

  /** Called at each step: whether the records' remote can be reached now. */
  settle(): void {
    this.reachRecords();
  }

  private limited(): FetchResponse {
    const headers: Record<string, string> = { "retry-after": String(LIMIT_S) };
    const body = { message: "You have exceeded a secondary rate limit." };
    return { status: 403, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null }, json: async () => body, text: async () => JSON.stringify(body) };
  }

  /** A read of who may answer failed: the adapter tries it again after a while, and until then a reply counts for nothing. */
  private rightsUnreadUntil = 0;
  get rightsUnread(): boolean {
    return this.ctx.ms() < this.rightsUnreadUntil;
  }
  /** The same for a failed read of the relationships. */
  private linksUnreadUntil = 0;
  get linksUnread(): boolean {
    return this.ctx.ms() < this.linksUnreadUntil;
  }

  /** The adapter's connection. */
  private fetch: FetchLike = async (url, init) => {
    const { troubles } = this;
    try {
      return await this.send(url, init);
    } finally {
      if (this.troubles > troubles && url.includes("/collaborators/")) this.rightsUnreadUntil = this.ctx.ms() + FAILED_READ_MS;
      if (this.troubles > troubles && url.endsWith("/graphql")) this.linksUnreadUntil = this.ctx.ms() + RELATIONSHIPS_MS;
    }
  };

  private send: FetchLike = async (url, init) => {
    const method = init?.method ?? "GET";
    const reads = method === "GET" || url.endsWith("/graphql");
    const troubled = this.troubles;
    if (this.ctx.down()) {
      this.disturbed = true;
      this.troubles += 1;
      throw new TypeError("fetch failed");
    }
    if (this.ctx.ms() < this.limitedUntil) {
      this.disturbed = true;
      this.troubles += 1;
      return this.limited();
    }
    const due = this.faults.findIndex((each) => each.after <= 0 && (each.how !== "behind" || reads) && (!each.how.startsWith("lost") || !reads));
    for (const each of this.faults) each.after -= 1;
    const how = due >= 0 ? this.faults.splice(due, 1)[0]!.how : undefined;
    if (how) this.ctx.count(`net-${how}`);
    if (how) {
      this.disturbed = true;
      this.troubles += 1;
    }
    if (how === "unsent") throw new TypeError("fetch failed");
    if (how === "busy") return { status: 502, headers: { get: () => null }, json: async () => ({ message: "Server Error" }), text: async () => "Server Error" };
    if (how === "limit") {
      this.limitedUntil = this.ctx.ms() + LIMIT_S * 1000;
      return this.limited();
    }
    if (reads) {
      if (url.includes("/issues?state=open")) this.listedAll = true;
      const { before } = this.site;
      if (how === "behind" && before && this.siteMs() - before.at < BEHIND_MS) {
        this.ctx.count("net-read-behind");
        this.fake.behind = structuredClone(before.state);
      }
      const answer = await this.fake.fetch(url, init);
      delete this.fake.behind;
      return answer;
    }
    this.watch(method, url);
    if (this.readOnly) {
      this.touched.push(`${method} ${url} with writes off`);
      return { status: 403, headers: { get: () => null }, json: async () => ({ message: "Resource not accessible by personal access token" }), text: async () => "Resource not accessible by personal access token" };
    }
    const answer = await this.write(url, init, this.ctx.machine);
    // Scope Soup's own close or reopen of an issue.
    const patched = method === "PATCH" ? /\/issues\/(\d+)$/.exec(url)?.[1] : undefined;
    const state = patched && init?.body ? (JSON.parse(init.body) as { state?: string }).state : undefined;
    if (patched && state === "closed" && this.fake.issues.get(patched)?.state === "closed") this.site.soupClosed.set(patched, { machine: this.ctx.machine, troubles: troubled });
    else if (patched && state === "open") this.site.soupClosed.delete(patched);
    if (how === "lost" || how === "lost-502") this.landed += 1;
    if (how === "lost") throw new TypeError("fetch failed");
    if (how === "lost-502") return { status: 502, headers: { get: () => null }, json: async () => ({ message: "Server Error" }), text: async () => "Server Error" };
    return answer;
  };

  /** A write, anybody's: it takes time, what GitHub had before it is kept, and a comment it makes is noted. */
  private async write(url: string, init?: Parameters<FetchLike>[1], machine?: string): Promise<FetchResponse> {
    this.beforeWrite();
    const answer = await this.fake.fetch(url, init);
    this.note(machine);
    return answer;
  }

  private note(machine?: string): void {
    const known = new Set(this.posted.map((each) => each.comment.id));
    const there = new Set<number>();
    for (const [number, list] of this.fake.comments) for (const comment of list) {
      there.add(comment.id);
      if (!known.has(comment.id)) this.posted.push({ issue: Number(number), comment, step: this.ctx.step(), ...(machine ? { machine } : {}) });
    }
    for (const each of this.posted) if (each.deleted === undefined && !there.has(each.comment.id)) each.deleted = this.ctx.step();
  }

  /** Scope Soup edits and deletes only its own comments, and sets nobody's assignment. */
  private watch(method: string, url: string): void {
    const path = url.replace(`${ISSUES_API}${ISSUES}/`, "");
    const id = /^comments\/(\d+)$/.exec(path)?.[1];
    const comment = id ? [...this.fake.comments.values()].flat().find((each) => each.id === Number(id)) : undefined;
    if (comment && comment.user?.login !== this.fake.login) this.touched.push(`${method} of comment ${id}, written by ${comment.user?.login}: ${comment.body}`);
    if (/\/assignees$/.test(path)) this.touched.push(`${method} ${path}`);
  }

  // --- what people do on GitHub ---

  issue(id: string): RestIssue | undefined {
    return this.fake.issues.get(id);
  }

  comments(id: string): RestComment[] {
    return this.fake.comments.get(id) ?? [];
  }

  /** A person's own change, through GitHub's page. */
  async person(method: string, path: string, body?: unknown): Promise<void> {
    this.disturbed = true;
    const own = method === "PATCH" ? /^\/(\d+)$/.exec(path)?.[1] : undefined;
    if (own) this.site.soupClosed.delete(own);
    await this.write(`${ISSUES_API}${ISSUES}${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  }

  reply(id: string, login: string, body: string): RestComment {
    this.disturbed = true;
    this.beforeWrite();
    const comment = this.fake.reply(Number(id), login, login === MEMBER ? "COLLABORATOR" : login === READER ? "MEMBER" : "NONE", body);
    if (login === BOT) comment.user!.type = "Bot";
    this.note();
    return comment;
  }

  /** Whether `above` is `below` or one of its parents, grandparents and so on. */
  above(above: string, below: string): boolean {
    for (let at: string | undefined = below; at !== undefined; at = /\/(\d+)$/.exec(this.issue(at)?.parent_issue_url ?? "")?.[1]) if (at === above) return true;
    return false;
  }

  deleteComment(id: number): void {
    this.disturbed = true;
    this.beforeWrite();
    this.fake.deleteComment(id);
    const posted = this.posted.find((each) => each.comment.id === id);
    if (posted) posted.deleted = this.ctx.step();
  }

  /** Scope Soup's questions on the issue that no answer names, by the comments alone. */
  open(id: string): AskedComment[] {
    return this.answered(id).filter((each) => each.answer === undefined).map((each) => each.asked);
  }

  /**
   * Each question of Scope Soup's on the issue that stands, with the first answer that names it: a comment by Scope Soup for the board's
   * person (its marker), or a collaborator's reply that begins `A<n>:`, or `A:` for the newest question open then; with none, the answer
   * Scope Soup's record keeps for it, as the work went on from it before its comment was deleted (#472). The checker's own reading.
   */
  answered(id: string): { asked: AskedComment; answer?: { comment: number; text: string; reply: boolean } }[] {
    const out: { asked: AskedComment; answer?: { comment: number; text: string; reply: boolean } }[] = [];
    for (const comment of [...this.comments(id)].sort((a, b) => a.id - b.id)) {
      const asked = askedIn(comment, this.fake.login);
      if (asked) {
        if (!asked.withdrawn) out.push({ asked });
        continue;
      }
      const marker = comment.user?.login === this.fake.login ? readMarker(comment.body) : null;
      if (marker?.kind === "answer") {
        const given = (Array.isArray(marker.data.answers) ? marker.data.answers : [marker.data]) as { to?: number | null; answer?: string }[];
        for (const each of given) {
          const target = out.find((one) => one.asked.id === each.to && !one.answer);
          if (target && each.answer) target.answer = { comment: comment.id, text: each.answer, reply: false };
        }
        continue;
      }
      if (marker || (comment.user?.login !== MEMBER && comment.user?.login !== this.fake.login)) continue;
      const text = (comment.body ?? "").trim();
      if (!/^A\d*:/.test(text)) continue;
      for (const part of text.split(/\n(?=A\d+:)/)) {
        const [, n, answer] = /^A(\d*):([\s\S]*)$/.exec(part)!;
        const free = out.filter((one) => !one.answer);
        const target = n ? free.find((one) => one.asked.n === Number(n)) : free.at(-1);
        if (target && answer!.trim()) target.answer = { comment: comment.id, text: answer!.trim(), reply: true };
      }
    }
    const kept = foldRecord({ host: "github", kind: "work", id }, this.fake.records.of({ host: "github", id })).answered;
    for (const each of out) {
      const answer = each.answer ? undefined : kept.get(String(each.asked.id));
      if (answer) each.answer = { comment: 0, text: answer.answer, reply: false };
    }
    return out;
  }

  /** A person replies about a question on the issue, also in odd ways. Returns what they did, or null with nothing to reply to. */
  async replyTo(id: string, r: Rng, plain: boolean): Promise<string | null> {
    const open = this.open(id);
    const asked = plain ? open[0] : r.pick(open);
    if (!asked) return null;
    const label = (each: AskedComment): string => {
      const recommended = each.options.find((option) => option === each.recommendation || option.startsWith(`${each.recommendation}:`));
      if (recommended && (plain || r.chance(0.5))) return each.recommendation!;
      // Under Fair a question with options and none recommended gets its first, as on the board (a person's review: Approve).
      if (plain && !recommended && each.options.length > 0) return each.options[0]!.split(":")[0]!;
      return r.chance(0.6) ? (r.pick(each.options)?.split(":")[0] ?? "Go on.") : `In my words ${r.int(1000)}`;
    };
    const answer = label(asked);
    const way = plain ? "named" : r.pick(["named", "named", "named", "bare", "several", "twice", "edited", "wrong-number", "quoted", "quoted-above", "no-prefix", "stranger"] as const)!;
    const named = (each: AskedComment, text: string): string => `A${each.n}: ${text}`;
    switch (way) {
      case "named":
        this.reply(id, MEMBER, named(asked, answer));
        break;
      case "bare":
        this.reply(id, MEMBER, `A: ${answer}`);
        break;
      case "several":
        this.reply(id, MEMBER, open.map((each) => named(each, label(each))).join("\n"));
        break;
      case "twice":
        this.reply(id, MEMBER, named(asked, answer));
        this.reply(id, MEMBER, named(asked, `No: ${answer}, ${r.int(1000)}`));
        break;
      case "edited": {
        const comment = this.reply(id, MEMBER, r.chance(0.5) ? "I have to think." : named(asked, `Wait ${r.int(1000)}`));
        await this.person("PATCH", `/comments/${comment.id}`, { body: named(asked, answer) });
        break;
      }
      case "wrong-number":
        this.reply(id, MEMBER, `A${asked.n + 1 + r.int(3)}: ${answer}`);
        break;
      case "quoted":
        // The question quoted below their answer.
        this.reply(id, MEMBER, `${named(asked, answer)}\n\n> **Q${asked.n}: ${asked.question}**\n> ${asked.options.join(", ")}`);
        break;
      case "quoted-above":
        // As GitHub's "Quote reply" makes it.
        this.reply(id, MEMBER, `> **Q${asked.n}: ${asked.question}**\n\n${named(asked, answer)}`);
        break;
      case "no-prefix":
        this.reply(id, MEMBER, answer);
        break;
      case "stranger": {
        // Someone without push rights: a passer-by, a read-only member or an app. None of them answers (#482).
        const who = r.pick([STRANGER, READER, BOT])!;
        this.reply(id, who, named(asked, answer));
        return who === STRANGER ? way : who === READER ? "reader" : "bot";
      }
    }
    return way;
  }
}
