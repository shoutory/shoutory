import type { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import type { AppPool } from "@shoutory/db/pool";
import { ipSubject } from "../../auth/throttle.js";
import { Refusal } from "../../errors/refusal.js";

type LimiterScope = "ip" | "session_user" | "api_key" | "api_user" | "api_validate";

/** One bucket as the response headers state it. */
export interface Reading {
  readonly name: LimiterScope;
  readonly capacity: number;
  readonly windowSeconds: number;
  readonly remaining: number;
}

interface Policy {
  readonly capacity: number;
  readonly windowSeconds: number;
}

interface Taken {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retry_after_seconds: number;
}

const UNAVAILABLE_WAIT_SECONDS = 5;

/** A refusal that also carries the buckets it read, so the answer can still say what the limits are. */
export class LimitRefusal extends Refusal {
  constructor(
    code: "too_many_requests" | "service_unavailable",
    message: string,
    readonly readings: readonly Reading[],
    options: { readonly retryAfterSeconds?: number; readonly cause?: unknown } = {},
  ) {
    super(code, message, options);
    this.name = "LimitRefusal";
  }
}

/** A database that cannot answer refuses too: the limiter never lets a call pass unmeasured. */
export interface RateLimiter {
  /** One token from the address bucket, for a call that no identity pays for. */
  spendAddress(address: string): Promise<readonly Reading[]>;
  /** One token from the bucket of a person's own signed-in calls. */
  spendSession(userId: string): Promise<readonly Reading[]>;
  /** One token from a person's automation bucket, for a connected app that reaches no workspace. */
  spendUser(userId: string, prior: readonly Reading[]): Promise<readonly Reading[]>;
  /**
   * One token from the key's bucket, then one from its creator's, which all of the creator's keys and connected apps
   * share. When the second refuses, the key's token is given back: the call did no work.
   */
  /** A null creator spends the key's bucket alone, for a call that already took the creator's. */
  spendKey(keyId: string, creatorId: string | null, prior: readonly Reading[]): Promise<readonly Reading[]>;
  /** One token from the bucket of a call that has its own, taken after the principal's: the write buckets are untouched. */
  spendValidate(subject: string, prior: readonly Reading[]): Promise<readonly Reading[]>;
}

interface Buckets {
  policyOf(scope: LimiterScope): Promise<Policy>;
  known(scope: LimiterScope): Policy | undefined;
  take(scope: LimiterScope, subject: string): Promise<Taken>;
  /** Puts one token back; a bucket never holds more than its capacity. */
  refund(scope: LimiterScope, subject: string): Promise<void>;
}

// The numbers live in the database only; each is read once per scope and kept, since a limit is a constant.
function createBuckets(pool: AppPool, pepper: SealedSecret): Buckets {
  const policies = new Map<LimiterScope, Policy>();
  return {
    async policyOf(scope) {
      const cached = policies.get(scope);
      if (cached !== undefined) return cached;
      const found = await pool.query("SELECT * FROM app.bucket_policy($1)", [scope]);
      const row = found.rows[0] as { capacity: number; refill_seconds: number };
      const policy = { capacity: row.capacity, windowSeconds: row.refill_seconds };
      policies.set(scope, policy);
      return policy;
    },
    known: (scope) => policies.get(scope),
    async take(scope, subject) {
      const key = pepperDigest(pepper, scope, subject);
      const answer = await pool.query("SELECT * FROM app.bucket_take($1, $2, 1)", [key, scope]);
      return answer.rows[0] as Taken;
    },
    async refund(scope, subject) {
      await pool.query("SELECT * FROM app.bucket_take($1, $2, -1)", [
        pepperDigest(pepper, scope, subject),
        scope,
      ]);
    },
  };
}

export function createRateLimiter(deps: { pool: AppPool; pepper: SealedSecret }): RateLimiter {
  const buckets = createBuckets(deps.pool, deps.pepper);

  async function spendOne(scope: LimiterScope, subject: string, readings: Reading[]): Promise<void> {
    const policy = await buckets.policyOf(scope);
    const taken = await buckets.take(scope, subject);
    readings.push({ name: scope, ...policy, remaining: taken.remaining });
    if (!taken.allowed) {
      throw new LimitRefusal("too_many_requests", `bucket ${scope} is empty`, readings, {
        retryAfterSeconds: Math.max(1, taken.retry_after_seconds),
      });
    }
  }

  // Only the buckets whose limits are already known can be named; none of them has a token to count on.
  const unreadable = (scopes: readonly LimiterScope[]): Reading[] =>
    scopes.flatMap((name) => {
      const policy = buckets.known(name);
      return policy === undefined ? [] : [{ name, ...policy, remaining: 0 }];
    });

  // A refusal of a bucket passes as it is; anything else, a database that cannot answer included, refuses as unavailable.
  async function guarded(scopes: readonly LimiterScope[], work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (error instanceof LimitRefusal) throw error;
      throw new LimitRefusal("service_unavailable", "the rate limiter could not answer", unreadable(scopes), {
        retryAfterSeconds: UNAVAILABLE_WAIT_SECONDS,
        cause: error,
      });
    }
  }

  // One token of one bucket, added to what the steps before read.
  async function one(scope: LimiterScope, subject: string, prior: readonly Reading[] = []) {
    const readings = [...prior];
    await guarded([scope], () => spendOne(scope, subject, readings));
    return readings;
  }

  return {
    spendAddress: (address) => one("ip", ipSubject(address)),
    spendSession: (userId) => one("session_user", userId),
    spendUser: (userId, prior) => one("api_user", userId, prior),
    spendValidate: (subject, prior) => one("api_validate", subject, prior),
    async spendKey(keyId, creatorId, prior) {
      const readings = [...prior];
      await guarded(["api_key", "api_user"], async () => {
        await spendOne("api_key", keyId, readings);
        if (creatorId === null) return;
        try {
          await spendOne("api_user", creatorId, readings);
        } catch (error) {
          if (error instanceof LimitRefusal) await buckets.refund("api_key", keyId);
          throw error;
        }
      });
      return readings;
    },
  };
}

const item = (name: string, params: string): string => `"${name}";${params}`;

// The policy and the current limit as the IETF draft names them (draft-ietf-httpapi-ratelimit-headers-12: items are
// strings, q is the quota and w its window for a policy; a is the quota available and w the window for a limit), and
// the three older X- fields from the bucket with the least left, reset in seconds until it is full again.
export function rateLimitHeaders(readings: readonly Reading[]): Record<string, string> {
  const [first, ...rest] = readings;
  if (first === undefined) return {};
  const tightest = rest.reduce((least, next) => (next.remaining < least.remaining ? next : least), first);
  const reset = Math.ceil(
    ((tightest.capacity - tightest.remaining) * tightest.windowSeconds) / tightest.capacity,
  );
  return {
    "RateLimit-Policy": readings.map((r) => item(r.name, `q=${r.capacity};w=${r.windowSeconds}`)).join(", "),
    RateLimit: readings.map((r) => item(r.name, `a=${r.remaining};w=${r.windowSeconds}`)).join(", "),
    "X-RateLimit-Limit": String(tightest.capacity),
    "X-RateLimit-Remaining": String(tightest.remaining),
    "X-RateLimit-Reset": String(reset),
  };
}
