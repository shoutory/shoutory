import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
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
import { type Fixture, PEPPER, startFixture } from "./auth/harness.js";

// The recurrence routes: who may call each (reads need posts.view, writes posts.edit), what another workspace's rule
// answers, the key check and the replay of the POST routes, what the list says an edit or a pause would remove, and the
// audit rows that carry the number a pause removed.
type User = { id: string; cookie: string };
const manifest = manifestSchema.parse({
  ...fixtureOAuthManifest,
  providerDefault: { max_length: 280, sensitive: false, tag: "x" },
});
let fx: Fixture;
let ws: string;
let other: string;
let channel: string;
let foreignRule: string;
const users: Record<string, User> = {};
const user = (name: string): User => {
  const found = users[name];
  if (!found) throw new Error(`no user ${name}`);
  return found;
};
const SEATS: [string, string][] = [
  ["owner", "owner"],
  ["admin", "admin"],
  ["editor", "editor"],
  ["approver", "approver"],
  ["viewer", "viewer"],
];

let keyNo = 0;
const key = () => `recurrence-key-${++keyNo}`;
const send = (
  who: User,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fx.request(path, {
    method,
    headers: { cookie: who.cookie, ...headers },
    ...(body === undefined ? {} : { body }),
  });
const base = (workspace: string) => `/api/v1/workspaces/${workspace}`;
const errorOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string; details?: Record<string, unknown> } }).error;
const dataOf = async (answer: Response) => ((await answer.json()) as { data: Record<string, unknown> }).data;

const today = () => new Date().toISOString().slice(0, 10);
const ruleBody = (template: string, over: Record<string, unknown> = {}) => ({
  name: "Monday news",
  template_post_id: template,
  rule: "FREQ=WEEKLY;BYDAY=MO",
  local_time: "09:00",
  tz: "Europe/Berlin",
  starts_on: today(),
  ...over,
});
async function makePost(workspace: string, who: User, target: string): Promise<string> {
  const variant = {
    channel_id: target,
    locale: null,
    post_type: "text",
    text: "weekly",
    parts: [],
    settings: {},
    media: [],
  };
  const made = await send(who, "POST", `${base(workspace)}/posts`, { draft: { variants: [variant] } });
  return (await dataOf(made)).id as string;
}
async function makeRule(workspace: string, who: User, target: string, over = {}): Promise<string> {
  const template = await makePost(workspace, who, target);
  const made = await send(who, "POST", `${base(workspace)}/recurrence-rules`, ruleBody(template, over), {
    "idempotency-key": key(),
  });
  expect(made.status).toBe(201);
  return (await dataOf(made)).id as string;
}

beforeAll(async () => {
  fx = await startFixture({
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
  const founder = await signedUser(fx, "rule-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  for (const [name, role] of SEATS) {
    users[name] = await signedUser(fx, `rule-${name}`);
    await addWorkspaceMember(fx, ws, user(name).id, role);
  }
  users.foreign = await signedUser(fx, "rule-foreign");
  other = await seedWorkspace(fx, await seedOrganization(fx, user("foreign").id));
  await addWorkspaceMember(fx, other, user("foreign").id, "owner");
  channel = await seedChannel(fx, ws, "connected", "rule-c1", "fixture_oauth");
  const otherChannel = await seedChannel(fx, other, "connected", "rule-other", "fixture_oauth");
  foreignRule = await makeRule(other, user("foreign"), otherChannel);
});
afterAll(() => fx.close());
// A workspace holds at most 50 rules, which the table of calls below would reach.
afterEach(() =>
  fx.admin(async (client) => {
    await client.query(
      "DELETE FROM app.post_variants WHERE post_id IN (SELECT id FROM app.posts WHERE workspace_id = $1 AND origin = 'recurrence')",
      [ws],
    );
    await client.query(
      "UPDATE app.posts SET current_version_id = NULL WHERE workspace_id = $1 AND origin = 'recurrence'",
      [ws],
    );
    await client.query(
      "DELETE FROM app.post_versions WHERE post_id IN (SELECT id FROM app.posts WHERE workspace_id = $1 AND origin = 'recurrence')",
      [ws],
    );
    await client.query("DELETE FROM app.posts WHERE workspace_id = $1 AND origin = 'recurrence'", [ws]);
    await client.query("DELETE FROM app.recurrence_rules WHERE workspace_id = $1", [ws]);
  }),
);

interface Route {
  readonly name: string;
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: (rule: string) => string;
  readonly body?: (rule: string, template: string) => unknown;
  readonly headers?: Record<string, string>;
  readonly write: boolean;
}
const ROUTES: readonly Route[] = [
  { name: "list rules", method: "GET", path: () => "/recurrence-rules", write: false },
  {
    name: "create rule",
    method: "POST",
    path: () => "/recurrence-rules",
    body: (_rule, template) => ruleBody(template),
    write: true,
  },
  {
    name: "update rule",
    method: "PUT",
    path: (rule) => `/recurrence-rules/${rule}`,
    body: (_rule, template) => ({ ...ruleBody(template), version: 1 }),
    write: true,
  },
  {
    name: "delete rule",
    method: "DELETE",
    path: (rule) => `/recurrence-rules/${rule}`,
    headers: { "if-match": '"1"' },
    write: true,
  },
  {
    name: "pause rule",
    method: "POST",
    path: (r) => `/recurrence-rules/${r}/pause`,
    body: () => ({}),
    write: true,
  },
  {
    name: "resume rule",
    method: "POST",
    path: (r) => `/recurrence-rules/${r}/resume`,
    body: () => ({}),
    write: true,
  },
];
const routeNamed = (name: string): Route => {
  const found = ROUTES.find((route) => route.name === name);
  if (!found) throw new Error(`no route ${name}`);
  return found;
};
const call = (who: User, route: Route, workspace: string, rule: string, template: string, headers = {}) =>
  send(who, route.method, `${base(workspace)}${route.path(rule)}`, route.body?.(rule, template), {
    ...(route.method === "POST" ? { "idempotency-key": key() } : {}),
    ...route.headers,
    ...headers,
  });

const stored = (rule: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query("SELECT active, pause_reason, version FROM app.recurrence_rules WHERE id = $1", [
          rule,
        ])
      ).rows[0],
  );

describe("who may call the recurrence routes", () => {
  it.each([
    ["create rule", "viewer", 403],
    ["create rule", "editor", 0],
    ["list rules", "viewer", 0],
  ] as const)("%s: %s answers %i (0 means allowed)", async (name, seat, status) => {
    const route = routeNamed(name);
    const template = await makePost(ws, user("editor"), channel);
    const target = await makeRule(ws, user("owner"), channel);
    const before = await stored(target);
    const answered = await call(user(seat), route, ws, target, template);
    if (status === 403) {
      expect(answered.status).toBe(403);
      expect((await errorOf(answered))?.code).toBe("forbidden");
      expect(await stored(target)).toEqual(before);
      return;
    }
    expect(answered.status).toBeLessThan(300);
  });
});

describe("another workspace's rule", () => {
  const OWNED = ["update rule", "delete rule", "pause rule", "resume rule"];
  it.each(OWNED)("%s: answers not_found like a missing id and changes nothing", async (name) => {
    const route = routeNamed(name);
    const template = await makePost(ws, user("editor"), channel);
    const before = await stored(foreignRule);
    const through = await call(user("editor"), route, ws, foreignRule, template);
    const missing = await call(user("editor"), route, ws, randomUUID(), template);
    const shape = async (answered: Response) => [answered.status, (await errorOf(answered))?.code];
    const [foreign, gone] = [await shape(through), await shape(missing)];
    expect(foreign).toEqual(gone);
    expect(foreign[0]).toBe(404);
    expect(await stored(foreignRule)).toEqual(before);
  });
});

describe("deleting a rule", () => {
  const remove = (who: User, id: string, headers: Record<string, string> = { "if-match": '"1"' }) =>
    send(who, "DELETE", `${base(ws)}/recurrence-rules/${id}`, undefined, headers);
  const auditRows = (id: string) =>
    fx.admin(
      async (client) =>
        (
          await client.query(
            "SELECT metadata FROM app.audit_logs WHERE action = 'recurrence.deleted' AND resource_id = $1",
            [id],
          )
        ).rows,
    );

  it("no session is 401 and the rule stays", async () => {
    const target = await makeRule(ws, user("owner"), channel);
    const answered = await fx.request(`${base(ws)}/recurrence-rules/${target}`, {
      method: "DELETE",
      headers: { "if-match": '"1"' },
    });
    expect(answered.status).toBe(401);
    expect(await stored(target)).toBeDefined();
  });

  it("an editor deletes it: 204, one audit row with the name and the counts, and a replay is 404", async () => {
    const target = await makeRule(ws, user("owner"), channel);
    const done = await remove(user("editor"), target);
    expect(done.status).toBe(204);
    expect(await stored(target)).toBeUndefined();
    expect((await auditRows(target)).map((row) => row.metadata)).toEqual([
      { name: "Monday news", removed: 0, kept: 0 },
    ]);
    const again = await remove(user("editor"), target);
    expect([again.status, (await errorOf(again))?.code]).toEqual([404, "not_found"]);
  });

  it("a stale version is 409 version_changed and the rule stays; a missing If-Match is 428", async () => {
    const target = await makeRule(ws, user("owner"), channel);
    const stale = await remove(user("editor"), target, { "if-match": '"7"' });
    const error = await errorOf(stale);
    expect([stale.status, error?.code, error?.details?.reason]).toEqual([409, "conflict", "version_changed"]);
    expect((await remove(user("editor"), target, {})).status).toBe(428);
    expect(await stored(target)).toBeDefined();
  });
});

describe("the Idempotency-Key of the POST routes", () => {
  const POSTS = ROUTES.filter((route) => route.method === "POST").map((route) => route.name);
  it.each(POSTS)("%s: a missing key is 400 idempotency_key_required and changes nothing", async (name) => {
    const route = routeNamed(name);
    const template = await makePost(ws, user("editor"), channel);
    const target = await makeRule(ws, user("owner"), channel);
    const before = await stored(target);
    const refused = await send(
      user("owner"),
      "POST",
      `${base(ws)}${route.path(target)}`,
      route.body?.(target, template),
    );
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      400,
      "validation_failed",
      "idempotency_key_required",
    ]);
    expect(await stored(target)).toEqual(before);
  });

  it("a rule created twice under one key answers the same JSON, marked as a replay, and makes one rule", async () => {
    const template = await makePost(ws, user("editor"), channel);
    const body = ruleBody(template, { name: "Replayed rule" });
    const headers = { "idempotency-key": key() };
    const first = await send(user("owner"), "POST", `${base(ws)}/recurrence-rules`, body, headers);
    const second = await send(user("owner"), "POST", `${base(ws)}/recurrence-rules`, body, headers);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect([first.headers.get("idempotent-replayed"), second.headers.get("idempotent-replayed")]).toEqual([
      null,
      "true",
    ]);
    expect(await second.json()).toEqual(await first.json());
    const made = await fx.admin(
      async (client) =>
        (
          await client.query("SELECT count(*)::int AS n FROM app.recurrence_rules WHERE name = $1", [
            body.name,
          ])
        ).rows[0].n as number,
    );
    expect(made).toBe(1);
    const keyed = await fx.admin(async (client) =>
      JSON.stringify((await client.query("SELECT t::text AS row FROM app.idempotency_keys AS t")).rows),
    );
    expect(leaks(keyed, [user("owner").cookie.split("=").slice(1).join("=")])).toEqual([]);
  });
});

describe("what a member may save", () => {
  const REFUSED: [string, Record<string, unknown>][] = [
    ["a rule outside the subset", { rule: "FREQ=HOURLY" }],
    ["BYSETPOS", { rule: "FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1" }],
    ["an unknown zone", { tz: "Mars/Base" }],
    ["a start more than a year ahead", { starts_on: "2099-01-01" }],
    ["a start more than a year back", { starts_on: "2001-01-01" }],
    ["UNTIL before the start", { rule: "FREQ=DAILY;UNTIL=20000101" }],
    ["a name over 80 characters", { name: "n".repeat(81) }],
    ["a field that is not part of a rule", { active: true }],
  ];
  it.each(REFUSED)("%s is refused and no rule is made", async (_what, over) => {
    const template = await makePost(ws, user("editor"), channel);
    const refused = await send(
      user("editor"),
      "POST",
      `${base(ws)}/recurrence-rules`,
      ruleBody(template, over),
      {
        "idempotency-key": key(),
      },
    );
    expect([refused.status, (await errorOf(refused))?.code]).toEqual([400, "validation_failed"]);
    expect(
      (
        await fx.admin((c) =>
          c.query("SELECT count(*)::int AS n FROM app.recurrence_rules WHERE workspace_id = $1", [ws]),
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it("an update names the version it read, and a stale one is a conflict", async () => {
    const target = await makeRule(ws, user("owner"), channel);
    const template = await makePost(ws, user("editor"), channel);
    const put = (version: number) =>
      send(user("editor"), "PUT", `${base(ws)}/recurrence-rules/${target}`, {
        ...ruleBody(template),
        name: "Renamed",
        version,
      });
    expect((await put(1)).status).toBe(200);
    const stale = await put(1);
    expect([stale.status, (await errorOf(stale))?.code]).toEqual([409, "conflict"]);
  });
});

async function draftWithNoVariant(): Promise<string> {
  const found = await fx.admin((c) =>
    c.query(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
      [ws, user("editor").id],
    ),
  );
  return found.rows[0].id as string;
}

describe("an old rule", () => {
  const put = (target: string, template: string, version: number, over: Record<string, unknown>) =>
    send(user("editor"), "PUT", `${base(ws)}/recurrence-rules/${target}`, {
      ...ruleBody(template, over),
      version,
    });

  it("a rule whose start is 13 months old is edited with its start kept, and refused when the start moves to another that old", async () => {
    const template = await makePost(ws, user("editor"), channel);
    const target = await makeRule(ws, user("owner"), channel);
    const old = (
      await fx.admin((c) =>
        c.query(
          "UPDATE app.recurrence_rules SET starts_on = current_date - interval '13 months' WHERE id = $1 RETURNING to_char(starts_on, 'YYYY-MM-DD') AS day",
          [target],
        ),
      )
    ).rows[0].day as string;
    expect((await put(target, template, 1, { starts_on: old, name: "Renamed" })).status).toBe(200);
    const older = new Date(Date.parse(`${old}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const refused = await put(target, template, 2, { starts_on: older });
    expect([refused.status, (await errorOf(refused))?.details?.reason]).toEqual([
      400,
      "starts_on_out_of_range",
    ]);
  });
});

describe("a rule that repeats another, and a draft with nothing in it", () => {
  it("an identical second rule is a conflict named recurrence_exists", async () => {
    const template = await makePost(ws, user("editor"), channel);
    const create = () =>
      send(user("editor"), "POST", `${base(ws)}/recurrence-rules`, ruleBody(template), {
        "idempotency-key": key(),
      });
    expect((await create()).status).toBe(201);
    const second = await create();
    const error = await errorOf(second);
    expect([second.status, error?.code, error?.details?.reason]).toEqual([
      409,
      "conflict",
      "recurrence_exists",
    ]);
  });

  it("a draft with no variant is refused with template_has_no_variant", async () => {
    const refused = await send(
      user("editor"),
      "POST",
      `${base(ws)}/recurrence-rules`,
      ruleBody(await draftWithNoVariant()),
      { "idempotency-key": key() },
    );
    const error = await errorOf(refused);
    expect([refused.status, error?.code, error?.details?.reason]).toEqual([
      422,
      "unprocessable_content",
      "template_has_no_variant",
    ]);
  });

  it("a picture post with no picture is refused with template_needs_file", async () => {
    const variant = {
      channel_id: channel,
      locale: null,
      post_type: "image",
      text: "weekly",
      parts: [],
      settings: {},
      media: [],
    };
    const made = await send(user("editor"), "POST", `${base(ws)}/posts`, { draft: { variants: [variant] } });
    const refused = await send(
      user("editor"),
      "POST",
      `${base(ws)}/recurrence-rules`,
      ruleBody((await dataOf(made)).id as string),
      { "idempotency-key": key() },
    );
    const error = await errorOf(refused);
    expect([refused.status, error?.details?.reason]).toEqual([422, "template_needs_file"]);
  });
});

describe("the dispatch margin the list counts with", () => {
  it("is the registry's margin for the template's provider, also when no adapter is loaded for it", async () => {
    const mastodon = await seedChannel(fx, ws, "connected", "rule-masto", "mastodon");
    const template = (
      await fx.admin(async (c) => {
        const post = (
          await c.query(
            "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'draft') RETURNING id",
            [ws, user("editor").id],
          )
        ).rows[0].id;
        await c.query(
          "INSERT INTO app.post_variants (workspace_id, post_id, channel_id) VALUES ($1, $2, $3)",
          [ws, post, mastodon],
        );
        return post as string;
      })
    ).toString();
    const made = await send(user("editor"), "POST", `${base(ws)}/recurrence-rules`, ruleBody(template), {
      "idempotency-key": key(),
    });
    const target = (await dataOf(made)).id as string;
    await plantOccurrences(target, 1, 100);
    expect((await listed(target))?.replaceable_count).toBe(0);
    await plantOccurrences(target, 1);
    expect((await listed(target))?.replaceable_count).toBe(1);
  });
});

// An occurrence as expansion wrote it, planted straight into the tables.
// Each occurrence is due `dueSeconds` from now, or a day more than the one before it.
async function plantOccurrences(rule: string, count: number, dueSeconds?: number): Promise<void> {
  await fx.admin(async (client) => {
    for (let at = 1; at <= count; at++) {
      const post = (
        await client.query(
          `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin, recurrence_rule_id, occurrence_local)
           VALUES ($1, 'user', $2, 'scheduled', 'recurrence', $3, now() + make_interval(days => $4)) RETURNING id`,
          [ws, user("editor").id, rule, at],
        )
      ).rows[0].id;
      const version = (
        await client.query(
          `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
           VALUES ($1, $2, 1, 'scheduled', '{"draft":{"variants":[]}}', decode(repeat('ab', 32), 'hex'), $3) RETURNING id`,
          [ws, post, user("editor").id],
        )
      ).rows[0].id;
      await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post, version]);
      await client.query(
        // Still at the time its rule gave it, as expansion leaves it.
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, frozen_version_id, due_at, local_due, due_tz)
         SELECT $1, p.id, $3, 'scheduled', $4, now() + make_interval(secs => $5::float8),
           (p.occurrence_local AT TIME ZONE r.tz) AT TIME ZONE r.tz, r.tz
         FROM app.posts p JOIN app.recurrence_rules r ON r.id = p.recurrence_rule_id WHERE p.id = $2`,
        [ws, post, channel, version, dueSeconds ?? at * 86_400],
      );
      await client.query("UPDATE app.post_variants SET updated_at = created_at WHERE post_id = $1", [post]);
    }
  });
}

const listData = async (answer: Response) => ((await answer.json()) as { data: unknown }).data;
const listed = async (rule: string) =>
  (
    (await listData(await send(user("viewer"), "GET", `${base(ws)}/recurrence-rules`))) as {
      id: string;
      replaceable_count: number;
    }[]
  ).find((row) => row.id === rule);
const auditOf = (action: string, resource: string) =>
  fx.admin(
    async (c) =>
      (
        await c.query("SELECT metadata FROM app.audit_logs WHERE action = $1 AND resource_id = $2", [
          action,
          resource,
        ])
      ).rows,
  );

describe("what the list says an edit or a pause would remove", () => {
  it("returns each rule's replaceable count, and a pause removes that many and audits the number", async () => {
    const target = await makeRule(ws, user("owner"), channel);
    await plantOccurrences(target, 3);
    expect((await listed(target))?.replaceable_count).toBe(3);
    const paused = await send(
      user("owner"),
      "POST",
      `${base(ws)}/recurrence-rules/${target}/pause`,
      {},
      { "idempotency-key": key() },
    );
    expect(paused.status).toBe(200);
    expect((await dataOf(paused)).removed).toBe(3);
    expect((await listed(target))?.replaceable_count).toBe(0);
    expect((await auditOf("recurrence.paused", target)).map((row) => row.metadata.removed)).toEqual([3]);
  });

  it("an edit replaces the same set and its audit row carries the number", async () => {
    const target = await makeRule(ws, user("owner"), channel);
    await plantOccurrences(target, 2);
    const template = await makePost(ws, user("editor"), channel);
    const edited = await send(user("owner"), "PUT", `${base(ws)}/recurrence-rules/${target}`, {
      ...ruleBody(template),
      version: 1,
    });
    expect(edited.status).toBe(200);
    expect((await dataOf(edited)).replaced).toBe(2);
    expect((await auditOf("recurrence.updated", target)).map((row) => row.metadata.replaced)).toEqual([2]);
  });

  it("lists a paused rule with its reason, and a workspace's rules only", async () => {
    const target = await makeRule(ws, user("owner"), channel);
    await fx.admin((c) =>
      c.query(
        "UPDATE app.recurrence_rules SET active = false, pause_reason = 'channel_disconnected' WHERE id = $1",
        [target],
      ),
    );
    const rows = (await listData(await send(user("viewer"), "GET", `${base(ws)}/recurrence-rules`))) as {
      id: string;
      pause_reason: string | null;
    }[];
    expect(rows.find((row) => row.id === target)?.pause_reason).toBe("channel_disconnected");
    expect(rows.some((row) => row.id === foreignRule)).toBe(false);
  });
});

describe("a template that still holds a variable", () => {
  it.each(["create", "update"])(
    "%s of a rule answers 422 variant_invalid naming the variables and saves nothing",
    async (route) => {
      const target = await makeRule(ws, user("owner"), channel);
      const variant = {
        channel_id: channel,
        locale: null,
        post_type: "text",
        text: "Hello {{name}} {{shop}}",
        parts: [],
        settings: {},
        media: [],
      };
      const made = await send(user("editor"), "POST", `${base(ws)}/posts`, {
        draft: { variants: [variant] },
      });
      const template = (await dataOf(made)).id as string;
      const answered =
        route === "create"
          ? await send(user("editor"), "POST", `${base(ws)}/recurrence-rules`, ruleBody(template), {
              "idempotency-key": key(),
            })
          : await send(user("editor"), "PUT", `${base(ws)}/recurrence-rules/${target}`, {
              ...ruleBody(template),
              version: 1,
            });
      const error = await errorOf(answered);
      expect([answered.status, error?.details?.reason, error?.details?.issues]).toEqual([
        422,
        "variant_invalid",
        [{ variant: 0, key: "text", reason: "variable_unresolved", names: ["name", "shop"] }],
      ]);
      const stored = await fx.admin((c) =>
        c.query("SELECT template_post_id FROM app.recurrence_rules WHERE id = $1", [target]),
      );
      expect(stored.rows[0].template_post_id).not.toBe(template);
    },
  );
});
