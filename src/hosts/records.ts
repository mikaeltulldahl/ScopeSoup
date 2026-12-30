// Scope Soup's own records of GitHub's and Jira's issues: one append-only file per issue on the project's meta branch,
// `records/<host>/<id>.jsonl` (#399), in the line format of an Item's log there. They hold what the host has no place for: the
// log, the links it cannot keep, a person's size and paths, votes, agents' claims, the verdicts on recorded decisions, and which
// questions were deleted. Everything is folded from the lines in the file's order, which is the order the remote took them in (a push is
// fast-forward only, and a refused one puts its lines after the others'), so every machine reads the same whatever its clock says.

import { randomUUID } from "node:crypto";
import type { BegunRestructuring } from "../model/restructure.ts";
import { begunIn } from "../model/restructure.ts";
import type { Assumption, AssumptionSettled, KeptLinkType, LogRecord, RecordedAnswer, Ref, WorkItem } from "../model/types.ts";
import { KEPT_LINK_TYPES } from "../model/types.ts";
import type { Cursor, Host, LogLineInput, WorkPort, WritePort } from "../ports/host.ts";
import { AlreadyAnswered, WorkGone, WriteLater } from "../ports/host.ts";
import { assumptionsOf } from "./metaBranch/map.ts";

/** One line to write. The records add the machine, and the time when it has none. */
export interface RecordWrite {
  item: Ref;
  kind: string;
  by: { who: string; agent: boolean };
  fields?: Record<string, unknown>;
  /** Fields worked out from the record as it is at the moment of the write, as `LogLineInput.fieldsFrom`. */
  fieldsFrom?: LogLineInput["fieldsFrom"];
  /** The line's time, when it is not the moment of the write (a line owed since then): one that is there already is not written again. */
  at?: string;
}

/** The records as this machine has them at one moment. */
export interface RecordsView {
  /** Names this state, for `changedSince`. */
  version: string;
  /** The lines of the issue's record, in the file's order; none when it has no record. */
  of(item: Ref): readonly LogRecord[];
  /** With a fetch asked for: why this machine and the remote do not have each other's lines. */
  problem?: string;
}

/** Where the records are kept: the project's meta branch (`MetaBranchHost.records`), or memory in tests and the demo. */
export interface Records {
  /** This machine's name in the lines it writes. */
  machine: string;
  /** `due` (the default): the remote's lines are fetched first when the last fetch is old enough. `now`: always. `none`: what is here. */
  read(fetch?: "due" | "now" | "none"): Promise<RecordsView>;
  /** The issues of `host` whose record is another than at `version`; null when that state is not known here. */
  changedSince(host: string, version: string): Promise<string[] | null>;
  /**
   * Writes the lines in one commit and shares it. `pending`: they are here and go with a later push (the sharing state on the board
   * says why they wait). Throws when they were not written.
   */
  append(lines: readonly RecordWrite[]): Promise<{ shared: "shared" | "pending" | "local"; problem?: string }>;
}

/** Scope Soup itself as a line's writer. */
const SCOPESOUP = { who: "scopesoup", agent: true };

const RECORD_FILE = /^records\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.jsonl$/;

/** The issue's file on the meta branch; null for a ref that has none (its host or id is not a plain name). */
export function recordFile(item: Ref): string | null {
  const path = `records/${item.host}/${item.id}.jsonl`;
  return item.kind === "work" && RECORD_FILE.test(path) ? path : null;
}

/** The host and issue a path on the meta branch is the record of; null for any other path. */
export function recordOf(path: string): { host: string; id: string } | null {
  const match = RECORD_FILE.exec(path);
  return match ? { host: match[1]!, id: match[2]! } : null;
}

/** An agent's hold: the machine, and until when it stands. */
export interface RecordClaim {
  machine: string;
  until: string;
}

/** What an issue's record says. */
export interface ItemRecord {
  /** The log: every line but the claims, votes, verdicts, deleted questions and begun restructurings, which are only in the fields below. */
  log: LogRecord[];
  /** The claim that took the Item last and was not let go; it may have run out (`liveClaim`). */
  claim?: RecordClaim;
  vote?: number;
  /** The links of the types the host has no link for (#368), as ids on the same host; and the parent it cannot keep (#386). */
  links: Map<KeptLinkType, string[]>;
  parent?: string;
  /** The verdicts on recorded decisions, by the decision's id (`<comment id>-<n>`), with the send each came with. */
  verdicts: Map<string, AssumptionSettled & { send: string }>;
  /** The questions deleted on the host, not to be asked again, and the highest question number used when the last one went. */
  deleted: { question: string; n?: number }[];
  asked: number;
  restructurings: BegunRestructuring[];
  /**
   * The answers the work went on from, by the id of the question or rewrite comment they answer (#472): they stay the answer when their
   * comment is deleted later. The first line that names a comment stands.
   */
  answered: Map<string, KeptAnswer>;
  /** The newest revision merged, as a `merged` line says: written where the host's comments cannot say it (writes off). */
  merged?: NonNullable<WorkItem["merged"]>;
}

/** An answer as the record keeps it: as it was read from its comment. */
export type KeptAnswer = Omit<RecordedAnswer, "subject" | "to" | "set">;

const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const count = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0);

const ids = (value: unknown, self: string): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id !== "" && id !== self) : []);
const given = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});

/** A `links` line says what changed, not the full lists, so two machines that each add a link both keep theirs. */
function foldLinks(record: ItemRecord, self: string, fields: Record<string, unknown>): void {
  for (const type of KEPT_LINK_TYPES) {
    const add = ids(given(fields.add)[type], self);
    const remove = ids(given(fields.remove)[type], self);
    if (add.length === 0 && remove.length === 0) continue;
    const kept = (record.links.get(type) ?? []).filter((id) => !remove.includes(id));
    // An Item is a duplicate of one other.
    record.links.set(type, type === "duplicateOf" && add.length > 0 ? [add.at(-1)!] : [...new Set([...kept, ...add])]);
  }
  if (fields.parent === null) delete record.parent;
  else if (str(fields.parent) && str(fields.parent) !== self) record.parent = str(fields.parent);
}

/**
 * A claim takes the Item when nobody holds it, when its own machine does (a renewal), or when the one that stands had run out at the
 * new line's time. Otherwise it is nothing, also after the holder lets go. So of two machines that claim at once, the one whose line
 * the remote took first has it.
 */
export function foldRecord(item: Ref, lines: readonly LogRecord[]): ItemRecord {
  const record: ItemRecord = { log: [], links: new Map(), verdicts: new Map(), deleted: [], asked: 0, restructurings: begunIn(lines), answered: new Map() };
  for (const line of lines) {
    const { fields } = line;
    switch (line.kind) {
      case "claimed": {
        const until = str(fields.until);
        const machine = line.by.machine;
        if (!line.by.agent || !machine || Number.isNaN(Date.parse(until))) break;
        const held = record.claim;
        if (!held || held.machine === machine || Date.parse(held.until) <= Date.parse(line.at)) record.claim = { machine, until };
        break;
      }
      case "released":
        if (line.by.agent && record.claim?.machine === line.by.machine) delete record.claim;
        break;
      case "vote":
        if (typeof fields.vote === "number" && Number.isFinite(fields.vote)) record.vote = fields.vote;
        break;
      case "accepted":
      case "overturned": {
        const id = str(fields.decision);
        // One that names a line of this log (`to`, writes off) and no comment's decision is read with the log.
        if (!id) {
          record.log.push(line);
          break;
        }
        // The first verdict stands.
        if (record.verdicts.has(id)) break;
        const answer = str(fields.answer);
        const made = str(fields.item);
        record.verdicts.set(id, {
          verdict: line.kind, at: line.at, by: line.by.who, ...(answer ? { answer } : {}), ...(made ? { item: { host: item.host, kind: "work", id: made } } : {}), ...(fields.work === true ? { work: true } : {}),
          send: str(fields.send),
        });
        break;
      }
      case "unsettled":
        for (const [id, { send }] of record.verdicts) if (send !== "" && send === str(fields.send)) record.verdicts.delete(id);
        break;
      case "withdrawn":
        record.asked = Math.max(record.asked, count(fields.asked));
        for (const each of Array.isArray(fields.questions) ? (fields.questions as unknown[]) : []) {
          const { question, n } = (typeof each === "object" && each !== null ? each : {}) as Record<string, unknown>;
          const number = count(n);
          if (!str(question) || record.deleted.some((had) => had.question === str(question) && (had.n ?? 0) === number)) continue;
          record.deleted.push({ question: str(question), ...(number ? { n: number } : {}) });
          record.asked = Math.max(record.asked, number);
        }
        break;
      case "restructuring":
        break;
      case "answered":
        if (line.by.agent) for (const each of Array.isArray(fields.answers) ? (fields.answers as unknown[]) : []) foldAnswer(record, each);
        break;
      case "merged":
        if (str(fields.sha)) record.merged = { sha: str(fields.sha), target: str(fields.target) || "main", at: line.at };
        record.log.push(line);
        break;
      case "revision":
        // Work after the merge opens the change again.
        if (record.merged && record.merged.sha !== str(fields.sha)) delete record.merged;
        record.log.push(line);
        break;
      case "links":
        foldLinks(record, item.id, fields);
        record.log.push(line);
        break;
      default:
        record.log.push(line);
    }
  }
  if (record.vote === 0) delete record.vote;
  return record;
}

/** One answer of an `answered` line, unless its comment has one already or it is not an answer. */
function foldAnswer(record: ItemRecord, value: unknown): void {
  const fields = given(value);
  const to = str(fields.to);
  const answer = str(fields.answer);
  const at = str(fields.at);
  if (!to || !answer || Number.isNaN(Date.parse(at)) || record.answered.has(to)) return;
  const kept: KeptAnswer = { answer, by: str(fields.by) || "ghost", at };
  for (const name of ["question", "askedAt", "textHash"] as const) if (str(fields[name])) kept[name] = str(fields[name]);
  if (Array.isArray(fields.options)) kept.options = fields.options.filter((each): each is string => typeof each === "string");
  if (fields.proposal === "accepted" || fields.proposal === "edited" || fields.proposal === "rejected") kept.proposal = fields.proposal;
  if (fields.review === true) kept.review = true;
  record.answered.set(to, kept);
}

/** The claim, while it stands at `now` (ms). */
export const liveClaim = (record: ItemRecord, now: number): RecordClaim | undefined => (record.claim && Date.parse(record.claim.until) > now ? record.claim : undefined);

/** The issue's record in a view; an empty one without records (a board with no project configuration). */
export const recordIn = (view: RecordsView | null, item: Ref): ItemRecord => foldRecord(item, view?.of(item) ?? []);

/**
 * The item with what its record says: an agent's hold (an assignee, a person's, stays the holder; `open` says whether the host shows the
 * issue as open), the vote, the links and the parent the host cannot keep (the host's own parent wins), and the verdicts on its
 * recorded decisions.
 */
export function applyRecord(item: WorkItem, record: ItemRecord, open: boolean, now: number): WorkItem {
  const claim = liveClaim(record, now);
  if (claim && open) {
    // The same actor as a claim on the meta branch gives.
    if (!item.holder) item.holder = { actor: { id: `scopesoup@${claim.machine}`, name: `scopesoup on ${claim.machine}`, bot: true }, until: claim.until };
    if (item.state === "todo") item.state = "doing";
    // Backlog is only for an Item in state todo (#221).
    delete item.backlog;
  }
  if (record.vote !== undefined) item.vote = record.vote;
  if (record.restructurings.length > 0) item.restructurings = record.restructurings;
  const ref = (id: string): Ref => ({ host: item.ref.host, kind: "work", id });
  const links = [...record.links].flatMap(([type, list]) => list.map((id) => ({ type, item: ref(id), inLog: true as const })));
  if (links.length > 0) item.links = [...(item.links ?? []).filter((link) => !links.some((each) => each.type === link.type)), ...links];
  if (record.parent && !item.parent) Object.assign(item, { parent: ref(record.parent), parentInLog: true });
  if (item.assumptions) item.assumptions = settledAssumptions(item.assumptions, record);
  return item;
}

/** The Item a duplicate was closed for, as its record says. */
export function nameDuplicate(item: WorkItem, record: ItemRecord): void {
  const of = str(record.log.findLast((line) => line.kind === "duplicate" && str(line.fields.of))?.fields.of);
  if (of) item.duplicateOf = { host: item.ref.host, kind: "work", id: of };
}

/**
 * The decisions the record itself holds (writes off, #551), with the verdicts given then. They stay a person's to accept or overturn once
 * writes are on, when new ones are comments.
 */
export const loggedAssumptions = (item: Ref, record: ItemRecord): Assumption[] =>
  assumptionsOf(record.log.map(({ at, by, kind, fields }) => ({ at, by, kind, data: fields })), { host: item.host, target: "", fallbackTime: "" });

/** The decisions as their comments record them, each with its verdict once it has one. */
export function settledAssumptions(assumptions: readonly Assumption[], record: ItemRecord): Assumption[] {
  return assumptions.map((each) => {
    const { send: _send, ...settled } = record.verdicts.get(each.id) ?? {};
    return "verdict" in settled ? { ...each, settled: settled as AssumptionSettled } : each;
  });
}

// --- writing ---

/** A session's summary is cut to this in its line, and a review's findings to `FINDINGS_CHARS` in all: a line has a limit. */
export const SUMMARY_CHARS = 500;
export const FINDINGS_CHARS = 2000;

const clip = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 3)}...` : text);

function clipped(kind: string, fields: Record<string, unknown>): Record<string, unknown> {
  const out = { ...fields };
  if (kind === "session" && typeof out.summary === "string") out.summary = clip(out.summary, SUMMARY_CHARS);
  if ((kind === "review" || kind === "reviewer" || kind === "check") && Array.isArray(out.findings)) {
    let left = FINDINGS_CHARS;
    const kept: string[] = [];
    for (const finding of out.findings) {
      if (typeof finding !== "string" || left <= 3) continue;
      const text = clip(finding, left);
      kept.push(text);
      left -= text.length;
    }
    out.findings = kept;
  }
  return out;
}

/** What needs the other machines' lines, or them this one's, cannot be done now: the remote could not be reached. */
const unshared = (what: string, problem: string | undefined): WriteLater => new WriteLater(`${what} could not be shared with the other machines${problem ? ` (${problem})` : ""}`);

export interface RecordWritesDeps {
  records: Records;
  /** Milliseconds since the epoch. */
  now(): number;
  /** Who the host shows as the issue's holder now (its assignee, a person); nothing when nobody. */
  assignee(item: Ref): Promise<string | undefined>;
}

/** The writes both hosts keep in the records. */
export function recordWrites({ records, now, assignee }: RecordWritesDeps): Required<Pick<WritePort, "logLine" | "logLinks" | "carryOver" | "claim" | "releaseClaim">> {
  const release = (item: Ref): Promise<unknown> => records.append([{ item, kind: "released", by: SCOPESOUP }]);
  return {
    async logLine(item, line) {
      return records.append([{ item, kind: line.kind, by: line.by ?? SCOPESOUP, fields: clipped(line.kind, line.fields) }]);
    },
    async logLinks(item, change) {
      const view = await records.read("now");
      const before = recordIn(view, item);
      const side = (which: "add" | "remove"): Record<string, string[]> =>
        Object.fromEntries(KEPT_LINK_TYPES.flatMap((type) => {
          const list = (change.links?.[type]?.[which] ?? []).map((ref) => ref.id);
          return list.length > 0 ? [[type, list]] : [];
        }));
      const fields = { add: side("add"), remove: side("remove"), ...(change.parent !== undefined ? { parent: change.parent } : {}) };
      const after = foldRecord(item, [...view.of(item), { at: "", by: SCOPESOUP, kind: "links", fields }]);
      const said = (record: ItemRecord): string => JSON.stringify([KEPT_LINK_TYPES.map((type) => record.links.get(type) ?? []), record.parent]);
      // Nothing is written when the record says so already (#377); one that could not be fetched may not be the newest.
      if (view.problem || said(before) !== said(after)) await records.append([{ item, kind: "links", by: SCOPESOUP, fields }]);
      return before.parent ?? null;
    },
    async carryOver(item, facts) {
      const what = `what moved with ${item.id}`;
      const view = await records.read("now");
      if (view.problem) throw unshared(what, view.problem);
      const lines = view.of(item);
      // One line says it is done. A vote or a size already in the record is a person's choice on the new issue and stays.
      if (lines.some((line) => line.kind === "carried")) return { vote: false, scope: false };
      const vote = facts.vote !== undefined && !lines.some((line) => line.kind === "vote");
      const scope = facts.scope !== undefined && !lines.some((line) => line.kind === "scope");
      await records.append([
        ...(vote ? [{ item, kind: "vote", by: { who: facts.vote!.by, agent: false }, fields: { vote: facts.vote!.value } }] : []),
        ...(scope ? [{ item, kind: "scope", by: SCOPESOUP, fields: { size: facts.scope!.size, paths: facts.scope!.paths, person: facts.scope!.person } }] : []),
        { item, kind: "carried", by: SCOPESOUP, fields: { from: facts.from, ...(vote ? { vote: facts.vote!.value } : {}), ...(scope ? { size: facts.scope!.size } : {}) } },
      ]);
      return { vote, scope };
    },
    async claim(item, { until }) {
      const person = await assignee(item);
      if (person) return { won: false, why: `held by ${person}` };
      const what = `the claim on ${item.id}`;
      const view = await records.read("now");
      if (view.problem) throw unshared(what, view.problem);
      const before = liveClaim(recordIn(view, item), now());
      if (before && before.machine !== records.machine) return { won: false, why: `held by scopesoup on ${before.machine}` };
      const sent = await records.append([{ item, kind: "claimed", by: SCOPESOUP, fields: { until } }]);
      if (sent.shared === "pending") {
        // A claim the others cannot see holds nothing, and must not once it is pushed later. A renewal's line may go later: the claim
        // it renews is shared.
        if (!before) await release(item);
        // The pushes that were refused brought the others' lines: they may say who has it (#565).
        const has = liveClaim(recordIn(await records.read("none"), item), now());
        if (has && has.machine !== records.machine) return { won: false, why: `scopesoup on ${has.machine} claimed it first` };
        throw unshared(what, sent.problem);
      }
      const stands = liveClaim(recordIn(await records.read("none"), item), now());
      if (stands?.machine !== records.machine) return { won: false, why: stands ? `scopesoup on ${stands.machine} claimed it first` : "the claim does not stand" };
      // A person who takes the Item sets the assignee and then reads the claims, this machine the other way round: one of them sees the other.
      const came = await assignee(item);
      if (!came) return { won: true };
      await release(item);
      return { won: false, why: `held by ${came}` };
    },
    async releaseClaim(item) {
      if (recordIn(await records.read("none"), item).claim?.machine === records.machine) await release(item);
    },
  };
}

/** Fetches, and throws when verdicts on the decisions `ids` would not stand: they could not be shared (`WriteLater`), or one is settled (`AlreadyAnswered`). */
export async function checkVerdicts(records: Records, item: Ref, ids: readonly string[]): Promise<void> {
  const view = await records.read("now");
  if (view.problem) throw unshared(`the decisions on ${item.id}`, view.problem);
  const { verdicts } = recordIn(view, item);
  for (const id of ids) {
    const settled = verdicts.get(id);
    if (settled) throw new AlreadyAnswered(`Decision ${id} on ${item.id} is ${settled.verdict} already.`);
  }
}

/**
 * A person's verdicts, sent together in one commit, on decisions as the comments show them (`found`, with the verdicts read before).
 * They stand all or none: one that is not there or settled, or that someone else settled first, refuses them all, and so does a push
 * that fails. Lines written by then are taken back (`unsettled`), so they count nowhere when they are pushed later.
 */
export async function writeVerdicts(records: Records, item: Ref, found: readonly Assumption[], settles: readonly { id: string; settled: AssumptionSettled }[]): Promise<ItemRecord> {
  for (const { id } of settles) if (!found.some((each) => each.id === id)) throw new AlreadyAnswered(`There is no decision ${id} on ${item.id} (its comment may have been deleted).`);
  await checkVerdicts(records, item, settles.map(({ id }) => id));
  // Names this send among the others, of this machine too.
  const send = randomUUID();
  const takeBack = (): Promise<unknown> => records.append([{ item, kind: "unsettled", by: SCOPESOUP, fields: { send } }]);
  const sent = await records.append(settles.map(({ id, settled }) => ({
    item, kind: settled.verdict, by: { who: settled.by, agent: false },
    fields: { decision: id, send, ...(settled.answer ? { answer: settled.answer } : {}), ...(settled.item ? { item: settled.item.id } : {}), ...(settled.work ? { work: true } : {}) },
  })));
  if (sent.shared === "pending") {
    await takeBack();
    throw unshared(`the decisions on ${item.id}`, sent.problem);
  }
  const after = recordIn(await records.read("none"), item);
  const lost = settles.find(({ id }) => after.verdicts.get(id)?.send !== send);
  if (lost) {
    if (settles.some(({ id }) => after.verdicts.get(id)?.send === send)) await takeBack();
    const stands = after.verdicts.get(lost.id);
    throw new AlreadyAnswered(`Decision ${lost.id} on ${item.id} was ${stands?.verdict ?? "settled"} by ${stands?.by ?? "someone else"} meanwhile.`);
  }
  return after;
}

/** Keeps questions deleted on the host, and the highest number used (`asked`), so neither is asked or used again. */
export async function keepDeleted(records: Records, item: Ref, deleted: readonly { question: string; n?: number }[], asked: number): Promise<void> {
  const had = recordIn(await records.read("none"), item);
  const add = deleted.filter((each) => !had.deleted.some((one) => one.question === each.question && one.n === each.n));
  if (add.length === 0 && asked <= had.asked) return;
  await records.append([{ item, kind: "withdrawn", by: SCOPESOUP, fields: { questions: add.map((each) => ({ question: each.question, ...(each.n ? { n: each.n } : {}) })), asked } }]);
}

/**
 * Keeps the answers the work went on from (#472), those with a comment to answer that the record does not keep yet, in one line: a
 * person who deletes an answer comment afterwards does not open its question or rewrite again.
 */
export async function keepAnswers(records: Records, item: Ref, answers: readonly RecordedAnswer[]): Promise<void> {
  const had = recordIn(await records.read("none"), item).answered;
  const add = answers.flatMap(({ subject: _subject, to, set: _set, ...rest }) => (to !== undefined && !had.has(to) ? [{ to, ...rest }] : []));
  if (add.length === 0) return;
  await records.append([{ item, kind: "answered", by: SCOPESOUP, fields: { answers: add } }]);
}

/** What a host with records offers beside its own ports: the project's votes (one commit for all that one action changes), and who holds a claim. */
export const besideHost = (records: Records, now: () => number): Required<Pick<Host, "votes" | "agentClaim">> => ({
  votes: { setVotes: (votes, who) => records.append(votes.map(({ item, vote }) => ({ item, kind: "vote", by: { who, agent: false }, fields: { vote } }))) },
  async agentClaim(item) {
    const view = await records.read("now");
    if (view.problem) throw new WriteLater(`the agents' claims on ${item.id} could not be fetched (${view.problem})`);
    const claim = liveClaim(recordIn(view, item), now());
    return claim && `scopesoup on ${claim.machine}`;
  },
});

// --- reading ---

/** A work listing's cursor: the host's own, and the records' state it saw. */
interface RecordsCursor {
  host: Cursor;
  records: string;
}

function readCursor(cursor: Cursor | undefined): RecordsCursor | null {
  try {
    const value = JSON.parse(cursor ?? "") as Partial<RecordsCursor> | null;
    return typeof value?.host === "string" && typeof value.records === "string" ? { host: value.host, records: value.records } : null;
  } catch {
    return null;
  }
}

/**
 * The work port with the records followed: an issue whose record changed since the cursor is listed too, although nothing changed on the
 * host. `work` puts the records into its items itself (`applyRecord`), from those here once it
 * has read the host; a fetch that is due comes first. The cursor names
 * the view read before that, so a line written meanwhile is in the next listing.
 */
export function withRecords(work: WorkPort, records: Records, host: string): WorkPort {
  return {
    ...work,
    async getWork(item) {
      await records.read();
      return work.getWork(item);
    },
    async listWork(since) {
      const from = readCursor(since);
      const { version } = await records.read();
      const changed = from ? await records.changedSince(host, from.records) : [];
      // A state not known here any more: everything is listed again.
      const page = await work.listWork(changed === null ? undefined : from?.host);
      const listed = new Set([...page.items.map((item) => item.ref.id), ...(page.removed ?? []).map((ref) => ref.id)]);
      const extra: WorkItem[] = [];
      for (const id of changed ?? []) {
        if (listed.has(id)) continue;
        try {
          const item = await work.getWork({ host, kind: "work", id });
          if (item) extra.push(item);
        } catch (error) {
          // Moved or deleted: the host's own listing says so.
          if (!(error instanceof WorkGone)) throw error;
        }
      }
      const { unchanged, ...rest } = page;
      return { ...rest, items: [...page.items, ...extra], cursor: JSON.stringify({ host: page.cursor, records: version } satisfies RecordsCursor), ...(unchanged && extra.length === 0 ? { unchanged } : {}) };
    },
  };
}
