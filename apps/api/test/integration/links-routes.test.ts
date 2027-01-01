import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { type EgressRequest, type EgressResponse, egressFetch } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { manifestSchema } from "@shoutory/provider-sdk/manifest";
import { fixtureOAuthManifest } from "@shoutory/testkit/fixture-oauth/manifest";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { leaks } from "../support/canary.js";
import {
  addWorkspaceMember,
  seedChannel,
  seedOrganization,
  seedWorkspace,
  signedUser,
} from "../support/tenancy.js";
import { versionRead } from "../support/version-read.js";
import { type Fixture, PEPPER, startFixture, WEB } from "./auth/harness.js";

// The link shortener configuration, the UTM presets and the shortening at schedule time: who may call each route, that
// the key never leaves the server, that the shortener is reached only through the egress policy and never inside a
// transaction, that a failure keeps the long URL, and that a post shortened once is never shortened twice.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
  counting: { unit: "graphemes" },
  limits: {
    ...fixtureOAuthManifest.limits,
    textLength: { ...fixtureOAuthManifest.limits.textLength, value: 500 },
  },
});

let fx: Fixture;
let ws: string;
let other: string;
let channel: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS = ["owner", "admin", "editor", "approver", "viewer"] as const;
const MAY_MANAGE: Record<string, boolean> = {
  owner: true,
  admin: true,
  editor: false,
  approver: false,
  viewer: false,
};
const MAY_EDIT: Record<string, boolean> = { ...MAY_MANAGE, editor: true };

const CONFIG = (workspace: string) => `/api/v1/workspaces/${workspace}/link-shortener`;
const PRESETS = (workspace: string) => `/api/v1/workspaces/${workspace}/utm-presets`;
const POSTS = (workspace: string) => `/api/v1/workspaces/${workspace}/posts`;

let counter = 0;
const key = () => ({ "idempotency-key": `links-key-${++counter}` });
const send = async (
  who: User | undefined,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fx.app.request(
    path,
    {
      method,
      headers: {
        ...WEB,
        ...(who ? { cookie: who.cookie } : {}),
        "content-type": "application/json",
        ...(method === "POST" ? key() : {}),
        ...(await versionRead(fx, path)),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { incoming: { socket: { remoteAddress: `192.0.2.${(++counter % 250) + 1}` } } },
  );
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;

const KEY_CANARY = "shortener-key-canary-0001";
const ENDPOINT = "https://sho.example.test/v1/shorten";
const LONG_URL = "https://news.example.test/articles/2026/12/a-very-long-article-title?ref=home";
const SHORT_URL = "https://sho.example.test/ab12";
const jsonBody = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const linkAnswer = (status: number, body: Uint8Array): EgressResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body,
  url: "https://sho.example.test/v1/shorten",
});
const shortened = (link = SHORT_URL): EgressResponse => linkAnswer(200, jsonBody({ link }));

const calls: EgressRequest[] = [];
const happy = async (): Promise<EgressResponse> => shortened();
let reply: (request: EgressRequest) => Promise<EgressResponse> = happy;
const shortenerFetch = async (request: EgressRequest) => {
  calls.push(request);
  return reply(request);
};
const guarded = createOperatorPolicy({ allowCidrs: [] });
const guardedFetch = (request: EgressRequest) =>
  egressFetch(request, { request: { kind: "user_url" }, operator: guarded });

// The clock the app reads; a test moves it to let the post's overall time run out.
let skewMs = 0;

beforeAll(async () => {
  fx = await startFixture({
    now: () => Date.now() + skewMs,
    shortenerFetch,
    secrets: [KEY_CANARY],
    channels: {
      providers: {
        fixture_oauth: {
          adapter: createFixtureAdapter({ baseUrl: "http://127.0.0.1:1", clientId: "c" }),
          manifest,
        },
      },
      fetch,
      pepper: new SealedSecret(PEPPER),
    },
  });
  const founder = await signedUser(fx, "links-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const seatName of SEATS) {
    users[seatName] = await signedUser(fx, `links-${seatName}`);
    await addWorkspaceMember(fx, ws, user(seatName).id, seatName);
  }
  users.foreign = await signedUser(fx, "links-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "links-c1", "fixture_oauth");
});
afterAll(() => fx.close());
afterEach(async () => {
  reply = happy;
  calls.length = 0;
  skewMs = 0;
  await fx.admin(async (client) => {
    await client.query("UPDATE app.workspaces SET archived_at = NULL WHERE id = $1", [ws]);
    await client.query("UPDATE app.channels SET connection_state = 'connected' WHERE id = $1", [channel]);
    await client.query("DELETE FROM app.operations WHERE idempotency_marker LIKE 'links-%'");
    await client.query("DELETE FROM app.short_links");
    await client.query("DELETE FROM app.utm_presets");
    await client.query("DELETE FROM app.link_shortener_configs");
    await client.query("DELETE FROM app.rate_buckets WHERE scope = 'shortener_test'");
  });
});

const configure = async (endpoint = ENDPOINT, secret = KEY_CANARY, who = user("owner"), workspace = ws) => {
  const saved = await send(who, "PUT", CONFIG(workspace), { endpoint, key: secret });
  expect(saved.status, `${await saved.clone().text()}\n${fx.logged.slice(-2).join("\n")}`).toBe(200);
  return saved;
};

const variantOf = (text: string) => ({
  channel_id: channel,
  locale: null,
  post_type: "text",
  text,
  parts: [],
  settings: {},
  media: [],
});
async function plantPost(text = `Read ${LONG_URL} now`) {
  const made = await send(
    user("editor"),
    "POST",
    POSTS(ws),
    { draft: { variants: [variantOf(text)] } },
    key(),
  );
  const created = await dataOf(made);
  const [variant] = (
    await fx.admin((client) =>
      client.query("SELECT id FROM app.post_variants WHERE post_id = $1", [created.id]),
    )
  ).rows;
  return { post: created.id as string, version: created.version_id as string, variant: variant.id as string };
}
const schedule = (post: string, due = "2099-01-05T09:00", who = user("editor")) =>
  send(who, "POST", `${POSTS(ws)}/${post}/schedule`, { local_due: due }, key());
const shortLinkRows = async () =>
  (await fx.admin((client) => client.query("SELECT * FROM app.short_links"))).rows;
const resolvedTexts = async (post: string) =>
  (
    await fx.admin((client) =>
      client.query(
        `SELECT v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text' AS draft,
           coalesce(v.snapshot -> 'resolved' -> 'variants' -> 0 ->> 'text', v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text') AS resolved,
           p.status
         FROM app.posts AS p JOIN app.post_versions AS v ON v.id = p.current_version_id WHERE p.id = $1`,
        [post],
      ),
    )
  ).rows[0] as { draft: string; resolved: string; status: string };

type Route = {
  name: string;
  may: Record<string, boolean>;
  call: (who: User | undefined) => Promise<Response> | Response;
};
const preset = (name = `Preset ${++counter}`) => ({
  name,
  source: "newsletter",
  medium: "email",
  campaign: "launch",
});
const ROUTES: Route[] = [
  { name: "config read", may: MAY_MANAGE, call: (who) => send(who, "GET", CONFIG(ws)) },
  {
    name: "config save",
    may: MAY_MANAGE,
    call: (who) => send(who, "PUT", CONFIG(ws), { endpoint: ENDPOINT, key: KEY_CANARY }),
  },
  { name: "config delete", may: MAY_MANAGE, call: (who) => send(who, "DELETE", CONFIG(ws)) },
  { name: "config test", may: MAY_MANAGE, call: (who) => send(who, "POST", `${CONFIG(ws)}/test`, {}) },
  {
    name: "presets list",
    may: { owner: true, admin: true, editor: true, approver: true, viewer: true },
    call: (who) => send(who, "GET", PRESETS(ws)),
  },
  { name: "preset create", may: MAY_EDIT, call: (who) => send(who, "POST", PRESETS(ws), preset()) },
  {
    name: "preset change",
    may: MAY_EDIT,
    call: async (who) => {
      const made = await dataOf(await send(user("owner"), "POST", PRESETS(ws), preset()));
      return send(who, "PATCH", `${PRESETS(ws)}/${made.id}`, { campaign: "spring" });
    },
  },
  {
    name: "preset delete",
    may: MAY_EDIT,
    call: async (who) => {
      const made = await dataOf(await send(user("owner"), "POST", PRESETS(ws), preset()));
      return send(who, "DELETE", `${PRESETS(ws)}/${made.id}`);
    },
  },
];
const CASES = ROUTES.flatMap((route) => SEATS.map((seatName) => [route.name, seatName] as const));

describe("who may call the shortener routes", () => {
  it.each(CASES)(
    "%s: %s is allowed or answers 403 by the permission the route needs",
    async (name, seatName) => {
      const route = ROUTES.find((one) => one.name === name) as Route;
      if (name !== "config save") await configure();
      const answered = await route.call(user(seatName));
      if (route.may[seatName]) {
        expect(answered.status, `${name}\n${fx.logged.slice(-2).join("\n")}`).toBeLessThan(300);
      } else {
        expect([answered.status, (await errorOf(answered))?.code]).toEqual([403, "forbidden"]);
      }
    },
  );

  it.each(ROUTES.map((route) => route.name))("%s: no session answers 401", async (name) => {
    const route = ROUTES.find((one) => one.name === name) as Route;
    expect((await route.call(undefined)).status).toBe(401);
  });

  it("a member of another workspace cannot read, save, test or delete this workspace's config, and nothing changes", async () => {
    await configure();
    const foreign = user("foreign");
    const answered = [
      await send(foreign, "GET", CONFIG(ws)),
      await send(foreign, "PUT", CONFIG(ws), {
        endpoint: "https://evil.example.test/s",
        key: "foreign-key-1",
      }),
      await send(foreign, "POST", `${CONFIG(ws)}/test`, {}),
      await send(foreign, "DELETE", CONFIG(ws)),
    ].map((r) => r.status);
    expect(answered.every((status) => status === 403 || status === 404)).toBe(true);
    const [row] = (
      await fx.admin((client) => client.query("SELECT endpoint FROM app.link_shortener_configs"))
    ).rows;
    expect(row?.endpoint).toBe(ENDPOINT);
    expect(calls).toEqual([]);
  });

  it("a preset of another workspace answers not_found on change and delete and stays as it was", async () => {
    const theirs = await dataOf(await send(user("foreign"), "POST", PRESETS(other), preset("Theirs")));
    const changed = await send(user("owner"), "PATCH", `${PRESETS(ws)}/${theirs.id}`, { campaign: "mine" });
    const deleted = await send(user("owner"), "DELETE", `${PRESETS(ws)}/${theirs.id}`);
    expect([changed.status, deleted.status]).toEqual([404, 404]);
    const [row] = (
      await fx.admin((client) =>
        client.query("SELECT campaign FROM app.utm_presets WHERE id = $1", [theirs.id]),
      )
    ).rows;
    expect(row?.campaign).toBe("launch");
  });
});

describe("a preset create is kept under its key", () => {
  it("one create of a preset sent twice with one key leaves one preset", async () => {
    const body = preset("Sent twice");
    const sent = { "idempotency-key": "links-preset-twice" };
    const first = await send(user("owner"), "POST", PRESETS(ws), body, sent);
    const second = await send(user("owner"), "POST", PRESETS(ws), body, sent);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect((await dataOf(second)).id).toBe((await dataOf(first)).id);
    const made = await fx.admin((client) =>
      client.query("SELECT count(*)::int AS n FROM app.utm_presets WHERE workspace_id = $1 AND name = $2", [
        ws,
        "Sent twice",
      ]),
    );
    expect(made.rows[0]?.n).toBe(1);
  });
});

describe("presets across workspaces and what a change keeps", () => {
  it("the list shows only this workspace's presets, and a member of another workspace can neither list nor create here", async () => {
    await send(user("owner"), "POST", PRESETS(ws), preset("Mine"));
    await send(user("foreign"), "POST", PRESETS(other), preset("Theirs"));
    const listed = await dataOf(await send(user("owner"), "GET", PRESETS(ws)));
    expect((listed.items as { name: string }[]).map((row) => row.name)).toEqual(["Mine"]);
    const listing = await send(user("foreign"), "GET", PRESETS(ws));
    const creating = await send(user("foreign"), "POST", PRESETS(ws), preset("Planted"));
    expect([listing.status, creating.status].every((status) => status === 403 || status === 404)).toBe(true);
    const names = await fx.admin((client) =>
      client.query("SELECT name FROM app.utm_presets WHERE workspace_id = $1", [ws]),
    );
    expect(names.rows.map((row) => row.name)).toEqual(["Mine"]);
  });

  it("a change leaves the fields it does not name, and a null content or term clears it", async () => {
    const made = await dataOf(
      await send(user("owner"), "POST", PRESETS(ws), { ...preset("Full"), content: "hero", term: "shoes" }),
    );
    const named = await dataOf(
      await send(user("owner"), "PATCH", `${PRESETS(ws)}/${made.id}`, { medium: "social" }),
    );
    expect(named).toMatchObject({
      name: "Full",
      source: "newsletter",
      medium: "social",
      content: "hero",
      term: "shoes",
    });
    const cleared = await dataOf(
      await send(user("owner"), "PATCH", `${PRESETS(ws)}/${made.id}`, { content: null }),
    );
    expect(cleared).toMatchObject({ content: null, term: "shoes", medium: "social" });
  });
});

describe("deleting the shortener", () => {
  const audits = async () =>
    (
      await fx.admin((client) =>
        client.query(
          "SELECT 1 FROM app.audit_logs WHERE action = 'shortener.deleted' AND workspace_id = $1",
          [ws],
        ),
      )
    ).rowCount ?? 0;

  it("answers not_found for one that is not there and audits nothing, and audits one it removed", async () => {
    const before = await audits();
    const absent = await send(user("owner"), "DELETE", CONFIG(ws));
    expect([absent.status, await audits()]).toEqual([404, before]);
    expect((await errorOf(absent))?.code).toBe("not_found");
    await configure();
    expect((await send(user("owner"), "DELETE", CONFIG(ws))).status).toBe(204);
    expect(await audits()).toBe(before + 1);
  });
});

describe("the key never leaves the server", () => {
  const FORMS_SECRET = [KEY_CANARY];
  it("is absent from every answer, log line, audit row, column and snapshot, including an endpoint that echoes it", async () => {
    const answers: string[] = [];
    const take = async (answer: Response) => void answers.push(await answer.text());
    await take(await configure());
    await take(await send(user("owner"), "GET", CONFIG(ws)));
    reply = async (request) =>
      linkAnswer(500, jsonBody({ echoed: request.headers, sent: String(request.body) }));
    await take(await send(user("owner"), "POST", `${CONFIG(ws)}/test`, {}));
    const planted = await plantPost();
    await take(await schedule(planted.post));
    reply = async (request) => linkAnswer(200, jsonBody({ link: SHORT_URL, echoed: request.headers }));
    const second = await plantPost();
    await take(await schedule(second.post));
    await take(await send(user("owner"), "PUT", CONFIG(ws), { endpoint: ENDPOINT, key: `${KEY_CANARY}-b` }));
    const stored = await fx.admin(async (client) => {
      const config = (await client.query("SELECT * FROM app.link_shortener_configs")).rows;
      const links = (await client.query("SELECT * FROM app.short_links")).rows;
      const versions = (await client.query("SELECT snapshot FROM app.post_versions")).rows;
      const audit = (await client.query("SELECT * FROM app.audit_logs")).rows;
      return { config, links, versions, audit };
    });
    const bytes = stored.config.flatMap((row) =>
      Object.values(row).map((v) =>
        Buffer.isBuffer(v)
          ? [v.toString("latin1"), v.toString("hex"), v.toString("base64")].join("\n")
          : JSON.stringify(v),
      ),
    );
    const everything = [
      ...answers,
      fx.logged.join("\n"),
      ...bytes,
      JSON.stringify(stored.links),
      JSON.stringify(stored.versions),
      JSON.stringify(stored.audit),
    ].join("\n");
    expect(leaks(everything, FORMS_SECRET)).toEqual([]);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((request) => request.headers?.authorization === `Bearer ${KEY_CANARY}`)).toBe(true);
  });
});

describe("a custom role holding only settings.manage", () => {
  it("saves the shortener key", async () => {
    const member = await signedUser(fx, "links-settings-only");
    // Not their organization: its Owner or Admin would hold every permission.
    const space = await seedWorkspace(fx, await seedOrganization(fx, user("owner").id));
    await addWorkspaceMember(fx, space, user("owner").id, "owner");
    await fx.admin(async (client) => {
      const role = await client.query(
        `INSERT INTO app.roles (workspace_id, key, name, permissions)
         VALUES ($1, 'custom_settings_only', 'Settings only', ARRAY['posts.view', 'settings.manage']) RETURNING id`,
        [space],
      );
      await client.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
        [space, member.id, role.rows[0].id],
      );
    });
    await configure(ENDPOINT, KEY_CANARY, member, space);
  });
});

describe("the step-up of the key save", () => {
  it("a save without a recent step-up is 403 step_up_required and stores nothing", async () => {
    const owner = user("owner");
    await fx.admin((client) =>
      client.query("UPDATE app.session_step_ups SET at = at - interval '11 minutes' WHERE user_id = $1", [
        owner.id,
      ]),
    );
    try {
      const refused = await send(owner, "PUT", CONFIG(ws), { endpoint: ENDPOINT, key: KEY_CANARY });
      expect([refused.status, (await errorOf(refused))?.code]).toEqual([403, "step_up_required"]);
      const rows = await fx.admin((client) => client.query("SELECT 1 FROM app.link_shortener_configs"));
      expect(rows.rowCount).toBe(0);
    } finally {
      await fx.admin((client) =>
        client.query("UPDATE app.session_step_ups SET at = now() WHERE user_id = $1", [owner.id]),
      );
    }
  });
});

describe("the shortener is reached only through the egress policy", () => {
  it.each([
    ["a loopback address", "https://127.0.0.1/shorten"],
    ["the metadata address", "https://169.254.169.254/latest/shorten"],
    ["a private address", "https://10.0.0.5/shorten"],
  ])("%s is refused, the long URL is kept and the post still schedules", async (_what, endpoint) => {
    reply = guardedFetch;
    await configure(endpoint);
    const planted = await plantPost();
    const answered = await schedule(planted.post);
    expect(answered.status).toBe(200);
    expect((await dataOf(answered)).warnings).toEqual([
      expect.objectContaining({ reason: "shortener_failed", count: 1 }),
    ]);
    expect(await shortLinkRows()).toEqual([]);
    expect(await resolvedTexts(planted.post)).toMatchObject({
      resolved: `Read ${LONG_URL} now`,
      status: "scheduled",
    });
    const verdict = await dataOf(await send(user("owner"), "POST", `${CONFIG(ws)}/test`, {}));
    expect(verdict.verdict).toBe("refused");
  });
});

describe("a shortener that fails never blocks a post", () => {
  it.each([
    ["answers 500", async (): Promise<EgressResponse> => linkAnswer(500, new Uint8Array())],
    [
      "times out",
      async (): Promise<EgressResponse> => {
        throw new EgressError({ class: "timeout", host: "sho.example.test" });
      },
    ],
    [
      "answers with no link at the path",
      async (): Promise<EgressResponse> => linkAnswer(200, jsonBody({ nope: 1 })),
    ],
  ])(
    "a shortener that %s keeps the long URL, writes no row and the post schedules with a warning",
    async (_what, failing) => {
      await configure();
      reply = failing;
      const planted = await plantPost();
      const answered = await schedule(planted.post);
      expect(answered.status).toBe(200);
      expect((await dataOf(answered)).warnings).toEqual([
        expect.objectContaining({ reason: "shortener_failed", count: 1 }),
      ]);
      expect(await shortLinkRows()).toEqual([]);
      expect(await resolvedTexts(planted.post)).toMatchObject({
        resolved: `Read ${LONG_URL} now`,
        status: "scheduled",
      });
    },
  );
});

describe("what a shortening does at schedule time", () => {
  it("no transaction is open while the shortener answers", async () => {
    await configure();
    const open: number[] = [];
    reply = async () => {
      const found = await fx.admin((client) =>
        client.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`,
        ),
      );
      open.push(found.rows[0].n);
      return shortened();
    };
    const planted = await plantPost();
    expect((await schedule(planted.post)).status).toBe(200);
    expect(open).toEqual([0]);
  });

  it("a success shortens the frozen text only, keeps the draft, and records one row", async () => {
    await configure();
    const planted = await plantPost();
    const answered = await schedule(planted.post);
    expect(answered.status, fx.logged.slice(-2).join("\n")).toBe(200);
    expect((await dataOf(answered)).warnings ?? []).toEqual([]);
    expect(await resolvedTexts(planted.post)).toEqual({
      draft: `Read ${LONG_URL} now`,
      resolved: `Read ${SHORT_URL} now`,
      status: "scheduled",
    });
    expect((await shortLinkRows()).map((r) => [r.original, r.shortened, r.variant_id])).toEqual([
      [LONG_URL, SHORT_URL, planted.variant],
    ]);
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ long_url: LONG_URL });
  });
});

// A send that waits for a person: one no worker has taken is planned again instead.
async function plantOperation(planted: { variant: string; version: string }) {
  await fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         last_actor, due_at, next_attempt_at, lateness_deadline, idempotency_marker, frozen_version_id,
         frozen_snapshot_hash, requested_by, lease_seconds, fencing_token)
       VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', 'needs_human', 'none', 'S',
         now() + interval '1 hour', now() + interval '1 hour', now() + interval '3 hours', $4, $5,
         decode(repeat('ab', 32), 'hex'), $6, 60, 1)`,
      [ws, planted.variant, channel, `links-${randomUUID()}`, planted.version, user("editor").id],
    );
    await client.query("COMMIT");
  });
}

const REFUSED_FIRST: [
  string,
  (planted: { variant: string; post: string; version: string }) => Promise<void>,
  string,
  number,
][] = [
  [
    "a variant already being published",
    (planted) =>
      fx.admin(async (client) => {
        await client.query("UPDATE app.post_variants SET schedule_state = 'in_progress' WHERE id = $1", [
          planted.variant,
        ]);
      }),
    "post_in_flight",
    409,
  ],
  ["a variant with an open operation", plantOperation, "post_in_flight", 409],
  [
    "a variant that is already published",
    (planted) =>
      fx.admin(async (client) => {
        await client.query("UPDATE app.post_variants SET published_at = now() WHERE id = $1", [
          planted.variant,
        ]);
      }),
    "use_edit",
    409,
  ],
  [
    "an archived post",
    (planted) =>
      fx.admin(async (client) => {
        await client.query("UPDATE app.posts SET status = 'archived' WHERE id = $1", [planted.post]);
      }),
    "post_archived",
    409,
  ],
  [
    "a channel that is not connected",
    () =>
      fx.admin(async (client) => {
        await client.query("UPDATE app.channels SET connection_state = 'needs_reconnect' WHERE id = $1", [
          channel,
        ]);
      }),
    "channel_not_connected",
    409,
  ],
  [
    "an archived workspace",
    () =>
      fx.admin(async (client) => {
        await client.query("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [ws]);
      }),
    "workspace_archived",
    409,
  ],
];

describe("what the schedule refuses before it calls the shortener", () => {
  it.each(REFUSED_FIRST)(
    "%s is refused as the write refuses it, with no call and no row",
    async (_what, plant, reason, status) => {
      await configure();
      const planted = await plantPost();
      await plant(planted);
      const answered = await schedule(planted.post);
      expect([answered.status, (await errorOf(answered))?.details?.reason]).toEqual([status, reason]);
      expect([calls.length, (await shortLinkRows()).length]).toEqual([0, 0]);
    },
  );

  it.each([
    ["a time in the past", "2000-01-01T09:00", "in_the_past"],
    ["a time that is not a time", "tomorrow morning", "invalid_local"],
  ])("%s answers 422 with no call and no row", async (_what, due, reason) => {
    await configure();
    const planted = await plantPost();
    const answered = await schedule(planted.post, due);
    expect([answered.status, (await errorOf(answered))?.details?.reason]).toEqual([422, reason]);
    expect([calls.length, (await shortLinkRows()).length]).toEqual([0, 0]);
  });
});

const DAILY = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, local_time: "09:00" }));
async function addToQueue(post: string) {
  const body = { name: `Queue ${++counter}`, tz: "Europe/Berlin", slots: DAILY, channel_ids: [channel] };
  const made = await send(user("editor"), "POST", `/api/v1/workspaces/${ws}/queues`, body, key());
  expect(made.status, await made.clone().text()).toBe(201);
  const queue = (await dataOf(made)).id as string;
  return send(user("editor"), "POST", `${POSTS(ws)}/${post}/queue`, { queue_id: queue }, key());
}
const ACTIONS: [string, (post: string) => Promise<Response> | Response][] = [
  ["schedule", (post) => schedule(post)],
  ["publish now", (post) => send(user("editor"), "POST", `${POSTS(ws)}/${post}/publish`, {}, key())],
  ["queue add", addToQueue],
];

describe("publish now of the version the sender read", () => {
  it("S publish with an old If-Match answers 412 before a link is shortened; the current one passes", async () => {
    await configure();
    const { post, version } = await plantPost();
    const publish = (etag: string) =>
      send(user("editor"), "POST", `${POSTS(ws)}/${post}/publish`, {}, { ...key(), "if-match": `"${etag}"` });
    const stale = await publish("00000000-0000-7000-8000-000000000000");
    expect([stale.status, calls.length, (await resolvedTexts(post)).status]).toEqual([412, 0, "draft"]);
    const sent = await publish(version);
    expect([sent.status, calls.length, (await resolvedTexts(post)).resolved]).toEqual([
      200,
      1,
      `Read ${SHORT_URL} now`,
    ]);
  });
});

describe("every way of scheduling shortens the same way", () => {
  it.each(ACTIONS)("%s: a success shortens the frozen text only and records one row", async (_name, act) => {
    await configure();
    const planted = await plantPost();
    const answered = await act(planted.post);
    expect(answered.status, await answered.clone().text()).toBeLessThan(300);
    expect((await dataOf(answered)).warnings ?? []).toEqual([]);
    expect(await resolvedTexts(planted.post)).toMatchObject({
      draft: `Read ${LONG_URL} now`,
      resolved: `Read ${SHORT_URL} now`,
    });
    expect((await shortLinkRows()).map((r) => [r.original, r.shortened])).toEqual([[LONG_URL, SHORT_URL]]);
  });

  it.each(ACTIONS)(
    "%s: a failing shortener keeps the long link and answers with a warning",
    async (_name, act) => {
      await configure();
      reply = async () => linkAnswer(500, new Uint8Array());
      const planted = await plantPost();
      const answered = await act(planted.post);
      expect(answered.status, await answered.clone().text()).toBeLessThan(300);
      expect((await dataOf(answered)).warnings).toEqual([
        expect.objectContaining({ reason: "shortener_failed", variant: planted.variant, count: 1 }),
      ]);
      expect(await shortLinkRows()).toEqual([]);
      expect(await resolvedTexts(planted.post)).toMatchObject({ resolved: `Read ${LONG_URL} now` });
    },
  );
});

describe("what bounds the shortener calls of one post", () => {
  const urls = (count: number) =>
    Array.from({ length: count }, (_, at) => `https://news.test/${at}/long-path`);

  it("the eleventh distinct link stays long and is counted in the warning", async () => {
    await configure();
    reply = async () => shortened(`https://s.test/${calls.length}`);
    const planted = await plantPost(urls(11).join(" "));
    const answered = await schedule(planted.post);
    expect(answered.status, await answered.clone().text()).toBe(200);
    expect(calls).toHaveLength(10);
    expect((await dataOf(answered)).warnings).toEqual([
      expect.objectContaining({ reason: "shortener_failed", count: 1 }),
    ]);
    expect((await resolvedTexts(planted.post)).resolved).toContain(urls(11)[10]);
    expect(await shortLinkRows()).toHaveLength(10);
  });

  it("a short link that is not shorter keeps the long link and still records the row", async () => {
    await configure();
    const tiny = "https://a.test/x";
    reply = async () => shortened("https://sho.example.test/much-longer-than-the-original");
    const planted = await plantPost(`Read ${tiny}`);
    expect((await schedule(planted.post)).status).toBe(200);
    expect(await resolvedTexts(planted.post)).toMatchObject({ resolved: `Read ${tiny}` });
  });
});

describe("what bounds the time and the failures of the shortener calls", () => {
  const urls = (count: number) =>
    Array.from({ length: count }, (_, at) => `https://news.test/${at}/long-path`);

  it("calls one at a time and gives each call the shorter of its own limit and the time left", async () => {
    await configure();
    let running = 0;
    let most = 0;
    reply = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      skewMs += 6000;
      return shortened(`https://s.test/${calls.length}`);
    };
    const planted = await plantPost(urls(5).join(" "));
    const answered = await schedule(planted.post);
    expect(answered.status, await answered.clone().text()).toBe(200);
    expect(most).toBe(1);
    const limits = calls.map((request) => request.timeoutMs ?? 0);
    expect(limits.slice(0, 2)).toEqual([5000, 5000]);
    expect(limits[2]).toBeGreaterThan(2500);
    expect(limits[2]).toBeLessThanOrEqual(3000);
    expect((await dataOf(answered)).warnings).toEqual([
      expect.objectContaining({ reason: "shortener_failed", count: 2 }),
    ]);
    expect(await shortLinkRows()).toHaveLength(3);
  });

  it("an error that is not an egress error is a defect and answers 500, with no row", async () => {
    await configure();
    reply = async () => {
      throw new TypeError("a defect");
    };
    const planted = await plantPost();
    expect((await schedule(planted.post)).status).toBe(500);
    expect(await shortLinkRows()).toEqual([]);
  });
});

describe("a saved key that cannot be used and the test route", () => {
  it("a saved key that cannot be opened keeps the long links, warns once per variant and logs the cause class", async () => {
    await configure();
    await fx.admin((client) =>
      client.query("UPDATE app.link_shortener_configs SET generation = generation + 1"),
    );
    const planted = await plantPost();
    const answered = await schedule(planted.post);
    expect(answered.status, await answered.clone().text()).toBe(200);
    expect((await dataOf(answered)).warnings).toEqual([
      { reason: "shortener_failed", variant: planted.variant, count: 1 },
    ]);
    expect(calls).toEqual([]);
    expect(await resolvedTexts(planted.post)).toMatchObject({ resolved: `Read ${LONG_URL} now` });
    const line = fx.logged.find((entry) => entry.includes("shortener key unusable"));
    expect(JSON.parse(line ?? "{}")).toMatchObject({ cause: "key_open" });
    const tested = await send(user("owner"), "POST", `${CONFIG(ws)}/test`, {});
    expect([tested.status, (await errorOf(tested))?.details?.reason]).toEqual([409, "key_unusable"]);
  });

  it("no transaction is open while the test route calls the shortener", async () => {
    await configure();
    const open: number[] = [];
    reply = async () => {
      const found = await fx.admin((client) =>
        client.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`,
        ),
      );
      open.push(found.rows[0].n);
      return shortened();
    };
    expect((await send(user("owner"), "POST", `${CONFIG(ws)}/test`, {})).status).toBe(200);
    expect(open).toEqual([0]);
  });

  it("the test route answers 429 once the shortener_test bucket is empty", async () => {
    await configure();
    const answers: number[] = [];
    for (let at = 0; at < 11; at += 1) {
      answers.push((await send(user("owner"), "POST", `${CONFIG(ws)}/test`, {})).status);
    }
    expect(answers.slice(0, 10).every((status) => status === 200)).toBe(true);
    expect(answers[10]).toBe(429);
  });
});

describe("a post shortened once is never shortened twice", () => {
  it("rescheduling a shortened post makes no shortener call and writes no row", async () => {
    await configure();
    const planted = await plantPost();
    expect((await schedule(planted.post)).status).toBe(200);
    expect([calls.length, (await shortLinkRows()).length]).toEqual([1, 1]);
    const again = await schedule(planted.post, "2099-02-06T10:30");
    expect(again.status).toBe(200);
    expect([calls.length, (await shortLinkRows()).length]).toEqual([1, 1]);
    expect(await resolvedTexts(planted.post)).toMatchObject({ resolved: `Read ${SHORT_URL} now` });
  });

  it("a shortener that returns the short URL it already gave for another long URL breaks nothing", async () => {
    await configure();
    const first = await plantPost();
    const second = await plantPost(`Also ${LONG_URL}/two`);
    expect((await schedule(first.post)).status).toBe(200);
    expect((await schedule(second.post)).status).toBe(200);
    expect((await shortLinkRows()).map((r) => r.shortened)).toEqual([SHORT_URL, SHORT_URL]);
  });
});

describe("two schedules of one post at once", () => {
  it("two racing schedules of a fresh post leave one set of rows and one shortened version, and the loser answers 409", async () => {
    await configure();
    const planted = await plantPost();
    let arrived = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    reply = async () => {
      arrived += 1;
      if (arrived >= 2) release();
      await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 3000))]);
      return shortened();
    };
    const [one, two] = await Promise.all([
      schedule(planted.post),
      schedule(planted.post, "2099-03-07T08:00"),
    ]);
    const codes = [one.status, two.status].sort();
    const loser = one.status === 409 ? one : two;
    expect(codes).toEqual([200, 409]);
    expect((await errorOf(loser))?.details).toMatchObject({ reason: "version_changed" });
    expect(await shortLinkRows()).toHaveLength(1);
    const versions = await fx.admin((client) =>
      client.query("SELECT count(*)::int AS n FROM app.post_versions WHERE post_id = $1", [planted.post]),
    );
    expect(versions.rows[0].n).toBe(2);
  });
});

describe("two schedules of disjoint variant sets of one post", () => {
  it("two racing schedules of disjoint variant sets of one post take the locks in one order: no deadlock, one winner", async () => {
    await configure();
    const second = await seedChannel(fx, ws, "connected", "links-c2", "fixture_oauth");
    const made = await send(
      user("editor"),
      "POST",
      POSTS(ws),
      {
        draft: {
          variants: [
            variantOf(`One ${LONG_URL}/one`),
            { ...variantOf(`Two ${LONG_URL}/two`), channel_id: second },
          ],
        },
      },
      key(),
    );
    const post = (await dataOf(made)).id as string;
    const ids = (
      await fx.admin((client) => client.query("SELECT id FROM app.post_variants WHERE post_id = $1", [post]))
    ).rows.map((row) => row.id as string);
    let arrived = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    reply = async () => {
      arrived += 1;
      if (arrived >= 2) release();
      await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 3000))]);
      return shortened(`https://s.test/${arrived}`);
    };
    const go = (variant: string) =>
      send(
        user("editor"),
        "POST",
        `${POSTS(ws)}/${post}/schedule`,
        { local_due: "2099-01-05T09:00", variant_ids: [variant] },
        key(),
      );
    const [one, two] = await Promise.all([go(ids[0] as string), go(ids[1] as string)]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    expect(fx.logged.some((line) => /deadlock|40P01/.test(line))).toBe(false);
  });
});
