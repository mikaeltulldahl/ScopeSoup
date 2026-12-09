// For tests: one issue on a fake GitHub, Jira Cloud or Jira Data Center behind the same few functions, so one list of situations in a
// thread runs on each (threadWrites.test.ts). Every request goes through `tap`, which notes it and can fail it or put something a person
// does just before it. Never touches the network.

import type { Ref, WorkItem } from "../model/types.ts";
import type { Host, WritePort } from "../ports/host.ts";
import { COMMENT_LIMIT } from "../ports/host.ts";
import { createGitHubHost } from "./github/adapter.ts";
import type { FetchLike } from "./github/client.ts";
import { fakeIssues, ISSUES_API } from "./github/fakeIssues.ts";
import { NEEDS_DECISION_LABEL as GITHUB_LABEL } from "./github/map.ts";
import type { Deployment } from "./jira/client.ts";
import { CLOUD_EMAIL, CLOUD_ROBIN, CLOUD_SCOPESOUP, DC_ROBIN, TOKEN } from "./jira/fixtures.ts";
import { NEEDS_DECISION_LABEL as JIRA_LABEL } from "./jira/map.ts";
import { DC_SCOPESOUP, ROBIN_EMAIL, ROBIN_TOKEN, writable } from "./jira/testHost.ts";
import type { JiraUser } from "./jira/rest.ts";
import { JIRA_COMMENT_LIMIT } from "./jira/write.ts";

/** What a request is for, the same words on each host. */
export type Step = "whoami" | "read issue" | "read comments" | "label on" | "label off" | "post" | "edit" | "property" | "take back" | "other";

/** Robin belongs to the project, so what she answers counts; Sam does not. */
export type Person = "robin" | "sam";

type Machine = Required<Pick<WritePort, "askQuestions" | "withdrawQuestions" | "answerQuestion" | "answerQuestions" | "postRewrite" | "checkRewrite" | "settleQuestions" | "keepAnswers" | "postAssumptions">> & { host: Host };

export interface World {
  ref: Ref;
  /** The host's name, the issue's, the two accounts' and the limit of a comment, as this host writes them: `neutral` replaces them. */
  words: { host: string; item: string; robin: string; self: string; limit: string };
  /** A machine of its own: a token's account not read yet, the same issue and records. */
  machine(name: string): Machine;
  item(): Promise<WorkItem>;
  /** A person writes, edits or deletes a comment on the host itself. */
  says(person: Person, text: string): Promise<string>;
  edits(person: Person, id: string, text: string): Promise<void>;
  deletes(id: string): void;
  describes(text: string): void;
  labelled(): boolean;
  /** The ids of the issue's comments, oldest first. */
  comments(): string[];
  /** Each request: what it was for, and all of it. */
  requests: { step: Step; raw: string }[];
  /** The next request of this kind is answered with `status`; `applied`: after it took effect. */
  fails(step: Step, status: number, applied?: "applied"): void;
  /** Just before the next request of this kind. */
  before(step: Step, act: () => Promise<unknown>): void;
}

/** A needs-decision label put on where it is already (GitHub's adapter does not look first) changes nothing: "other". */
function tap(fetch: FetchLike, labelled: () => boolean, stepOf: (method: string, path: string, body: string) => Step): Pick<World, "requests" | "fails" | "before"> & { fetch: FetchLike } {
  const requests: World["requests"] = [];
  const failures: { step: Step; status: number; applied: boolean }[] = [];
  const acts: { step: Step; act: () => Promise<unknown> }[] = [];
  const next = <T extends { step: Step }>(list: T[], step: Step): T | undefined => {
    const index = list.findIndex((each) => each.step === step);
    return index < 0 ? undefined : list.splice(index, 1)[0];
  };
  return {
    requests,
    fails: (step, status, applied) => void failures.push({ step, status, applied: applied === "applied" }),
    before: (step, act) => void acts.push({ step, act }),
    async fetch(url, init) {
      const method = init?.method ?? "GET";
      const path = url.replace(/^https:\/\/[^/]+/, "");
      const meant = stepOf(method, path, init?.body ?? "");
      const step = meant === "label on" && labelled() ? "other" : meant;
      await next(acts, step)?.act();
      const failure = next(failures, step);
      const answer = failure && !failure.applied ? null : await fetch(url, init);
      const status = failure?.status ?? answer!.status;
      requests.push({ step, raw: `${status} ${method} ${path}${init?.body ? ` ${init.body}` : ""}` });
      return failure ? { status, headers: { get: () => null }, json: async () => ({}), text: async () => "" } : answer!;
    },
  };
}

export function githubWorld(): World {
  const fake = fakeIssues("harbour/tides", [3]);
  const R = "/repos/harbour/tides/issues";
  const labelled = (): boolean => fake.issues.get("3")!.labels.some((each) => (typeof each === "string" ? each : each.name) === GITHUB_LABEL);
  const tapped = tap(fake.fetch, labelled, (method, path, body) => {
    const call = `${method} ${path.split("?")[0]}`;
    if (call === "GET /user") return "whoami";
    if (call === `GET ${R}/3`) return "read issue";
    if (call === `GET ${R}/3/comments`) return "read comments";
    if (call === `POST ${R}/3/comments`) return "post";
    if (call.startsWith(`PATCH ${R}/comments/`)) return "edit";
    if (call.startsWith(`DELETE ${R}/comments/`)) return "take back";
    if (call === `POST ${R}/3/labels` && body.includes(GITHUB_LABEL)) return "label on";
    if (call.startsWith(`DELETE ${R}/3/labels/`)) return "label off";
    return "other";
  });
  const ref: Ref = { host: "github", kind: "work", id: "3" };
  const make = (name: string): Host => createGitHubHost({ token: "t", repo: "harbour/tides", apiUrl: ISSUES_API, fetchImpl: tapped.fetch, allowWrites: true, conventions: true, records: fake.records.machine(name), now: () => Date.parse(fake.clock) });
  const reader = make("reader");
  const comments = () => fake.comments.get("3") ?? [];
  return {
    ...tapped, ref,
    words: { host: "GitHub", item: "#3", robin: "robin", self: "scopesoup-bot", limit: String(COMMENT_LIMIT) },
    machine: (name) => { const host = make(name); return { ...host.write, host } as Machine; },
    item: async () => (await reader.work!.getWork(ref))!,
    says: async (person, text) => String(fake.reply(3, person, person === "robin" ? "MEMBER" : "NONE", text).id),
    edits: async (_person, id, text) => { comments().find((each) => String(each.id) === id)!.body = text; },
    deletes: (id) => fake.deleteComment(Number(id)),
    describes: (text) => { fake.issues.get("3")!.body = text; },
    labelled,
    comments: () => comments().map((each) => String(each.id)),
  };
}

export function jiraWorld(deployment: Deployment): World {
  const cloud = deployment === "cloud";
  const sam: JiraUser = cloud ? { accountId: "000000:sam-0003", displayName: "Sam Example", accountType: "atlassian" } : { name: "sam", displayName: "Sam Example" };
  const [robin, self] = cloud ? [CLOUD_ROBIN, CLOUD_SCOPESOUP] : [DC_ROBIN, DC_SCOPESOUP];
  const tokens = { robin: { token: ROBIN_TOKEN, email: ROBIN_EMAIL }, sam: { token: "jira-token-sam-synthetic", email: "sam@example.test" } };
  const w = writable(deployment, { people: [sam], fake: { assignable: [self, robin], others: [{ ...tokens.robin, user: robin }, { ...tokens.sam, user: sam }] } });
  const api = cloud ? "/rest/api/3" : "/rest/api/2";
  const key = "DEMO-3";
  const issue = w.fake.issues.get(key)!;
  const labelled = (): boolean => (issue.fields.labels ?? []).includes(JIRA_LABEL);
  const tapped = tap(w.fake.fetch, labelled, (method, path, body) => {
    const call = `${method} ${path.split("?")[0]!.slice(api.length)}`;
    if (call === "GET /myself") return "whoami";
    if (call === `GET /issue/${key}`) return "read issue";
    if (call === `GET /issue/${key}/comment`) return "read comments";
    if (call === `POST /issue/${key}/comment`) return "post";
    if (call.startsWith(`PUT /issue/${key}/comment/`)) return "edit";
    if (call.startsWith(`DELETE /issue/${key}/comment/`)) return "take back";
    if (call.startsWith("PUT /comment/")) return "property";
    if (call === `PUT /issue/${key}` && body.includes('"labels":[{"add"')) return "label on";
    if (call === `PUT /issue/${key}` && body.includes('"labels":[{"remove"')) return "label off";
    return "other";
  });
  const as = (person: Person, method: string, path: string, text: string) => w.fake.fetch(`${cloud ? "https://example.atlassian.net" : "https://jira.example.test"}${api}/issue/${key}/comment${path}`, {
    method,
    headers: { Authorization: cloud ? `Basic ${Buffer.from(`${tokens[person].email}:${tokens[person].token}`).toString("base64")}` : `Bearer ${tokens[person].token}` },
    body: JSON.stringify({ body: cloud ? { version: 1, type: "doc", content: text.split("\n\n").map((part) => ({ type: "paragraph", content: part.split("\n").flatMap((line, n) => [...(n > 0 ? [{ type: "hardBreak" }] : []), { type: "text", text: line }]) })) } : text }),
  });
  const reader = w.another("reader", { fetchImpl: tapped.fetch });
  const describes = (text: string): void => { issue.fields.description = cloud ? { version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] } : text; };
  describes("Show the tides.");
  return {
    ...tapped, ref: w.ref(key),
    words: { host: "Jira", item: key, robin: (robin.accountId ?? robin.name)!, self: (self.accountId ?? self.name)!, limit: String(JIRA_COMMENT_LIMIT) },
    machine: (name) => { const host = w.another(name, { fetchImpl: tapped.fetch }); return { ...host.write, host } as Machine; },
    item: async () => (await reader.work.getWork(w.ref(key)))!,
    says: async (person, text) => ((await (await as(person, "POST", "", text)).json()) as { id: string }).id,
    edits: async (person, id, text) => void (await as(person, "PUT", `/${id}`, text)),
    deletes: (id) => { w.fake.comments[key] = w.fake.comments[key]!.filter((each) => each.id !== id); delete w.fake.commentProperties[id]; },
    describes,
    labelled,
    comments: () => (w.fake.comments[key] ?? []).map((each) => each.id),
  };
}
