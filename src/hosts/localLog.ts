// A project whose host Scope Soup may not write to (`write: false`), in singleplayer (#551): the agents run, and the lines of the Items'
// logs are kept on this machine's own meta ref, which is never pushed. The host then has a write port that adds log lines and does
// nothing else, so whatever edits an Item, comments or closes finds no way to.

import type { Host } from "../ports/host.ts";

/** A meta branch host made with writes on, with all but its log lines off. */
export function logLinesOnly<T extends Host>(host: T): T {
  const { appendLog, appendLogs } = host.write ?? {};
  if (!appendLog || !appendLogs) throw new Error(`${host.info.id} keeps no log Scope Soup can write.`);
  return { ...host, info: host.info, write: { appendLog, appendLogs } };
}
