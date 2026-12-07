// The visibility reader, from fake responses only: public, private, and "unknown" for everything that is not a plain answer.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FAKE_API, fakeGitHub } from "./fakeFetch.ts";
import { createVisibilityReader } from "./visibility.ts";

const reader = (routes: Parameters<typeof fakeGitHub>[0], token: string | undefined = "t") => {
  const fake = fakeGitHub(routes);
  return { fake, read: createVisibilityReader({ token, apiUrl: FAKE_API, fetchImpl: fake.fetch }) };
};

test("the repository's `private` flag is the answer", async () => {
  const { read } = reader({ "/repos/harbour/tides": { body: { private: false } }, "/repos/harbour/issues": { body: { private: true } } });
  assert.equal(await read("harbour/tides"), "public");
  assert.equal(await read("harbour/issues"), "private");
});

test("404, 403, a rate limit, a server error and a missing flag are unknown", async () => {
  const { read } = reader({
    "/repos/harbour/forbidden": { status: 403, body: { message: "Resource not accessible" } },
    "/repos/harbour/limited": { status: 403, body: { message: "API rate limit exceeded" }, headers: { "retry-after": "60" } },
    "/repos/harbour/busy": { status: 429, body: { message: "slow down" } },
    "/repos/harbour/down": { status: 502, body: { message: "Bad Gateway" } },
    "/repos/harbour/flagless": { body: { name: "flagless" } },
  });
  for (const name of ["missing", "forbidden", "limited", "busy", "down", "flagless"]) assert.equal(await read(`harbour/${name}`), "unknown", name);
});

test("offline is unknown", async () => {
  const read = createVisibilityReader({ token: "t", apiUrl: FAKE_API, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  assert.equal(await read("harbour/tides"), "unknown");
});

test("the token goes only as the environment gave it, and without one nothing is sent", async () => {
  const seen: Record<string, string>[] = [];
  const base = fakeGitHub({ "/repos/harbour/tides": { body: { private: false } } });
  const fetchImpl: typeof base.fetch = (url, init) => {
    seen.push(init?.headers ?? {});
    return base.fetch(url, init);
  };
  await createVisibilityReader({ token: "from-env", apiUrl: FAKE_API, fetchImpl })("harbour/tides");
  await createVisibilityReader({ apiUrl: FAKE_API, fetchImpl })("harbour/tides");
  assert.equal(seen[0]?.Authorization, "Bearer from-env");
  assert.equal(seen[1] !== undefined && "Authorization" in seen[1], false);
});

test("a repeated read is a conditional request, answered 304", async () => {
  const { fake, read } = reader({ "/repos/harbour/tides": { body: { private: false } } });
  assert.equal(await read("harbour/tides"), "public");
  assert.equal(await read("harbour/tides"), "public");
  assert.deepEqual(fake.take(), ["200 /repos/harbour/tides", "304 /repos/harbour/tides"]);
});
