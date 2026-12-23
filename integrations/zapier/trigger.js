// A REST hook: each Zap owns one webhook endpoint on the server.
const { randomUUID } = require("node:crypto");
const { call, inWorkspace, keyOf, segment } = require("./lib/request");
const { verifySignature } = require("./lib/verify");
const EVENTS = require("./lib/events");

const endpoints = (z, bundle, rest = "") => inWorkspace(z, bundle, `/webhook-endpoints${rest}`);
const oneOf = (z, bundle, id) => endpoints(z, bundle, `/${segment(z, id, "the endpoint id")}`);

/** The server hides an address's query, so two addresses are told apart by origin and path. */
function placeOf(address) {
  const url = new URL(address);
  return `${url.origin}${url.pathname}`;
}

async function remove(z, bundle, id) {
  const path = oneOf(z, bundle, id);
  let found;
  try {
    found = await call(z, bundle, { method: "GET", path });
  } catch (error) {
    if (error.status === 404) return;
    throw error;
  }
  const key = keyOf("webhook.delete", id, found.version);
  await call(z, bundle, { method: "DELETE", path, ifMatch: found.version, key });
}

/** Removes the one endpoint at this address, whose secret nobody holds. With two or more, none is safe to remove. */
async function removeOrphan(z, bundle) {
  const place = placeOf(bundle.targetUrl);
  const listed = await call(z, bundle, { method: "GET", path: endpoints(z, bundle, "?limit=100") });
  const here = listed.filter((one) => placeOf(one.url) === place);
  if (here.length > 1)
    throw new z.errors.Error(
      `more than one webhook endpoint has the address ${place}: delete the unused one first`,
    );
  if (here[0]) await remove(z, bundle, here[0].id);
}

async function performSubscribe(z, bundle) {
  const body = { url: bundle.targetUrl, event_types: [bundle.inputData.events].flat() };
  const path = endpoints(z, bundle);
  const post = (key) => call(z, bundle, { method: "POST", path, body, key });
  let made;
  try {
    made = await post(keyOf("webhook.create", path, body));
  } catch (error) {
    // The first answer was lost, and the secret is shown once only.
    if (error.reason !== "idempotency_key_consumed") throw error;
    await removeOrphan(z, bundle);
    made = await post(randomUUID());
  }
  // Zapier keeps this and hands it to the two calls below; no step of the Zap sees it.
  return { id: made.id, secret: made.secret };
}

async function performUnsubscribe(z, bundle) {
  await remove(z, bundle, bundle.subscribeData.id);
  return {};
}

function perform(_z, bundle) {
  const { headers = {}, content } = bundle.rawRequest ?? {};
  // Zapier puts `Http-` before the name the server sends.
  const found = Object.entries(headers).find(([name]) => name.toLowerCase() === "http-shoutory-signature");
  const now = Math.floor(Date.now() / 1000);
  const secret = bundle.subscribeData?.secret;
  if (!verifySignature({ header: found?.[1], secret, rawBody: content, now })) return [];
  // Only what was signed is passed on.
  return [JSON.parse(content)];
}

module.exports = {
  key: "new_event",
  noun: "Event",
  display: { label: "New Event", description: "Starts on the events you pick from your Shoutory server." },
  operation: {
    type: "hook",
    inputFields: [{ key: "events", label: "Events", required: true, list: true, choices: EVENTS }],
    performSubscribe,
    performUnsubscribe,
    perform: async (z, bundle) => perform(z, bundle),
    sample: {
      id: "0199f0c0-0000-7000-8000-000000000001",
      type: "operation.failed",
      data: { kind: "publish", post_id: "0199f0c0-0000-7000-8000-000000000002" },
    },
  },
};
