import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { test } from "node:test";
import { judgeWrite, measureWrites, WRITE_RUNS, WRITES, writeRow } from "./api.mjs";
import { exchange } from "./stress-cases-c.mjs";
import { publicName } from "./stress-world.mjs";
import { lagRow, liftDailyCap, probeRow } from "./writes.mjs";

const run = (times, errors = 0) => ({ times, errors });

test("the world of a started stack carries the public name a write is sent under", async () => {
  const server = createServer((request, response) => response.end(request.headers.host));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const world = { ...publicName("https://app.test:8443"), port: server.address().port };
    const answer = await exchange(world, { path: "/" });
    assert.deepEqual([answer.status, answer.text], [200, "app.test:8443"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("five runs of a write are judged by the median of their p95s, with the range and the errors", () => {
  const judged = judgeWrite("validate post", [run([10, 50]), run([20]), run([30]), run([40]), run([60], 2)]);
  assert.deepEqual(judged, {
    route: "validate post",
    runs: 5,
    n: 6,
    errors: 2,
    p95: 40,
    min: 20,
    max: 60,
    limitMs: 300,
    // Under the limit, and still not passed: two calls were never answered as asked.
    pass: false,
  });
  assert.equal(judgeWrite("validate post", [run([10])]).pass, true);
});

test("a write over the limit is a finding and never a miss, and one with no answer has no figure", () => {
  const slow = writeRow(judgeWrite("validate post", [run([400]), run([500]), run([600])]));
  assert.deepEqual(slow, {
    name: "write validate post p95, median of 3 runs",
    value: 500,
    limit: 300,
    unit: "ms",
    pass: false,
    finding: true,
    note: "runs from 400 to 600 ms; 0 errors in 3 calls",
  });
  const none = writeRow(judgeWrite("search", [run([], 3)]));
  assert.deepEqual(
    [none.value, none.pass, none.note],
    [null, false, "no call was answered; 3 errors in 3 calls"],
  );
});

test("each run starts on emptied rate limits, what a call needs is made untimed and a refusal is not a time", async () => {
  const sent = [];
  let resets = 0;
  const ctx = {
    reset: async () => {
      resets += 1;
    },
    send: async (request) => {
      sent.push(request.path);
      return { status: request.path === "/refused" ? 429 : 200, ms: 7 };
    },
  };
  const write = {
    name: "sample",
    prepare: async (_ctx, at) => (at === 1 ? null : at),
    request: (_ctx, _made, at) => ({ path: at === 0 ? "/refused" : "/taken" }),
    ok: (answer) => answer.status === 200,
  };
  const [judged] = await measureWrites(ctx, [write], { calls: 2 });
  assert.equal(resets, WRITE_RUNS);
  assert.equal(sent.length, 2 * WRITE_RUNS - 1, "a call whose preparation failed is not sent");
  assert.deepEqual([judged.n, judged.errors, judged.p95], [2 * WRITE_RUNS - 2, 2, 7]);
});

const WORLD = {
  write: { workspace: "w1", channel: "c1", key: "write-key-1" },
  search: { key: "read-key-1" },
};
const asked = (name, made, at = 0) => {
  const request = WRITES.find((one) => one.name === name).request(WORLD, made, at);
  return { ...request, body: JSON.parse(request.body) };
};

test("the four writes are what a client of the API and of MCP sends", () => {
  assert.deepEqual(
    WRITES.map((one) => one.name),
    ["validate post", "create post with an idempotency key", "schedule_post over MCP", "search over MCP"],
  );
  assert.equal(asked("validate post").path, "/api/v1/workspaces/w1/posts/validate");
  const create = asked("create post with an idempotency key");
  assert.equal(create.path, "/api/v1/workspaces/w1/posts");
  assert.equal(create.headers.authorization, "Bearer write-key-1");
  assert.ok(create.headers["idempotency-key"].length > 0);
  assert.equal(create.body.draft.variants[0].channel_id, "c1");
  const schedule = asked("schedule_post over MCP", "post-1", 25);
  assert.equal(schedule.path, "/mcp");
  assert.deepEqual(
    [
      schedule.body.params.name,
      schedule.body.params.arguments.post_id,
      schedule.body.params.arguments.timezone,
    ],
    ["schedule_post", "post-1", "UTC"],
  );
  assert.match(schedule.body.params.arguments.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d$/);
  assert.match(schedule.body.params.arguments.idempotency_key, /^[\x21-\x7e]{1,200}$/);
  assert.equal(asked("search over MCP").headers.authorization, "Bearer read-key-1");
});

test("a tool call counts only when the tool did what was asked", () => {
  const { ok } = WRITES.find((one) => one.name === "schedule_post over MCP");
  const answered = (text, status = 200) => ok({ status, text });
  assert.equal(answered('{"result":{"structuredContent":{"outcome":"scheduled"}}}'), true);
  assert.equal(answered('{"result":{"structuredContent":{"outcome":"refused"}}}'), false);
  assert.equal(answered('{"error":{"code":-32602}}'), false);
  assert.equal(answered("", 429), false);
});

test("the delivery lag has no limit, and a delivery that was never tried is an error", () => {
  assert.deepEqual(lagRow(judgeWrite("outbox to first delivery attempt", [run([900]), run([1100], 1)])), {
    name: "write outbox to first delivery attempt p95, median of 2 runs",
    value: 1000,
    unit: "ms",
    info: true,
    pass: true,
    note: "runs from 900 to 1100 ms; 1 errors in 3 calls",
  });
});

test("a delivery lag without one delivery is a miss, never a measured row", () => {
  const row = lagRow(judgeWrite("outbox to first delivery attempt", [run([], 2)]));
  assert.deepEqual([row.value, row.pass, row.info ?? false], [null, false, false]);
});

test("the key that schedules is given the largest daily limit, so no timed post waits for an approver", async () => {
  const sent = [];
  const call = async (method, path, body, cookie) => {
    sent.push([method, path, body, cookie]);
    const row = { id: "p1", version: 2, mode: "supervised", daily_post_cap: 3, allowed_kinds: ["schedule"] };
    return { json: { data: method === "GET" ? [row] : row } };
  };
  await liftDailyCap(call, "owner-cookie", "w1");
  const path = "/api/v1/workspaces/w1/agent-policies";
  assert.deepEqual(sent, [
    ["GET", `${path}?limit=50`, undefined, "owner-cookie"],
    [
      "PUT",
      `${path}/p1`,
      { expected_version: 2, mode: "supervised", daily_post_cap: 1000, allowed_kinds: ["schedule"] },
      "owner-cookie",
    ],
  ]);
});

test("the validate bucket is read as the calls taken before the first refusal, which refills while they go", () => {
  const wait = { "retry-after": "1" };
  // 60 at once and one more each second the calls took.
  const row = probeRow({ taken: 64, headers: wait }, 4100);
  assert.deepEqual(
    [row.name, row.value, row.pass, row.finding],
    ["write validate post, calls taken before the first refusal", 64, true, true],
  );
  assert.match(row.note, /retry-after 1; .*4100 ms/);
  assert.equal(probeRow({ taken: 60, headers: wait }, 400).pass, true);
  assert.equal(probeRow({ taken: 59, headers: wait }, 400).pass, false, "refused too early");
  assert.equal(probeRow({ taken: 66, headers: wait }, 4100).pass, false, "more than the refill gives");
  assert.equal(probeRow({ taken: 60, headers: {} }, 400).pass, false, "no time to wait is named");
  assert.equal(probeRow({ taken: 200, headers: null }, 400).pass, false, "never refused");
});
