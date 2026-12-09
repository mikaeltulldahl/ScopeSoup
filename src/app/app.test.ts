// The app's parts with fakes: the project list and slugs, the supervisor over fake processes, the app's server over a fake
// project server, and the icon. src/app/app.slow.test.ts runs the real app with real project processes.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, test } from "node:test";
import { iconPng } from "./icon.ts";
import { isSlug, listedProjects, projectSlug, roundEntries } from "./projects.ts";
import { isLoopbackHost } from "../server/local.ts";
import { createAppServer, MANIFEST } from "./server.ts";
import type { StartupPort } from "./server.ts";
import { ABSENT_MS, childEnv, createSupervisor, listeningPort } from "./supervisor.ts";
import type { ChildHandle, Supervisor } from "./supervisor.ts";
import type { ServerSpec } from "../open.ts";
import { runsInApp } from "../offboard/cli.ts";

test("each project has its own slug, safe in a path, the same for the same config", () => {
  const a = projectSlug("C:/soup/Shop Front/scopesoup.config.json", "win32");
  assert.equal(a, projectSlug("c:\\SOUP\\shop front\\scopesoup.config.json", "win32"));
  assert.match(a, /^shop-front-[0-9a-f]{6}$/);
  assert.notEqual(a, projectSlug("C:/other/Shop Front/scopesoup.config.json", "win32"));
  assert.ok(isSlug(a));
  assert.equal(isSlug("../x"), false);
});

test("the projects are the list's configs, then the extra ones, each once", () => {
  const folder = mkdtempSync(join(tmpdir(), "scopesoup-app-list-"));
  try {
    const one = join(folder, "one", "scopesoup.config.json");
    const two = join(folder, "two", "scopesoup.config.json");
    const three = join(folder, "three", "scopesoup.config.json");
    for (const file of [one, two, three]) {
      mkdirSync(join(file, ".."));
      writeFileSync(file, "{}");
    }
    const gone = join(folder, "gone", "scopesoup.config.json");
    writeFileSync(join(folder, "configs.json"), JSON.stringify({ configs: [one, gone, two] }));
    assert.deepEqual(listedProjects(folder, [two, three]).entries.map((entry) => entry.folderName), ["one", "two", "three"], "a config file that is not there is left out");
    assert.deepEqual(listedProjects(null, [one]).entries.map((entry) => entry.configFile), [one]);
    // A list being written or broken is not an empty list: only the extra ones are named, with the problem.
    writeFileSync(join(folder, "configs.json"), '{"configs": [');
    const broken = listedProjects(folder, [three]);
    assert.deepEqual(broken.entries.map((entry) => entry.folderName), ["three"]);
    assert.ok(broken.problem?.includes("configs.json"));
    writeFileSync(join(folder, "configs.json"), JSON.stringify({ configs: "no" }));
    assert.ok(listedProjects(folder, [three]).problem);
    // The round then keeps every project already running, beside the extra one.
    assert.deepEqual(roundEntries(broken, [one, three]).map((entry) => entry.folderName), ["three", "one"]);
    assert.deepEqual(roundEntries({ entries: broken.entries, problem: null }, [one]).map((entry) => entry.folderName), ["three"], "a list that was read decides");
    // No list yet is an empty one.
    rmSync(join(folder, "configs.json"));
    assert.deepEqual(listedProjects(folder, [three]), { entries: [listedProjects(null, [three]).entries[0]], problem: null });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a project's process gets port 0 and its own config, never the app's settings", () => {
  const env = childEnv({ PATH: "p", SCOPESOUP_PORT: "4310", SCOPESOUP_DATA: "d", SCOPESOUP_CONFIG: "c", SCOPESOUP_APP_PORT: "1", SCOPESOUP_GITHUB_TOKEN: "t" });
  assert.deepEqual(env, { PATH: "p", SCOPESOUP_GITHUB_TOKEN: "t", SCOPESOUP_PORT: "0", SCOPESOUP_HOST: "127.0.0.1", SCOPESOUP_APP_CHILD: "1" });
  assert.equal(listeningPort("Scope Soup is listening on http://127.0.0.1:53121"), 53121);
  assert.equal(listeningPort("Scope Soup 0.10.6 (development checkout)."), null);
  assert.equal(listeningPort("agent said: Scope Soup is listening on http://127.0.0.1:1234"), null, "only the whole line");
  assert.equal(listeningPort("Scope Soup is listening on http://127.0.0.1:1234 and more"), null);
  assert.equal(childEnv({ SCOPESOUP_META_REPO: "r", SCOPESOUP_JIRA_TOKEN: "j" }).SCOPESOUP_JIRA_TOKEN, "j");
  assert.deepEqual(Object.keys(childEnv({ SCOPESOUP_META_REPO: "r", SCOPESOUP_META_WRITE: "1", SCOPESOUP_WRITE: "1", SCOPESOUP_URL: "u", SCOPESOUP_GITHUB_REPO: "o/n" })).sort(), ["SCOPESOUP_APP_CHILD", "SCOPESOUP_HOST", "SCOPESOUP_PORT"]);
});

/** A fake process: what it was sent, and buttons to make it print and end. */
function fakeChild(pid: number) {
  let output: (text: string) => void = () => undefined;
  let exit: (code: number | null) => void = () => undefined;
  const sent: string[] = [];
  let killed = false;
  const handle: ChildHandle = {
    pid,
    onOutput: (listener) => void (output = listener),
    onExit: (listener) => void (exit = listener),
    send: (text) => void sent.push(text),
    kill: () => void (killed = true),
  };
  return { handle, sent, print: (text: string) => output(text), end: (code: number | null) => exit(code), killed: () => killed };
}

function supervised() {
  const children: ReturnType<typeof fakeChild>[] = [];
  const specs: ServerSpec[] = [];
  const timers: (() => void)[] = [];
  const logs: string[] = [];
  const clock = { at: 0 };
  const supervisor = createSupervisor({
    spawn: (spec) => {
      specs.push(spec);
      const child = fakeChild(100 + children.length);
      children.push(child);
      return child.handle;
    },
    log: (_file, text) => void logs.push(text),
    spec: (configFile, logFile, dataDir, env) => ({ command: "node", args: [], cwd: ".", env: { ...env, SCOPESOUP_CONFIG: configFile, SCOPESOUP_DATA: dataDir }, logFile }),
    setTimer: (run) => {
      timers.push(run);
      return { cancel: () => undefined };
    },
    now: () => clock.at,
  }, {});
  return { supervisor, children, specs, timers, logs, clock };
}

const entries = listedProjects(null, ["/s/one/scopesoup.config.json", "/s/two/scopesoup.config.json"], process.platform, () => true).entries;

test("the supervisor starts each project once, reads its port from its output, and logs it", () => {
  const { supervisor, children, specs, logs } = supervised();
  supervisor.sync(entries);
  supervisor.sync(entries);
  assert.equal(children.length, 2);
  assert.notEqual(specs[0]!.env.SCOPESOUP_CONFIG, specs[1]!.env.SCOPESOUP_CONFIG);
  children[0]!.print("Scope Soup 1.0.\nScope Soup is listening on http://127.0.0.1:5001\n");
  children[1]!.print("Scope Soup is listening on http://127.0.0");
  children[1]!.print(".1:5002\r\n");
  assert.deepEqual(supervisor.list().map((each) => [each.state, each.port]), [["running", 5001], ["running", 5002]]);
  assert.equal(logs.length, 3);
  // A line like the port's while it runs (an agent's text) changes nothing.
  children[0]!.print("Scope Soup is listening on http://127.0.0.1:6666\nsomeone wrote: upgrade: stopping.\n");
  assert.equal(supervisor.portOf(entries[0]!.slug), 5001);
  // An upgrade: the old version stops, the launcher starts the new one on another port.
  children[0]!.print("upgrade: stopping.\n");
  assert.equal(supervisor.portOf(entries[0]!.slug), null);
  children[0]!.print("Scope Soup is listening on http://127.0.0.1:5003\n");
  assert.equal(supervisor.portOf(entries[0]!.slug), 5003);
});

test("one project that ends on its own is failed with its last lines, the other runs on, and it can be started again", () => {
  const { supervisor, children } = supervised();
  supervisor.sync(entries);
  children[1]!.print("Scope Soup is listening on http://127.0.0.1:5002\n");
  children[0]!.print("config.json: could not be read\n");
  children[0]!.end(1);
  const [one, two] = supervisor.list();
  assert.deepEqual([one!.state, two!.state], ["failed", "running"]);
  assert.match(one!.error ?? "", /code 1\. config\.json: could not be read/);
  assert.equal(supervisor.start(one!.slug), true);
  assert.equal(children.length, 3);
  assert.equal(supervisor.start(two!.slug), false);
});

test("quit sends each project \"quit\", waits for it to end, and kills only one that does not", async () => {
  const { supervisor, children, timers } = supervised();
  supervisor.sync(entries);
  const quitting = supervisor.quitAll();
  assert.deepEqual(children.map((child) => child.sent), [["quit\n"], ["quit\n"]]);
  assert.deepEqual(supervisor.list().map((each) => each.state), ["stopping", "stopping"]);
  children[0]!.end(0);
  // The second does not end: its timer fires.
  timers[1]!();
  assert.equal(children[1]!.killed(), true);
  assert.equal(children[0]!.killed(), false);
  children[1]!.end(null);
  await quitting;
  assert.deepEqual(supervisor.list().map((each) => each.state), ["stopped", "stopped"]);
});

test("a running project that left the list (offboarded) is quit, and forgotten once it has ended", () => {
  const { supervisor, children, clock } = supervised();
  supervisor.sync(entries);
  supervisor.sync(entries.slice(1));
  clock.at += 1000;
  supervisor.sync(entries.slice(1));
  assert.deepEqual(children[0]!.sent, [], "reads close together are not enough, however many");
  clock.at += ABSENT_MS;
  supervisor.sync(entries.slice(1));
  assert.deepEqual(children[0]!.sent, ["quit\n"], "quit once");
  assert.deepEqual(children[1]!.sent, []);
  assert.equal(supervisor.list()[0]!.state, "stopping");
  children[0]!.end(0);
  supervisor.sync(entries.slice(1));
  assert.deepEqual(supervisor.list().map((each) => each.slug), [entries[1]!.slug]);
});

test("a config deleted and written again between two reads is not taken for offboarding", () => {
  const { supervisor, children, clock } = supervised();
  supervisor.sync(entries);
  supervisor.sync(entries.slice(1));
  clock.at += ABSENT_MS - 1;
  supervisor.sync(entries);
  supervisor.sync(entries.slice(1));
  clock.at += ABSENT_MS - 1;
  supervisor.sync(entries);
  assert.deepEqual(children.map((child) => child.sent), [[], []]);
  assert.equal(children.length, 2);
});

test("a project quit for leaving the list starts again when it is back on it", () => {
  const { supervisor, children, clock } = supervised();
  supervisor.sync(entries);
  children[0]!.print("Scope Soup is listening on http://127.0.0.1:50001\n");
  supervisor.sync(entries.slice(1));
  clock.at += ABSENT_MS;
  supervisor.sync(entries.slice(1));
  assert.deepEqual(children[0]!.sent, ["quit\n"]);
  supervisor.sync(entries);
  assert.equal(children.length, 2, "not while it is still stopping");
  children[0]!.end(0);
  supervisor.sync(entries);
  assert.equal(children.length, 3, "started again");
  assert.equal(supervisor.list()[0]!.state, "starting");
});

/** The app's server over a fake project server, and what it was asked to do. */
async function withApp(run: (base: string, calls: { quit: number; added: string[]; seen: { url: string; host: string | undefined }[]; startup: boolean[]; tray: boolean[]; windows: number }, port: number) => Promise<void>, staticDir?: string): Promise<void> {
  const calls = { quit: 0, added: [] as string[], seen: [] as { url: string; host: string | undefined }[], startup: [] as boolean[], tray: [] as boolean[], windows: 0 };
  const project = createServer((req, res) => {
    calls.seen.push({ url: req.url ?? "", host: req.headers.host });
    if (req.url === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => res.end("data: two\n\n"), 50);
      return;
    }
    if (req.url === "/api/dies") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => res.destroy(), 50);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ path: req.url }));
  });
  await new Promise<void>((done) => project.listen(0, "127.0.0.1", done));
  const projectPort = (project.address() as AddressInfo).port;
  const fakeSupervisor: Supervisor = {
    sync: () => undefined,
    start: () => true,
    list: () => [
      { slug: "one-aaaaaa", configFile: "/s/one/c.json", name: "one", state: "running", port: projectPort, pid: 1, logFile: "/s/one/data/scopesoup.log" },
      { slug: "two-bbbbbb", configFile: "/s/two/c.json", name: "two", state: "failed", port: null, pid: null, error: "It ended with code 1.", logFile: "/s/two/data/scopesoup.log" },
    ],
    portOf: (slug) => (slug === "one-aaaaaa" ? projectPort : null),
    setName: () => undefined,
    quit: async () => undefined,
    quitAll: async () => undefined,
  };
  let on = false;
  const startup: StartupPort = { unavailable: () => null, isOn: () => on, set: (value) => { calls.startup.push(value); on = value; return { ok: true }; } };
  const app = createAppServer({
    supervisor: fakeSupervisor, version: "9.9.9", port: 0, refresh: () => undefined, startup,
    tray: { unavailable: () => null, isOn: () => calls.tray.at(-1) === true, set: (value) => { calls.tray.push(value); return { ok: true }; } },
    openWindow: () => void calls.windows++,
    addProject: (config) => { calls.added.push(config); return { slug: "three-cccccc", configFile: config, folderName: "three" }; },
    onQuit: () => void calls.quit++,
    ...(staticDir ? { staticDir } : {}),
  });
  const { url } = await app.start();
  try {
    await run(url, calls, projectPort);
  } finally {
    await app.stop();
    project.closeAllConnections();
    await new Promise((done) => project.close(done));
  }
}

function call(base: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const sent = request(`${base}${path}`, { method: init.method ?? "GET", headers: init.headers ?? {} }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    sent.on("error", reject);
    sent.end(init.body);
  });
}

describe("the app's server", { concurrency: 4 }, () => {
  test("a project's board is passed through under /p/<slug>/, with the prefix off and the app's Host kept", () => withApp(async (base, calls) => {
    const got = await call(base, "/p/one-aaaaaa/api/board?x=1");
    assert.equal(got.status, 200);
    assert.deepEqual(JSON.parse(got.body), { path: "/api/board?x=1" });
    assert.equal(calls.seen[0]!.host, new URL(base).host);
    const bare = await call(base, "/p/one-aaaaaa");
    assert.deepEqual([bare.status, bare.headers.location], [308, "/p/one-aaaaaa/"]);
    assert.equal((await call(base, "/p/two-bbbbbb/api/board")).status, 503);
    assert.equal((await call(base, "/p/..%2f/api/board")).status, 404);
  }));

  test("an event stream comes through as it is written", () => withApp(async (base) => {
    const got = await call(base, "/p/one-aaaaaa/api/events");
    assert.equal(got.headers["content-type"], "text/event-stream");
    assert.equal(got.body, "data: one\n\ndata: two\n\n");
  }));

  test("an event stream whose server ends in the middle ends for the board too, so it connects again", () => withApp(async (base) => {
    const end = await Promise.race([
      call(base, "/p/one-aaaaaa/api/dies").then(() => "complete", () => "broken off"),
      new Promise((done) => setTimeout(() => done("still open"), 2000)),
    ]);
    assert.equal(end, "broken off");
  }));

  test("the status names the app and each project's state, never its port", () => withApp(async (base) => {
    const status = JSON.parse((await call(base, "/app/api/status")).body) as { app: string; version: string; projects: { slug: string; state: string; port?: number; error?: string }[]; startup: unknown };
    assert.equal(status.app, "scopesoup");
    assert.equal(status.version, "9.9.9");
    assert.deepEqual(status.projects.map((each) => [each.slug, each.state, each.port]), [["one-aaaaaa", "running", undefined], ["two-bbbbbb", "failed", undefined]]);
    assert.equal(status.projects[1]!.error, "It ended with code 1.");
    assert.deepEqual(status.startup, { available: true, on: false });
  }));

  test("open takes a config that is there and answers its slug, refuses one that is not; quit answers, then quits", () => withApp(async (base, calls) => {
    const folder = mkdtempSync(join(tmpdir(), "scopesoup-app-open-"));
    const config = join(folder, "scopesoup.config.json");
    writeFileSync(config, "{}");
    try {
      const opened = await call(base, "/app/api/open", { method: "POST", body: JSON.stringify({ config }) });
      assert.deepEqual(JSON.parse(opened.body), { slug: "three-cccccc" });
      const missing = await call(base, "/app/api/open", { method: "POST", body: JSON.stringify({ config: join(folder, "none.json") }) });
      assert.equal(missing.status, 404);
      assert.deepEqual(calls.added, [config]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    assert.equal((await call(base, "/app/api/quit", { method: "POST", headers: { Origin: base } })).status, 200);
    assert.equal(calls.quit, 1);
  }));

  test("the tray icon is off until turned on, and Open shows the app's window on the tab asked for", () => {
    const before = Date.now();
    return withApp(async (base, calls) => {
    const status = async () => JSON.parse((await call(base, "/app/api/status")).body) as { tray: unknown; shown?: { slug: string | null; n: number } };
    assert.deepEqual((await status()).tray, { available: true, on: false });
    assert.deepEqual(JSON.parse((await call(base, "/app/api/tray", { method: "POST", body: '{"on":true}' })).body), { on: true });
    assert.deepEqual((await status()).tray, { available: true, on: true });
    assert.equal((await call(base, "/app/api/tray", { method: "POST", body: "{}" })).status, 400);
    assert.equal((await status()).shown, undefined);
    await call(base, "/app/api/show", { method: "POST", body: '{"slug":"two-bbbbbb"}' });
    const first = (await status()).shown!;
    assert.equal(first.slug, "two-bbbbbb");
    assert.ok(first.n >= before, "counted from the app's start, so a page open across a restart sees it as new");
    await call(base, "/app/api/show", { method: "POST", body: '{"slug":"not-a-project"}' });
    assert.deepEqual((await status()).shown, { slug: null, n: first.n + 1 });
    assert.equal(calls.windows, 2);
    });
  });

  test("Run on startup is switched on and off", () => withApp(async (base, calls) => {
    // The tray reads this alone: the status also has the tray's own "on", which says nothing about Run on startup.
    await call(base, "/app/api/tray", { method: "POST", body: '{"on":true}' });
    assert.deepEqual(JSON.parse((await call(base, "/app/api/startup")).body), { available: true, on: false });
    assert.deepEqual(JSON.parse((await call(base, "/app/api/startup", { method: "POST", body: '{"on":true}' })).body), { on: true });
    assert.deepEqual(JSON.parse((await call(base, "/app/api/startup", { method: "POST", body: '{"on":false}' })).body), { on: false });
    assert.deepEqual(calls.startup, [true, false]);
    assert.equal((await call(base, "/app/api/startup", { method: "POST", body: '{"on":"yes"}' })).status, 400);
  }));

  test("a POST from another origin and a Host that is not loopback are refused", () => withApp(async (base, calls) => {
    assert.equal((await call(base, "/app/api/quit", { method: "POST", headers: { Origin: "http://evil.example" } })).status, 403);
    assert.equal((await call(base, "/app/api/status", { headers: { Host: "evil.example:4310" } })).status, 403);
    assert.equal((await call(base, "/p/one-aaaaaa/api/board", { headers: { Host: "evil.example" } })).status, 403);
    assert.equal(calls.quit, 0);
    assert.equal(calls.seen.length, 0);
    assert.ok(isLoopbackHost("localhost:4310") && isLoopbackHost("[::1]:4310") && !isLoopbackHost("127.0.0.1.evil.example"));
  }));

  test("the page, manifest, icons and service worker of an installable app", () => {
    const dist = mkdtempSync(join(tmpdir(), "scopesoup-app-dist-"));
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "app.html"), "<!doctype html><title>app</title>");
    writeFileSync(join(dist, "assets", "app-1.js"), "1");
    return withApp(async (base) => {
      assert.match((await call(base, "/")).body, /<title>app<\/title>/);
      assert.equal((await call(base, "/assets/app-1.js")).body, "1");
      assert.equal((await call(base, "/assets/none.js")).status, 404);
      const manifest = await call(base, "/manifest.webmanifest");
      assert.match(String(manifest.headers["content-type"]), /application\/manifest\+json/);
      const parsed = JSON.parse(manifest.body) as typeof MANIFEST;
      assert.deepEqual([parsed.display, parsed.start_url, parsed.icons.map((icon) => icon.sizes)], ["standalone", "/", ["192x192", "512x512", "any"]]);
      const png = await new Promise<Buffer>((resolve, reject) => {
        request(`${base}/icon-192.png`, (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => resolve(Buffer.concat(chunks)));
        }).on("error", reject).end();
      });
      assert.equal(png.readUInt32BE(16), 192);
      assert.match((await call(base, "/sw.js")).body, /addEventListener\("fetch"/);
    }, dist).finally(() => rmSync(dist, { recursive: true, force: true }));
  });
});

test("the icon is a PNG of the size asked, opaque in the middle and clear in the corner", () => {
  const png = iconPng(48);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [48, 48]);
  const idatAt = png.indexOf("IDAT");
  const rows = inflateSync(png.subarray(idatAt + 4, idatAt + 4 + png.readUInt32BE(idatAt - 4)));
  const alpha = (x: number, y: number) => rows[y * (48 * 4 + 1) + 1 + x * 4 + 3];
  assert.equal(alpha(24, 24), 255);
  assert.equal(alpha(0, 0), 0);
});

test("offboarding sees a project the app runs, by its slug, and not one that ended or another project", async () => {
  const config = "/s/one/scopesoup.config.json";
  const answer = (projects: { slug: string; state: string }[]): typeof fetch => (async () => new Response(JSON.stringify({ app: "scopesoup", projects }))) as unknown as typeof fetch;
  assert.equal(await runsInApp(config, "http://x", answer([{ slug: projectSlug(config), state: "running" }])), true);
  assert.equal(await runsInApp(config, "http://x", answer([{ slug: projectSlug(config), state: "stopped" }])), false);
  assert.equal(await runsInApp(config, "http://x", answer([{ slug: projectSlug("/s/two/scopesoup.config.json"), state: "running" }])), false);
  assert.equal(await runsInApp(config, "http://x", (async () => { throw new Error("down"); }) as unknown as typeof fetch), false);
});
