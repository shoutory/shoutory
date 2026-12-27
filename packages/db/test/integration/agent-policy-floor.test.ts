import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import { freshWorkspace, plantChannel, plantPost, seat } from "../support/approval-seed.js";
import { EMPTY_SNAPSHOT, keySeat, snapshotHash } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";
import { plantContact, plantGrant, portalCtx, portalExec } from "../support/portal-seed.js";

// Only a person changes an agent policy, and a service principal with no policy row can write nothing. Every row names
// the principal, the definer and the answer it must get.
const t = approvalDb();

const SCOPES = ["posts:schedule", "drafts:create", "approvals:decide"];

interface Scene {
  ws: string;
  policy: string;
  key: string;
  budgetRequest: string;
  post: string;
  version: string;
}
// A workspace with a supervised agent, the post it wrote and the budget request that post raised.
async function scene(): Promise<Scene> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { key, policy } = await plantAgent(client, {
      ws,
      createdBy: U.owner,
      scopes: SCOPES,
      policy: { mode: "supervised" },
    });
    const planted = await plantPost(client, ws, { author: key, state: "draft" });
    await client.query("UPDATE app.posts SET author_kind = 'service' WHERE id = $1", [planted.post]);
    const budgetRequest = (
      await client.query(
        `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, agent_policy_id,
           policy_version, step_plan, variant_fingerprints, requested_by)
         VALUES ($1, $2, $3, 'budget', NULL, $4, 1, '[{"step_no":1,"kind":"owner_or_admin","min_approvals":1}]'::jsonb,
           '{}'::jsonb, $5) RETURNING id`,
        [ws, planted.post, planted.version, policy, key],
      )
    ).rows[0].id as string;
    return { ws, policy: policy as string, key, budgetRequest, post: planted.post, version: planted.version };
  });
}

// Each definer a person uses to change a policy, with the call that reaches it.
const WRITES: [string, (s: Scene) => [string, unknown[]]][] = [
  [
    "save_agent_policy",
    (s) => [
      "SELECT * FROM app.save_agent_policy($1, $2, 'supervised', 2, '{create_draft}'::text[], $3, $4, 1)",
      [s.ws, s.policy, requestId(), IP],
    ],
  ],
  [
    "decide_budget_request",
    (s) => [
      "SELECT * FROM app.decide_budget_request($1, $2, 'approve', $3, $4)",
      [s.ws, s.budgetRequest, requestId(), IP],
    ],
  ],
];
const policyRow = async (s: Scene) =>
  (await t.rows("SELECT mode, daily_post_cap FROM app.agent_policies WHERE id = $1", [s.policy]))[0];

describe("who may change an agent policy", () => {
  it.each(WRITES)("%s refuses a service principal that holds approvals:decide", async (name, call) => {
    const s = await scene();
    const before = await policyRow(s);
    const [sql, params] = call(s);
    const answer = await t.exec(keySeat(s.key, s.ws), sql, params);
    expect(answer.error?.code, name).toBe("42501");
    expect(await policyRow(s)).toEqual(before);
  });

  it.each(WRITES)("%s refuses a portal principal", async (name, call) => {
    const s = await scene();
    const before = await policyRow(s);
    const grant = await t.admin(async (client) => {
      const contact = await plantContact(client, s.ws);
      return (await plantGrant(client, s.ws, contact, { items: [{ post: s.post, version: s.version }] }))
        .grant;
    });
    const [sql, params] = call(s);
    const answer = await portalExec(t.pool("app"), portalCtx(s.ws, grant), "review", sql, params);
    expect(answer.error?.code, name).toBe("42501");
    expect(await policyRow(s)).toEqual(before);
  });

  it.each([
    ["save_agent_policy", "an admin", true, U.admin],
    ["save_agent_policy", "an editor", false, U.editor],
    ["decide_budget_request", "an admin", true, U.admin],
    ["decide_budget_request", "an editor", false, U.editor],
  ])("%s answers %s with allowed=%s by the role alone", async (name, _role, allowed, who) => {
    const s = await scene();
    const call = WRITES.find(([definer]) => definer === name)?.[1];
    if (!call) throw new Error(`no call for ${name}`);
    const [sql, params] = call(s);
    const answer = await t.exec(seat(who, s.ws), sql, params);
    if (allowed) expect(answer.error).toBeUndefined();
    else expect(answer.error?.code).toBe("42501");
  });
});

describe("a policy of another workspace", () => {
  it.each(WRITES.slice(0, 2))(
    "%s answers refused for a policy id of another workspace and changes nothing",
    async (_n, call) => {
      const mine = await scene();
      const foreign = await scene();
      const [sql, params] = call({ ...foreign, ws: mine.ws });
      const answer = await t.exec(seat(U.owner, mine.ws), sql, params);
      expect(answer.error?.code).toBe("42501");
      expect(await policyRow(foreign)).toMatchObject({
        mode: "supervised",
        daily_post_cap: 3,
      });
    },
  );

  it("shows a user no policy row of a workspace they do not belong to", async () => {
    const mine = await scene();
    const foreign = await scene();
    const answer = await t.exec(seat(U.owner, mine.ws), "SELECT id FROM app.agent_policies WHERE id = $1", [
      foreign.policy,
    ]);
    expect(answer.rows).toEqual([]);
  });
});

describe("a policy save that changes nothing", () => {
  it("writes one audit row when the same save is sent twice", async () => {
    const s = await scene();
    const save = (expected: number) =>
      t.exec(
        seat(U.owner, s.ws),
        "SELECT * FROM app.save_agent_policy($1, $2, 'supervised', 2, '{create_draft}'::text[], $3, $4, $5)",
        [s.ws, s.policy, requestId(), IP, expected],
      );
    expect((await save(1)).error).toBeUndefined();
    expect((await save(2)).error).toBeUndefined();
    const rows = await t.rows(
      "SELECT count(*)::int AS n FROM app.audit_logs WHERE resource_kind = 'agent_policy' AND resource_id = $1",
      [s.policy],
    );
    expect(rows[0]?.n).toBe(1);
  });
});

// The write definers a service principal can reach under a key, each with the call that reaches it.
async function keyScene(policy: boolean | string[], scopes = ["posts:schedule", "drafts:create"]) {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const planted = await plantPost(client, ws, { state: "draft" });
    const channel = await plantChannel(client, ws);
    const { key } = await plantAgent(client, {
      ws,
      createdBy: U.owner,
      scopes,
      policy:
        policy === false ? null : { mode: "bounded", ...(Array.isArray(policy) ? { kinds: policy } : {}) },
    });
    return {
      ws,
      key,
      post: planted.post,
      version: planted.version,
      channel,
      variant: planted.variants[0] as string,
    };
  });
}
type KeyScene = Awaited<ReturnType<typeof keyScene>>;
const GATED: [string, (s: KeyScene) => [string, unknown[]]][] = [
  [
    "post_create",
    (s) => [
      "SELECT * FROM app.post_create($1, $2::jsonb, $3)",
      [s.ws, EMPTY_SNAPSHOT, snapshotHash(`gate-${s.ws}`)],
    ],
  ],
  [
    "post_schedule",
    (s) => [
      "SELECT * FROM app.post_schedule($1, $2, NULL, '2099-07-01 10:00', 'UTC', '2099-07-01T10:00:00Z', false, $3, NULL)",
      [s.ws, s.post, s.version],
    ],
  ],
  ["post_unschedule", (s) => ["SELECT app.post_unschedule($1, $2, NULL)", [s.ws, s.post]]],
  [
    "post_publish_now",
    (s) => ["SELECT * FROM app.post_publish_now($1, $2, NULL, $3)", [s.ws, s.post, s.version]],
  ],
  [
    "post_delete",
    (s) => [
      "SELECT * FROM app.post_delete($1, $2, $3, NULL, $4::jsonb, 'req-gate-delete', $5)",
      [s.ws, s.post, s.version, FACTS, IP],
    ],
  ],
  [
    "decide_approval_step",
    (s) => [
      "SELECT * FROM app.decide_approval_step($1, gen_random_uuid(), 'approve', NULL, $2::jsonb, $3, $4)",
      [s.ws, FACTS, requestId(), IP],
    ],
  ],
];

describe("the agent gate", () => {
  it.each(GATED)("%s refuses a key with no policy row with agent_policy_required", async (name, call) => {
    const s = await keyScene(false);
    const [sql, params] = call(s);
    const answer = await t.exec(keySeat(s.key, s.ws), sql, params);
    expect([answer.error?.code, answer.error?.message], name).toEqual([
      "SH403",
      "agent_gate: agent_policy_required",
    ]);
  });

  it.each(GATED)("%s lets a key with a policy row past the gate", async (name, call) => {
    const s = await keyScene(true);
    const [sql, params] = call(s);
    const answer = await t.exec(keySeat(s.key, s.ws), sql, params);
    expect(answer.error?.message ?? "", name).not.toContain("agent_policy_required");
  });

  it("never reads a refusal into a read: a key with no policy row still reads", async () => {
    const s = await keyScene(false);
    const answer = await t.exec(keySeat(s.key, s.ws), "SELECT * FROM app.first_post_confirmed($1)", [s.ws]);
    expect(answer.error).toBeUndefined();
  });

  it.each(GATED.filter(([name]) => name !== "decide_approval_step"))(
    "%s never gates a user session, with or without any agent policy in the workspace",
    async (name, call) => {
      const s = await keyScene(false);
      const [sql, params] = call(s);
      const answer = await t.exec(seat(U.editor, s.ws), sql, params);
      expect(answer.error?.message ?? "", name).not.toContain("agent_policy_required");
    },
  );
});

const ALL_KINDS = ["create_draft", "schedule", "publish_now", "delete"];
const KIND_DENIED = ["SH403", "agent_gate: agent_kind_not_allowed"];
const UUID = "gen_random_uuid()";
const BYTES = "'\\x01'::bytea";
// The definers that change many posts, each with the scope a key needs for it.
const BULK: [string, string, string, (s: KeyScene) => [string, unknown[]]][] = [
  [
    "post_bulk_discard",
    "delete",
    "posts:delete",
    (s) => ["SELECT app.post_bulk_discard($1, $2)", [s.ws, s.post]],
  ],
  [
    "post_shift",
    "schedule",
    "posts:schedule",
    (s) => ["SELECT * FROM app.post_shift($1, $2, now(), '[]'::jsonb, false)", [s.ws, s.post]],
  ],
  [
    "queue_arrange",
    "schedule",
    "posts:schedule",
    (s) => [`SELECT * FROM app.queue_arrange($1, ${UUID}, 1, '[]'::jsonb, false)`, [s.ws]],
  ],
];

describe("the scope of a key inside the bulk definers", () => {
  it.each(BULK)("%s refuses a key without its scope (%s, %s)", async (name, _kind, _scope, call) => {
    const s = await keyScene(ALL_KINDS, ["drafts:create"]);
    const [sql, params] = call(s);
    const answer = await t.exec(keySeat(s.key, s.ws), sql, params);
    expect([answer.error?.code, answer.error?.message], name).toEqual(["SH403", "approval: scope_missing"]);
  });
});

// Every other gated write, with the kind of what it does; `any` means the policy only has to hold one kind.
const KINDED: [string, string, (s: KeyScene) => [string, unknown[]]][] = [
  ...BULK.map(([name, kind, , call]): (typeof KINDED)[number] => [name, kind, call]),
  [
    "allocate_queue_slot",
    "schedule",
    (s) => [
      `SELECT * FROM app.allocate_queue_slot($1, ${UUID}, $2, 'slot', ARRAY['2099-07-01T10:00:00Z']::timestamptz[], 0, $3)`,
      [s.ws, s.post, s.version],
    ],
  ],
  [
    "resume_target_parts",
    "schedule",
    (s) => ["SELECT * FROM app.resume_target_parts($1, $2, $3)", [s.ws, s.post, s.channel]],
  ],
  [
    "post_reschedule",
    "schedule",
    (s) => ["SELECT * FROM app.post_reschedule($1, $2, '{}'::jsonb)", [s.ws, s.variant]],
  ],
  [
    "post_discard",
    "delete",
    (s) => ["SELECT * FROM app.post_discard($1, $2, $3)", [s.ws, s.post, s.version]],
  ],
  [
    "post_save",
    "create_draft",
    (s) => [
      "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)",
      [s.ws, s.post, s.version, EMPTY_SNAPSHOT, snapshotHash(`save-${s.ws}`)],
    ],
  ],
  [
    "post_autosave",
    "create_draft",
    (s) => [
      "SELECT * FROM app.post_autosave($1, $2, $3, $4::jsonb, $5)",
      [s.ws, s.post, s.version, EMPTY_SNAPSHOT, snapshotHash(`autosave-${s.ws}`)],
    ],
  ],
  [
    "post_labels_set",
    "create_draft",
    (s) => ["SELECT * FROM app.post_labels_set($1, $2, '{}'::uuid[])", [s.ws, s.post]],
  ],
  [
    "post_campaign_set",
    "create_draft",
    (s) => ["SELECT * FROM app.post_campaign_set($1, $2, NULL)", [s.ws, s.post]],
  ],
  [
    "media_register",
    "any",
    (s) => [
      "SELECT * FROM app.media_register($1, 'a.png', 'image/png', 'upload', NULL, NULL, NULL, 10, 1000)",
      [s.ws],
    ],
  ],
  [
    "media_upload_link_set",
    "any",
    (s) => [`SELECT * FROM app.media_upload_link_set($1, ${UUID}, ${BYTES})`, [s.ws]],
  ],
  [
    "media_set_multipart",
    "any",
    (s) => [`SELECT * FROM app.media_set_multipart($1, ${UUID}, 'u', ${BYTES}, 10)`, [s.ws]],
  ],
  [
    "media_mark_uploaded",
    "any",
    (s) => [`SELECT * FROM app.media_mark_uploaded($1, ${UUID}, ${BYTES}, 10, 'image/png')`, [s.ws]],
  ],
  [
    "media_advance",
    "any",
    (s) => [`SELECT * FROM app.media_advance($1, ${UUID}, 'uploaded', 'ready', NULL, '{}'::jsonb)`, [s.ws]],
  ],
  [
    "short_link_record",
    "any",
    (s) => ["SELECT * FROM app.short_link_record($1, $2, NULL, '[]'::jsonb)", [s.ws, s.post]],
  ],
  ["link_shortener_key_open", "any", (s) => ["SELECT * FROM app.link_shortener_key_open($1)", [s.ws]]],
  [
    "channel_rename",
    "any",
    (s) => ["SELECT * FROM app.channel_rename($1, $2, 'renamed')", [s.ws, s.channel]],
  ],
];

// The webhook writes a key with the developers permission reaches; the caller check runs before anything is looked up.
const HOOK_WRITES: [string, string][] = [
  ["webhook_salt_ensure", "SELECT app.webhook_salt_ensure($1, decode(repeat('ab', 32), 'hex'))"],
  [
    "webhook_endpoint_delete",
    "SELECT * FROM app.webhook_endpoint_delete($1, gen_random_uuid(), 1, 'r', '\\x01'::bytea)",
  ],
  [
    "reenable_webhook_endpoint",
    "SELECT * FROM app.reenable_webhook_endpoint($1, gen_random_uuid(), 1, 'r', '\\x01'::bytea)",
  ],
  [
    "webhook_endpoint_tested",
    "SELECT * FROM app.webhook_endpoint_tested($1, gen_random_uuid(), 'ok', 200, 'r', '\\x01'::bytea)",
  ],
];
const hookKey = (kinds: string[] | null) =>
  t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { key } = await plantAgent(client, {
      ws,
      createdBy: U.owner,
      scopes: ["webhooks:manage"],
      policy: kinds === null ? null : { mode: "bounded", kinds },
    });
    return { ws, key };
  });

describe("the agent gate on webhook writes", () => {
  it.each(HOOK_WRITES)("%s refuses a key with no policy row", async (name, sql) => {
    const s = await hookKey(null);
    const answer = await t.exec(keySeat(s.key, s.ws), sql, [s.ws]);
    expect([answer.error?.code, answer.error?.message], name).toEqual([
      "SH403",
      "agent_gate: agent_policy_required",
    ]);
  });

  it.each(HOOK_WRITES)("%s refuses a key whose policy allows nothing", async (name, sql) => {
    const s = await hookKey([]);
    const answer = await t.exec(keySeat(s.key, s.ws), sql, [s.ws]);
    expect([answer.error?.code, answer.error?.message], name).toEqual(KIND_DENIED);
  });

  it.each(HOOK_WRITES)("%s passes the gate when the policy holds one kind", async (name, sql) => {
    const s = await hookKey(["create_draft"]);
    const answer = await t.exec(keySeat(s.key, s.ws), sql, [s.ws]);
    expect(answer.error?.message ?? "", name).not.toMatch(/agent_(policy_required|kind_not_allowed)/);
  });
});

describe("the agent gate by kind", () => {
  it.each(KINDED)("%s refuses a policy that does not hold what it needs (%s)", async (name, kind, call) => {
    const lacking = kind === "schedule" ? ["schedule", "publish_now"] : [kind];
    const s = await keyScene(kind === "any" ? [] : ALL_KINDS.filter((k) => !lacking.includes(k)));
    const [sql, params] = call(s);
    const answer = await t.exec(keySeat(s.key, s.ws), sql, params);
    expect([answer.error?.code, answer.error?.message], name).toEqual(KIND_DENIED);
  });

  it.each(KINDED)("%s passes the gate when the policy holds the kind (%s)", async (name, kind, call) => {
    const s = await keyScene(kind === "any" ? ["create_draft"] : [kind]);
    const [sql, params] = call(s);
    const answer = await t.exec(keySeat(s.key, s.ws), sql, params);
    expect(answer.error?.message ?? "", name).not.toMatch(/agent_(policy_required|kind_not_allowed)/);
  });

  it("refuses publish now through the schedule definer when the policy lacks publish_now", async () => {
    const s = await keyScene(["create_draft", "schedule", "delete"]);
    const answer = await t.exec(
      keySeat(s.key, s.ws),
      "SELECT * FROM app.post_schedule($1, $2, NULL, '2099-07-01 10:00', 'UTC', '2099-07-01T10:00:00Z', true, $3, NULL)",
      [s.ws, s.post, s.version],
    );
    expect([answer.error?.code, answer.error?.message]).toEqual(KIND_DENIED);
  });

  it.each(["create_draft", "publish_now", "delete"])(
    "refuses a call of kind %s when the policy holds every other kind",
    async (kind) => {
      const s = await keyScene(ALL_KINDS.filter((k) => k !== kind));
      const call: Record<string, [string, unknown[]]> = {
        create_draft: ["SELECT * FROM app.post_labels_set($1, $2, '{}'::uuid[])", [s.ws, s.post]],
        publish_now: ["SELECT * FROM app.post_publish_now($1, $2, NULL, $3)", [s.ws, s.post, s.version]],
        delete: ["SELECT * FROM app.post_discard($1, $2, $3)", [s.ws, s.post, s.version]],
      };
      const [sql, params] = call[kind] as [string, unknown[]];
      const answer = await t.exec(keySeat(s.key, s.ws), sql, params);
      expect([answer.error?.code, answer.error?.message]).toEqual(KIND_DENIED);
    },
  );

  it("refuses scheduling when the policy holds neither schedule nor publish_now", async () => {
    const s = await keyScene(["create_draft", "delete"]);
    const answer = await t.exec(keySeat(s.key, s.ws), "SELECT app.post_unschedule($1, $2, NULL)", [
      s.ws,
      s.post,
    ]);
    expect([answer.error?.code, answer.error?.message]).toEqual(KIND_DENIED);
  });
});
