import { z } from "zod";
import { type CountingRule, countText, findUrls } from "../counting/count-text.js";

export interface UtmValues {
  readonly source: string;
  readonly medium: string;
  readonly campaign: string;
  readonly content?: string | null | undefined;
  readonly term?: string | null | undefined;
}

const UTM_KEYS = ["source", "medium", "campaign", "content", "term"] as const;

function splitUrl(url: string): { base: string; query: string; fragment: string } {
  const hashAt = url.indexOf("#");
  const fragment = hashAt === -1 ? "" : url.slice(hashAt);
  const beforeFragment = hashAt === -1 ? url : url.slice(0, hashAt);
  const queryAt = beforeFragment.indexOf("?");
  const base = queryAt === -1 ? beforeFragment : beforeFragment.slice(0, queryAt);
  const query = queryAt === -1 ? "" : beforeFragment.slice(queryAt + 1);
  return { base, query, fragment };
}

const pairOf = (key: string, value: string) => `utm_${key}=${encodeURIComponent(value)}`;

function mergeOne(url: string, utm: UtmValues): string {
  const { base, query, fragment } = splitUrl(url);
  const present = new Set(query.split("&").map((pair) => pair.split("=")[0]?.toLowerCase()));
  const added = UTM_KEYS.flatMap((key) => {
    const value = utm[key];
    return value && !present.has(`utm_${key}`) ? [pairOf(key, value)] : [];
  });
  if (added.length === 0) return url;
  const kept = query.replace(/&+$/, "");
  const joined = kept === "" ? added.join("&") : `${kept}&${added.join("&")}`;
  return `${base}?${joined}${fragment}`;
}

// The preset's pairs at the end of the query, which is where merging puts them.
function unmergeOne(url: string, utm: UtmValues): string {
  const { base, query, fragment } = splitUrl(url);
  const own = new Set(UTM_KEYS.flatMap((key) => (utm[key] ? [pairOf(key, utm[key])] : [])));
  const pairs = query.split("&");
  const all = pairs.length;
  while (own.has(pairs.at(-1) ?? "")) pairs.pop();
  if (pairs.length === all) return url;
  return `${base}${pairs.length === 0 ? "" : `?${pairs.join("&")}`}${fragment}`;
}

function eachUrl(text: string, change: (url: string) => string): string {
  let out = "";
  let cursor = 0;
  for (const { start, url } of findUrls(text)) {
    out += text.slice(cursor, start) + change(url);
    cursor = start + url.length;
  }
  return out + text.slice(cursor);
}

/**
 * Adds the preset's parameters to every link in `text`. A `utm_` key a link already holds keeps its value; the other
 * keys, their order and their bytes, and the fragment stay as written, which a parse and re-serialise would change.
 */
export function mergeUtm(text: string, utm: UtmValues): string {
  return eachUrl(text, (url) => mergeOne(url, utm));
}

/** `text` with the preset's parameters taken off the end of every link. */
export function unmergeUtm(text: string, utm: UtmValues): string {
  return eachUrl(text, (url) => unmergeOne(url, utm));
}

/**
 * `text` with each link the map holds replaced by its short form, where that lowers the count under the rule: a
 * provider that weighs every link the same, or a short form that is not shorter, keeps the long link.
 */
export function shortenText(rule: CountingRule, text: string, shorts: ReadonlyMap<string, string>): string {
  let current = text;
  for (const { start, url } of findUrls(text).reverse()) {
    const short = shorts.get(url);
    if (short === undefined) continue;
    const tried = current.slice(0, start) + short + current.slice(start + url.length);
    if (countText(rule, tried) < countText(rule, current)) current = tried;
  }
  return current;
}

const SHORTENER_AUTH_HEADERS = ["authorization", "x-api-key"] as const;
export type ShortenerAuthHeader = (typeof SHORTENER_AUTH_HEADERS)[number];

export const SHORTENER_LIMITS = {
  urlsPerPost: 10,
  callTimeoutMs: 5000,
  totalDeadlineMs: 15_000,
  responseBytes: 64 * 1024,
  shortUrlLength: 2048,
  pathSegments: 8,
} as const;

const MAX_ENDPOINT = 2048;

/** An `https://` address with no credentials, query or fragment: a token never travels in the URL. */
export const shortenerEndpoint = z
  .string()
  .max(MAX_ENDPOINT)
  .refine((value) => {
    if (!/^https:\/\/[^/]/.test(value) || value.includes("?") || value.includes("#")) return false;
    const parsed = URL.parse(value);
    return parsed !== null && parsed.username === "" && parsed.password === "" && parsed.hostname !== "";
  }, "the endpoint is an https address with no credentials, query or fragment");

/** The key goes into one header value: printable ASCII with no space at either end. */
export const shortenerKey = z
  .string()
  .max(512)
  .regex(/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/);

export const shortenerUrlField = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
export const shortenerAuthHeader = z.enum(SHORTENER_AUTH_HEADERS);

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** The keys of a dot path, or null when the path is empty, too long or names a key that reaches a prototype. */
export function pathSegments(path: string): string[] | null {
  const segments = path.split(".");
  const fine =
    segments.length <= SHORTENER_LIMITS.pathSegments &&
    segments.every((one) => SEGMENT.test(one) && !FORBIDDEN_SEGMENTS.has(one));
  return fine ? segments : null;
}

export const shortenerResponsePath = z.string().refine((path) => pathSegments(path) !== null);

/** The value at a dot path, following own keys only. */
export function readPath(body: unknown, segments: readonly string[]): unknown {
  let at: unknown = body;
  for (const key of segments) {
    if (typeof at !== "object" || at === null || !Object.hasOwn(at, key)) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

const BLANK_OR_CONTROL = /[\s\p{Cc}]/u;

/** The short URL a shortener answered, or null when the value is not an http(s) link of a bounded, plain form. */
export function shortUrlOf(value: unknown): string | null {
  if (typeof value !== "string" || value.length > SHORTENER_LIMITS.shortUrlLength) return null;
  if (BLANK_OR_CONTROL.test(value)) return null;
  const parsed = URL.parse(value);
  return parsed?.protocol === "https:" || parsed?.protocol === "http:" ? value : null;
}

/** The one header that carries the key: `Bearer` for `authorization`, the raw key for `x-api-key`. */
export function shortenerAuth(header: ShortenerAuthHeader, key: string): Record<string, string> {
  return header === "authorization" ? { authorization: `Bearer ${key}` } : { "x-api-key": key };
}
