// Posts a GitHub release to a Shoutory server. The runner runs this file as it is, so it has no dependency.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

const TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
// The server keeps an idempotency key for 24 hours, so an older release could be posted twice.
const FRESH_MS = 23 * 3600_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
const MODES = new Set(["draft", "schedule", "publish"]);
const TIME_WITH_OFFSET = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;

/** A failure whose message is safe to print: it quotes neither the release, the key nor the server's words. */
class Stop extends Error {}
/** No answer, or a server's failure: the step may have happened all the same. */
class Unsure extends Stop {}

const mayHaveHappened = (step, { message }) =>
  `the ${step} step may have happened: ${message}. ` +
  "Look at the post: running the same job again is safe, a new repeat-key is not.";

const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();

function serverOf(text) {
  const url = URL.parse(text);
  const secure = url?.protocol === "https:" || (url?.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  if (!url || !secure || url.href !== `${url.origin}/`)
    throw new Stop("the server URL must be https://host with no path (http only for localhost or 127.0.0.1)");
  return url.origin;
}

function keyOfInputs() {
  const key = input("api-key");
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Stop("api-key must be visible ASCII with no space");
  process.stdout.write(`::add-mask::${key}\n`);
  return key;
}

function idOf(name) {
  const value = input(name);
  if (value === "" || value === "." || value === "..") throw new Stop(`${name} must name one`);
  return value;
}

/** `Date` reads 30 February as a day in March, so the date must come back as it was written. */
const isRealTime = (at) =>
  TIME_WITH_OFFSET.test(at) &&
  Number.isFinite(Date.parse(at)) &&
  new Date(`${at.slice(0, 10)}T00:00Z`).toISOString().startsWith(at.slice(0, 10));

function modeOfInputs() {
  const mode = input("mode") || "draft";
  const at = input("schedule-at");
  if (!MODES.has(mode)) throw new Stop("mode must be draft, schedule or publish");
  if (mode !== "schedule" && at !== "") throw new Stop("schedule-at is taken only when mode is schedule");
  if (mode === "schedule" && !isRealTime(at))
    throw new Stop("mode schedule needs schedule-at, a time with its offset such as 2027-01-05T09:00:00Z");
  return { mode, at };
}

function readInputs() {
  const apiKey = keyOfInputs();
  return {
    apiKey,
    server: serverOf(input("server")),
    workspace: idOf("workspace-id"),
    channel: idOf("channel-id"),
    ...modeOfInputs(),
    text: input("text") || "{name} {url}",
    includeBody: input("include-body") === "true",
    repeatKey: input("repeat-key"),
  };
}

function refuseStale(mode, release) {
  const age = Date.now() - Date.parse(release?.published_at ?? "");
  if (mode === "draft" || age <= FRESH_MS) return;
  throw new Stop("only mode draft is taken here: the event has no release published in the last 23 hours");
}

function textOf({ text, includeBody }, release) {
  const values = { name: release?.name ?? "", url: release?.html_url ?? "" };
  // One pass, so a release named `{url}` stays as it was written.
  const filled = text.replace(/\{(name|url)\}/g, (_match, name) => values[name]);
  return includeBody && release?.body ? `${filled}\n\n${release.body}` : filled;
}

// `fetch` obeys `NODE_USE_ENV_PROXY`, which would hand a plain call and its key to a proxy.
function overPlain(url, options, body) {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, { ...options, agent: false }, (answer) =>
      resolve({ status: answer.statusCode, body: answer }),
    );
    outgoing.on("error", reject);
    // A switch of protocols closes the connection with neither an answer nor an error.
    outgoing.on("close", () => reject(Object.assign(new Error(), { code: "closed_without_answer" })));
    outgoing.end(body);
  });
}

/** The text of an answer, or undefined when it is larger than any the server gives. */
async function answerText(body) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

const noAnswer = (reason) => new Unsure(`the request got no answer (${reason})`);

async function send(url, headers, body) {
  const options = { method: "POST", headers, signal: AbortSignal.timeout(TIMEOUT_MS) };
  let status;
  let text;
  try {
    const answer = url.startsWith("http:")
      ? await overPlain(url, options, body)
      : await fetch(url, { ...options, body, redirect: "manual" });
    status = answer.status;
    text = await answerText(answer.body);
  } catch (error) {
    // The error itself can quote the address and the headers.
    throw noAnswer(error.cause?.code ?? error.code ?? error.name);
  }
  if (text === undefined) throw noAnswer("answer_too_large");
  return { status, text };
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

/** A word of the server's answer, printed only when it cannot be read as a command of the runner. */
const word = (value) => (typeof value === "string" && /^[\w.-]{1,100}$/.test(value) ? value : "unknown");

// An earlier request with this key is still running, or ran and its answer is not kept.
const KEY_TAKEN = new Set(["idempotency_key_in_flight", "idempotency_key_consumed"]);

async function post(inputs, path, keyParts, body) {
  const headers = {
    authorization: `Bearer ${inputs.apiKey}`,
    "content-type": "application/json",
    "user-agent": "shoutory-action",
    "idempotency-key": createHash("sha256").update(JSON.stringify(keyParts)).digest("hex"),
  };
  const url = `${inputs.server}/api/v1/workspaces/${encodeURIComponent(inputs.workspace)}/posts${path}`;
  const answer = await send(url, headers, JSON.stringify(body));
  const value = parsed(answer.text);
  if (answer.status >= 200 && answer.status < 300) {
    if (value === undefined) throw new Unsure(`the server answered ${answer.status} with nothing readable`);
    return value;
  }
  const { code, requestId, details } = value?.error ?? {};
  const inDoubt = answer.status >= 500 || (answer.status === 409 && KEY_TAKEN.has(details?.reason));
  const Failure = inDoubt ? Unsure : Stop;
  throw new Failure(`the server answered ${answer.status}, code ${word(code)}, request ${word(requestId)}`);
}

async function createDraft(inputs, origin, text) {
  const variant = {
    channel_id: inputs.channel,
    locale: null,
    post_type: "text",
    text,
    parts: [],
    settings: {},
    media: [],
  };
  const body = { draft: { variants: [variant] } };
  const made = await post(inputs, "", ["draft", ...origin], body).catch((error) => {
    throw error instanceof Unsure ? new Stop(mayHaveHappened("draft", error)) : error;
  });
  const id = made?.data?.id;
  if (word(id) !== id) throw new Stop("the server's answer holds no post id");
  return id;
}

async function finish(inputs, origin, id) {
  const scheduled = inputs.mode === "schedule";
  // The server takes a wall time and its zone, so the instant is written in UTC, to the minute.
  const body = scheduled ? { local_due: new Date(inputs.at).toISOString().slice(0, 16), due_tz: "UTC" } : {};
  const step = scheduled ? "schedule" : "publish";
  try {
    const done = await post(inputs, `/${id}/${step}`, [step, ...origin, id, inputs.at], body);
    return word(done?.data?.outcome);
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    const unsure = error instanceof Unsure;
    const what = unsure
      ? `and ${mayHaveHappened(step, error)}`
      : `but the ${step} step failed: ${error.message}`;
    throw new Stop(`the draft exists, ${what}`);
  }
}

async function main() {
  const inputs = readInputs();
  const { release } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  refuseStale(inputs.mode, release);
  const text = textOf(inputs, release);
  // What a step's key is made of besides the step: a re-run of the same release finds what it made before.
  const origin = [process.env.GITHUB_REPOSITORY, release?.id ?? text, inputs.channel, inputs.repeatKey];
  const id = await createDraft(inputs, origin, text);
  appendFileSync(process.env.GITHUB_OUTPUT, `post-id=${id}\n`);
  const outcome = inputs.mode === "draft" ? undefined : await finish(inputs, origin, id);
  if (outcome !== undefined) appendFileSync(process.env.GITHUB_OUTPUT, `outcome=${outcome}\n`);
  const waits = outcome === "needs_approval";
  process.stdout.write(waits ? `the post ${id} waits for approval\n` : `done: ${inputs.mode} ${id}\n`);
}

try {
  await main();
} catch (error) {
  // Anything unforeseen is named by its kind alone: its message may quote the release.
  process.stdout.write(`::error::${error instanceof Stop ? error.message : error.name}\n`);
  process.exitCode = 1;
}
