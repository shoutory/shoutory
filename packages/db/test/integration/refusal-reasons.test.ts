import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP } from "../support/approval-db.js";
import { freshWorkspace, plantChannel, plantPost, seat } from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { asUser, OA, U, WA, WB } from "../support/members-seed.js";
import { publishTarget } from "../support/published-seed.js";

// Each refusal a person can meet through a route names its reason: `<name>: <reason_code>`. The table asks each one
// through its definer, so a row also shows that the refusal is reachable.
const CODED = /^[a-z][a-z0-9_]*: [a-z][a-z0-9_]*$/;
const t = approvalDb();

interface Call {
  as: TenantCtx;
  sql: string;
  params?: unknown[];
  state: string;
}

const digest = () => randomBytes(32);
const many = (count: number) => `FROM generate_series(1, ${count}) AS n`;
const workspace = () => t.admin((client) => freshWorkspace(client));

async function memberCall(by: string, fn: string, target: string, extra: unknown[], ws = WA): Promise<Call> {
  const given = ["$1", "$2", ...extra.map((_, i) => `$${i + 3}`), "NULL", "NULL"];
  return {
    as: seat(by, ws),
    sql: `SELECT app.${fn}(${given.join(", ")})`,
    params: [ws, target, ...extra],
    state: "SH403",
  };
}

const orgCall = (by: string, sql: string, params: unknown[], state: string): Call => ({
  as: asUser(by),
  sql,
  params,
  state,
});

const ORG_INVITE = `SELECT app.organization_invitation_create($1, $2 || n || '@example.test', $3, interval '1 day',
  decode(lpad(to_hex(n), 64, '0'), 'hex'), NULL, NULL)`;
const INVITE = `SELECT app.invitation_create($1, 'cap-' || n || '@example.test', $2, interval '1 day',
  decode(lpad(to_hex(n + 500), 64, '0'), 'hex'), NULL, NULL)`;
const KEY = `SELECT app.create_api_key($1, $2, ARRAY['posts:read'], ARRAY['posts.view'], ARRAY[$3::uuid], $4, NULL,
  upper(substr(md5(random()::text), 1, 16)), $5, NULL, $6)`;
const keyParams = (name: string, ws: string, expires: Date | null) => [OA, name, ws, expires, digest(), IP];

const MEMBERS: [string, () => Promise<Call>][] = [
  ["a change of the Owner's role", () => memberCall(U.admin, "member_role_set", U.owner, ["editor"])],
  ["an ownership handed on by an Admin", () => memberCall(U.admin, "member_role_set", U.editor, ["owner"])],
  ["a role change of an equal", () => memberCall(U.admin, "member_role_set", U.admin2, ["editor"])],
  ["a removal of the Owner", () => memberCall(U.admin, "member_remove", U.owner, [])],
  ["a leaving by a member who is not stored", () => memberCall(U.orgAdmin, "member_remove", U.orgAdmin, [])],
  ["a removal of an equal", () => memberCall(U.admin, "member_remove", U.admin2, [])],
  ["an approval duty on an Admin", () => memberCall(U.owner, "member_needs_approval_set", U.admin, [true])],
  [
    "a permission the caller does not hold",
    async () => ({
      as: seat(U.viewer, WA),
      sql: "SELECT app.channel_disable($1, $2, NULL, NULL)",
      params: [WA, randomUUID()],
      state: "SH403",
    }),
  ],
  [
    "a role above the inviter",
    async () => ({
      as: seat(U.admin, WA),
      sql: "SELECT app.invitation_create($1, 'above@example.test', 'owner', interval '1 day', $2, NULL, NULL)",
      params: [WA, digest()],
      state: "SH403",
    }),
  ],
  [
    "the hundred and first pending invitation",
    async () => {
      const ws = await workspace();
      return { as: seat(U.owner, ws), sql: `${INVITE} ${many(101)}`, params: [ws, "viewer"], state: "53400" };
    },
  ],
];

const customRole = async (ws: string, permissions: string[]): Promise<string> => {
  const [made] = await t.rows(
    `INSERT INTO app.roles (workspace_id, key, name, permissions)
       VALUES ($1, 'overwritten', 'custom ' || random(), $2) RETURNING id`,
    [ws, permissions],
  );
  return made?.id as string;
};

// A member whose own role may manage settings but holds little else, and a role that holds more than that.
async function smallManager(): Promise<{ ws: string; above: string }> {
  const ws = await workspace();
  const own = await customRole(ws, ["posts.view", "settings.manage"]);
  await t.rows("UPDATE app.workspace_members SET role_id = $3 WHERE workspace_id = $1 AND user_id = $2", [
    ws,
    U.viewer,
    own,
  ]);
  return { ws, above: await customRole(ws, ["posts.view", "posts.edit"]) };
}

const ROLES: [string, () => Promise<Call>][] = (
  [
    [
      "a role with more than the caller holds",
      "SELECT app.role_create($1, 'above', ARRAY['posts.view', 'posts.edit'], NULL, NULL) FROM (SELECT $2::uuid) AS r",
    ],
    [
      "an edit of a role above the caller",
      "SELECT app.role_update($1, $2, 'renamed', ARRAY['posts.view'], NULL, NULL)",
    ],
    ["an archive of a role above the caller", "SELECT app.role_archive($1, $2, NULL, NULL)"],
  ] as const
).map(([label, sql]) => [
  label,
  async () => {
    const { ws, above } = await smallManager();
    return { as: seat(U.viewer, ws), sql, params: [ws, above], state: "SH403" };
  },
]);

const ORGANIZATIONS: [string, () => Promise<Call>][] = [
  [
    "an organization invitation as Owner",
    async () =>
      orgCall(
        U.orgAdmin,
        "SELECT app.organization_invitation_create($1, 'o@example.test', 'owner', interval '1 day', $2, NULL, NULL)",
        [OA, digest()],
        "SH403",
      ),
  ],
  [
    "the hundred and first pending organization invitation",
    async () => orgCall(U.orgOwner, `${ORG_INVITE} ${many(101)}`, [OA, "cap-", "member"], "53400"),
  ],
  [
    "a removal of the organization's Owner",
    async () =>
      orgCall(
        U.orgAdmin,
        "SELECT app.organization_member_remove($1, $2, NULL, NULL)",
        [OA, U.orgOwner],
        "SH403",
      ),
  ],
  [
    "a removal of an equal in the organization",
    async () =>
      orgCall(
        U.orgAdmin,
        "SELECT app.organization_member_remove($1, $2, NULL, NULL)",
        [OA, U.inviter3],
        "SH403",
      ),
  ],
  [
    "the twenty-first owned organization",
    async () => {
      await t.rows(
        `WITH made AS (INSERT INTO app.organizations (id, name, slug, type)
           SELECT gen_random_uuid(), 'owned ' || n, 'owned-' || n, 'team' FROM generate_series(1, 20) AS n RETURNING id)
         INSERT INTO app.organization_members (organization_id, user_id, org_role)
           SELECT id, $1, 'owner' FROM made`,
        [U.outsider],
      );
      return orgCall(
        U.outsider,
        "SELECT * FROM app.organization_create('one more', 'team', NULL, $1, repeat('a', 64), uuidv7())",
        [IP],
        "53400",
      );
    },
  ],
  [
    "the twenty-first domain of an organization",
    async () =>
      orgCall(
        U.orgOwner,
        `SELECT app.sso_domain_add($1, 'd' || n || '.example.test', NULL, NULL) ${many(21)}`,
        [OA],
        "53400",
      ),
  ],
  [
    "an Admin group mapping that is not enabled",
    async () =>
      orgCall(U.orgOwner, "SELECT app.sso_mapping_set($1, 'staff', 'admin', NULL, NULL)", [OA], "SH409"),
  ],
  [
    "the two hundred and first group mapping",
    async () =>
      orgCall(
        U.orgOwner,
        `SELECT app.sso_mapping_set($1, 'group ' || n, 'member', NULL, NULL) ${many(201)}`,
        [OA],
        "53400",
      ),
  ],
];

const KEYS: [string, () => Promise<Call>][] = [
  ["a key with no name", async () => orgCall(U.orgOwner, KEY, keyParams("", WA, null), "54000")],
  [
    "a key that has expired already",
    async () => orgCall(U.orgOwner, KEY, keyParams("late", WA, new Date(0)), "54000"),
  ],
  [
    "the fifty-first active key",
    async () =>
      orgCall(
        U.orgOwner,
        `${KEY.replace("$2", "$2 || n::text")} ${many(51)}`,
        keyParams("k", WA, null),
        "54000",
      ),
  ],
  [
    "a new creator for a key that has ended",
    async () => {
      const { key } = await t.admin((client) =>
        plantAgent(client, { ws: WA, createdBy: U.owner, scopes: ["posts:read"], policy: null }),
      );
      await t.rows("UPDATE app.api_keys SET revoked_at = now() WHERE id = $1", [key]);
      return orgCall(U.owner, "SELECT app.reassign_api_key($1, $2, NULL, $3)", [key, U.admin, IP], "SH409");
    },
  ],
  ...(["agent_policy_required", "agent_kind_not_allowed"] as const).map(
    (refused): [string, () => Promise<Call>] => [
      `a key refused at the agent gate (${refused})`,
      async () => {
        const ws = await workspace();
        const { post, key } = await t.admin(async (client) => {
          const policy =
            refused === "agent_kind_not_allowed"
              ? { mode: "bounded" as const, kinds: ["create_draft"] }
              : null;
          const made = await plantAgent(client, {
            ws,
            createdBy: U.owner,
            scopes: ["posts:schedule"],
            policy,
          });
          return { key: made.key, post: (await plantPost(client, ws, { state: "draft" })).post };
        });
        return {
          as: keySeat(key, ws),
          sql: "SELECT app.post_unschedule($1, $2, NULL)",
          params: [ws, post],
          state: "SH403",
        };
      },
    ],
  ),
];

const CAPS: [string, () => Promise<Call>][] = [
  [
    "the hundred and first pending upload",
    async () => {
      const ws = await workspace();
      return {
        as: seat(U.owner, ws),
        sql: `SELECT app.media_register($1, 'f' || n || '.png', 'image/png', 'upload', NULL, NULL, NULL, 10, 1000000)
          ${many(101)}`,
        params: [ws],
        state: "53400",
      };
    },
  ],
  [
    "the two hundred and first share link",
    async () => {
      const ws = await workspace();
      return {
        as: seat(U.owner, ws),
        sql: `SELECT app.create_share_link($1, 'calendar', NULL, now() + interval '1 day',
          decode(lpad(to_hex(n), 64, '0'), 'hex')) ${many(201)}`,
        params: [ws],
        state: "53400",
      };
    },
  ],
  [
    "a setting of links handed over by someone who may not",
    async () => ({
      as: seat(U.editor, WA),
      sql: "SELECT app.portal_handed_links_set($1, true, NULL, NULL)",
      params: [WA],
      state: "SH403",
    }),
  ],
];

const WORKSPACE_CAPS: [string, () => Promise<Call>][] = [
  [
    "the fifty-first queue",
    async () => {
      const ws = await workspace();
      const channel = await t.admin((client) => plantChannel(client, ws));
      return {
        as: seat(U.owner, ws),
        sql: `SELECT app.queue_save($1, NULL, 'queue ' || n, 'UTC', NULL,
          '[{"weekday": 1, "local_time": "09:00"}]'::jsonb, ARRAY[$2::uuid]) ${many(51)}`,
        params: [ws, channel],
        state: "53400",
      };
    },
  ],
  [
    "the hundred and first workspace of an organization",
    async () => {
      const [made] = await t.rows(
        `INSERT INTO app.organizations (id, name, slug, type)
           VALUES (gen_random_uuid(), 'full', 'full-' || substr(md5(random()::text), 1, 8), 'team') RETURNING id`,
      );
      const org = made?.id as string;
      await t.rows(
        "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner')",
        [org, U.orgOwner],
      );
      await t.rows(
        `INSERT INTO app.workspaces (id, organization_id, name, slug)
           SELECT gen_random_uuid(), $1, 'w' || n, 'full-' || n || '-' || substr(md5(random()::text), 1, 8)
           FROM generate_series(1, 100) AS n`,
        [org],
      );
      return orgCall(
        U.orgOwner,
        `SELECT * FROM app.workspace_create($1, 'one more', 'one-more', 'UTC', NULL, $2, repeat('b', 64),
          uuidv7(), NULL, false)`,
        [org, IP],
        "53400",
      );
    },
  ],
];

const MEDIA_ONCE = `SELECT app.media_register($1, 'f.png', 'image/png', 'upload', NULL, NULL, NULL, 10, 1000000) AS id`;
async function upload(): Promise<{ ws: string; asset: string }> {
  const ws = await workspace();
  const made = await t.exec(seat(U.owner, ws), MEDIA_ONCE, [ws]);
  return { ws, asset: made.rows[0]?.id as string };
}

const MEDIA: [string, () => Promise<Call>][] = [
  [
    "a move of a medium that is not allowed",
    async () => {
      const { ws, asset } = await upload();
      return {
        as: seat(U.owner, ws),
        sql: "SELECT app.media_advance($1, $2, 'ready', 'deleted', NULL, NULL)",
        params: [ws, asset],
        state: "SH409",
      };
    },
  ],
  ...(
    [
      ["a part size set on an upload with no session", "pending_upload"],
      ["a part size set on a medium that is not uploading", "uploaded"],
    ] as const
  ).map(([label, state]): [string, () => Promise<Call>] => [
    label,
    async () => {
      const { ws, asset } = await upload();
      await t.rows("UPDATE app.media_uploads SET completed_at = now() WHERE media_id = $1", [asset]);
      await t.rows("UPDATE app.media_assets SET state = $2, sha256 = $3 WHERE id = $1", [
        asset,
        state,
        digest(),
      ]);
      return {
        as: seat(U.owner, ws),
        sql: "SELECT app.media_set_multipart($1, $2, 'upload-1', $3, 10)",
        params: [ws, asset, digest()],
        state: "SH409",
      };
    },
  ]),
  [
    "a second completion of an upload",
    async () => {
      const { ws, asset } = await upload();
      await t.rows("UPDATE app.media_assets SET state = 'uploaded', sha256 = $2 WHERE id = $1", [
        asset,
        digest(),
      ]);
      return {
        as: seat(U.owner, ws),
        sql: "SELECT * FROM app.media_mark_uploaded($1, $2, $3, 10, 'image/png')",
        params: [ws, asset, digest()],
        state: "SH409",
      };
    },
  ],
];

const refused = (call: Omit<Call, "state">): Call => ({ ...call, state: "SH422" });

const ORG_BRANDING = `SELECT app.organization_branding_save($1, 'Acme', '#0b5fd1', '#ffffff', '#8ab4ff', '#101010',
  $2, $3, NULL, NULL, NULL, NULL)`;
const POLICY = "SELECT * FROM app.save_approval_policy($1, NULL, true, NULL, $2::jsonb)";
const RULE = `SELECT * FROM app.recurrence_save($1, $2, $3, 'weekly', 'FREQ=DAILY', '09:00', 'UTC',
  '2099-01-05', $4, 300)`;
const EDIT = "SELECT * FROM app.post_edit($1, $2, $3, $4::jsonb, $5, $6::jsonb, 'r', $7)";

async function policyCall(step: Record<string, unknown>): Promise<Call> {
  const ws = await workspace();
  const steps = JSON.stringify([{ min_approvals: 1, ...step }]);
  return refused({ as: seat(U.owner, ws), sql: POLICY, params: [ws, steps] });
}

const scheduledPost = async () => {
  const ws = await workspace();
  return { ws, ...(await t.admin((client) => plantPost(client, ws, { state: "scheduled" }))) };
};

// An edit of a published post: the draft holds the stored body of its one target, and what a test adds to it.
async function editCall(added: Record<string, unknown>[]): Promise<Call> {
  const { ws, post, version, variants, channels } = await scheduledPost();
  const [variant, channel] = [variants[0] as string, channels[0] as string];
  await t.admin((client) => publishTarget(client, { ws, post, version, variant, channel, parts: 1 }));
  const [stored] = await t.rows("SELECT app.post_variant_stored($1, $2) AS body", [ws, variant]);
  const element = { ...(stored?.body as object), channel_id: channel };
  const draft = JSON.stringify({ draft: { variants: [element, ...added] } });
  return refused({
    as: seat(U.editor, ws),
    sql: EDIT,
    params: [ws, post, version, draft, digest(), FACTS, IP],
  });
}

const INPUTS: [string, () => Promise<Call>][] = [
  [
    "a proof of an organization with no sender address",
    async () =>
      refused({ as: asUser(U.orgOwner), sql: "SELECT app.organization_sender_open($1)", params: [OA] }),
  ],
  [
    "a logo that is not ready",
    async () => {
      const { ws, asset } = await upload();
      return refused({ as: asUser(U.orgOwner), sql: ORG_BRANDING, params: [OA, ws, asset] });
    },
  ],
  [
    "a logo of another organization's workspace",
    async () => refused({ as: asUser(U.orgOwner), sql: ORG_BRANDING, params: [OA, WB, randomUUID()] }),
  ],
  [
    "a deletion of a personal organization",
    async () => {
      const [made] = await t.rows(
        `INSERT INTO app.organizations (id, name, slug, type)
           VALUES (gen_random_uuid(), 'mine', 'mine-' || substr(md5(random()::text), 1, 8), 'personal') RETURNING id`,
      );
      await t.rows(
        "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner')",
        [made?.id, U.racer],
      );
      return refused({
        as: asUser(U.racer),
        sql: "SELECT app.request_organization_deletion($1, 'mine', now(), 'r', $2, $3)",
        params: [made?.id, IP, digest()],
      });
    },
  ],
  [
    "a deletion of an organization under another typed name",
    async () =>
      refused({
        as: asUser(U.orgOwner),
        sql: "SELECT app.request_organization_deletion($1, 'other', now(), 'r', $2, $3)",
        params: [OA, IP, digest()],
      }),
  ],
  [
    "a deletion of a workspace under another typed name",
    async () => {
      const ws = await workspace();
      return refused({
        as: seat(U.owner, ws),
        sql: "SELECT app.request_workspace_deletion($1, 'other', now(), 'r', $2, $3)",
        params: [ws, IP, digest()],
      });
    },
  ],
  [
    "a new creator for a key who is no member",
    async () => {
      const { key } = await t.admin((client) =>
        plantAgent(client, { ws: WA, createdBy: U.owner, scopes: ["posts:read"], policy: null }),
      );
      return refused({
        as: asUser(U.owner),
        sql: "SELECT app.reassign_api_key($1, $2, NULL, $3)",
        params: [key, U.outsider, IP],
      });
    },
  ],
  ["an approver role that cannot approve", () => policyCall({ kind: "role", role_key: "nobody" })],
  ["a contact who is not active", () => policyCall({ kind: "portal", contacts: [randomUUID()] })],
  ["an approver who is no member", () => policyCall({ kind: "members", approvers: [U.outsider] })],
  [
    "a queue for a channel the workspace does not hold",
    async () => {
      const ws = await workspace();
      return refused({
        as: seat(U.owner, ws),
        sql: `SELECT app.queue_save($1, NULL, 'q', 'UTC', NULL, '[{"weekday": 1, "local_time": "09:00"}]'::jsonb,
          ARRAY[$2::uuid])`,
        params: [ws, randomUUID()],
      });
    },
  ],
  [
    "a rule whose template is scheduled",
    async () => {
      const { ws, post } = await scheduledPost();
      return refused({ as: seat(U.owner, ws), sql: RULE, params: [ws, null, post, null] });
    },
  ],
  [
    "a change of a rule whose template is no longer a draft",
    async () => {
      const { ws, post } = await scheduledPost();
      const [rule] = await t.rows(
        `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on,
           created_by) VALUES ($1, $2, 'weekly', 'FREQ=DAILY', '09:00', 'UTC', '2099-01-05', $3)
         RETURNING id, version`,
        [ws, post, U.owner],
      );
      return refused({ as: seat(U.owner, ws), sql: RULE, params: [ws, rule?.id, null, rule?.version] });
    },
  ],
  ["an edit naming a target the post does not have", () => editCall([{ channel_id: randomUUID() }])],
  ["an edit that changes nothing", () => editCall([])],
  [
    "a snippet saved under another kind",
    async () => {
      const ws = await workspace();
      const save = "SELECT * FROM app.snippet_save($1, $2, $3, 'name', 'body', $4)";
      const made = await t.exec(seat(U.owner, ws), save, [ws, null, "snippet", null]);
      const [id, version] = Object.values(made.rows[0] ?? {});
      return refused({ as: seat(U.owner, ws), sql: save, params: [ws, id, "signature", version] });
    },
  ],
  [
    "a digest in a zone nobody knows",
    async () =>
      refused({
        as: seat(U.editor, WA),
        sql: "SELECT app.notification_digest_schedule_set($1, 'daily', '09:00', 'Nowhere/Zone')",
        params: [WA],
      }),
  ],
  [
    "an override of a flag nobody knows",
    async () => {
      await t.rows("INSERT INTO app.instance_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [
        U.outsider,
      ]);
      return refused({
        as: asUser(U.outsider),
        sql: "SELECT app.feature_flag_override_set('no-such-flag', true, 'r', $1)",
        params: [IP],
      });
    },
  ],
  [
    "an emergency Owner who is not an Owner",
    async () =>
      refused({
        as: asUser(U.orgOwner),
        sql: "SELECT app.sso_break_glass_set($1, $2, true, 'r', $3)",
        params: [OA, U.orgAdmin, IP],
      }),
  ],
];

describe("a refusal a person can meet names its reason", () => {
  it.each([...MEMBERS, ...ROLES, ...ORGANIZATIONS, ...KEYS, ...CAPS, ...WORKSPACE_CAPS, ...MEDIA, ...INPUTS])(
    "%s",
    async (_name, scene) => {
      const call = await scene();
      const answer = await t.exec(call.as, call.sql, call.params ?? []);
      expect(answer.error).toMatchObject({ code: call.state, message: expect.stringMatching(CODED) });
    },
  );
});
