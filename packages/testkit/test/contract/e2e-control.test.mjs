import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const { createGate, controlHandler } = await import(
  pathToFileURL(join(root, "e2e/fixtures/simulators-control.ts")).href
);
const { services } = parse(readFileSync(join(root, "e2e/support/compose.e2e.yml"), "utf8"));

const TOKEN = "control-token-for-this-test-1";

function world() {
  const calls = [];
  const provider = (name) => ({
    arm: (operation, fault) => calls.push(["arm", name, operation, fault]),
    effects: () => 2,
    stored: () => [{ externalId: "one" }],
    requests: [1, 2, 3],
    requestsSeen: () => 7,
    issued: ["token-one"],
  });
  return {
    calls,
    value: {
      providers: { telegram: provider("telegram"), bluesky: provider("bluesky") },
      say: (chat, text) => calls.push(["say", chat, text]),
      advance: (ms) => calls.push(["advance", ms]),
      gate: createGate(),
    },
  };
}

async function send(handler, headers, body) {
  const reply = { status: 0, text: "" };
  const response = {
    writeHead: (status) => {
      reply.status = status;
      return response;
    },
    end: (text = "") => {
      reply.text = text;
    },
  };
  const request = {
    method: "POST",
    url: "/control",
    headers,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body));
    },
  };
  await handler(request, response);
  return reply;
}

const FAULT = { kind: "respond", status: 429, retryAfter: "3" };

test("the control answers nothing without the run's token and changes nothing", async () => {
  const { calls, value } = world();
  const handler = controlHandler(TOKEN, value);
  for (const headers of [
    {},
    { "x-control-token": "" },
    { "x-control-token": `${TOKEN}x` },
    { "x-control-token": "other" },
  ]) {
    const reply = await send(handler, headers, {
      do: "arm",
      provider: "telegram",
      operation: "commit",
      fault: FAULT,
    });
    assert.equal(reply.status, 401);
  }
  assert.deepEqual(calls, []);
});

test("an armed fault, a chat word, the clock and a state read each reach the simulator they name", async () => {
  const { calls, value } = world();
  const handler = controlHandler(TOKEN, value);
  const headers = { "x-control-token": TOKEN };
  assert.equal(
    (await send(handler, headers, { do: "arm", provider: "bluesky", operation: "readBack", fault: FAULT }))
      .status,
    200,
  );
  const chat = { id: 5, type: "channel", title: "Room" };
  assert.equal((await send(handler, headers, { do: "say", chat, text: "/connect word" })).status, 200);
  assert.equal((await send(handler, headers, { do: "clock", advanceMs: 60000 })).status, 200);
  assert.deepEqual(calls, [
    ["arm", "bluesky", "readBack", FAULT],
    ["say", chat, "/connect word"],
    ["advance", 60000],
  ]);
  const state = await send(handler, headers, { do: "state" });
  assert.deepEqual(JSON.parse(state.text).telegram, {
    effects: 2,
    stored: [{ externalId: "one" }],
    requests: 3,
    requestsSeen: 7,
    held: 0,
    issued: ["token-one"],
  });
});

test("an unknown provider, operation or word is refused before it reaches a simulator", async () => {
  const { calls, value } = world();
  const handler = controlHandler(TOKEN, value);
  const headers = { "x-control-token": TOKEN };
  for (const body of [
    { do: "arm", provider: "nobody", operation: "commit", fault: FAULT },
    { do: "arm", provider: "telegram", operation: "explode", fault: FAULT },
    { do: "arm", provider: "telegram", operation: "commit", fault: { kind: "unknown" } },
    { do: "clock", advanceMs: -1 },
    { do: "nothing" },
  ]) {
    assert.equal((await send(handler, headers, body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(calls, []);
});

test("a held read waits until released, and a read nobody holds goes straight through", async () => {
  const gate = createGate();
  const read = { host: "pds.example", method: "GET", path: "/xrpc/com.atproto.repo.getRecord" };
  let passed = 0;
  await gate.pass(read.host, read.method, read.path);
  gate.hold(read);
  const waiting = gate.pass(read.host, read.method, `${read.path}?rkey=1`).then(() => {
    passed += 1;
  });
  await gate.pass("pds.example", "POST", "/xrpc/com.atproto.repo.createRecord");
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(passed, 0);
  gate.hold(null);
  await waiting;
  assert.equal(passed, 1);
});

// A held request never reaches its simulator, so only the gate can say that it arrived.
test("the state says how many requests to a provider's hosts are held now", async () => {
  const { value } = world();
  const handler = controlHandler(TOKEN, { ...value, hosts: { telegram: ["api.telegram.org"] } });
  const held = async () => {
    const reply = await send(handler, { "x-control-token": TOKEN }, { do: "state" });
    const state = JSON.parse(reply.text);
    return [state.telegram.held, state.bluesky.held];
  };
  value.gate.hold({ host: "api.telegram.org", method: "POST", path: "/" });
  assert.deepEqual(await held(), [0, 0]);
  const waiting = [1, 2].map(() => value.gate.pass("api.telegram.org", "POST", "/bot/sendMessage"));
  assert.deepEqual(await held(), [2, 0]);
  value.gate.hold(null);
  await Promise.all(waiting);
  assert.deepEqual(await held(), [0, 0]);
});

test("the control token is given to the simulators container alone, and its port is published to this machine only", () => {
  const variable = "SHOUTORY_E2E_CONTROL_TOKEN";
  for (const [name, service] of Object.entries(services)) {
    const given = JSON.stringify(service.environment ?? {}).includes(variable);
    assert.equal(given, name === "simulators", `${name} ${given ? "has" : "lacks"} the token`);
  }
  const control = (services.simulators.ports ?? []).filter((port) => String(port).endsWith(":8080"));
  assert.equal(control.length, 1);
  assert.match(control[0], /^127\.0\.0\.1:/);
});
