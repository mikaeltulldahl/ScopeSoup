// Which requests the server of a project answers at all: by the name they were sent to, on every kind of path, directly and
// through the app.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { createAppServer } from "../app/server.ts";
import type { AppServer } from "../app/server.ts";
import type { Supervisor } from "../app/supervisor.ts";
import { openStore } from "../store/store.ts";
import type { Store } from "../store/store.ts";
import { isLoopback, isLoopbackHost } from "./local.ts";
import { createServer } from "./server.ts";
import type { ScopeSoupServer } from "./server.ts";

let store: Store;
let dir: string;
let project: ScopeSoupServer;
let lan: ScopeSoupServer;
let app: AppServer;
let projectPort = 0;
let lanPort = 0;
let appPort = 0;
let refreshes = 0;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "scopesoup-local-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>board</title>");
  writeFileSync(join(dir, "app.html"), "<!doctype html><title>app</title>");
  writeFileSync(join(dir, "assets", "app-abc.js"), "console.log(1)");
  store = openStore(":memory:");
  project = createServer({ store, staticDir: dir, port: 0, onRefresh: () => refreshes++ });
  projectPort = (await project.start()).port;
  lan = createServer({ store, staticDir: dir, port: 0, allowLan: true });
  lanPort = (await lan.start()).port;
  const supervisor: Supervisor = {
    sync: () => undefined, start: () => true, portOf: (slug) => (slug === "one-aaaaaa" ? projectPort : null), setName: () => undefined, quit: async () => undefined, quitAll: async () => undefined,
    list: () => [{ slug: "one-aaaaaa", configFile: "/s/one/c.json", name: "one", state: "running", port: projectPort, pid: 1, logFile: "/s/one/data/scopesoup.log" }],
  };
  app = createAppServer({
    supervisor, version: "9.9.9", port: 0, staticDir: dir, refresh: () => undefined, onQuit: () => undefined,
    startup: { unavailable: () => "not here", isOn: () => false, set: () => ({ ok: true }) },
    addProject: (configFile) => ({ slug: "one-aaaaaa", configFile, folderName: "one" }),
  });
  appPort = (await app.start()).port;
});

after(async () => {
  await Promise.all([app.stop(), project.stop(), lan.stop()]);
  store.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** One request to 127.0.0.1:`port`; resolves when the headers are in, so an event stream does not hold it. */
function ask(port: number, path: string, headers: Record<string, string>, method = "GET"): Promise<{ status: number; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (response) => {
      resolve({ status: response.statusCode ?? 0, headers: response.headers });
      response.destroy();
    });
    sent.on("error", reject);
    sent.end();
  });
}

const PATHS = ["/", "/queue", "/assets/app-abc.js", "/media/demo:work:1/a.png", "/api/board", "/api/health", "/api/events"];

describe("which Host a server answers", { concurrency: 4 }, () => {
  test("the names of this machine's own address, with and without a port", () => {
    for (const name of ["localhost", "LOCALHOST:4310", "127.0.0.1", "127.0.0.1:4310", "[::1]", "[::1]:4310"]) assert.equal(isLoopbackHost(name), true, name);
    for (const name of [undefined, "", "elsewhere.example", "elsewhere.example:4310", "127.0.0.1.elsewhere.example", "localhost.elsewhere.example", "192.0.2.7:4310", "0.0.0.0"]) assert.equal(isLoopbackHost(name), false, String(name));
    // Brackets go around an IPv6 address only, and as a pair; an IPv4 address is written as browsers write it.
    for (const name of ["::1", "::1:4310", "localhost]", "[localhost", "[localhost]", "[127.0.0.1]", "[::1", "::1]", "127.0.0.999", "127.256.0.1", "127.000.000.001", "127.0.0.01", "127.0.0.1:"]) assert.equal(isLoopbackHost(name), false, name);
    // The address to listen on is written without a port, and IPv6 with or without brackets.
    for (const host of ["::1", "[::1]", "127.255.255.254"]) assert.equal(isLoopback(host), true, host);
    for (const host of ["[::1", "localhost]", "[127.0.0.1]", "127.0.0.999", "127.000.000.001"]) assert.equal(isLoopback(host), false, host);
  });

  test("a project's server refuses any other name on every path, before anything is done", async () => {
    const port = projectPort;
    for (const path of PATHS) assert.equal((await ask(port, path, { Host: `elsewhere.example:${port}` })).status, 403, path);
    const origin = { Host: `elsewhere.example:${port}`, Origin: `http://elsewhere.example:${port}` };
    assert.equal((await ask(port, "/api/refresh", origin, "POST")).status, 403);
    assert.equal(refreshes, 0);
  });

  test("it answers on localhost, 127.0.0.1 and [::1], and through the app on each", async () => {
    for (const name of ["localhost", "127.0.0.1", "[::1]"]) {
      for (const path of ["/", "/api/board", "/api/events"]) {
        assert.equal((await ask(projectPort, path, { Host: `${name}:${projectPort}` })).status, 200, `${name} ${path}`);
        assert.equal((await ask(appPort, `/p/one-aaaaaa${path}`, { Host: `${name}:${appPort}` })).status, 200, `the app, ${name} ${path}`);
      }
      const at = `${name}:${appPort}`;
      assert.equal((await ask(appPort, "/p/one-aaaaaa/api/refresh", { Host: at, Origin: `http://${at}` }, "POST")).status, 202, at);
    }
  });

  test("with allowLan any name is answered, and a POST from another origin is still refused", async () => {
    assert.equal((await ask(lanPort, "/api/board", { Host: "desk.example:4310" })).status, 200);
    assert.equal((await ask(lanPort, "/api/refresh", { Host: "desk.example:4310", Origin: "http://elsewhere.example" }, "POST")).status, 403);
  });
});

describe("which pages may frame a board", { concurrency: 4 }, () => {
  test("only a page of the same address: the app's, whose frame has the board under /p/<slug>/ of its own", async () => {
    const policy = async (port: number, path: string) => (await ask(port, path, { Host: `127.0.0.1:${port}` })).headers["content-security-policy"];
    for (const path of ["/", "/queue"]) assert.equal(await policy(projectPort, path), "frame-ancestors 'self'", path);
    for (const path of ["/", "/p/one-aaaaaa/"]) assert.equal(await policy(appPort, path), "frame-ancestors 'self'", `the app, ${path}`);
  });
});

describe("what a page of another site may ask", { concurrency: 4 }, () => {
  test("nothing of the API, read or write, directly or through the app; a link to the board still opens it", async () => {
    const from = async (site: string | undefined, port: number, path: string) => (await ask(port, path, { Host: `127.0.0.1:${port}`, ...(site ? { "Sec-Fetch-Site": site } : {}) })).status;
    // A page of another port on this machine is "same-site": refused as well.
    for (const site of ["cross-site", "same-site", "unknown"]) {
      for (const path of ["/api/board", "/api/events", "/api/public-code", "/api/branch-protection", "/api/item/branch?id=A-1"]) {
        assert.equal(await from(site, projectPort, path), 403, `${site} ${path}`);
        assert.equal(await from(site, appPort, `/p/one-aaaaaa${path}`), 403, `the app, ${site} ${path}`);
      }
      assert.equal(await from(site, appPort, "/app/api/status"), 403, site);
    }
    // The board's own requests, an address typed in, and a program that is no browser.
    for (const site of ["same-origin", "none", undefined]) {
      assert.equal(await from(site, projectPort, "/api/board"), 200, site);
      assert.equal(await from(site, appPort, "/p/one-aaaaaa/api/board"), 200, site);
      assert.equal(await from(site, appPort, "/app/api/status"), 200, site);
    }
    // A refused POST's body is read to its end, so the connection serves the next request.
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const post = (headers: Record<string, string>, body: string) => new Promise<number>((resolve, reject) => {
      const sent = request({ host: "127.0.0.1", port: projectPort, path: "/api/refresh", method: "POST", agent, headers: { Host: `127.0.0.1:${projectPort}`, "Content-Type": "application/json", ...headers } }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode ?? 0));
      });
      sent.on("error", reject);
      sent.end(body);
    });
    try {
      const before = refreshes;
      assert.equal(await post({ "Sec-Fetch-Site": "cross-site" }, JSON.stringify({ pad: "x".repeat(1 << 20) })), 403);
      assert.equal(await post({}, "{}"), 202);
      assert.equal(refreshes, before + 1);
    } finally {
      agent.destroy();
    }
    for (const [port, path] of [[projectPort, "/"], [appPort, "/"], [appPort, "/p/one-aaaaaa/"]] as const) assert.equal(await from("cross-site", port, path), 200, path);
  });
});
