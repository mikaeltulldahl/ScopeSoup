// Where this board's server is: at the root when the board is opened on its own server, or under `/p/<slug>` when the app
// (decision 174, src/app/server.ts) shows it in a project's tab. Every request and every key kept in this browser goes
// through here, so boards of several projects on the app's one address never mix.

/** `/p/<slug>` for a board in the app, "" for a board on its own server. */
export function basePath(pathname: string): string {
  return /^\/p\/[a-z0-9-]{1,64}(?=\/|$)/.exec(pathname)?.[0] ?? "";
}

export const BASE = basePath((globalThis as { location?: { pathname: string } }).location?.pathname ?? "/");

/** The board is in a tab of the app (under /p/<slug>, in its frame), whose top bar shows the logo and who you are; opened on its own at /p/<slug>/ it keeps its own. */
export const IN_APP = BASE !== "" && inFrame((globalThis as { window?: { top: unknown; self: unknown } }).window);

/** Whether the page is in a frame (another page holds it). */
export function inFrame(page: { top: unknown; self: unknown } | undefined): boolean {
  try {
    return page !== undefined && page.top !== page.self;
  } catch {
    return true; // a frame of another origin cannot be read: it is one
  }
}

/** A server path (`/api/...`, `/media/...`) as this board reaches it. */
export const at = (path: string, base: string = BASE): string => `${base}${path}`;

/** A key in this browser's storage, of this project's board only. */
export const storageKey = (key: string, base: string = BASE): string => (base ? `${base} ${key}` : key);

/** The board's own script named in a page (`assets/index-<hash>.js`): which build it is. None on the dev server's page. */
export function boardBuild(html: string): string | undefined {
  return /assets\/index-[\w-]+\.js/.exec(html)?.[0];
}

/**
 * Whether a page should load again after its server came back: the server now serves another build than the one the page runs
 * (restarted on newer code). The version alone does not tell: a checkout keeps its version from commit to commit.
 */
export function newerBuild(running: string | undefined, served: string | undefined): boolean {
  return running !== undefined && served !== undefined && running !== served;
}
