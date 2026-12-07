// The board's and the console's warning about a private tracker beside a public code repository (decision 178). The decision is
// `publicCodeWarning` (`src/core/publicCode.ts`); this reads the two repositories' visibility, keeps what it read for a while, and
// keeps what a person put away. Nothing is derived that can be read again: the visibility is not stored, only the pairs put away.
// A visibility that could not be read is "unknown" and warns of nothing; it is read again sooner than one that was read.

import { pairKey, publicCodeWarning, trackerName } from "../core/publicCode.ts";
import type { Mode, Tracker } from "../core/publicCode.ts";
import type { Visibility } from "../model/types.ts";
import type { VisibilityReader } from "../hosts/github/visibility.ts";

/** What the board shows. */
export interface PublicCodeNotice {
  tracker: string;
  code: string;
  text: string;
}

export interface PublicCode {
  /** The notice, or null: none needed, put away, or not known. A repository made public later shows at the next look. */
  read(): Promise<PublicCodeNotice | null>;
  /** Puts the notice away for the tracker and code repository it is about now; any other pair still warns. */
  dismiss(): void;
  /** For setup, before anything is written: the words if this tracker were the project's, put away or not. Null when none. */
  before(tracker: Tracker): Promise<string | null>;
}

export interface PublicCodeDeps {
  /** The project's tracker as the settings have it now, or null (the meta branch is the tracker: nothing to warn of). */
  tracker: () => Tracker | null;
  /** The code repository as "owner/name", or null when the project's remote is not on GitHub. */
  code: () => string | null;
  mode: () => Mode;
  readVisibility: VisibilityReader;
  /** The text kept by `savePutAway` (a JSON list of pair keys), null for none. */
  loadPutAway: () => string | null;
  savePutAway: (value: string) => void;
  /** Milliseconds since the epoch. */
  now: () => number;
}

/** A repository whose visibility was read is read again after this; one that could not be, sooner (offline, a limit). */
export const LOOK_EVERY_MS = 60 * 60_000;
export const LOOK_AGAIN_UNKNOWN_MS = 10 * 60_000;

export function createPublicCode(deps: PublicCodeDeps): PublicCode {
  const looked = new Map<string, { at: number; visibility: Visibility }>();
  const visibilityOf = async (repo: string): Promise<Visibility> => {
    const key = repo.toLowerCase();
    const known = looked.get(key);
    if (known && deps.now() - known.at < (known.visibility === "unknown" ? LOOK_AGAIN_UNKNOWN_MS : LOOK_EVERY_MS)) return known.visibility;
    let visibility: Visibility;
    try {
      visibility = await deps.readVisibility(repo);
    } catch {
      visibility = "unknown";
    }
    looked.set(key, { at: deps.now(), visibility });
    return visibility;
  };
  const putAway = (): string[] => {
    try {
      const list: unknown = JSON.parse(deps.loadPutAway() ?? "[]");
      return Array.isArray(list) ? list.filter((each): each is string => typeof each === "string") : [];
    } catch {
      return [];
    }
  };
  /** A Jira project is never known to be public; a GitHub tracker is read, and not when it is the code repository (never a warning). */
  const warn = async (tracker: Tracker, code: string): Promise<string | undefined> => {
    if (tracker.kind === "github" && tracker.repo.toLowerCase() === code.toLowerCase()) return undefined;
    const codeVisibility = await visibilityOf(code);
    if (codeVisibility !== "public") return undefined;
    const trackerVisibility = tracker.kind === "github" ? await visibilityOf(tracker.repo) : "unknown";
    return publicCodeWarning({ tracker, trackerVisibility, code, codeVisibility, mode: deps.mode() });
  };
  return {
    async read() {
      const tracker = deps.tracker();
      const code = deps.code();
      if (!tracker || !code || putAway().includes(pairKey(tracker, code))) return null;
      const text = await warn(tracker, code);
      return text ? { tracker: trackerName(tracker), code, text } : null;
    },
    dismiss() {
      const tracker = deps.tracker();
      const code = deps.code();
      if (!tracker || !code) return;
      const key = pairKey(tracker, code);
      const list = putAway();
      if (!list.includes(key)) deps.savePutAway(JSON.stringify([...list, key]));
    },
    async before(tracker) {
      const code = deps.code();
      return code ? ((await warn(tracker, code)) ?? null) : null;
    },
  };
}
