import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { release, runAction } from "../../../../apps/api/test/support/integration-hosts.ts";
import { makeCertificates } from "../../../../apps/api/test/support/webhook-receiver.ts";

// What the GitHub Action makes of the answers a server, or something in front of it, can give.
const INPUTS = {
  "api-key": "canary-key-1",
  "workspace-id": "0199f0c0-0000-7000-8000-000000000001",
  "channel-id": "0199f0c0-0000-7000-8000-000000000002",
};
const POST = "0199f0c0-0000-7000-8000-000000000003";
const HUGE = JSON.stringify({ data: { id: POST }, pad: "a".repeat(8 * 1024 * 1024) });

async function listen(context, server, host) {
  context.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `${host}:${server.address().port}`;
}

const huge = (_request, response) => response.writeHead(201).end(HUGE);
const act = (server, extra) => runAction({ ...INPUTS, server }, release(), extra);

/** A server that makes the draft and answers the second step with `status` and `body`. */
const secondStep = (status, body) =>
  createServer((request, response) => {
    const made = request.url.endsWith("/posts");
    response.writeHead(made ? 201 : status, { "content-type": "application/json" });
    response.end(JSON.stringify(made ? { data: { id: POST } } : body));
  });
const publish = (server) => runAction({ ...INPUTS, server, mode: "publish" }, release());

for (const outcome of ["scheduled", "needs_approval"]) {
  test(`the Action says that the outcome of a publish is ${outcome}`, async (context) => {
    const stub = secondStep(200, { data: { post_id: POST, outcome } });
    const run = await publish(await listen(context, stub, "http://127.0.0.1"));
    assert.equal(run.code, 0, run.log);
    assert.equal(run.outputs.outcome, outcome);
    const waits = outcome === "needs_approval";
    assert.equal(/waits for approval/.test(run.log), waits, run.log);
    assert.equal(/done: publish/.test(run.log), !waits, run.log);
  });
}

const UNSURE = [
  ["no answer", (_request, response) => response.destroy()],
  ["a 502", (_request, response) => response.writeHead(502).end("{}")],
  ["a 200 that is not JSON", (_request, response) => response.writeHead(200).end("<html></html>")],
];
for (const [name, fail] of UNSURE) {
  for (const step of ["draft", "publish"]) {
    test(`the Action says that the ${step} step may have happened after ${name}`, async (context) => {
      const stub = createServer((request, response) => {
        if (step === "publish" && request.url.endsWith("/posts"))
          response.writeHead(201).end(JSON.stringify({ data: { id: POST } }));
        else fail(request, response);
      });
      const run = await publish(await listen(context, stub, "http://127.0.0.1"));
      assert.equal(run.code, 1, run.log);
      assert.match(run.log, new RegExp(`the ${step} step may have happened`));
      assert.match(run.log, /same job again is safe, a new repeat-key is not/);
      assert.doesNotMatch(run.log, /step failed/);
    });
  }
}

test("the Action says that a step the server refused failed", async (context) => {
  const stub = secondStep(422, { error: { code: "unprocessable_content", requestId: "req-1" } });
  const run = await publish(await listen(context, stub, "http://127.0.0.1"));
  assert.match(run.log, /the draft exists, but the publish step failed: .*unprocessable_content/);
  assert.doesNotMatch(run.log, /may have happened/);
});

test("the Action reads no plain answer past 8 MiB", async (context) => {
  const server = await listen(context, createServer(huge), "http://127.0.0.1");
  const run = await act(server);
  assert.equal(run.code, 1, run.log);
  assert.match(run.log, /answer_too_large/);
});

test("the Action ends on a 101 answer to a plain call", { timeout: 15_000 }, async (context) => {
  const switching = createServer((_request, response) => {
    response.writeHead(101, { connection: "Upgrade", upgrade: "other" }).end();
  });
  const server = await listen(context, switching, "http://127.0.0.1");
  const run = await act(server);
  assert.equal(run.code, 1, run.log);
  assert.match(run.log, /closed_without_answer/);
});

test("the Action reads no answer over TLS past 8 MiB", async (context) => {
  const folder = mkdtempSync(join(tmpdir(), "action-tls-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const certificates = makeCertificates();
  const authority = join(folder, "ca.pem");
  writeFileSync(authority, certificates.ca);
  const secured = createTlsServer(certificates.of("localhost"), huge);
  certificates.remove();
  const server = await listen(context, secured, "https://localhost");
  const run = await act(server, { NODE_EXTRA_CA_CERTS: authority });
  assert.equal(run.code, 1, run.log);
  assert.match(run.log, /answer_too_large/);
});
