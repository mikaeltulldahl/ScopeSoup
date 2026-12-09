// Whether a request comes from this machine's own pages: shared by a project's server and the app's.

import type { IncomingMessage } from "node:http";

/** An octet as browsers write it: 0 to 255, no leading zero. */
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const LOOPBACK_V4 = new RegExp(`^127(?:\\.${OCTET}){3}$`);
const loopbackName = (name: string): boolean => name === "localhost" || LOOPBACK_V4.test(name);

/** Whether an address to listen on is this machine's own (loopback): IPv6 with or without its brackets. */
export function isLoopback(host: string): boolean {
  const name = host.toLowerCase();
  return name === "::1" || name === "[::1]" || loopbackName(name);
}

/** Whether a request's Host header, with or without a port, names this machine's own address. */
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  const found = /^(?:(\[::1\])|([^:[\]]+))(?::\d+)?$/.exec(hostHeader?.toLowerCase() ?? "");
  return found !== null && (found[1] !== undefined || loopbackName(found[2]!));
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
