// The one function of this app that calls the server.
const { createHash } = require("node:crypto");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

const keyOf = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** A value as one segment of a path. */
function segment(z, value, name) {
  const text = String(value ?? "").trim();
  if (text === "" || text === "." || text === "..") throw new z.errors.Error(`${name} must name one`);
  return encodeURIComponent(text);
}

const inWorkspace = (z, bundle, path) =>
  `/api/v1/workspaces/${segment(z, bundle.authData.workspace_id, "the workspace id")}${path}`;

function originOf(z, value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  const secure = url?.protocol === "https:" || (url?.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  if (!url || !secure || url.href !== `${url.origin}/`)
    throw new z.errors.Error(
      "the server URL must be https://host with no path (http only for localhost or 127.0.0.1)",
    );
  return url.origin;
}

function headersOf(z, apiKey, { body, key, ifMatch }) {
  if (typeof apiKey !== "string" || !/^[\x21-\x7e]+$/.test(apiKey))
    throw new z.errors.Error("the API key must be visible ASCII with no space");
  return {
    authorization: `Bearer ${apiKey}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
    ...(key === undefined ? {} : { "idempotency-key": key }),
    ...(ifMatch === undefined ? {} : { "if-match": `"${Number(ifMatch)}"` }),
  };
}

const word = (value) => (typeof value === "string" && /^[\w.-]{1,100}$/.test(value) ? value : "unknown");

/** An answer that is not a success. It carries the server's code and request id, never its message. */
function refusal(z, status, error) {
  const message = `the server answered ${status}, code ${word(error?.code)}, request ${word(error?.requestId)}`;
  return Object.assign(new z.errors.Error(message), { status, reason: error?.details?.reason });
}

async function send(z, options) {
  try {
    return await z.request(options);
  } catch (error) {
    // The host throws this for a 429, and Zapier waits and replays the step when it gets it back.
    if (error.name === "ThrottledError") throw error;
    // The host's error can carry the whole request, the key included.
    throw new z.errors.Error(`the request got no answer (${word(error.cause?.code ?? error.code)})`);
  }
}

/** The `data` of a successful answer. */
async function call(z, bundle, { method, path, ...rest }) {
  const answer = await send(z, {
    url: `${originOf(z, bundle.authData.server)}${path}`,
    method,
    headers: headersOf(z, bundle.authData.api_key, rest),
    ...(rest.body === undefined ? {} : { body: rest.body }),
    redirect: "error",
    timeout: 30_000,
    size: 8 * 1024 * 1024,
    skipThrowForStatus: true,
  });
  if (answer.status >= 200 && answer.status < 300) return answer.data?.data;
  throw refusal(z, answer.status, answer.data?.error);
}

module.exports = { call, inWorkspace, keyOf, segment };
