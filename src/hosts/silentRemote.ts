// For tests: a git remote on this machine that takes every connection and never says a word, as a hung network does.

import { createServer } from "node:net";
import type { AddressInfo } from "node:net";

/** `asked`: how many connections it took. */
export async function silentRemote(): Promise<{ url: string; asked: () => number; close: () => void }> {
  let asked = 0;
  const server = createServer((socket) => {
    asked++;
    socket.on("error", () => undefined);
    socket.resume();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `git://127.0.0.1:${(server.address() as AddressInfo).port}/x`, asked: () => asked, close: () => void server.close() };
}
