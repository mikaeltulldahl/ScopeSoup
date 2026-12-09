// Whether a request comes from this machine's own pages: shared by a project's server and the app's.

import type { IncomingMessage } from "node:http";

/** Whether an address or name is this machine's own (loopback). */
export function isLoopback(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "::1" || /^127(\.\d{1,3}){3}$/.test(name);
}

/** Whether a request's Host header, with or without a port, names this machine's own address. */
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  return hostHeader !== undefined && isLoopback(hostHeader.replace(/:\d+$/, ""));
}

/**
 * Whether the browser says a page other than this server's made the request: another site, or another port of this machine
 * (`same-site`). A typed address says `none`; browsers say it on loopback and https, programs never.
 */
export function isCrossSite(request: IncomingMessage): boolean {
  const site = request.headers["sec-fetch-site"];
  return site !== undefined && site !== "same-origin" && site !== "none";
}

/** Whether a request comes from a page of this server, or from no page: a page on another site must not be able to pause the tool through a person's browser. */
export function sameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}
