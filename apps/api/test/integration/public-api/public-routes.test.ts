import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { createAppPool } from "@shoutory/db/pool";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ipSubject } from "../../../src/auth/throttle.js";
import { createRateLimiter } from "../../../src/public/v1/rate-limit.js";
import { requestLogSettled } from "../../../src/routes/define-route.js";
import { leaks as canaryLeaks } from "../../support/canary.js";
import {
  CANARY,
  handled,
  KNOWN_ITEM,
  MISSING_ITEM,
  PLANTED,
  registerFixtureRoutes,
  WS_TEMPLATE,
} from "../../support/public-fixture-routes.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../../support/tenancy.js";
import { type Fixture, PEPPER, startFixture } from "../auth/harness.js";

const WS = WS_TEMPLATE;
const pepper = new SealedSecret(PEPPER);

let fx: Fixture;
let ws: string;
let other: string;
type User = { id: string; cookie: string };
let owner: User;
let viewer: User;
let outsider: User;
let foreign: User;

beforeAll(async () => {
  fx = await startFixture({ routes: registerFixtureRoutes });
  [owner, viewer, outsider, foreign] = (await Promise.all(
    ["owner", "viewer", "outsider", "foreign"].map((name) => signedUser(fx, `public-${name}`)),
  )) as [User, User, User, User];
  ws = await seedWorkspace(fx, await seedOrganization(fx, owner.id));
  other = await seedWorkspace(fx, await seedOrganization(fx, foreign.id));
  await addWorkspaceMember(fx, ws, owner.id, "owner");
  await addWorkspaceMember(fx, ws, viewer.id, "viewer");
  await addWorkspaceMember(fx, other, foreign.id, "owner");
}, 60_000);
afterAll(() => fx.close());

let host = 0;
const peer = (): string => `203.0.113.${++host}`;
const at = (workspace: string, rest: string): string => `/api/v1/workspaces/${workspace}/fixture${rest}`;
const get = (path: string, who?: { cookie: string }, from = peer(), headers: Record<string, string> = {}) =>
  fx.request(path, { peer: from, headers: { ...(who ? { cookie: who.cookie } : {}), ...headers } });

// The stored count, which only a take changes: the count a read answers also moves with the refill, and the ip and
// user buckets refill several tokens a second. A bucket nothing has taken from has no row and is full.
async function stored(scope: string, subject: string, full: number): Promise<number> {
  const found = await fx.admin((client) =>
    client.query("SELECT tokens FROM app.rate_buckets WHERE scope = $1 AND key = $2", [
      scope,
      pepperDigest(pepper, scope, subject),
    ]),
  );
  return (found.rows[0]?.tokens as number | undefined) ?? full;
}
const ipLeft = (address: string) => stored("ip", ipSubject(address), 300);

// Sets a bucket to a count and stops its refill until the next take, so the next take is the only change.
const freeze = (scope: string, subject: string, tokens: number) =>
  fx.admin((client) =>
    client.query(
      `INSERT INTO app.rate_buckets (scope, key, tokens, refilled_at)
         VALUES ($1, $2, $3, clock_timestamp() + interval '1 hour')
         ON CONFLICT ON CONSTRAINT rate_buckets_pkey
         DO UPDATE SET tokens = EXCLUDED.tokens, refilled_at = EXCLUDED.refilled_at`,
      [scope, pepperDigest(pepper, scope, subject), tokens],
    ),
  );
const errorOf = async (answer: Response) =>
  ((await answer.clone().json()) as { error: { code: string; requestId: string } }).error;

describe("a publicApi route answers only its output schema", () => {
  it("strips a planted column at the top, inside a nested object and inside every array item", async () => {
    const answer = await get(at(ws, "/rows"), owner);
    expect(answer.status).toBe(200);
    const text = await answer.text();
    expect(text).not.toContain(PLANTED);
    const body = JSON.parse(text) as { data: { items: Record<string, unknown>[] } };
    expect(Object.keys(body.data)).toEqual(["items"]);
    for (const item of body.data.items) {
      expect(Object.keys(item).sort()).toEqual(["id", "nested", "title"]);
      expect(item.nested).toEqual({ a: "kept" });
    }
  });

  it("answers internal_error with no row data in the body or in any log line when the answer fails its schema", async () => {
    const answer = await get(at(ws, "/broken"), owner);
    const text = await answer.text();
    expect(answer.status).toBe(500);
    expect((JSON.parse(text) as { error: { code: string; details?: unknown } }).error).toMatchObject({
      code: "internal_error",
    });
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain("password_hash");
    await vi.waitFor(() => expect(fx.logged.join("\n")).toContain("internal_error"));
    expect(canaryLeaks(fx.logged.join("\n"), [CANARY])).toEqual([]);
  });
});

// The name is matched without case, percent-decoded, and on every repeat; the value never reaches an answer or a log.
const CREDENTIAL_QUERIES: [string, string][] = [
  ["api_key", `?api_key=${CANARY}`],
  ["API_KEY in capitals", `?API_KEY=${CANARY}`],
  ["access_token in mixed case", `?Access_Token=${CANARY}`],
  ["token", `?token=${CANARY}`],
  ["key", `?key=${CANARY}`],
  ["a percent-encoded name", `?%61pi_key=${CANARY}`],
  ["a percent-encoded underscore", `?access%5Ftoken=${CANARY}`],
  ["a repeated name among others", `?a=1&token=first&token=${CANARY}&b=2`],
  ["apikey", `?apikey=${CANARY}`],
  ["api-key", `?api-key=${CANARY}`],
  ["auth_token", `?auth_token=${CANARY}`],
  ["authorization", `?authorization=${CANARY}`],
  ["x-api-key", `?x-api-key=${CANARY}`],
  ["access-token", `?access-token=${CANARY}`],
  ["auth-token", `?auth-token=${CANARY}`],
  ["bearer", `?bearer=${CANARY}`],
  ["refresh_token, from the shared list", `?refresh_token=${CANARY}`],
  ["a value that starts with the key prefix, under any name", `?note=shy_${CANARY}`],
  ["a percent-encoded key prefix", `?note=%73hy_${CANARY}`],
];

describe("a credential in the query string of a publicApi route", () => {
  it.each(CREDENTIAL_QUERIES)(
    "is refused with 400 credential_in_url before authentication: %s",
    async (_name, query) => {
      const answer = await get(at(ws, `/items/${KNOWN_ITEM}${query}`));
      const text = await answer.text();
      expect(answer.status).toBe(400);
      expect(JSON.parse(text).error.code).toBe("credential_in_url");
      expect(text).not.toContain(CANARY);
      expect(canaryLeaks(fx.logged.join("\n"), [CANARY])).toEqual([]);
    },
  );

  it("is not looked for on a route that is not publicApi, and a request without one is told it has no session", async () => {
    expect((await get(`/fixture/plain?token=${CANARY}`)).status).toBe(200);
    const noSession = await get(at(ws, `/items/${KNOWN_ITEM}`));
    expect(noSession.status).toBe(401);
    expect((await errorOf(noSession)).code).toBe("unauthenticated");
  });
});

describe("the address bucket of a publicApi route", () => {
  it.each([
    ["a 401 with no session", () => at(ws, `/items/${KNOWN_ITEM}`), undefined, 401],
    [
      "a refused credential in the URL",
      () => at(ws, `/items/${KNOWN_ITEM}?api_key=${CANARY}`),
      undefined,
      400,
    ],
    ["an input that fails validation", () => at(ws, `/items/${KNOWN_ITEM}?limit=1`), "owner", 400],
  ] as const)("is spent by %s and never given back", async (_name, path, who, status) => {
    const from = peer();
    const answer = await get(path(), who === "owner" ? owner : undefined, from);
    expect(answer.status).toBe(status);
    expect(await ipLeft(from)).toBe(299);
  });

  it("is keyed by the resolved client address, never by a forwarded header an untrusted peer sent", async () => {
    const [from, spoofed] = [peer(), "198.18.0.77"];
    await get("/api/v1/fixture/open", undefined, from, { "x-forwarded-for": spoofed });
    expect(await ipLeft(from)).toBe(299);
    expect(await ipLeft(spoofed)).toBe(300);
  });

  it("is one bucket for two api instances on one database: what one spends is gone from the other", async () => {
    const second = fx.appOn(fx.db.url("auth"));
    const open = "/api/v1/fixture/open";
    const from = peer();
    await freeze("ip", ipSubject(from), 2);
    expect((await get(open, undefined, from)).status).toBe(200);
    expect((await fx.request(open, { peer: from }, second)).status).toBe(200);
    expect((await get(open, undefined, from)).status).toBe(429);
    expect((await fx.request(open, { peer: from }, second)).status).toBe(429);
  });

  it("refuses with too_many_requests and Retry-After once it is empty, before the handler runs", async () => {
    const from = peer();
    expect((await get("/api/v1/fixture/open", undefined, from)).status).toBe(200);
    await fx.admin((client) =>
      client.query(
        "UPDATE app.rate_buckets SET tokens = 0, refilled_at = clock_timestamp() + interval '1 hour' WHERE scope = 'ip' AND key = $1",
        [pepperDigest(pepper, "ip", ipSubject(from))],
      ),
    );
    const before = handled.count;
    const answer = await get("/api/v1/fixture/open", undefined, from);
    expect(answer.status).toBe(429);
    expect((await errorOf(answer)).code).toBe("too_many_requests");
    expect(Number(answer.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(handled.count).toBe(before);
  });
});

// The two list fields of the draft: members are quoted strings with integer parameters, nothing else.
const MEMBER = /^"([a-z_]+)";(q|a)=(\d+);w=(\d+)$/;
function members(field: string | null, parameter: "q" | "a"): [string, number, number][] {
  return (field ?? "").split(", ").map((text) => {
    const match = MEMBER.exec(text);
    expect(match, text).not.toBeNull();
    expect(match?.[2]).toBe(parameter);
    return [match?.[1] ?? "", Number(match?.[3]), Number(match?.[4])];
  });
}

describe("the rate limit headers of a publicApi route", () => {
  const FULL = [
    ["ip", 300, 60],
    ["api_user", 1200, 60],
  ];
  // Both buckets are set and stopped, so the counts the headers state are exact.
  it.each([
    ["a 200", 100, 5, `/items/${KNOWN_ITEM}`, 200, FULL, [99, 4], ["1200", "4", "60"]],
    ["a 429 from the address bucket", 0, 5, "/items-open", 429, FULL.slice(0, 1), [0], ["300", "0", "60"]],
    ["a 429 from the user bucket", 100, 0, `/items/${KNOWN_ITEM}`, 429, FULL, [99, 0], ["1200", "0", "60"]],
  ] as const)(
    "state the policy, the current limit and the X- fields on %s",
    async (_name, ipTokens, userTokens, route, status, policy, left, [limit, remaining, reset]) => {
      const from = peer();
      await freeze("ip", ipSubject(from), ipTokens);
      await freeze("api_user", viewer.id, userTokens);
      const answer =
        route === "/items-open"
          ? await get("/api/v1/fixture/open", undefined, from)
          : await get(at(ws, route), viewer, from);
      expect(answer.status).toBe(status);
      expect(members(answer.headers.get("ratelimit-policy"), "q")).toEqual(policy);
      expect(members(answer.headers.get("ratelimit"), "a")).toEqual(
        policy.map(([name, , window], at) => [name, left[at], window]),
      );
      expect(answer.headers.get("x-ratelimit-limit")).toBe(limit);
      expect(answer.headers.get("x-ratelimit-remaining")).toBe(remaining);
      expect(answer.headers.get("x-ratelimit-reset")).toBe(reset);
      if (status === 429) expect(Number(answer.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      else expect(answer.headers.get("retry-after")).toBeNull();
    },
  );
});

describe("the address bucket behind a trusted proxy", () => {
  it("is keyed by the address the proxy forwarded, not by the proxy", async () => {
    const behind = await startFixture({ routes: registerFixtureRoutes, trustedProxies: ["203.0.113.0/24"] });
    try {
      const [proxy, client] = [peer(), "198.18.0.88"];
      const answer = await behind.request("/api/v1/fixture/open", {
        peer: proxy,
        headers: { "x-forwarded-for": client },
      });
      expect(answer.status).toBe(200);
      const left = async (address: string) =>
        (
          await behind.admin((db) =>
            db.query("SELECT tokens FROM app.rate_buckets WHERE scope = 'ip' AND key = $1", [
              pepperDigest(pepper, "ip", ipSubject(address)),
            ]),
          )
        ).rows.map((row) => row.tokens as number);
      expect(await left(client)).toEqual([299]);
      expect(await left(proxy)).toEqual([]);
    } finally {
      await behind.close();
    }
  }, 60_000);
});

describe("a publicApi route whose limiter cannot reach its database", () => {
  it("answers 503 service_unavailable with Retry-After and never runs the handler", async () => {
    const dead = createAppPool("postgres://nobody:none@127.0.0.1:1/none", () => undefined);
    const down = await startFixture({
      routes: registerFixtureRoutes,
      limiter: createRateLimiter({ pool: dead, pepper }),
    });
    try {
      const before = handled.count;
      const answer = await down.request("/api/v1/fixture/open", { peer: peer() });
      expect(answer.status).toBe(503);
      expect((await errorOf(answer)).code).toBe("service_unavailable");
      expect(answer.headers.get("retry-after")).toBe("5");
      expect(handled.count).toBe(before);
    } finally {
      await dead.end();
      await down.close();
    }
  }, 60_000);
});

describe("the principal buckets of a publicApi route", () => {
  it("never let one user's empty bucket refuse another user of the same workspace", async () => {
    expect((await get(at(ws, `/items/${KNOWN_ITEM}`), owner)).status).toBe(200);
    expect((await get(at(ws, `/items/${KNOWN_ITEM}`), viewer)).status).toBe(200);
    await fx.admin((client) =>
      client.query(
        "UPDATE app.rate_buckets SET tokens = 0, refilled_at = clock_timestamp() + interval '1 hour' WHERE scope = 'api_user' AND key = $1",
        [pepperDigest(pepper, "api_user", owner.id)],
      ),
    );
    const refused = await get(at(ws, `/items/${KNOWN_ITEM}`), owner);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).not.toBeNull();
    expect((await get(at(ws, `/items/${KNOWN_ITEM}`), viewer)).status).toBe(200);
  });

  it.each([
    ["a 403 for a missing permission", () => at(ws, "/edit"), 403],
    ["a 404 for a missing item", () => at(ws, `/items/${MISSING_ITEM}`), 404],
    ["a 500 from an answer that fails its schema", () => at(ws, "/broken"), 500],
  ] as const)("take one token that is never given back for %s", async (_name, path, status) => {
    const from = peer();
    await freeze("api_user", viewer.id, 100);
    const answer = await get(path(), viewer, from);
    expect(answer.status).toBe(status);
    expect(await stored("api_user", viewer.id, 1200)).toBe(99);
    expect(await ipLeft(from)).toBe(299);
  });
});

// A 401 without a session, a 403 for a missing permission and a 404 for a missing id, a foreign workspace and a valid
// id in a workspace the caller is not in are told apart only as this table says. The flagged-route wiring shows in the
// RateLimit-Policy header every one of them carries.
describe("what a publicApi route discloses", () => {
  it("tells 401 and 403 apart, and answers one 404 body and header set for a missing id, a foreign workspace and a workspace the caller is not in", async () => {
    const unauthenticated = await get(at(ws, `/items/${KNOWN_ITEM}`));
    const forbidden = await get(at(ws, "/edit"), viewer);
    const missing = await get(at(ws, `/items/${MISSING_ITEM}`), owner);
    const foreignWorkspace = await get(at(other, `/items/${KNOWN_ITEM}`), owner);
    const notAMember = await get(at(ws, `/items/${KNOWN_ITEM}`), outsider);
    expect([unauthenticated.status, forbidden.status]).toEqual([401, 403]);
    expect([(await errorOf(unauthenticated)).code, (await errorOf(forbidden)).code]).toEqual([
      "unauthenticated",
      "forbidden",
    ]);
    const shape = async (answer: Response) => {
      const body = (await answer.json()) as { error: { requestId: string } };
      const { requestId: _requestId, ...rest } = body.error;
      const names = [...answer.headers.keys()].sort();
      return { status: answer.status, error: rest, names };
    };
    const shapes = await Promise.all([missing, foreignWorkspace, notAMember].map(shape));
    expect(shapes[0]?.status).toBe(404);
    expect(shapes[1]).toEqual(shapes[0]);
    expect(shapes[2]).toEqual(shapes[0]);
    for (const answer of [unauthenticated, forbidden, missing, foreignWorkspace, notAMember]) {
      expect(answer.headers.get("ratelimit-policy")).not.toBeNull();
    }
  });
});

describe("the request log of a publicApi route", () => {
  it("writes one row per request, with the route template and no query string, after the answer", async () => {
    // An earlier test emptied this bucket a moment ago; a refusal by it is logged in the instance table, not here.
    await freeze("api_user", owner.id, 100);
    const answer = await get(at(ws, `/items/${KNOWN_ITEM}`), owner);
    const requestId = answer.headers.get("x-request-id") ?? "";
    await requestLogSettled(fx.app);
    const found = await fx.admin((client) =>
      client.query(
        "SELECT workspace_id, route, method, status FROM app.api_request_log WHERE request_id = $1",
        [requestId],
      ),
    );
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0]).toEqual({
      workspace_id: ws,
      route: `${WS}/items/{item_id}`,
      method: "GET",
      status: 200,
    });
  });

  it("writes no row for a request the address bucket refused, and one for a refusal by a user bucket", async () => {
    const from = peer();
    await freeze("ip", ipSubject(from), 0);
    const byAddress = (await get("/api/v1/fixture/open", undefined, from)).headers.get("x-request-id") ?? "";
    await freeze("api_user", viewer.id, 0);
    const answer = await get(at(ws, `/items/${KNOWN_ITEM}`), viewer);
    expect(answer.status).toBe(429);
    const byUser = answer.headers.get("x-request-id") ?? "";
    await requestLogSettled(fx.app);
    const found = await fx.admin((client) =>
      client.query(
        `SELECT request_id, status FROM app.api_request_log WHERE request_id = ANY($1)
         UNION ALL
         SELECT request_id, status FROM app.api_request_log_instance WHERE request_id = ANY($1)`,
        [[byAddress, byUser]],
      ),
    );
    expect(found.rows).toEqual([{ request_id: byUser, status: 429 }]);
  });

  it("puts a request with no workspace in the instance table, with the credential nowhere in it", async () => {
    const answer = await get(at(ws, `/items/${KNOWN_ITEM}?api_key=${CANARY}`));
    const requestId = answer.headers.get("x-request-id") ?? "";
    await requestLogSettled(fx.app);
    const found = await fx.admin((client) =>
      client.query(
        "SELECT row_to_json(l)::text AS line FROM app.api_request_log_instance AS l WHERE request_id = $1",
        [requestId],
      ),
    );
    expect(found.rows).toHaveLength(1);
    const text = found.rows[0].line as string;
    expect(canaryLeaks(text, [CANARY])).toEqual([]);
    expect(text).not.toContain("api_key");
  });
});

describe("the request log when its write fails", () => {
  it("logs a failed log insert at error level and answers the request exactly as it would have", async () => {
    const signature = await fx.admin(async (client) => {
      const found = await client.query(
        "SELECT oid::regprocedure::text AS name FROM pg_proc WHERE proname = 'api_log_write'",
      );
      return (found.rows[0].name as string).slice("app.api_log_write".length);
    });
    await fx.admin((client) =>
      client.query(`ALTER FUNCTION app.api_log_write${signature} RENAME TO api_log_write_off`),
    );
    try {
      await freeze("api_user", owner.id, 100);
      const answer = await get(at(ws, `/items/${KNOWN_ITEM}`), owner);
      expect(answer.status).toBe(200);
      const requestId = answer.headers.get("x-request-id") ?? "";
      await requestLogSettled(fx.app);
      const errors = fx.logged
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.level === "error" && line.requestId === requestId);
      expect(errors).toHaveLength(1);
    } finally {
      await fx.admin((client) =>
        client.query(`ALTER FUNCTION app.api_log_write_off${signature} RENAME TO api_log_write`),
      );
    }
  });
});
