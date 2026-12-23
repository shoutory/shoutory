const { createHmac, timingSafeEqual } = require("node:crypto");

const WINDOW_SECONDS = 300;
// A secret being replaced signs twice; a longer list is not the server's.
const MAX_SIGNATURES = 10;

/** Whether `Shoutory-Signature` is the server's over these bytes. Anything missing is a no. */
function verifySignature({ header, secret, rawBody, now }) {
  if (typeof header !== "string" || typeof secret !== "string" || secret === "") return false;
  if (typeof rawBody !== "string" && !(rawBody instanceof Uint8Array)) return false;
  const parts = header.split(",").map((part) => part.trim().split("="));
  const sent = parts.find(([name]) => name === "t")?.[1] ?? "";
  if (!/^\d+$/.test(sent) || Math.abs(now - Number(sent)) > WINDOW_SECONDS) return false;
  const given = parts.filter(([name]) => name === "v1").map(([, value]) => Buffer.from(value ?? "", "hex"));
  if (given.length > MAX_SIGNATURES) return false;
  const expected = createHmac("sha256", secret).update(`${sent}.`).update(rawBody).digest();
  return given.some((one) => one.length === expected.length && timingSafeEqual(one, expected));
}

module.exports = { verifySignature };
