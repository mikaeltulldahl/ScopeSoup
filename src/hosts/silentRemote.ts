// For tests: a git remote on this machine that takes every connection and never says a word, as a hung network does.

import { createServer } from "node:net";
import type { AddressInfo } from "node:net";

/** `url` is git's own protocol, where git measures no silence; `http` is the same server. `asked`: how many connections it took. */
export async function silentRemote(): Promise<{ url: string; http: string; asked: () => number; close: () => void }> {
  let asked = 0;
  const server = createServer((socket) => {
    asked++;
    socket.on("error", () => undefined);
    socket.resume();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const at = `127.0.0.1:${(server.address() as AddressInfo).port}/x`;
  return { url: `git://${at}`, http: `http://${at}`, asked: () => asked, close: () => void server.close() };
}
