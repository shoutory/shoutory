import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { before, test } from "node:test";
import {
  integration,
  n8nContext,
  release,
  repository,
  runAction,
  zapierZ,
} from "../../../../apps/api/test/support/integration-hosts.ts";
import { SUBSCRIBABLE_EVENTS } from "../../../core/src/events/catalog.ts";

// One table over the code integrations: where they refuse to send a key, and what a failure says.
const KEY = "canary-key-1";
const WORKSPACE = "0199f0c0-0000-7000-8000-000000000001";
const CHANNEL = "0199f0c0-0000-7000-8000-000000000002";

before(() => {
  spawnSync("pnpm", ["exec", "tsc", "-b", "integrations/n8n"], { cwd: repository, shell: true });
});

// One write step of each platform: it resolves to the text of its failure, or to nothing when it succeeded, with the
// number of requests it made where the host can count them.
const STEPS = {
  async n8n(server, key) {
    const { Shoutory } = integration("n8n/dist/nodes/Shoutory/Shoutory.node.js");
    const context = n8nContext({
      credentials: { serverUrl: server, apiKey: key, workspaceId: WORKSPACE },
      parameters: { operation: "createDraft", channelId: CHANNEL, text: "hello" },
    });
    const failure = await new Shoutory().execute.call(context).then(
      () => undefined,
      (error) => `${error.message}\n${error.stack}\n${JSON.stringify(error)}`,
    );
    for (const options of context.requests) {
      assert.ok(options.timeout > 0, "no timeout");
      assert.ok(options.maxResponseBodyBytes > 0, "no size bound");
    }
    return { failure, requests: context.requests.length };
  },
  async Zapier(server, key) {
    const app = integration("zapier/index.js");
    const z = zapierZ();
    const bundle = {
      authData: { server, api_key: key, workspace_id: WORKSPACE },
      inputData: { channel_id: CHANNEL, text: "hello" },
    };
    const failure = await app.creates.create_draft.operation.perform(z, bundle).then(
      () => undefined,
      (error) => `${error.message}\n${error.stack}\n${JSON.stringify(error)}`,
    );
    for (const options of z.requests) assert.ok(options.timeout > 0 && options.size > 0, "no limit");
    return { failure, requests: z.requests.length };
  },
  async "the Action"(server, key) {
    const inputs = { server, "api-key": key, "workspace-id": WORKSPACE, "channel-id": CHANNEL };
    const run = await runAction(inputs, release());
    const log = run.log.replace(`::add-mask::${key}`, "");
    return { failure: run.code === 0 ? undefined : log };
  },
};

async function listen(context, handle) {
  const server = createServer(handle);
  context.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

const REFUSED_SERVERS = [
  "http://shoutory.example.test",
  "http://127.0.0.2:9",
  "ftp://shoutory.example.test",
  "https://shoutory.example.test/path",
  "https://user:password@shoutory.example.test",
];

for (const [platform, step] of Object.entries(STEPS)) {
  test(`${platform} does not follow a redirect and sends the key nowhere else`, async (context) => {
    const elsewhere = [];
    const sink = await listen(context, (request, response) => {
      elsewhere.push(request.headers.authorization);
      response.end("{}");
    });
    const asked = [];
    const server = await listen(context, (request, response) => {
      asked.push(request.headers.authorization);
      response.writeHead(302, { location: `${sink}/taken` }).end();
    });
    const { failure } = await step(server, KEY);
    assert.deepEqual([asked, elsewhere], [[`Bearer ${KEY}`], []]);
    assert.ok(failure !== undefined && !failure.includes(KEY), "no failure, or one that holds the key");
  });

  test(`${platform} holds the server address to https, or http for this machine`, async () => {
    for (const server of REFUSED_SERVERS) {
      const { failure, requests } = await step(server, KEY);
      assert.match(failure ?? "", /server (URL|address)/i, server);
      assert.ok(!failure.includes("password@"), "the failure repeats the address's password");
      if (requests !== undefined) assert.equal(requests, 0, server);
    }
  });

  test(`${platform} accepts http for localhost`, async (context) => {
    const asked = [];
    const server = await listen(context, (request, response) => {
      asked.push(request.url);
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"error":{"code":"unauthenticated","message":"canary-message","requestId":"req-1"}}');
    });
    await step(server.replace("127.0.0.1", "localhost"), KEY);
    assert.equal(asked.length, 1);
  });

  test(`${platform} reports a refusal by code and request id, never by key or message`, async (context) => {
    const server = await listen(context, (_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"error":{"code":"unauthenticated","message":"canary-message","requestId":"req-1"}}');
    });
    const { failure } = await step(server, KEY);
    assert.match(failure ?? "", /unauthenticated/);
    assert.match(failure, /req-1/);
    assert.ok(!failure.includes(KEY) && !failure.includes("canary-message"), "key or message in the failure");
  });

  test(`${platform} names the reason a call got no answer`, async (context) => {
    const server = await listen(context, (_request, response) => response.destroy());
    const { failure } = await step(server, KEY);
    assert.match(failure ?? "", /got no answer \((?!unknown)\w+\)/);
  });

  test(`${platform} refuses a missing key, or one with a line break, without repeating it`, async (context) => {
    const asked = [];
    const server = await listen(context, (request, response) => {
      asked.push(request.url);
      response.end("{}");
    });
    for (const key of ["", `${KEY}\r\nx-injected: 1`]) {
      const { failure } = await step(server, key);
      assert.match(failure ?? "", /key/i);
      assert.ok(!failure.includes(KEY) && !failure.includes("x-injected"), "the failure repeats the value");
    }
    assert.deepEqual(asked, []);
  });
}

// n8n sends the key to whatever this expression gives when its "test" button is pressed.
test("n8n's credential test sends the key to https, or http for this machine, and nowhere else", () => {
  const { ShoutoryApi } = integration("n8n/dist/credentials/ShoutoryApi.credentials.js");
  const { baseURL } = new ShoutoryApi().test.request;
  const [, expression] = /^=\{\{(.*)\}\}$/.exec(baseURL);
  const given = new Function("$credentials", `return ${expression}`);
  const askedOf = (serverUrl) => given({ serverUrl });
  for (const server of ["https://app.example.test", "http://localhost:3000", "http://127.0.0.1:3000/"]) {
    assert.equal(askedOf(server), server);
  }
  for (const server of REFUSED_SERVERS) assert.equal(askedOf(server), "", server);
});

test("n8n and Zapier offer every event a webhook can subscribe to, and no other", () => {
  const all = [...SUBSCRIBABLE_EVENTS].sort();
  assert.deepEqual([...integration("n8n/dist/nodes/ShoutoryTrigger/events.js").EVENTS].sort(), all);
  assert.deepEqual([...integration("zapier/lib/events.js")].sort(), all);
});

test("Zapier gets a 429 as its host threw it, so that it waits and replays the step", async (context) => {
  const server = await listen(context, (_request, response) => response.writeHead(429).end("{}"));
  const z = zapierZ();
  const bundle = {
    authData: { server, api_key: KEY, workspace_id: WORKSPACE },
    inputData: { channel_id: CHANNEL, text: "hello" },
  };
  const step = integration("zapier/index.js").creates.create_draft.operation;
  await assert.rejects(step.perform(z, bundle), { name: "ThrottledError" });
});

test("the Action refuses an empty workspace or channel id before any request", async (context) => {
  const asked = [];
  const server = await listen(context, (request, response) => {
    asked.push(request.url);
    response.end("{}");
  });
  const inputs = { server, "api-key": KEY, "workspace-id": WORKSPACE, "channel-id": CHANNEL };
  for (const name of ["workspace-id", "channel-id"]) {
    const run = await runAction({ ...inputs, [name]: "" }, release());
    assert.equal(run.code, 1, name);
    assert.match(run.log, new RegExp(name), name);
  }
  assert.deepEqual(asked, []);
});

test("the Action refuses schedule without a time, and a time with any other mode", async (context) => {
  const asked = [];
  const server = await listen(context, (request, response) => {
    asked.push(request.url);
    response.end("{}");
  });
  const inputs = { server, "api-key": KEY, "workspace-id": WORKSPACE, "channel-id": CHANNEL };
  for (const change of [
    { mode: "schedule" },
    { mode: "draft", "schedule-at": "2099-01-05T09:00:00Z" },
    { mode: "publish", "schedule-at": "2099-01-05T09:00:00Z" },
    { mode: "later" },
    { mode: "schedule", "schedule-at": "2027-02-30T09:00Z" },
  ]) {
    const run = await runAction({ ...inputs, ...change }, release());
    assert.equal(run.code, 1, JSON.stringify(change));
    assert.match(run.log, /schedule-at|mode/);
  }
  assert.deepEqual(asked, []);
});
