// A sample receiver for Shoutory webhooks, with no dependencies. See webhooks.md beside it.
import { createHmac, timingSafeEqual } from "node:crypto";

const TOLERANCE_SECONDS = 300;
const MAX_BODY_BYTES = 1024 * 1024;

// timingSafeEqual throws on inputs of different lengths, and the length of a signature is no secret.
const same = (left, right) => left.length === right.length && timingSafeEqual(left, right);

/** True when one of your secrets made one of the `v1` values for this body, recently enough. */
export function verifySignature({ body, header, secrets, now = Math.floor(Date.now() / 1000) }) {
  const parts = String(header ?? "")
    .split(",")
    .map((part) => part.split("="));
  const timestamp = parts.find(([name]) => name === "t")?.[1];
  if (!/^\d+$/.test(timestamp ?? "") || Math.abs(now - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const given = parts.filter(([name]) => name === "v1").map(([, value]) => Buffer.from(value ?? ""));
  return secrets.some((secret) => {
    const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
    return given.some((value) => same(value, Buffer.from(expected)));
  });
}

// The raw bytes, because the signature covers exactly what was sent. Undefined when it is too large.
async function read(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** A request handler for `node:http`: it verifies, then calls `handle` once for each event id. */
export function receiver({ secrets, handle, now }) {
  const handled = new Set();
  const handling = new Set();
  const answer = async (request) => {
    const body = await read(request);
    if (body === undefined) return 413;
    const header = request.headers["shoutory-signature"];
    if (!verifySignature({ body, header, secrets, ...(now ? { now: now() } : {}) })) return 401;
    const event = JSON.parse(body.toString("utf8"));
    if (handled.has(event.id)) return 204;
    // The first copy may still fail, so a second one is not answered as received: Shoutory sends it again.
    if (handling.has(event.id)) return 409;
    handling.add(event.id);
    try {
      await handle(event);
      handled.add(event.id);
    } finally {
      handling.delete(event.id);
    }
    return 204;
  };
  return (request, response) => {
    answer(request).then(
      (status) => response.writeHead(status).end(),
      // A failure answers 500, so Shoutory sends the event again.
      (error) => {
        console.error(error);
        response.writeHead(500).end();
      },
    );
  };
}
