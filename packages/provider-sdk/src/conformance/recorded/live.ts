import { REDACTED, type RecordedExchange } from "./scrubber.js";

// A recording of a real account is published, and such an account answers with what people wrote and who they are. So
// the rule names what is kept: every other string becomes the placeholder and every other number zero. Booleans, nulls,
// keys, list lengths and the type of each value stay, which is what the comparison with a simulator reads.

const TYPE_WORD = /^[a-z][a-z0-9_.]{0,63}$/i;
const MIME = /^[a-z]+\/[a-z0-9.+-]{1,64}$/i;

// A word is kept under its name only when it has the shape of that name's meaning.
const WORDS: Readonly<Record<string, RegExp>> = {
  type: TYPE_WORD,
  $type: TYPE_WORD,
  mime_type: MIME,
  mimeType: MIME,
  visibility: /^(public|unlisted|private|direct)$/,
  parse_mode: /^(HTML|MarkdownV2)$/,
  version: /^\d{1,3}(\.\d{1,3}){1,2}$/,
};
// What a bot's membership is, in an answer; the same name in a request is the text of a Mastodon post.
const MEMBERSHIP = /^(creator|administrator|member|restricted|left|kicked)$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const NUMBERS = new Set([
  "error_code",
  "code",
  "type",
  "retry_after",
  "file_size",
  "size",
  "width",
  "height",
  "duration",
  // The limits a Mastodon instance states for itself.
  "max_characters",
  "max_media_attachments",
  "characters_reserved_per_url",
  "image_size_limit",
  "video_size_limit",
  "description_limit",
]);

// Where a refused answer of Telegram, Discord, Mastodon or Bluesky says why, directly in its body.
const ERROR_TEXTS = new Set(["description", "message", "error", "error_description"]);

const NUMERIC = /^[\d.:TZ+-]{1,40}$/;
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const HEADERS: Readonly<Record<string, RegExp>> = {
  "content-type": /^[\w.+/-]+(; ?(charset|boundary)=[\w.-]+)?$/i,
  date: HTTP_DATE,
  "retry-after": new RegExp(`${NUMERIC.source}|${HTTP_DATE.source}`),
  "x-ratelimit-limit": NUMERIC,
  "x-ratelimit-remaining": NUMERIC,
  "x-ratelimit-reset": NUMERIC,
  "x-ratelimit-reset-after": NUMERIC,
  "x-ratelimit-scope": /^(user|global|shared)$/,
  "ratelimit-limit": NUMERIC,
  "ratelimit-remaining": NUMERIC,
  "ratelimit-reset": NUMERIC,
  "ratelimit-policy": /^\d+(;w=\d+)?$/,
};

// The id of a Telegram bot and of a Discord webhook stand in the path, taught by an answer or not.
const PATH_IDS: readonly (readonly [RegExp, string])[] = [
  [/\/bot\d+(?=:)/g, `/bot${REDACTED}`],
  [/\/webhooks\/\d+(?=\/)/g, `/webhooks/${REDACTED}`],
];

// The query parameters whose values say how a call was made and never who or what it was about.
const QUERY_VALUES: Readonly<Record<string, RegExp>> = {
  wait: /^(true|false)$/,
  delete_media: /^(true|false)$/,
  collection: /^app\.bsky\.[a-z]+(\.[a-z]+)*$/,
};

function cleanPair(pair: string): string {
  if (pair === "") return pair;
  const at = pair.indexOf("=");
  // A part with no name is a value.
  if (at < 0) return REDACTED;
  const [name, value] = [pair.slice(0, at), pair.slice(at + 1)];
  return `${name}=${QUERY_VALUES[name]?.test(value) ? value : REDACTED}`;
}

function cleanUrl(url: string): string {
  const path = PATH_IDS.reduce((rest, [pattern, to]) => rest.replace(pattern, to), url);
  const at = path.indexOf("?");
  if (at < 0) return path;
  const query = path
    .slice(at + 1)
    .split("&")
    .map(cleanPair);
  return `${path.slice(0, at)}?${query.join("&")}`;
}

// Put in place of a request body that is not text; it says only how long the body was.
const BODY_MARKER = /^\[(binary \d+ bytes|form data)\]$/;

type Sweep = (text: string) => string;

interface Rules {
  readonly sweep: Sweep;
  /** What stands where a key that is no field name was. */
  readonly unfit: () => string;
}

interface At extends Rules {
  readonly side: "request" | "response";
  readonly refused: boolean;
}

function keeps(name: string, value: string, depth: number, { side, refused }: At): boolean {
  if (refused && depth === 1 && ERROR_TEXTS.has(name)) return true;
  if (refused && name === "code") return ERROR_CODE.test(value);
  if (name === "status") return side === "response" && MEMBERSHIP.test(value);
  return WORDS[name]?.test(value) ?? false;
}

// A key can itself name a person or an account, as in a map by id. What is kept: a field name, the `$` keys of
// atproto's specification of its data (atproto.com/specs), Discord's `_errors` and array index
// (docs.discord.com/developers/reference, "Error Messages"), and the picture sizes of a Mastodon instance
// (docs.joinmastodon.org/entities/Instance/), all read 2026-12-29.
const FIELD_NAME = /^([A-Za-z][A-Za-z0-9_]*|\$type|\$link|\$bytes|_errors|@[12]x|\d{1,3})$/;

export const isKeptKey = (key: string): boolean => key === REDACTED || FIELD_NAME.test(key);

// Several unfit keys of one object become one, the first: a second placeholder would have the same name.
function cleanMembers(value: object, depth: number, at: At): Record<string, unknown> {
  const members = new Map<string, unknown>();
  for (const [key, member] of Object.entries(value)) {
    const name = isKeptKey(key) ? key : at.unfit();
    if (!members.has(name)) members.set(name, cleanValue(member, name, depth + 1, at));
  }
  return Object.fromEntries(members);
}

// `depth` counts from the body itself, so 1 is a member of the object the provider answered.
function cleanValue(value: unknown, name: string, depth: number, at: At): unknown {
  if (typeof value === "string") return keeps(name, value, depth, at) ? at.sweep(value) : REDACTED;
  if (typeof value === "number") return NUMBERS.has(name) ? value : 0;
  if (Array.isArray(value)) return value.map((item) => cleanValue(item, name, depth + 1, at));
  if (typeof value !== "object" || value === null) return value;
  return cleanMembers(value, depth, at);
}

// A body that is not JSON keeps no text.
function cleanBody(body: string, at: At): string {
  if (body === "" || BODY_MARKER.test(body)) return body;
  try {
    return JSON.stringify(cleanValue(JSON.parse(body), "", 0, at));
  } catch (error) {
    if (error instanceof SyntaxError) return REDACTED;
    throw error;
  }
}

const cleanHeaders = (headers: Readonly<Record<string, string>>, sweep: Sweep): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      HEADERS[name.toLowerCase()]?.test(value) ? sweep(value) : REDACTED,
    ]),
  );

/** What a live recording may hold of an exchange. `sweep` removes known values from what is kept. */
export function liveExchange(
  { request, response }: RecordedExchange,
  { sweep = (text) => text, unfit = () => REDACTED }: Partial<Rules> = {},
): RecordedExchange {
  const refused = response.status >= 400;
  const rules: Rules = { sweep, unfit };
  return {
    request: {
      method: request.method,
      url: sweep(cleanUrl(request.url)),
      headers: cleanHeaders(request.headers, sweep),
      ...(request.body === undefined
        ? {}
        : { body: cleanBody(request.body, { side: "request", refused: false, ...rules }) }),
    },
    response: {
      status: response.status,
      headers: cleanHeaders(response.headers, sweep),
      ...(response.body === undefined
        ? {}
        : { body: cleanBody(response.body, { side: "response", refused, ...rules }) }),
    },
  };
}
