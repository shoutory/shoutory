import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { test } from "node:test";
import { judgeRoute, measureRoutes, openPortal, ROUTES } from "./api.mjs";

const IDS = { organization: "org-1", workspace: "ws-1" };

// Creating a post, registering a file and others answer 400 without a key. Creating an organization or a workspace takes
// one or none, and it becomes the row's id, so anything but a UUIDv7 is refused there.
test("the harness's call sends an Idempotency-Key with every write, and a caller's own one stands", async (t) => {
  const { call } = await import("../baseline/api-latency.mjs");
  const keys = [];
  t.mock.method(globalThis, "fetch", async (_url, { headers }) => {
    keys.push(headers["idempotency-key"]);
    return new Response('{"data":{}}');
  });
  await call("POST", "/api/v1/workspaces/w/posts", {}, "c");
  await call("POST", "/api/v1/workspaces/w/posts", {}, "c");
  await call("POST", "/api/v1/workspaces/w/posts", {}, "c", { "idempotency-key": "mine" });
  await call("GET", "/api/v1/workspaces/w/posts", undefined, "c");
  assert.match(String(keys[0]), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(keys[0], keys[1]);
  assert.deepEqual(keys.slice(2), ["mine", undefined]);
});

// A small server that answers every path at once. The time a call reports is the one its table gives, as the helper of the
// run reports the time it measured, so no judgement here depends on how busy this machine is.
async function serve(durations) {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.url);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ nonce: "n1", data: [] }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, cookie) => {
    const answer = await fetch(base + path, {
      method,
      headers: { cookie: cookie ?? "", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await answer.json();
    return { ms: durations[path.split("?")[0]] ?? 0, jar: ["k=1"], json };
  };
  return { call, seen, stop: () => server.close() };
}

test("the link is opened with the nonce the page answers inside its data envelope", async () => {
  const sent = [];
  const call = async (method, path, body, cookie) => {
    sent.push({ method, path, body, cookie });
    return path === "/api/portal/page"
      ? { jar: ["nonce=abc"], json: { data: { nonce: "n-from-page" } } }
      : { jar: ["device=1"], json: { data: {} } };
  };
  assert.equal(await openPortal({ call, link: "http://app.test/review#token=tok" }), "device=1");
  assert.deepEqual(sent[1].body, { token: "tok", nonce: "n-from-page", remember: false });
  assert.equal(sent[1].cookie, "nonce=abc");
});

const ctxOf = (call) => ({
  call,
  ids: IDS,
  now: () => Date.parse("2026-12-08T00:00:00Z"),
  signIn: () => call("POST", "/sign-in"),
  refill: () => undefined,
  portalCookie: "device=1",
});

test("a route whose answer takes 80 ms against a 50 ms bound is a miss, and a fast one passes", async () => {
  const site = await serve({ "/api/v1/workspaces": 80 });
  try {
    const rows = await measureRoutes(ctxOf(site.call), [
      { ...ROUTES.find((one) => one.name === "workspace list"), reads: 5, warmUps: 1 },
      { ...ROUTES.find((one) => one.name === "post list"), reads: 5, warmUps: 1 },
    ]);
    assert.deepEqual(
      rows.map((one) => [one.route, one.pass]),
      [
        ["workspace list", false],
        ["post list", true],
      ],
    );
  } finally {
    site.stop();
  }
});

test("a bound written 'under' misses at the bound and one written 'up to' passes at it", () => {
  const route = { name: "x", limitMs: 300 };
  assert.equal(judgeRoute(route, [300]).pass, false);
  assert.equal(judgeRoute({ ...route, inclusive: true }, [300]).pass, true);
  assert.equal(judgeRoute(route, []).pass, false);
});

test("the calendar read asks for 61 days from now, inside the 62 days the route allows", async () => {
  const site = await serve({});
  try {
    await measureRoutes(ctxOf(site.call), [
      { ...ROUTES.find((one) => one.name === "calendar range"), reads: 1, warmUps: 0 },
    ]);
    const query = new URLSearchParams(site.seen[0].split("?")[1]);
    const days = (Date.parse(query.get("to")) - Date.parse(query.get("from"))) / 86_400_000;
    assert.equal(days, 61);
  } finally {
    site.stop();
  }
});

test("opening a review link sends the page's nonce with the token and answers the cookies for the reads", async () => {
  const site = await serve({});
  try {
    const cookies = await openPortal({ call: site.call, link: "http://app.test/review#token=abc" });
    assert.equal(cookies, "k=1");
    assert.ok(site.seen.includes("/api/portal/page") && site.seen.includes("/api/portal/open"));
    await assert.rejects(openPortal({ call: site.call, link: "http://app.test/review" }), /no token/);
  } finally {
    site.stop();
  }
});
