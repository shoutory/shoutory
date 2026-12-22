import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { receiver, verifySignature } from "../../../../docs/developers/webhook-receiver.mjs";
import { EVENT_CATALOG } from "../../../core/src/events/catalog.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const guide = readFileSync(join(root, "docs/developers/webhooks.md"), "utf8");

// The published vector, the same one the signer's own test holds.
const BODY = '{"id":"event-1","type":"webhook.test"}';
const SECRET = "webhook-vector-secret-1";
const SENT = 1_700_000_000;
const VECTOR = "af417be9317986afd0003661f028c12850f695d9269d2afcd77519f67da167cf";
const HEADER = `t=${SENT},v1=${VECTOR}`;

const check = (change = {}) =>
  verifySignature({ body: BODY, header: HEADER, secrets: [SECRET], now: SENT, ...change });
const signed = (body, timestamp, secret = SECRET) =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

const CASES = [
  ["accepts the published vector", {}, true],
  ["accepts a signature 300 seconds old", { now: SENT + 300 }, true],
  ["refuses a signature 301 seconds old", { now: SENT + 301 }, false],
  ["refuses a signature 301 seconds ahead", { now: SENT - 301 }, false],
  ["accepts the second of two v1 values", { header: `t=${SENT},v1=${"0".repeat(64)},v1=${VECTOR}` }, true],
  ["accepts the first of two v1 values", { header: `${HEADER},v1=${"0".repeat(64)}` }, true],
  ["accepts while the receiver holds the old and the new secret", { secrets: ["new-secret", SECRET] }, true],
  ["refuses a changed body", { body: `${BODY} ` }, false],
  ["refuses another secret", { secrets: ["new-secret"] }, false],
  ["refuses a changed timestamp", { header: `t=${SENT + 1},v1=${VECTOR}` }, false],
  ["refuses a short value without throwing", { header: `t=${SENT},v1=abc` }, false],
  ["refuses a header with no timestamp", { header: `v1=${VECTOR}` }, false],
  ["refuses a timestamp that is not a number", { header: `t=soon,v1=${signed(BODY, "soon")}` }, false],
  ["refuses a missing header", { header: undefined }, false],
];

for (const [name, change, accepted] of CASES) {
  test(`the sample receiver ${name}`, () => {
    assert.equal(check(change), accepted);
  });
}

test("the sample server answers 401 to a bad signature and handles one event id once", async (context) => {
  const handled = [];
  const server = createServer(
    receiver({ secrets: [SECRET], handle: (event) => handled.push(event.id), now: () => SENT }),
  );
  context.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const send = async (header) => {
    const answer = await fetch(`http://127.0.0.1:${server.address().port}/`, {
      method: "POST",
      headers: { "shoutory-signature": header },
      body: BODY,
    });
    return answer.status;
  };
  assert.equal(await send(`t=${SENT},v1=${"0".repeat(64)}`), 401);
  assert.equal(await send(HEADER), 204);
  assert.equal(await send(HEADER), 204);
  assert.deepEqual(handled, ["event-1"]);
});

async function listening(context, handle) {
  const server = createServer(receiver({ secrets: [SECRET], handle, now: () => SENT }));
  context.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return async () => {
    const answer = await fetch(`http://127.0.0.1:${server.address().port}/`, {
      method: "POST",
      headers: { "shoutory-signature": HEADER },
      body: BODY,
    });
    return answer.status;
  };
}

test("the sample server refuses a second copy of an event it is still handling", async (context) => {
  const handled = [];
  const started = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const send = await listening(context, async (event) => {
    if (handled.push(event.id) > 1) return;
    started.resolve();
    await finished.promise;
  });
  const first = send();
  await started.promise;
  const second = await send().finally(() => finished.resolve());
  assert.deepEqual([second, await first, await send(), handled], [409, 204, 204, ["event-1"]]);
});

test("the sample server handles an event again after its handler failed", async (context) => {
  context.mock.method(console, "error", () => undefined);
  let failures = 1;
  const send = await listening(context, async () => {
    if (failures-- > 0) throw new Error("handler-failed");
  });
  assert.deepEqual([await send(), await send()], [500, 204]);
});

test("the signature page lists every subscribable event with exactly the fields its data may hold", () => {
  const listed = [...guide.matchAll(/^\| `([a-z_.]+)` \| (.+) \|$/gm)].map(([, name, fields]) => [
    name,
    [...fields.matchAll(/`([a-z_]+)`/g)].map(([, field]) => field),
  ]);
  const catalogued = EVENT_CATALOG.filter((entry) => entry.subscribable).map((entry) => [
    entry.name,
    [...entry.fields],
  ]);
  assert.deepEqual(listed, catalogued);
});

test("the signature page prints the vector the sample accepts and names the sample", () => {
  for (const part of [BODY, SECRET, HEADER, "webhook-receiver.mjs", "Shoutory-Signature"])
    assert.ok(guide.includes(part), `the page does not hold ${part}`);
});
