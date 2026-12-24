import { randomBytes, randomUUID } from "node:crypto";
import { type Aad, FORMAT_VERSION, open, seal } from "@shoutory/core/crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepSsoSessions } from "../../src/jobs/sso-sweep.js";
import { createLogger } from "../../src/logging/logger.js";
import { OidcSim, SIM_CLIENT_ID, SIM_CLIENT_SECRET, SIM_ISSUER } from "../support/oidc-sim.js";
import { type Fixture, keys, startFixture } from "./auth/harness.js";

const sim = await new OidcSim().ready();
const REFRESH = "refresh-token-fixture";
let fx: Fixture;
let counter = 0;

beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

interface Live {
  readonly org: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly cookie: string;
}

type Admin = Parameters<Parameters<Fixture["admin"]>[0]>[0];

const aad = (scopeId: string, ownerId: string, credentialKind: Aad["credentialKind"]): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId,
  ownerId,
  credentialKind,
  generation: 0,
});

async function plantProvider(client: Admin, org: string, salt: Buffer): Promise<void> {
  const id = randomUUID();
  const s = seal(SIM_CLIENT_SECRET, aad(org, id, "sso_client_secret"), keys, salt);
  await client.query(
    `INSERT INTO app.sso_providers (id, organization_id, issuer, client_id, secret_format_version, secret_key_id,
       secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
     VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10, $11)`,
    [
      id,
      org,
      SIM_ISSUER,
      SIM_CLIENT_ID,
      s.keyId,
      s.iv,
      s.ciphertext,
      s.tag,
      s.wrapIv,
      s.wrapTag,
      s.wrappedDek,
    ],
  );
}

async function plantToken(client: Admin, live: Live, salt: Buffer, refresh: string | undefined) {
  const s =
    refresh === undefined
      ? undefined
      : seal(refresh, aad(live.org, live.sessionId, "sso_refresh_token"), keys, salt);
  await client.query(
    `INSERT INTO app.sso_session_tokens (session_id, organization_id, secret_format_version, secret_key_id, secret_iv,
       secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      live.sessionId,
      live.org,
      s ? 1 : null,
      s?.keyId,
      s?.iv,
      s?.ciphertext,
      s?.tag,
      s?.wrapIv,
      s?.wrapTag,
      s?.wrappedDek,
    ],
  );
}

// A signed-in person whose session was made by a company sign-in of an organization with the given lifetime.
async function companySession(o: { hours?: number; refresh?: string } = {}): Promise<Live> {
  const email = `sso-live-${++counter}@example.test`;
  const cookie = await fx.signedIn(email);
  return fx.admin(async (client) => {
    const userId = (await client.query('SELECT id FROM auth."user" WHERE email = $1', [email])).rows[0].id;
    const sessionId = (await client.query("SELECT id FROM auth.session WHERE user_id = $1", [userId])).rows[0]
      .id;
    const org = (
      await client.query(
        "INSERT INTO app.organizations (name, slug, type, sso_session_max_hours) VALUES ($1, $1, 'team', $2) RETURNING id",
        [`sso-live-${counter}-${randomUUID().slice(0, 6)}`, o.hours ?? 12],
      )
    ).rows[0].id as string;
    const salt = randomBytes(32);
    await client.query("INSERT INTO app.organization_key_salts (organization_id, salt) VALUES ($1, $2)", [
      org,
      salt,
    ]);
    await plantProvider(client, org, salt);
    const live = { org, userId, sessionId, cookie };
    await plantToken(client, live, salt, o.refresh);
    return live;
  });
}

const ageSession = (live: Live, minutes: number) =>
  fx.admin((client) =>
    client.query("UPDATE auth.session SET created_at = now() - make_interval(mins => $2) WHERE id = $1", [
      live.sessionId,
      minutes,
    ]),
  );
const getSession = (live: Live, peek = false) =>
  fx.request("/api/auth/get-session", {
    method: "GET",
    headers: { cookie: live.cookie, ...(peek ? { "x-shoutory-session-peek": "1" } : {}) },
  });
const alive = (live: Live) =>
  fx.admin(
    async (client) =>
      Number(
        (await client.query("SELECT count(*) FROM auth.session WHERE id = $1", [live.sessionId])).rows[0]
          .count,
      ) === 1,
  );

describe("the lifetime of the organization that made the session", () => {
  it.each([
    ["inside a 2 hour lifetime", 2, 90, 200],
    ["past a 2 hour lifetime", 2, 130, 401],
    ["past the default 12 hours", 12, 12 * 60 + 5, 401],
  ])("a session %s answers %i", async (_title, hours, ageMinutes, status) => {
    const live = await companySession({ hours });
    await ageSession(live, ageMinutes);
    expect((await getSession(live)).status).toBe(status);
  });

  it("reports an expiry no later than the organization's, and a peek does not move it", async () => {
    const live = await companySession({ hours: 1 });
    await ageSession(live, 20);
    const read = async (peek: boolean) =>
      ((await (await getSession(live, peek)).json()) as { data: { session: { expiresAt: string } } }).data
        .session.expiresAt;
    const created = Date.now() - 20 * 60_000;
    const [plain, peeked] = [await read(false), await read(true)];
    expect(new Date(plain).getTime()).toBeLessThanOrEqual(created + 60 * 60_000 + 5_000);
    expect(peeked).toBe(plain);
  });
});

const sweep = (fetchWith: typeof fetch = sim.fetch, now: () => number = Date.now, closing?: AbortSignal) =>
  sweepSsoSessions({
    ...(closing === undefined ? {} : { closing }),
    pool: fx.db.pool("worker"),
    authPool: fx.db.pool("auth"),
    keys,
    fetch: fetchWith,
    logger: createLogger({ secrets: [REFRESH], stream: { write: () => undefined } }),
    now,
  });

type Planned = { status: number; body: Record<string, unknown> };
const ENDS: [string, Planned][] = [
  ["a refused refresh (invalid_grant)", { status: 400, body: { error: "invalid_grant" } }],
  ["a refused token (invalid_token)", { status: 401, body: { error: "invalid_token" } }],
];
const KEEPS: [string, Planned | "timeout"][] = [
  ["a server error", { status: 503, body: { error: "temporarily_unavailable" } }],
  ["a bad gateway", { status: 502, body: {} }],
  ["another 400 (invalid_request)", { status: 400, body: { error: "invalid_request" } }],
  ["a timeout", "timeout"],
  ["a good answer", { status: 200, body: { access_token: "x", token_type: "Bearer" } }],
];

describe("the sweep of provider sessions", () => {
  it.each(ENDS)("%s ends the session", async (_title, planned) => {
    const live = await companySession({ refresh: REFRESH });
    sim.refresh.set(REFRESH, planned);
    const result = await sweep();
    expect([await alive(live), result.ended >= 1]).toEqual([false, true]);
  });

  it.each(KEEPS)("%s keeps the session", async (_title, planned) => {
    const live = await companySession({ refresh: REFRESH });
    if (planned === "timeout") {
      const timing = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
      const result = await sweep(timing as unknown as typeof fetch);
      expect([await alive(live), result.ended]).toEqual([true, 0]);
      return;
    }
    sim.refresh.set(REFRESH, planned);
    await sweep();
    expect(await alive(live)).toBe(true);
  });

  it("ends a refused session before the next one in the run is asked about", async () => {
    const [first, second] = [
      await companySession({ refresh: "refresh-ends-a" }),
      await companySession({ refresh: "refresh-ends-b" }),
    ];
    for (const token of ["refresh-ends-a", "refresh-ends-b"]) {
      sim.refresh.set(token, { status: 400, body: { error: "invalid_grant" } });
    }
    const aliveAtAsk: number[] = [];
    const watching: typeof fetch = async (input, init) => {
      const asked = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
      if (asked.startsWith("refresh-ends-")) {
        aliveAtAsk.push([await alive(first), await alive(second)].filter(Boolean).length);
      }
      return sim.fetch(input, init);
    };
    await sweep(watching);
    expect(aliveAtAsk.sort()).toEqual([1, 2]);
  });

  it("checks every session that is due in one run, past the first claim of 20", async () => {
    const live = await companySession({ refresh: REFRESH });
    await moreSessions(live, 21);
    const result = await sweep();
    expect(result.checked).toBe(22);
  });

  it("claims no more once ten minutes have passed", async () => {
    const live = await companySession({ refresh: REFRESH });
    await moreSessions(live, 44);
    let clock = Date.now();
    const slow: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/token")) clock += 20_000;
      return sim.fetch(input, init);
    };
    const result = await sweep(slow, () => clock);
    expect(result.checked).toBe(40);
  });
});

describe("a sweep that is stopped", () => {
  it("on a stop asks the provider about no further session", async () => {
    for (const refresh of ["refresh-stop-a", "refresh-stop-b"]) await companySession({ refresh });
    const closing = new AbortController();
    let asked = 0;
    const stopping: typeof fetch = async (input, init) => {
      const token = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
      if (token.startsWith("refresh-stop-")) {
        asked += 1;
        closing.abort();
      }
      return sim.fetch(input, init);
    };
    await sweep(stopping, Date.now, closing.signal);
    expect(asked).toBe(1);
  });
});

async function moreSessions(live: Live, count: number): Promise<void> {
  await fx.admin(async (client) => {
    const salt = (
      await client.query("SELECT salt FROM app.organization_key_salts WHERE organization_id = $1", [live.org])
    ).rows[0].salt as Buffer;
    for (let n = 0; n < count; n++) {
      const sessionId = randomUUID();
      await client.query(
        "INSERT INTO auth.session (id, expires_at, token, user_id) VALUES ($1, now() + interval '7 days', $2, $3)",
        [sessionId, `token-${sessionId}`, live.userId],
      );
      await plantToken(client, { ...live, sessionId }, salt, REFRESH);
    }
  });
}

// The refresh token as the row holds it, opened with the generation the row carries.
const storedRefresh = (live: Live) =>
  fx.admin(async (client) => {
    const row = (
      await client.query(
        `SELECT k.*, s.salt FROM app.sso_session_tokens k
           JOIN app.organization_key_salts s ON s.organization_id = k.organization_id WHERE k.session_id = $1`,
        [live.sessionId],
      )
    ).rows[0];
    return open(
      {
        formatVersion: row.secret_format_version,
        keyId: row.secret_key_id,
        iv: row.secret_iv,
        ciphertext: row.secret_ciphertext,
        tag: row.secret_auth_tag,
        wrapIv: row.secret_wrap_iv,
        wrapTag: row.secret_wrap_tag,
        wrappedDek: row.secret_wrapped_dek,
      },
      { ...aad(live.org, live.sessionId, "sso_refresh_token"), generation: row.secret_generation ?? 0 },
      keys,
      row.salt,
    ).expose();
  });

describe("the sweep of provider sessions: rotating", () => {
  it("a rotated refresh token is sealed again, and the next sweep presents the new one", async () => {
    const live = await companySession({ refresh: REFRESH });
    sim.refresh.set(REFRESH, {
      status: 200,
      body: { access_token: "x", token_type: "Bearer", refresh_token: "rotated-refresh-token" },
    });
    await sweep();
    expect([await alive(live), await storedRefresh(live)]).toEqual([true, "rotated-refresh-token"]);
  });
});
