import { permissionsOfScopes, type Scope } from "@shoutory/core/authz/scopes";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { withUser } from "@shoutory/db/context/scope";
import type { AppPool, AppPoolClient } from "@shoutory/db/pool";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { generateApiKey, keyDigest } from "../../../src/auth/api-key.js";
import { ipSubject } from "../../../src/auth/throttle.js";
import { callDefiner } from "../../../src/errors/definer-refusal.js";
import { type RouteRegister, requestLogSettled } from "../../../src/http/define-route.js";
import { leaks as canaryLeaks } from "../../support/canary.js";
import {
  handled,
  KNOWN_ITEM,
  registerFixtureRoutes,
  WS_TEMPLATE,
} from "../../support/public-fixture-routes.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../../support/tenancy.js";
import { type Fixture, ORIGIN, PEPPER, startFixture } from "../auth/harness.js";

const pepper = new SealedSecret(PEPPER);
const BEARER = `${WS_TEMPLATE}/bearer`;
const ITEM = z.object({ id: z.string(), title: z.string() });
const params = z.strictObject({ workspace_id: z.uuid() });
const itemParams = z.strictObject({ workspace_id: z.uuid(), item_id: z.uuid() });
const writes = { count: 0 };

// Routes that share a permission code with a neighbour and differ only in the scope they name.
function scopedRoutes({ defineRoute }: RouteRegister): void {
  for (const [name, scope, permission] of [
    ["edit", "posts:create", "posts.edit"],
    ["delete-post", "posts:delete", "posts.edit"],
    ["webhooks", "webhooks:manage", "developers.manage"],
    ["requests", "requests:read", "developers.manage"],
    ["inbox", "inbox:read", "inbox.view"],
    ["direct-messages", "inbox:read_dm", "inbox.view"],
  ] as const) {
    defineRoute({
      method: "get",
      path: `${BEARER}/${name}`,
      policy: "bearer",
      access: { workspace: "workspace_id", permission },
      scope,
      params,
      publicApi: true,
      output: ITEM,
      handler: () => ({ id: "x", title: "y" }),
    });
  }
}

// Names a smaller scope than the decision it asks the database for, so the database's own scope check answers.
function decideRoute({ defineRoute }: RouteRegister): void {
  defineRoute({
    method: "get",
    path: `${BEARER}/decide`,
    policy: "bearer",
    access: { workspace: "workspace_id", permission: "posts.view" },
    scope: "posts:read",
    params,
    publicApi: true,
    output: ITEM,
    handler: async ({ tx, scope }) => {
      await callDefiner(
        tx,
        "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, '{}', 'r', $3)",
        [scope.workspaceId, KNOWN_ITEM, Buffer.alloc(32)],
      );
      return { id: "x", title: "y" };
    },
  });
}

// Routes of the bearer policy, registered in this test's app only, next to the session ones of the shared fixture.
function bearerRoutes({ defineRoute }: RouteRegister): void {
  defineRoute({
    method: "get",
    path: `${BEARER}/items/{item_id}`,
    policy: "bearer",
    access: { workspace: "workspace_id", permission: "posts.view" },
    scope: "posts:read",
    params: itemParams,
    publicApi: true,
    output: ITEM,
    handler: ({ params: p }) => {
      handled.count += 1;
      return { id: p.item_id, title: "the item" };
    },
  });
  scopedRoutes({ defineRoute });
  decideRoute({ defineRoute });
  defineRoute({
    method: "post",
    path: `${BEARER}/write`,
    policy: "bearer",
    access: { workspace: "workspace_id", permission: "posts.edit" },
    scope: "posts:create",
    params,
    body: z.strictObject({}),
    publicApi: true,
    // This route only counts its calls: it is here for the policy, not for an effect.
    effect: false,
    output: z.object({ ok: z.boolean() }),
    handler: () => {
      writes.count += 1;
      return { ok: true };
    },
  });
  defineRoute({
    method: "get",
    path: `${WS_TEMPLATE}/step-up`,
    policy: "step_up",
    access: { workspace: "workspace_id", permission: "posts.view" },
    params,
    output: ITEM,
    handler: () => ({ id: "x", title: "y" }),
  });
  defineRoute({
    method: "post",
    path: `${WS_TEMPLATE}/session-write`,
    policy: "session",
    access: { workspace: "workspace_id", permission: "posts.edit" },
    params,
    body: z.strictObject({}),
    publicApi: true,
    effect: false,
    output: z.object({ ok: z.boolean() }),
    handler: () => {
      writes.count += 1;
      return { ok: true };
    },
  });
}

let fx: Fixture;
let org: string;
let ws: string;
let ws2: string;
let other: string;
type User = { id: string; cookie: string };
let owner: User;
let foreign: User;

beforeAll(async () => {
  fx = await startFixture({
    routes: (register) => {
      registerFixtureRoutes(register);
      bearerRoutes(register);
    },
  });
  [owner, foreign] = (await Promise.all(["key-owner", "key-foreign"].map((n) => signedUser(fx, n)))) as [
    User,
    User,
  ];
  org = await seedOrganization(fx, owner.id);
  ws = await seedWorkspace(fx, org);
  ws2 = await seedWorkspace(fx, org);
  other = await seedWorkspace(fx, await seedOrganization(fx, foreign.id));
  for (const space of [ws, ws2]) await addWorkspaceMember(fx, space, owner.id, "owner");
  await addWorkspaceMember(fx, other, foreign.id, "owner");
}, 90_000);
afterAll(() => fx.close());

let host = 0;
const peer = (): string => `198.51.100.${++host}`;
const at = (workspace: string, rest: string): string =>
  `${BEARER.replace("{workspace_id}", workspace)}${rest}`;
const item = (workspace: string): string => at(workspace, `/items/${KNOWN_ITEM}`);
const call = (
  path: string,
  headers: Record<string, string> = {},
  init: { method?: string; body?: unknown } = {},
) => fx.request(path, { peer: peer(), headers, ...init });
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

interface Minted {
  id: string;
  key: string;
  secret: string;
}
async function mint(
  creator: string,
  scopes: Scope[] = ["posts:read"],
  workspaces: string[] = [ws],
  organization = org,
): Promise<Minted> {
  const made = generateApiKey();
  const found = await withUser(fx.db.pool("app"), creator, (tx) =>
    tx.query(
      `SELECT app.create_api_key(organization_id => $1, name => 'bearer test', scopes => $2, permissions => $3,
         workspace_ids => $4, expires_at => NULL, never_expires_reason => NULL, public_id => $5, secret_hmac => $6,
         request_id => 'req-bearer-test', ip_hmac => decode(repeat('01', 32), 'hex')) AS id`,
      [
        organization,
        scopes,
        permissionsOfScopes(scopes),
        workspaces,
        made.publicId,
        keyDigest(pepper, made.secret),
      ],
    ),
  );
  return { id: found.rows[0]?.id as string, key: made.key, secret: made.secret };
}

const stored = async (scope: string, subject: string, full: number): Promise<number> => {
  const found = await fx.admin((client) =>
    client.query("SELECT tokens FROM app.rate_buckets WHERE scope = $1 AND key = $2", [
      scope,
      pepperDigest(pepper, scope, subject),
    ]),
  );
  return (found.rows[0]?.tokens as number | undefined) ?? full;
};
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
const SCOPELESS = { code: "forbidden", details: { reason: "scope_missing" } };
const shape = async (answer: Response) => {
  const { requestId: _drop, ...rest } = await errorOf(answer);
  return { status: answer.status, error: rest, names: [...answer.headers.keys()].sort() };
};

describe("the database's own check of a key's scopes", () => {
  it("answers 403 with its reason through the route", async () => {
    const { key } = await mint(owner.id);
    const answer = await call(at(ws, "/decide"), bearer(key));
    expect(answer.status).toBe(403);
    expect(await errorOf(answer)).toMatchObject(SCOPELESS);
  });
});

describe("a bearer route reads only the Authorization header", () => {
  it("authenticates a key in Bearer, and refuses the same key in a cookie, a custom header and the query string", async () => {
    const { key } = await mint(owner.id);
    const good = await call(item(ws), bearer(key));
    expect(good.status).toBe(200);
    expect(good.headers.get("cache-control")).toBe("no-store");
    expect(good.headers.get("vary")?.toLowerCase()).toContain("authorization");
    for (const headers of [
      { cookie: `shoutory_session=${key}` },
      { "x-api-key": key },
      { "x-shoutory-key": key },
      { authorization: `Basic ${Buffer.from(`user:${key}`).toString("base64")}` },
    ]) {
      const answer = await call(item(ws), headers);
      expect(answer.status, JSON.stringify(headers)).toBe(401);
    }
    const inUrl = await call(`${item(ws)}?api_key=${key}`, bearer(key));
    expect(inUrl.status).toBe(400);
    expect((await errorOf(inUrl)).code).toBe("credential_in_url");
    expect((await call(`${item(ws)}?note=${key}`)).status).toBe(400);
  });

  it("answers a cookie alone with 401, and cookie plus Bearer as the key alone", async () => {
    const { key } = await mint(owner.id);
    expect((await call(item(ws), { cookie: owner.cookie })).status).toBe(401);
    // The owner's session could edit; the key holds posts:read only, so it is the key that answers.
    expect((await call(at(ws, "/edit"), { cookie: owner.cookie })).status).toBe(401);
    const both = await call(at(ws, "/edit"), { cookie: owner.cookie, ...bearer(key) });
    expect(both.status).toBe(403);
    expect((await errorOf(both)).code).toBe("forbidden");
  });

  it("skips the browser checks for a Bearer write, and a write by cookie alone reaches no handler", async () => {
    const { key } = await mint(owner.id, ["posts:create"]);
    const before = writes.count;
    const sent = await call(at(ws, "/write"), bearer(key), { method: "POST", body: {} });
    expect(sent.status).toBe(200);
    expect(writes.count).toBe(before + 1);
    const cookieOnly = await call(at(ws, "/write"), { cookie: owner.cookie }, { method: "POST", body: {} });
    expect(cookieOnly.status).toBe(401);
    expect(cookieOnly.headers.get("www-authenticate")).toBe(NO_CREDENTIAL);
    // No cookie is read here, so a cross-site origin is no ground for a CSRF refusal: the missing credential is.
    const bare = await call(
      at(ws, "/write"),
      { "sec-fetch-site": "cross-site" },
      { method: "POST", body: {} },
    );
    expect([bare.status, bare.headers.get("www-authenticate")]).toEqual([401, NO_CREDENTIAL]);
    expect(writes.count).toBe(before + 1);
  });
});

describe("a session route given an Authorization header", () => {
  it("makes a session route refuse any Authorization header, even beside a live session", async () => {
    const { key } = await mint(owner.id);
    const before = writes.count;
    const web = { "sec-fetch-site": "same-origin", "x-shoutory-client": "web", cookie: owner.cookie };
    for (const authorization of [`Bearer ${key}`, "Bearer anything", "Basic dGVzdDp0ZXN0"]) {
      const read = await call(`${WS_TEMPLATE.replace("{workspace_id}", ws)}/items/${KNOWN_ITEM}`, {
        cookie: owner.cookie,
        authorization,
      });
      expect(read.status).toBe(401);
      const write = await call(
        `${WS_TEMPLATE.replace("{workspace_id}", ws)}/session-write`,
        { ...web, authorization },
        { method: "POST", body: {} },
      );
      expect(write.status).toBe(401);
    }
    expect(writes.count).toBe(before);
    const plain = await call(`${WS_TEMPLATE.replace("{workspace_id}", ws)}/items/${KNOWN_ITEM}`, {
      cookie: owner.cookie,
    });
    expect(plain.status).toBe(200);
  });
});

const METADATA = `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/v1"`;
const NO_CREDENTIAL = `Bearer ${METADATA}`;
const WWW = `Bearer error="invalid_token", ${METADATA}`;
const dead: [string, string, (id: string, creator: User) => Promise<unknown>][] = [
  [
    "revoked",
    "api_key_revoked",
    (id) => fx.admin((c) => c.query("UPDATE app.api_keys SET revoked_at = now() WHERE id = $1", [id])),
  ],
  [
    "expired",
    "api_key_expired",
    (id) =>
      fx.admin((c) =>
        c.query("UPDATE app.api_keys SET expires_at = now() - interval '1 day' WHERE id = $1", [id]),
      ),
  ],
  [
    "creator removed",
    "api_key_inactive",
    (_id, creator) =>
      fx.admin((c) =>
        c.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [
          ws,
          creator.id,
        ]),
      ),
  ],
  [
    "creator suspended",
    "api_key_inactive",
    (_id, creator) =>
      fx.admin((c) =>
        c.query(
          "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
          [ws, creator.id],
        ),
      ),
  ],
];

const membership = (creator: string, status: string) =>
  fx.admin((c) =>
    c.query("UPDATE app.workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2", [
      ws,
      creator,
      status,
    ]),
  );
const account = (creator: string, since: string) =>
  fx.admin((c) => c.query(`UPDATE auth."user" SET suspended_at = ${since} WHERE id = $1`, [creator]));

describe("a key whose maker is suspended", () => {
  it.each([
    ["membership", (id: string) => membership(id, "suspended"), (id: string) => membership(id, "active")],
    ["account", (id: string) => account(id, "now()"), (id: string) => account(id, "NULL")],
  ])(
    "says its maker has no access while their %s is suspended, and works again after",
    async (what, suspend, restore) => {
      const creator = await signedUser(fx, `key-resting-${what}`);
      await addWorkspaceMember(fx, ws, creator.id, "admin");
      const { key } = await mint(creator.id);
      await suspend(creator.id);
      const answer = await call(item(ws), bearer(key));
      expect([answer.status, (await errorOf(answer)).code]).toEqual([401, "api_key_inactive"]);
      await restore(creator.id);
      expect((await call(item(ws), bearer(key))).status).toBe(200);
    },
  );
});

describe("a key that is dead answers 401 in one shape", () => {
  it("says revoked or expired only after the secret matched, with the same body shape and headers", async () => {
    const shapes: Awaited<ReturnType<typeof shape>>[] = [];
    for (const [index, [name, code, kill]] of dead.entries()) {
      const creator = await signedUser(fx, `key-creator-${index}`);
      await addWorkspaceMember(fx, ws, creator.id, "admin");
      const { id, key } = await mint(creator.id);
      expect((await call(item(ws), bearer(key))).status, name).toBe(200);
      await kill(id, creator);
      const answer = await call(item(ws), bearer(key));
      expect(answer.status, name).toBe(401);
      expect((await errorOf(answer)).code, name).toBe(code);
      expect(answer.headers.get("www-authenticate"), name).toBe(WWW);
      shapes.push(await shape(answer));
      // A well-formed key the database does not know is told nothing of the dead one's state.
      const guessed = await call(item(ws), bearer(generateApiKey().key));
      expect(guessed.status, name).toBe(401);
      expect((await errorOf(guessed)).code, name).toBe("unauthenticated");
    }
    const [first, ...rest] = shapes;
    for (const one of rest) {
      expect(Object.keys(one.error).sort()).toEqual(Object.keys(first?.error ?? {}).sort());
      expect(one.names).toEqual(first?.names);
    }
  });

  it("states Bearer alone for no credential, and invalid_token for a bad token of any shape", async () => {
    const none = await call(item(ws));
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe(NO_CREDENTIAL);
    for (const token of ["not-a-key", `shy_${"A".repeat(16)}_${"b".repeat(49)}`, generateApiKey().key, ""]) {
      const answer = await call(item(ws), { authorization: `Bearer ${token}` });
      expect(answer.status, token).toBe(401);
      expect(answer.headers.get("www-authenticate"), token).toBe(WWW);
      expect((await errorOf(answer)).code).toBe("unauthenticated");
    }
  });
});

describe("what a key reaches", () => {
  it("answers 403 for a missing scope and one 404 for a workspace outside its list, never the first workspace", async () => {
    const { key } = await mint(owner.id, ["posts:read"], [ws]);
    const missingScope = await call(at(ws, "/edit"), bearer(key));
    expect(missingScope.status).toBe(403);
    expect(await errorOf(missingScope)).toMatchObject(SCOPELESS);
    // The creator belongs to ws2 as well, but the key's list does not name it.
    const outside = await call(item(ws2), bearer(key));
    const foreignWorkspace = await call(item(other), bearer(key));
    const missing = await call(`${BEARER.replace("{workspace_id}", ws2)}/items/${KNOWN_ITEM}`, bearer(key));
    expect(outside.status).toBe(404);
    const reference = await shape(outside);
    expect(await shape(foreignWorkspace)).toEqual(reference);
    expect(await shape(missing)).toEqual(reference);
    expect(await call(item(ws), bearer(key))).toMatchObject({ status: 200 });
  });

  it.each([
    ["requests:read", "webhooks"],
    ["webhooks:manage", "requests"],
    ["posts:create", "delete-post"],
    ["inbox:read", "direct-messages"],
    ["inbox:read_dm", "inbox"],
  ] as const)(
    "refuses a key holding %s on the %s route, which needs another scope with the same permission code",
    async (held, route) => {
      const { key } = await mint(owner.id, [held]);
      const answer = await call(at(ws, `/${route}`), bearer(key));
      expect(answer.status).toBe(403);
      expect((await errorOf(answer)).code).toBe("forbidden");
    },
  );

  it("lets a key through on the scope the route names, an Admin's posts:delete included", async () => {
    const admin = await signedUser(fx, "key-admin");
    await addWorkspaceMember(fx, ws, admin.id, "admin");
    const { key } = await mint(admin.id, ["posts:delete", "webhooks:manage"]);
    expect((await call(at(ws, "/delete-post"), bearer(key))).status).toBe(200);
    expect((await call(at(ws, "/webhooks"), bearer(key))).status).toBe(200);
  });

  it("gives a key nothing a user could not: a viewer-level creator keeps only what the role holds", async () => {
    const creator = await signedUser(fx, "key-demoted");
    await addWorkspaceMember(fx, ws, creator.id, "admin");
    const { key } = await mint(creator.id, ["posts:create"]);
    expect((await call(at(ws, "/edit"), bearer(key))).status).toBe(200);
    await fx.admin((c) =>
      c.query(
        `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'viewer')
         WHERE workspace_id = $1 AND user_id = $2`,
        [ws, creator.id],
      ),
    );
    expect((await call(at(ws, "/edit"), bearer(key))).status).toBe(403);
  });
});

describe("every answer of a bearer route", () => {
  it("carries no-store and Vary: Authorization, a 401, a 404 and a 429 included", async () => {
    const { id, key } = await mint(owner.id);
    const answers = [
      await call(item(ws)),
      await call(item(ws2), bearer(key)),
      await (async () => {
        await freeze("api_key", id, 0);
        return call(item(ws), bearer(key));
      })(),
    ];
    expect(answers.map((a) => a.status)).toEqual([401, 404, 429]);
    for (const answer of answers) {
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.headers.get("vary")?.toLowerCase()).toContain("authorization");
    }
  });
});

describe("the buckets of a key", () => {
  it("states the key and creator buckets on a 200, in that order, and no address bucket", async () => {
    const { key } = await mint(owner.id);
    const answer = await call(item(ws), bearer(key));
    expect(answer.status).toBe(200);
    const names = [...(answer.headers.get("ratelimit-policy") ?? "").matchAll(/"([a-z_]+)"/g)].map(
      (m) => m[1],
    );
    expect(names).toEqual(["api_key", "api_user"]);
  });

  it("refuses with 429 and Retry-After when the key's own bucket is empty, before the handler", async () => {
    const { id, key } = await mint(owner.id);
    await freeze("api_key", id, 0);
    const before = handled.count;
    const answer = await call(item(ws), bearer(key));
    expect(answer.status).toBe(429);
    expect((await errorOf(answer)).code).toBe("too_many_requests");
    expect(Number(answer.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(answer.headers.get("ratelimit")).not.toBeNull();
    expect(handled.count).toBe(before);
  });

  it("gives the key's token back when the creator's bucket refuses, and never spends the address's token", async () => {
    const { id, key } = await mint(owner.id);
    const from = peer();
    await freeze("api_key", id, 100);
    await freeze("api_user", owner.id, 0);
    const started = performance.now();
    const answer = await fx.request(item(ws), { peer: from, headers: bearer(key) });
    const elapsed = (performance.now() - started) / 1000;
    expect(answer.status).toBe(429);
    // The bucket refills 600 a minute between the take and the return, for no longer than the request lasted.
    // With no return the take is the last write, so it stays at 99.
    const left = await stored("api_key", id, 600);
    expect(left).toBeGreaterThanOrEqual(100);
    expect(left).toBeLessThanOrEqual(100 + (elapsed * 600) / 60);
    expect(await stored("ip", ipSubject(from), 300)).toBe(300);
  });

  it("shares the creator's bucket between two keys of one person, and their signed-in call leaves it alone", async () => {
    const [one, two] = [await mint(owner.id), await mint(owner.id)];
    await freeze("api_user", owner.id, 5);
    expect((await call(item(ws), bearer(one.key))).status).toBe(200);
    expect(await stored("api_user", owner.id, 1200)).toBe(4);
    // A take restarts the refill, so each count is stopped again before the next call.
    await freeze("api_user", owner.id, 4);
    expect((await call(item(ws), bearer(two.key))).status).toBe(200);
    expect(await stored("api_user", owner.id, 1200)).toBe(3);
    await freeze("api_user", owner.id, 3);
    const own = `${WS_TEMPLATE.replace("{workspace_id}", ws)}/items/${KNOWN_ITEM}`;
    expect((await call(own, { cookie: owner.cookie })).status).toBe(200);
    expect(await stored("api_user", owner.id, 1200)).toBe(3);
  });
});

describe("who pays on a bearer route", () => {
  it("refuses a person past their signed-in limit in the app, and still answers their key", async () => {
    const creator = await signedUser(fx, "key-spent-in-app");
    await addWorkspaceMember(fx, ws, creator.id, "admin");
    const { key } = await mint(creator.id);
    await freeze("session_user", creator.id, 0);
    const own = `${WS_TEMPLATE.replace("{workspace_id}", ws)}/items/${KNOWN_ITEM}`;
    expect((await call(own, { cookie: creator.cookie })).status).toBe(429);
    expect((await call(item(ws), bearer(key))).status).toBe(200);
  });

  it("takes one token of the signed-in bucket, and none of the address's, for a step-up it refuses", async () => {
    const person = await signedUser(fx, "key-step-up");
    await addWorkspaceMember(fx, ws, person.id, "admin");
    await fx.admin((client) =>
      client.query(
        "UPDATE app.session_step_ups SET at = clock_timestamp() - interval '11 minutes' WHERE user_id = $1",
        [person.id],
      ),
    );
    const from = peer();
    const answer = await fx.request(`${WS_TEMPLATE.replace("{workspace_id}", ws)}/step-up`, {
      peer: from,
      headers: { cookie: person.cookie },
    });
    expect(answer.status).toBe(403);
    expect((await errorOf(answer)).code).toBe("step_up_required");
    expect(await stored("session_user", person.id, 1200)).toBe(1199);
    expect(await stored("ip", ipSubject(from), 300)).toBe(300);
  });
});

describe("what the address pays for on a bearer route", () => {
  const rows = (requestId: string) =>
    fx.admin((client) =>
      client.query(
        `SELECT request_id FROM app.api_request_log WHERE request_id = $1
         UNION ALL
         SELECT request_id FROM app.api_request_log_instance WHERE request_id = $1`,
        [requestId],
      ),
    );

  it("answers a valid key from an address whose bucket is empty", async () => {
    const { key } = await mint(owner.id);
    const from = peer();
    await freeze("ip", ipSubject(from), 0);
    expect((await fx.request(item(ws), { peer: from, headers: bearer(key) })).status).toBe(200);
  });

  it("spends the address's token for api_key in the URL, and answers 400", async () => {
    const { key } = await mint(owner.id);
    const from = peer();
    const answer = await fx.request(`${item(ws)}?api_key=${key}`, { peer: from, headers: bearer(key) });
    expect(answer.status).toBe(400);
    expect(await stored("ip", ipSubject(from), 300)).toBe(299);
  });

  it("spends nothing and writes no log row for access_token in the URL", async () => {
    const { key } = await mint(owner.id);
    const from = peer();
    const answer = await fx.request(`${item(ws)}?access_token=${key}`, { peer: from });
    expect(answer.status).toBe(401);
    expect(await stored("ip", ipSubject(from), 300)).toBe(300);
    await requestLogSettled(fx.app);
    expect((await rows(answer.headers.get("x-request-id") ?? "")).rows).toEqual([]);
  });
});

type PoolClient = AppPoolClient;

function statementsOf(pool: AppPool): string[] {
  const seen: string[] = [];
  const note = (first: unknown): void => {
    seen.push(typeof first === "string" ? first : String((first as { text?: string }).text));
  };
  const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => Promise<PoolClient & { wrapped?: true }>;
  vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) => {
    note(args[0]);
    return query(...args);
  }) as never);
  // The pool's own `query` asks for a client with a callback; that path is already counted above.
  vi.spyOn(pool, "connect").mockImplementation(((...args: unknown[]) => {
    if (args.length > 0) return connect(...args);
    return connect().then((client) => {
      if (!client.wrapped) {
        const original = client.query.bind(client) as (...inner: unknown[]) => unknown;
        client.query = ((...inner: unknown[]) => {
          note(inner[0]);
          return original(...inner);
        }) as never;
        client.wrapped = true;
      }
      return client;
    });
  }) as never);
  return seen;
}

describe("the key lookup", () => {
  it("is never reached by a malformed key, and is reached once by a well-formed one", async () => {
    const { key } = await mint(owner.id);
    const seen = statementsOf(fx.db.pool("app"));
    try {
      for (const token of [
        "not-a-key",
        "shy_",
        `${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`,
        "x".repeat(5000),
      ]) {
        expect((await call(item(ws), { authorization: `Bearer ${token}` })).status).toBe(401);
      }
      expect(seen.filter((sql) => /api_key/i.test(sql))).toEqual([]);
      expect((await call(item(ws), bearer(key))).status).toBe(200);
      expect(seen.filter((sql) => /lookup_api_key/i.test(sql))).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("a key never appears in what the server says", () => {
  it("is absent from the log, every answer, the request log and every column, in all three shapes", async () => {
    const { id, key, secret } = await mint(owner.id);
    const wrongChecksum = `${key.slice(0, -6)}${key.endsWith("AAAAAA") ? "BBBBBB" : "AAAAAA"}`;
    const shapes = [key, secret, wrongChecksum];
    const answers: string[] = [];
    const answer = async (path: string, headers: Record<string, string>, init = {}) => {
      const r = await call(path, headers, init);
      answers.push(JSON.stringify([...r.headers.entries()]), await r.text());
    };
    for (const token of shapes) {
      await answer(item(ws), bearer(token));
      await answer(`${item(ws)}?api_key=${token}`, bearer(token));
      await answer(`${item(ws)}?note=${token}`, {});
      await answer(item(ws), { cookie: `x=${token}`, authorization: `Bearer ${token}` });
    }
    await freeze("api_key", id, 0);
    await answer(item(ws), bearer(key));
    const columns = await fx.admin((c) =>
      c.query(
        `SELECT coalesce((SELECT string_agg(k::text, ' ') FROM app.api_keys k), '') ||
                coalesce((SELECT string_agg(l::text, ' ') FROM app.api_request_log l), '') ||
                coalesce((SELECT string_agg(l::text, ' ') FROM app.api_request_log_instance l), '') ||
                coalesce((SELECT string_agg(a::text, ' ') FROM app.audit_logs a), '') AS text`,
      ),
    );
    const haystack = [fx.logged.join("\n"), answers.join("\n"), String(columns.rows[0]?.text)].join("\n");
    expect(canaryLeaks(haystack, [secret, key, wrongChecksum])).toEqual([]);
  });
});
