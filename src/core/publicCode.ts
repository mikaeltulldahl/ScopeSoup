// The warning for a private tracker beside a public code repository (decision 178). Scope Soup's records of the tracker's issues are
// on the code repository's meta branch (decision 176), and its commits, branch names and pull requests carry text based on the issues:
// with a public code repository, anyone can read that. Only a warning: nothing is blocked. One pure decision; reading the visibility
// is `src/hosts/github/visibility.ts`.

/** Whether anyone may read a repository. "unknown": it could not be read, or the host is not GitHub. */
export type Visibility = "public" | "private" | "unknown";

/** Where the issues are. A Jira project is never known to be public. */
export type Tracker = { kind: "github"; repo: string } | { kind: "jira"; site: string; project: string };

/** Singleplayer keeps Scope Soup's records on this machine (decision 93); multiplayer pushes them with the meta branch. */
export type Mode = "singleplayer" | "multiplayer";

export interface PublicCodeCase {
  tracker: Tracker;
  trackerVisibility: Visibility;
  /** The code repository, "owner/name" on GitHub; null when it is not on GitHub (nothing is known of it). */
  code: string | null;
  codeVisibility: Visibility;
  mode: Mode;
}

/** The tracker as the warning names it. */
export function trackerName(tracker: Tracker): string {
  return tracker.kind === "github" ? `GitHub Issues of "${tracker.repo}"` : `Jira project "${tracker.project}" on "${tracker.site}"`;
}

/** The same repository for issues and code: never a warning. GitHub names are not case sensitive. */
function sameRepository(tracker: Tracker, code: string): boolean {
  return tracker.kind === "github" && tracker.repo.toLowerCase() === code.toLowerCase();
}

/** What a person puts away: one tracker with one code repository. A different pair warns again. */
export function pairKey(tracker: Tracker, code: string): string {
  return `${trackerName(tracker)} + ${code}`.toLowerCase();
}

/**
 * The warning's words, or undefined when there is none: only when the code repository is known to be public and the tracker is not
 * known to be public, and they are not the same repository. "unknown" for the code repository never warns.
 */
export function publicCodeWarning(input: PublicCodeCase): string | undefined {
  const { tracker, trackerVisibility, code, codeVisibility, mode } = input;
  if (code === null || codeVisibility !== "public" || trackerVisibility === "public" || sameRepository(tracker, code)) return undefined;
  const lead = `${trackerName(tracker)} ${trackerVisibility === "private" ? "is private" : "is not known to be public"}, but the code repository "${code}" is public.`;
  const reaches = mode === "multiplayer"
    ? `Scope Soup keeps its records of the issues (the log of what was done with agents' summaries, links, votes and claims) on the meta branch of "${code}", and its commits, branch names and pull requests carry text based on the issues. Anyone can read all of that.`
    : `The records stay on this machine, but the commits, branch names and pull requests Scope Soup sends to "${code}" carry text based on the issues. Anyone can read that.`;
  return `${lead} ${reaches}`;
}
