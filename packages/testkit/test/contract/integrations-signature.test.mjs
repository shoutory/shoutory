import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { before, test } from "node:test";
import {
  integration,
  n8nContext,
  repository,
  zapierZ,
} from "../../../../apps/api/test/support/integration-hosts.ts";

// The published vector of docs/developers/webhooks.md, the same one the signer's own test holds.
const BODY = '{"id":"event-1","type":"webhook.test"}';
const SECRET = "webhook-vector-secret-1";
const SENT = 1_700_000_000;
const VECTOR = "af417be9317986afd0003661f028c12850f695d9269d2afcd77519f67da167cf";
const HEADER = `t=${SENT},v1=${VECTOR}`;
const WRONG = "0".repeat(64);

before(() => {
  spawnSync("pnpm", ["exec", "tsc", "-b", "integrations/n8n"], { cwd: repository, shell: true });
});

const COPIES = [
  ["n8n", "n8n/dist/verify.js"],
  ["Zapier", "zapier/lib/verify.js"],
];
const CASES = [
  ["accepts the published vector", {}, true],
  ["accepts a signature 300 seconds old", { now: SENT + 300 }, true],
  ["refuses a changed body", { rawBody: `${BODY} ` }, false],
  ["refuses a signature 301 seconds old", { now: SENT + 301 }, false],
  ["refuses a signature 301 seconds ahead", { now: SENT - 301 }, false],
  ["accepts the second of two v1 values", { header: `t=${SENT},v1=${WRONG},v1=${VECTOR}` }, true],
  ["accepts the first of two v1 values", { header: `${HEADER},v1=${WRONG}` }, true],
  ["refuses a header with 50 v1 values", { header: `${HEADER}${`,v1=${WRONG}`.repeat(49)}` }, false],
  ["refuses an empty secret", { secret: "" }, false],
];

for (const [platform, file] of COPIES) {
  for (const [name, change, accepted] of CASES) {
    test(`the ${platform} signature check ${name}`, () => {
      const { verifySignature } = integration(file);
      const call = { header: HEADER, secret: SECRET, rawBody: BODY, now: SENT, ...change };
      assert.equal(verifySignature(call), accepted);
    });
  }
}

const signedNow = (body) => {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${createHmac("sha256", SECRET).update(`${t}.${body}`).digest("hex")}`;
};
const EVENT = JSON.stringify({ id: "event-2", type: "post.created", data: { post_id: "p" } });

async function n8nFires(headerName, { rawBody = Buffer.from(EVENT), secret = SECRET } = {}) {
  const { ShoutoryTrigger } = integration("n8n/dist/nodes/ShoutoryTrigger/ShoutoryTrigger.node.js");
  const headers = headerName === undefined ? {} : { [headerName.toLowerCase()]: signedNow(EVENT) };
  const context = n8nContext({
    credentials: {},
    staticData: { secret },
    request: { headers, rawBody, body: JSON.parse(EVENT) },
  });
  const answer = await new ShoutoryTrigger().webhook.call(context);
  assert.equal(context.requests.length, 0);
  return (answer.workflowData?.[0] ?? []).length;
}

async function zapierFires(headerName, { rawBody = EVENT, secret = SECRET } = {}) {
  const app = integration("zapier/index.js");
  const z = zapierZ();
  const headers = headerName === undefined ? {} : { [headerName]: signedNow(EVENT) };
  const rows = await app.triggers.new_event.operation.perform(z, {
    subscribeData: { secret },
    rawRequest: { headers, content: rawBody },
    cleanedRequest: JSON.parse(EVENT),
    authData: {},
    inputData: {},
  });
  assert.equal(z.requests.length, 0);
  return rows.length;
}

const TRIGGERS = [
  ["n8n", n8nFires, "Shoutory-Signature"],
  ["Zapier", zapierFires, "Http-Shoutory-Signature"],
];

test("the n8n trigger answers 401 to a bad or a missing signature and passes nothing on", async () => {
  const { ShoutoryTrigger } = integration("n8n/dist/nodes/ShoutoryTrigger/ShoutoryTrigger.node.js");
  for (const headers of [{}, { "shoutory-signature": HEADER }]) {
    const context = n8nContext({
      credentials: {},
      staticData: { secret: SECRET },
      request: { headers, rawBody: Buffer.from(EVENT) },
    });
    const answer = await new ShoutoryTrigger().webhook.call(context);
    assert.deepEqual([answer, context.answered], [{ noWebhookResponse: true }, [401]]);
  }
});

for (const [platform, fires, name] of TRIGGERS) {
  test(`the ${platform} trigger fires on a signed event, whatever the letter case of the header`, async () => {
    for (const header of [name, name.toLowerCase(), name.toUpperCase()]) {
      assert.equal(await fires(header), 1, header);
    }
  });
  test(`the ${platform} trigger stays still without the header, the secret or the raw body`, async () => {
    assert.equal(await fires(undefined), 0);
    assert.equal(await fires(name, { secret: null }), 0);
    assert.equal(await fires(name, { rawBody: null }), 0);
  });
}
