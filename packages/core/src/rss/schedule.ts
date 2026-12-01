const MINUTE_MS = 60_000;
const INTERVAL_MAX = 1440;
const BACKOFF_FROM = 5;

/** The member's interval, raised to the feed's own `ttl` and never above a day. */
export function intervalOf(interval: number, ttlMinutes: number | null): number {
  return Math.min(INTERVAL_MAX, Math.max(interval, ttlMinutes ?? 0));
}

export interface FeedState {
  readonly failures: number;
  readonly interval: number;
  readonly ttl: number | null;
}

export type FetchOutcome = { readonly kind: "fetched" | "not_modified" | "failure" };

export interface NextRun {
  readonly failures: number;
  readonly nextFetchAt: Date;
}

// A 304 is a success: the document is unchanged and the source is healthy. From the fifth failure in a row each further
// one doubles the wait, up to a day.
export function nextRun(now: Date, state: FeedState, outcome: FetchOutcome): NextRun {
  const base = intervalOf(state.interval, state.ttl);
  if (outcome.kind !== "failure") {
    return { failures: 0, nextFetchAt: new Date(now.getTime() + base * MINUTE_MS) };
  }
  const failures = state.failures + 1;
  const doublings = Math.max(0, failures - BACKOFF_FROM + 1);
  const wait = Math.min(INTERVAL_MAX, base * 2 ** Math.min(doublings, 12));
  return { failures, nextFetchAt: new Date(now.getTime() + wait * MINUTE_MS) };
}
