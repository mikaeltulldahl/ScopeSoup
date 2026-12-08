// Scope Soup's app (decision 174): one address on this computer (http://127.0.0.1:4310) for every project, installable as a
// web app. It serves the app's page (web/app.html: a tab per project and a "+" tab), its manifest and icons, a small API under
// /app/api/, and each project's own board under /p/<slug>/, passed through to that project's server (src/app/supervisor.ts)
// with the prefix taken off. Requests keep their Host and Origin headers, so a project's server sees them as its own.
//
// Like the board's server it has no login: it listens on loopback only, refuses a Host header that is not a loopback name
// (a page on another site that points its own name at 127.0.0.1 is refused), and a POST from another origin.

import { existsSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer, get, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { serveStatic } from "../server/static.ts";
import { ICON_SVG, iconPng } from "./icon.ts";
import type { ProjectEntry } from "./projects.ts";
import { isSlug } from "./projects.ts";
import type { Supervisor } from "./supervisor.ts";

/** A switch of the app (Run on startup, the tray icon); null `unavailable` means it can be switched here. */
export interface StartupPort {
  /** Why it cannot be switched here (not Windows, no launcher), or null. */
  unavailable(): string | null;
  isOn(): boolean;
  /** On, but not working (the tray could not be started), and why. */
  problem?(): string | null;
  set(on: boolean): { ok: true } | { ok: false; error: string };
}

export interface AppServerOptions {
  supervisor: Supervisor;
  version: string;
  /** The built web app (`web/dist`). */
  staticDir?: string;
  /** Defaults to 4310. 0 picks a free port. */
  port?: number;
  /** Reads this machine's list again and starts the projects that are new on it. */
  refresh(): void;
  /** Runs the project of a config that may not be on the list. */
  addProject(configFile: string): ProjectEntry;
  /** Run on startup (the Startup folder's shortcut). */
  startup: StartupPort;
  /** The tray icon, off unless turned on; absent: there is none to switch. */
  tray?: StartupPort;
  /** Opens the app's window (the installed app's, else a browser tab); absent: nothing is opened. */
  openWindow?(): void;
  /** Why this machine's list of projects cannot be read now, or null. */
  listProblem?(): string | null;
  /** On "Quit Scope Soup": every project quits, then the app. */
  onQuit(): void;
}

export interface AppServer {
  start(): Promise<{ port: number; url: string }>;
  stop(): Promise<void>;
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

export const MANIFEST = {
  name: "Scope Soup",
  short_name: "Scope Soup",
  id: "/",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#1f262e",
  theme_color: "#1f262e",
  description: "Scope Soup's boards, a tab per project on this computer.",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
  ],
  launch_handler: { client_mode: "focus-existing" },
};

/**
 * The service worker: it changes no request but one, the app's own page, when nothing answers (Scope Soup is not running).
 * Then it shows how to start it. It keeps nothing.
 */
export const SERVICE_WORKER = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
const DOWN = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Scope Soup</title>'
  + '<style>body{font-family:system-ui,sans-serif;background:#1f262e;color:#e8e6e3;margin:0;display:grid;place-items:center;min-height:100vh}main{max-width:32em;padding:24px}code{background:#0006;padding:1px 5px;border-radius:4px}button{font:inherit;padding:6px 14px;border-radius:6px;border:1px solid #888;background:#c2571a;color:#fff;cursor:pointer}</style>'
  + '<main><h1>Scope Soup is not running</h1><p>Start it with <b>Start Scope Soup</b> in the Start menu, or run <code>scopesoup open</code> in a terminal. Then:</p>'
  + '<p><button onclick="location.reload()">Try again</button></p></main>';
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.mode !== "navigate" || url.origin !== self.location.origin || url.pathname !== "/") return;
  event.respondWith(fetch(event.request).catch(() => new Response(DOWN, { headers: { "Content-Type": "text/html; charset=utf-8" } })));
});
`;

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const name = hostHeader.toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "::1" || /^127(\.\d{1,3}){3}$/.test(name);
}

function sameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(body));
}

const sendError = (response: ServerResponse, status: number, code: string, message: string): void => sendJson(response, status, { error: { code, message } });

function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error("The body is too large."));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text === "") return resolve({});
      try {
        const parsed = JSON.parse(text) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) resolve(parsed as Record<string, unknown>);
        else reject(new Error("The body is not a JSON object."));
      } catch {
        reject(new Error("The body is not JSON."));
      }
    });
    request.on("error", reject);
  });
}

/** Passes the request to the project's server on `port` with `path`, and its answer back as it comes (event streams too). */
function proxy(request: IncomingMessage, response: ServerResponse, port: number, path: string): void {
  const upstream = httpRequest({ host: "127.0.0.1", port, method: request.method, path, headers: request.headers }, (answer) => {
    response.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(response);
    // The project's server ended in the middle (a restart, a crash): the board's side ends too, or its event stream would stay open in silence.
    answer.on("close", () => {
      if (!answer.complete) response.destroy();
    });
  });
  upstream.on("error", () => {
    if (response.headersSent) response.destroy();
    else sendError(response, 502, "PROJECT_DOWN", "This project's server does not answer.");
  });
  response.on("close", () => upstream.destroy());
  request.pipe(upstream);
}

export function createAppServer(options: AppServerOptions): AppServer {
  const { supervisor } = options;
  let server: Server | null = null;
  const icons = new Map<number, Buffer>();
  const icon = (size: number): Buffer => {
    if (!icons.has(size)) icons.set(size, iconPng(size));
    return icons.get(size)!;
  };

  // The tab the page was last asked to show (`scopesoup open`, the tray's Open), numbered so the page sees each ask once. The
  // numbers start at the app's start time, so a page left open across a restart of the app still sees the next ask as new.
  const firstShow = Date.now();
  let shown: { slug: string | null; n: number } | null = null;
  const switchOf = (port: StartupPort | undefined, missing: string) => {
    const why = port ? port.unavailable() : missing;
    const problem = port?.problem?.();
    return why || !port ? { available: false, why: why ?? missing } : { available: true, on: port.isOn(), ...(problem ? { problem } : {}) };
  };

  function status(): unknown {
    const unavailable = options.startup.unavailable();
    return {
      app: "scopesoup",
      version: options.version,
      projects: supervisor.list().map(({ slug, name, state, error, logFile, pid }) => ({ slug, name, state, ...(error ? { error } : {}), logFile, pid })),
      pid: process.pid,
      startup: unavailable ? { available: false, why: unavailable } : { available: true, on: options.startup.isOn() },
      tray: switchOf(options.tray, "There is no tray icon here."),
      ...(options.listProblem?.() ? { listProblem: options.listProblem() } : {}),
      ...(shown ? { shown } : {}),
    };
  }

  async function post(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try {
      body = await readJson(request);
    } catch (error) {
      return sendError(response, 400, "BAD_BODY", error instanceof Error ? error.message : String(error));
    }
    if (path === "/app/api/quit") {
      sendJson(response, 200, { quitting: true });
      options.onQuit();
      return;
    }
    if (path === "/app/api/open") {
      if (typeof body.config !== "string" || body.config.trim() === "") return sendError(response, 400, "BAD_FIELD", 'Give { "config": "<path to scopesoup.config.json>" }.');
      if (!existsSync(body.config)) return sendError(response, 404, "NO_CONFIG", `There is no config file ${body.config}.`);
      const entry = options.addProject(body.config);
      return sendJson(response, 200, { slug: entry.slug });
    }
    if (path === "/app/api/project") {
      const slug = typeof body.slug === "string" ? body.slug : "";
      const project = supervisor.list().find((each) => each.slug === slug);
      if (!project) return sendError(response, 404, "NO_PROJECT", `No project ${slug}.`);
      if (body.action === "start") {
        supervisor.start(slug);
        return sendJson(response, 200, { ok: true });
      }
      if (body.action === "quit") {
        await supervisor.quit(slug);
        return sendJson(response, 200, { ok: true });
      }
      return sendError(response, 400, "BAD_FIELD", 'Give { "slug": "...", "action": "start" | "quit" }.');
    }
    if (path === "/app/api/show") {
      // Shows the app: its window opened (or brought up) and, when a project is named, that project's tab.
      const slug = typeof body.slug === "string" && supervisor.list().some((each) => each.slug === body.slug) ? body.slug : null;
      shown = { slug, n: Math.max((shown?.n ?? 0) + 1, firstShow) };
      options.openWindow?.();
      return sendJson(response, 200, { shown });
    }
    if (path === "/app/api/tray") {
      if (typeof body.on !== "boolean") return sendError(response, 400, "BAD_FIELD", 'Give { "on": true | false }.');
      const why = options.tray ? options.tray.unavailable() : "There is no tray icon here.";
      if (why || !options.tray) return sendError(response, 409, "TRAY_UNAVAILABLE", why ?? "There is no tray icon here.");
      const done = options.tray.set(body.on);
      if (!done.ok) return sendError(response, 500, "TRAY_FAILED", done.error);
      return sendJson(response, 200, { on: options.tray.isOn() });
    }
    if (path === "/app/api/startup") {
      if (typeof body.on !== "boolean") return sendError(response, 400, "BAD_FIELD", 'Give { "on": true | false }.');
      const why = options.startup.unavailable();
      if (why) return sendError(response, 409, "STARTUP_UNAVAILABLE", why);
      const done = options.startup.set(body.on);
      if (!done.ok) return sendError(response, 500, "STARTUP_FAILED", done.error);
      return sendJson(response, 200, { on: options.startup.isOn() });
    }
    return sendError(response, 404, "NOT_FOUND", `No such endpoint: POST ${path}`);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!isLoopbackHost(request.headers.host)) {
      request.resume();
      return sendError(response, 403, "NOT_LOCAL", "Scope Soup's app answers only on 127.0.0.1 or localhost.");
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = request.method ?? "GET";

    const project = /^\/p\/([^/]+)(\/.*)?$/.exec(path);
    if (project) {
      const slug = project[1]!;
      if (!isSlug(slug)) return sendError(response, 404, "NO_PROJECT", "No such project.");
      if (project[2] === undefined) {
        response.writeHead(308, { Location: `/p/${slug}/${url.search}` });
        response.end();
        return;
      }
      const port = supervisor.portOf(slug);
      if (port === null) {
        request.resume();
        return sendError(response, 503, "PROJECT_DOWN", "This project's server is not running.");
      }
      return proxy(request, response, port, `${project[2]}${url.search}`);
    }

    if (path.startsWith("/app/api/")) {
      if (method === "POST") {
        if (!sameOrigin(request)) {
          request.resume();
          return sendError(response, 403, "CROSS_ORIGIN", "Requests from another origin are refused.");
        }
        return post(path, request, response);
      }
      if (method === "GET" && path === "/app/api/status") {
        options.refresh();
        return sendJson(response, 200, status());
      }
      // Run on startup alone, for the tray: `{ available, on }` or `{ available: false, why }`, nothing else to mistake it for.
      if (method === "GET" && path === "/app/api/startup") return sendJson(response, 200, switchOf(options.startup, "Run on startup cannot be switched here."));
      return sendError(response, 404, "NOT_FOUND", `No such endpoint: ${method} ${path}`);
    }

    if (method !== "GET" && method !== "HEAD") {
      request.resume();
      response.setHeader("Allow", "GET, HEAD");
      return sendError(response, 405, "METHOD_NOT_ALLOWED", `${method} is not supported.`);
    }
    const headOnly = method === "HEAD";
    const send = (type: string, body: string | Buffer, cache = "no-cache"): void => {
      response.writeHead(200, { "Content-Type": type, "Cache-Control": cache, "X-Content-Type-Options": "nosniff" });
      response.end(headOnly ? undefined : body);
    };
    if (path === "/manifest.webmanifest") return send("application/manifest+json; charset=utf-8", JSON.stringify(MANIFEST));
    if (path === "/icon.svg") return send("image/svg+xml", ICON_SVG);
    if (path === "/icon-192.png") return send("image/png", icon(192));
    if (path === "/icon-512.png") return send("image/png", icon(512));
    if (path === "/sw.js") return send("text/javascript; charset=utf-8", SERVICE_WORKER);
    if (options.staticDir) {
      if ((path === "/" || path === "/app.html") && (await serveStatic(options.staticDir, "/app.html", response, headOnly))) return;
      if (path.startsWith("/assets/") && (await serveStatic(options.staticDir, path, response, headOnly))) return;
    }
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end(options.staticDir ? "Not found.\n" : "Not found. Is the web app built? Run: pnpm web:build\n");
  }

  return {
    handle,
    start() {
      return new Promise((resolve, reject) => {
        const created = createServer((request, response) => {
          handle(request, response).catch((error: unknown) => {
            if (response.headersSent) response.destroy();
            else sendError(response, 500, "INTERNAL", error instanceof Error ? error.message : String(error));
          });
        });
        created.once("error", reject);
        created.listen(options.port ?? 4310, "127.0.0.1", () => {
          server = created;
          const { port } = created.address() as AddressInfo;
          resolve({ port, url: `http://127.0.0.1:${port}` });
        });
      });
    },
    stop() {
      const running = server;
      server = null;
      if (!running) return Promise.resolve();
      return new Promise((resolve) => {
        running.close(() => resolve());
        running.closeAllConnections();
      });
    },
  };
}

/** Asks each running project's server its name (`/api/health`), for the tab. */
export function learnNames(supervisor: Supervisor): void {
  for (const project of supervisor.list()) {
    if (project.state !== "running" || project.port === null) continue;
    const request = get({ host: "127.0.0.1", port: project.port, path: "/api/health", timeout: 3000 }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        try {
          const name = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { project?: { name?: unknown } }).project?.name;
          if (typeof name === "string") supervisor.setName(project.slug, name);
        } catch {
          // Not yet: asked again at the next round.
        }
      });
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => undefined);
  }
}
