import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { strayFields } from "../../../../apps/api/test/support/body-fields.ts";
import { repository } from "../../../../apps/api/test/support/integration-hosts.ts";

// The Make app runs on Make's side, so its shipped JSON is what is checked.
const app = (file) => JSON.parse(readFileSync(join(repository, "integrations/make", file), "utf8"));

const WRITES = {
  "create-draft": { path: "/posts", inputs: ["channelId", "text"] },
  "schedule-post": { path: "/schedule", inputs: ["postId", "localDue", "timeZone"] },
  "publish-post": { path: "/publish", inputs: ["postId"] },
  "resume-thread": { path: "/resume", inputs: ["postId", "channelId"] },
};
const FILES = [
  "base.json",
  "connection.json",
  ...Object.keys(WRITES).map((name) => `modules/${name}.json`),
  "modules/post-failed.json",
  "webhooks/events.json",
];
const BASE = "{{connection.server}}/api/v1/workspaces/{{connection.workspaceId}}";

/** Every object that describes a request. A request's body is data, whatever its fields are called. */
const requestsIn = (value) => {
  if (value === null || typeof value !== "object") return [];
  const own = typeof value.url === "string" ? [value] : [];
  const inside = Object.entries(value).filter(([name]) => name !== "body");
  return [...own, ...inside.flatMap(([, one]) => requestsIn(one))];
};
const stringsIn = (value) =>
  typeof value === "string" ? [value] : Object.values(value ?? {}).flatMap(stringsIn);
const keyOf = (request) => request.headers?.["idempotency-key"] ?? "";

test("Make turns redirects off on every request it declares", () => {
  const requests = FILES.flatMap((file) => requestsIn(app(file)));
  assert.ok(requests.length >= 8, `only ${requests.length} requests`);
  for (const request of requests) {
    assert.equal(request.followRedirects, false, request.url);
    assert.equal(request.followAllRedirects, false, request.url);
  }
});

test("Make takes only an https server, or http for this machine", () => {
  const server = app("connection.json").parameters.find((one) => one.name === "server");
  const accepted = new RegExp(server.validate.pattern);
  for (const address of ["https://app.example.test", "http://localhost:3000", "http://127.0.0.1:3000"]) {
    assert.match(address, accepted);
  }
  for (const address of [
    "http://app.example.test",
    "http://localhost.example.test",
    "https://app.example.test/path",
    "https://user:password@app.example.test",
    "ftp://app.example.test",
  ]) {
    assert.doesNotMatch(address, accepted);
  }
});

test("Make sends the key as a secret header and reports a refusal by code and request id", () => {
  const base = app("base.json");
  assert.equal(base.headers.authorization, "Bearer {{connection.apiKey}}");
  assert.ok(base.log.sanitize.includes("request.headers.authorization"));
  const message = base.response.error.message;
  assert.match(message, /body\.error\.code/);
  assert.match(message, /body\.error\.requestId/);
  assert.doesNotMatch(message, /body\.error\.message|connection\./);
});

for (const [name, { path, inputs }] of Object.entries(WRITES)) {
  test(`Make ${name} calls its route with a key made of the step and its whole input`, () => {
    const request = app(`modules/${name}.json`).api;
    assert.ok(request.url.startsWith(`${BASE}/posts`) && request.url.endsWith(path), request.url);
    assert.equal(request.method, "POST");
    const key = keyOf(request);
    assert.match(key, /^\{\{sha256\(.*\)\}\}$/);
    assert.ok(key.includes(name), "the step's name is not in the key");
    for (const input of ["connection.workspaceId", "parameters.repeatKey"]) {
      assert.ok(key.includes(input), input);
    }
    for (const input of inputs) assert.ok(key.includes(`parameters.${input}`), input);
  });
}

test("every body field a Make module sends is a field of that operation in the API", () => {
  const modules = Object.keys(WRITES).map((name) => app(`modules/${name}.json`).api);
  for (const { url, method, body } of [...modules, app("webhooks/events.json").attach]) {
    assert.deepEqual(strayFields(method, url, body), [], url);
  }
  assert.deepEqual(app("modules/resume-thread.json").api.body, { channel_id: "{{parameters.channelId}}" });
});

test("Make publishes with a body that is not empty, at the route's own default", () => {
  assert.deepEqual(app("modules/publish-post.json").api.body, { require_approval: false });
});

test("Make attaches its webhook to the address Make gives, with an explicit event list and a key", () => {
  const { attach, detach } = app("webhooks/events.json");
  const [made] = requestsIn(attach).filter((request) => request.method === "POST");
  assert.equal(made.url, `${BASE}/webhook-endpoints`);
  assert.equal(made.body.url, "{{webhook.url}}");
  assert.ok(made.body.event_types.includes("operation.failed"));
  assert.match(keyOf(made), /^\{\{sha256\(.*webhook\.url.*\)\}\}$/);
  const [removed] = requestsIn(detach).filter((request) => request.method === "DELETE");
  assert.ok(removed.url.startsWith(`${BASE}/webhook-endpoints/`), removed.url);
  assert.ok(removed.headers["if-match"], "no If-Match");
  assert.ok(keyOf(removed), "no key");
});

test("Make keeps the key and the signing secret out of the log of the request that attaches", () => {
  const { log } = app("webhooks/events.json").attach;
  assert.deepEqual(log?.sanitize, ["request.headers.authorization", "response.body.data.secret"]);
});

test("Make's post-failed trigger reads the post for a checked id and answers from that read alone", () => {
  const { api } = app("modules/post-failed.json");
  assert.equal(api.url, `${BASE}/posts/{{payload.post_id}}`);
  assert.equal(api.method, "GET");
  const condition = String(api.condition);
  assert.ok(condition.includes("payload.post_id"), "the id is not checked");
  assert.ok(condition.includes('payload.type = "operation.failed"'), "not held to a failed operation");
  assert.ok(condition.includes('payload.kind = "publish"'), "not held to a publish");
  const [, source, flags] = /"\/(\^[^"]+\$)\/([a-z]*)"/.exec(condition) ?? [];
  const uuid = new RegExp(source, flags);
  assert.match("0199F0C0-0000-7000-8000-000000000001", uuid);
  for (const forged of ["", "../channels", "0199f0c0-0000-7000-8000-000000000001/publish", "x?y=1"]) {
    assert.ok(!uuid.test(forged) || forged === "", forged);
  }
  assert.ok(condition.includes("length(payload.post_id) = 36"), "an empty id passes");
  const output = stringsIn(api.response.output);
  assert.ok(output.length > 0 && output.some((value) => value.includes("body.data")));
  // The event's operation id only picks which target of the answer is read.
  for (const value of output) assert.doesNotMatch(value, /payload\.(?!id\b|operation_id\b)|webhook\./, value);
  const ofTheEvent = (key) => `map(body.data.targets; "${key}"; "operation.id"; payload.operation_id)`;
  assert.equal(api.response.output.id, `{{first(${ofTheEvent("operation.id")})}}`);
  assert.equal(
    api.response.valid,
    `{{contains(${ofTheEvent("operation.state")}; "failed") && contains(${ofTheEvent("operation.kind")}; "publish")}}`,
  );
});

test("Make's webhook passes on only the ids of an event, so nothing else of a forged body reaches a module", () => {
  const { communication } = app("webhooks/events.json");
  assert.deepEqual(communication.output, {
    id: "{{body.id}}",
    type: "{{body.type}}",
    kind: "{{body.data.kind}}",
    post_id: "{{body.data.post_id}}",
    operation_id: "{{body.data.operation_id}}",
  });
});
