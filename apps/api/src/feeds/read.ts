import { FEED_PARSE_LIMITS, type FeedItem, parseFeed } from "@shoutory/core/rss/parse";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";

// The one place a feed address is fetched, for the save and for the job. The address is the member's, so it is reached
// only through the egress client under the operator policy. The reason a read failed is a fixed word that never names the
// host, the address or the egress class.

export type FeedFetch = (request: EgressRequest) => Promise<EgressResponse>;

export type FeedFailure =
  | "address_not_allowed"
  | "too_large"
  | "fetch_failed"
  | "error_status"
  | "encoded_reply"
  | "not_a_feed";

export type FeedRead =
  | {
      readonly kind: "feed";
      readonly ttlMinutes: number | null;
      readonly items: readonly FeedItem[];
      readonly etag: string | null;
      readonly lastModified: string | null;
    }
  | { readonly kind: "not_modified" }
  | { readonly kind: "failed"; readonly reason: FeedFailure };

export interface Validators {
  readonly etag: string | null;
  readonly lastModified: string | null;
}

/** The whole fetch, body included. */
const FEED_TIMEOUT_MS = 30_000;
const MAX_VALIDATOR = 256;

const ACCEPT = "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8";

function failureOf(error: EgressError): FeedFailure {
  switch (error.class) {
    case "invalid_url":
    case "blocked_url":
    case "blocked_address":
    case "host_not_allowed":
    case "too_many_redirects":
    case "redirect_refused":
      return "address_not_allowed";
    case "size_exceeded":
      return "too_large";
    default:
      return "fetch_failed";
  }
}

const header = (response: EgressResponse, name: string): string | null => {
  const value = response.headers[name];
  const text = Array.isArray(value) ? value[0] : value;
  return text !== undefined && text.length > 0 && text.length <= MAX_VALIDATOR ? text : null;
};

function conditional(validators: Validators | undefined): Record<string, string> {
  if (validators === undefined) return {};
  return {
    ...(validators.etag === null ? {} : { "if-none-match": validators.etag }),
    ...(validators.lastModified === null ? {} : { "if-modified-since": validators.lastModified }),
  };
}

function readOf(response: EgressResponse, conditionalGet: boolean): FeedRead {
  if (response.status === 304) return conditionalGet ? { kind: "not_modified" } : failed("fetch_failed");
  if (response.status !== 200) return failed("error_status");
  const encoding = response.headers["content-encoding"];
  if (encoding !== undefined && String(encoding).trim().toLowerCase() !== "identity") {
    return failed("encoded_reply");
  }
  const contentType = response.headers["content-type"];
  const parsed = parseFeed(response.body, typeof contentType === "string" ? contentType : undefined);
  if (!parsed.ok) return failed(parsed.reason === "too_large" ? "too_large" : "not_a_feed");
  return {
    kind: "feed",
    ttlMinutes: parsed.feed.ttlMinutes,
    items: parsed.feed.items,
    etag: header(response, "etag"),
    lastModified: header(response, "last-modified"),
  };
}

const failed = (reason: FeedFailure): FeedRead => ({ kind: "failed", reason });

export async function readFeed(
  getFeed: FeedFetch,
  url: string,
  options: { validators?: Validators; signal?: AbortSignal } = {},
): Promise<FeedRead> {
  const conditionalHeaders = conditional(options.validators);
  let response: EgressResponse;
  try {
    response = await getFeed({
      url,
      headers: { "accept-encoding": "identity", accept: ACCEPT, ...conditionalHeaders },
      timeoutMs: FEED_TIMEOUT_MS,
      maxBytes: FEED_PARSE_LIMITS.bytes,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    return failed(failureOf(error));
  }
  return readOf(response, Object.keys(conditionalHeaders).length > 0);
}
