// For tests: a git remote on this machine that takes every connection and never says a word, as a hung network does.

import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import type { Reach } from "./reach.ts";

/** `url` is git's own protocol, where git measures no silence; `http` is the same server. `close` ends its connections too. */
export async function silentRemote(): Promise<{ url: string; http: string; close: () => void }> {
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => undefined);
    socket.resume();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const at = `127.0.0.1:${(server.address() as AddressInfo).port}/x`;
  return { url: `git://${at}`, http: `http://${at}`, close: () => { server.close(); for (const socket of open) socket.destroy(); } };
}

/**
 * `reach`, with the commands it ran and the questions it asked beside them. Counted here, not as connections: on a loaded machine a git
 * may be ended before it connects. A question is over when its promise is, and what it means for the pause is known then.
 */
export function counted(reach: Reach): { reach: Reach; commands: () => number; questions: Promise<boolean>[] } {
  let commands = 0;
  const questions: Promise<boolean>[] = [];
  return {
    reach: { ...reach, guard: (asked, probe, run) => reach.guard(asked, () => questions[questions.push(probe()) - 1]!, () => (commands++, run())) },
    commands: () => commands,
    questions,
  };
}
