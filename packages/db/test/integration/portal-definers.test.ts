import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type TenantCtx, withTenant } from "../../src/context/with-tenant.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import { freshWorkspace, plantPost, plantRequest, seat } from "../support/approval-seed.js";
import { U, WB } from "../support/members-seed.js";
import {
  type LinkKind,
  openPortalTx,
  PORTAL_DECIDE,
  plantContact,
  plantGrant,
  plantPortalPolicy,
  portalCtx,
  portalDecideParams,
  portalExec,
} from "../support/portal-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

const t = approvalDb();

interface World {
  ws: string;
  contact: string;
  post: string;
  version: string;
  request: string;
  grant: string;
  device: Buffer;
}
async function world(): Promise<World> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const contact = await plantContact(client, ws);
    const planted = await plantPost(client, ws);
    const { policy, plan } = await plantPortalPolicy(client, ws, [contact]);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    const { grant, device } = await plantGrant(client, ws, contact, {
      items: [{ post: planted.post, version: planted.version }],
    });
    return { ws, contact, post: planted.post, version: planted.version, request, grant, device };
  });
}

const digest = (text: string) => createHash("sha256").update(text).digest();
const JOB = (purpose: string, ws: string): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  jobPurpose: purpose,
  workspaceIds: [ws],
});
const SERVICE = (ws: string): TenantCtx => ({
  principalKind: "service",
  serviceKind: "api_key",
  principalId: randomUUID(),
  workspaceIds: [ws],
  writeWorkspaceId: ws,
});

type Caller = "member" | "foreignMember" | "portal" | "foreignPortal" | "calendarPortal" | "job" | "service";
const ALL: Caller[] = [
  "member",
  "foreignMember",
  "portal",
  "foreignPortal",
  "calendarPortal",
  "job",
  "service",
];

function contextOf(caller: Caller, w: World, other: World): { ctx: TenantCtx; kind: LinkKind | null } {
  switch (caller) {
    case "member":
      return { ctx: seat(U.admin, w.ws), kind: null };
    case "foreignMember":
      return { ctx: seat(U.admin, WB), kind: null };
    case "portal":
      return { ctx: portalCtx(w.ws, w.grant), kind: "review" };
    case "foreignPortal":
      return { ctx: portalCtx(other.ws, other.grant), kind: "review" };
    case "calendarPortal":
      return { ctx: portalCtx(w.ws, w.grant), kind: "calendar" };
    case "job":
      return { ctx: JOB("maintenance", w.ws), kind: null };
    case "service":
      return { ctx: SERVICE(w.ws), kind: null };
  }
}

interface Spec {
  name: string;
  allowed: Caller;
  sql: string;
  params: (w: World, fresh: string) => unknown[];
  behaviour: (w: World, rows: Record<string, unknown>[], fresh: string) => Promise<void>;
}

const LIST = "SELECT * FROM app.portal_review_list($1, $2, $3::jsonb)";

const SPECS: Spec[] = [
  {
    name: "issue_portal_grant",
    allowed: "member",
    sql: "SELECT app.issue_portal_grant($1, $2, $3, $4::jsonb, $5, $6) AS id",
    params: (w, fresh) => [
      w.ws,
      fresh,
      "items",
      JSON.stringify([{ post_id: w.post, version_id: w.version }]),
      digest("issued-token"),
      new Date(Date.now() + 14 * 86_400_000).toISOString(),
    ],
    behaviour: async (w, rows, fresh) => {
      const made = await t.rows(
        `SELECT g.scope, octet_length(g.token_hash) AS len, g.token_hash = $2 AS same,
           (SELECT count(*)::int FROM app.client_review_items i WHERE i.grant_id = g.id AND i.post_id = $3) AS items
         FROM app.portal_grants g WHERE g.id = $1 AND g.portal_contact_id = $4`,
        [rows[0]?.id, digest("issued-token"), w.post, fresh],
      );
      expect(made).toEqual([{ scope: "items", len: 32, same: true, items: 1 }]);
    },
  },
  {
    name: "revoke_portal_grant",
    allowed: "member",
    sql: "SELECT app.revoke_portal_grant($1, $2)",
    params: (w) => [w.ws, w.grant],
    behaviour: async (w) => {
      const ended = await t.rows(
        `SELECT g.revoked_at IS NOT NULL AS grant_revoked,
           (SELECT bool_and(i.revoked_at IS NOT NULL) FROM app.client_review_items i WHERE i.grant_id = g.id) AS items
         FROM app.portal_grants g WHERE g.id = $1`,
        [w.grant],
      );
      expect(ended).toEqual([{ grant_revoked: true, items: true }]);
    },
  },
  {
    name: "portal_comment",
    allowed: "portal",
    sql: "SELECT app.portal_comment($1, $2, $3, $4::jsonb, $5, $6, $7) AS id",
    params: (w) => [w.ws, w.post, w.version, null, "a client comment", requestId(), IP],
    behaviour: async (w, rows) => {
      const stored = await t.rows("SELECT author_id, visibility FROM app.content_comments WHERE id = $1", [
        rows[0]?.id,
      ]);
      expect(stored).toEqual([{ author_id: w.contact, visibility: "client" }]);
    },
  },
  {
    name: "portal_decide",
    allowed: "portal",
    sql: PORTAL_DECIDE,
    params: (w) => portalDecideParams(w.ws, w.request, FACTS, requestId(), IP),
    behaviour: async (w, rows) => {
      expect(rows[0]).toMatchObject({ outcome: "approved", request_state: "approved" });
      const decided = await t.rows(
        "SELECT decider_kind, decider_id, portal_grant_id FROM app.approval_decisions WHERE request_id = $1",
        [w.request],
      );
      expect(decided).toEqual([{ decider_kind: "portal", decider_id: w.contact, portal_grant_id: w.grant }]);
    },
  },
];

describe("each portal definer answers its caller kind and refuses the others", () => {
  for (const spec of SPECS) {
    it(`${spec.name} allows a ${spec.allowed} and sees a row it must see`, async () => {
      const w = await world();
      const other = await world();
      const fresh = await t.admin((client) => plantContact(client, w.ws));
      const { ctx, kind } = contextOf(spec.allowed, w, other);
      const answer = await portalExec(t.pool("app"), ctx, kind, spec.sql, spec.params(w, fresh));
      expect(answer.error).toBeUndefined();
      await spec.behaviour(w, answer.rows, fresh);
    });

    it.each(ALL.filter((caller) => caller !== spec.allowed))(
      `${spec.name} refuses a %s caller and changes nothing`,
      async (caller) => {
        const w = await world();
        const other = await world();
        const fresh = await t.admin((client) => plantContact(client, w.ws));
        const { ctx, kind } = contextOf(caller, w, other);
        const answer = await portalExec(t.pool("app"), ctx, kind, spec.sql, spec.params(w, fresh));
        expect(answer.error?.code).toBe("42501");
        const after = await t.rows(
          `SELECT (SELECT count(*)::int FROM app.approval_decisions WHERE request_id = $1) AS decisions,
             (SELECT count(*)::int FROM app.portal_grants WHERE portal_contact_id = $2) AS issued,
             (SELECT count(*)::int FROM app.content_comments WHERE workspace_id = $3) AS comments,
             (SELECT revoked_at FROM app.portal_grants WHERE id = $4) AS revoked_at`,
          [w.request, fresh, w.ws, w.grant],
        );
        expect(after).toEqual([{ decisions: 0, issued: 0, comments: 0, revoked_at: null }]);
      },
    );
  }
});

describe("portal_context runs as a job under its own purpose", () => {
  const CONTEXT = "SELECT * FROM app.portal_context($1)";

  it("answers the live grant of a device digest: grant, workspace, organization and contact", async () => {
    const w = await world();
    const answer = await portalExec(t.pool("app"), JOB("portal_context", w.ws), null, CONTEXT, [w.device]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows).toEqual([
      expect.objectContaining({ grant_id: w.grant, workspace_id: w.ws, portal_contact_id: w.contact }),
    ]);
    expect(answer.rows[0]?.organization_id).toEqual(expect.any(String));
  });

  it.each([
    ["an unknown digest", async () => ({ device: digest("nobody") })],
    [
      "a revoked grant",
      async () => {
        const w = await world();
        await t.rows("UPDATE app.portal_grants SET revoked_at = now() WHERE id = $1", [w.grant]);
        return { device: w.device };
      },
    ],
    [
      "an expired grant",
      async () => {
        const w = await world();
        await t.rows("UPDATE app.portal_grants SET expires_at = now() - interval '1 minute' WHERE id = $1", [
          w.grant,
        ]);
        return { device: w.device };
      },
    ],
  ])("answers no row for %s", async (_title, plant) => {
    const { device } = await plant();
    const answer = await portalExec(t.pool("app"), JOB("portal_context", randomUUID()), null, CONTEXT, [
      device,
    ]);
    expect([answer.error, answer.rows]).toEqual([undefined, []]);
  });

  it.each([
    ["a member", (w: World) => seat(U.admin, w.ws)],
    ["a portal principal", (w: World) => portalCtx(w.ws, w.grant)],
    ["a job under another purpose", (w: World) => JOB("maintenance", w.ws)],
  ])("refuses %s", async (_title, ctx) => {
    const w = await world();
    const answer = await portalExec(t.pool("app"), ctx(w), null, CONTEXT, [w.device]);
    expect(answer.error?.code).toBe("42501");
  });
});

describe("what the app role may read of the portal tables", () => {
  it.each([
    ["portal_grants.token_hash", "SELECT token_hash FROM app.portal_grants"],
    ["portal_grants.device_cookie_hash", "SELECT device_cookie_hash FROM app.portal_grants"],
    ["portal_decision_ips.ip", "SELECT ip FROM app.portal_decision_ips"],
  ])("a member is refused %s", async (_column, sql) => {
    const w = await world();
    expect((await t.exec(seat(U.owner, w.ws), sql)).error?.code).toBe("42501");
  });

  it("a member reads the other columns of its workspace's grants", async () => {
    const w = await world();
    const read = await t.exec(seat(U.owner, w.ws), "SELECT id, scope, expires_at FROM app.portal_grants");
    expect(read.rows.map((row) => row.id)).toEqual([w.grant]);
  });

  it.each([
    ["a token digest of 31 bytes", "token_hash", 31],
    ["a device digest of 33 bytes", "device_cookie_hash", 33],
  ])("refuses %s", async (_title, column, length) => {
    const w = await world();
    const contact = await t.admin((client) => plantContact(client, w.ws));
    const sql = `INSERT INTO app.portal_grants (workspace_id, portal_contact_id, scope, expires_at, created_by,
      token_hash, device_cookie_hash) VALUES ($1, $2, 'items', now() + interval '1 day', $3, $4, $5)`;
    const good = digest(`ok-${randomUUID()}`);
    const bad = Buffer.alloc(length, 7);
    const params = [
      w.ws,
      contact,
      U.admin,
      column === "token_hash" ? bad : good,
      column === "token_hash" ? good : bad,
    ];
    await expect(t.rows(sql, params)).rejects.toMatchObject({ code: "23514" });
  });

  it("refuses a second grant with the same token digest", async () => {
    const w = await world();
    const contact = await t.admin((client) => plantContact(client, w.ws));
    const same = (await t.rows("SELECT token_hash FROM app.portal_grants WHERE id = $1", [w.grant]))[0]
      ?.token_hash as Buffer;
    await expect(
      t.rows(
        `INSERT INTO app.portal_grants (workspace_id, portal_contact_id, scope, expires_at, created_by, token_hash)
         VALUES ($1, $2, 'items', now() + interval '1 day', $3, $4)`,
        [w.ws, contact, U.admin, same],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });
});

describe("a portal contact belongs to one workspace", () => {
  it("the same email in two workspaces is two contacts and neither is visible across", async () => {
    const [a, b] = await t.admin(async (client) => [
      await freshWorkspace(client),
      await freshWorkspace(client),
    ]);
    const email = `shared-${randomUUID()}@example.test`;
    const ids = await t.admin(async (client) => [
      await plantContact(client, a as string, { email }),
      await plantContact(client, b as string, { email }),
    ]);
    expect(ids[0]).not.toBe(ids[1]);
    const sees = (ws: string) =>
      t.exec(seat(U.owner, ws), "SELECT id FROM app.portal_contacts WHERE lower(email) = lower($1)", [email]);
    expect((await sees(a as string)).rows).toEqual([{ id: ids[0] }]);
    expect((await sees(b as string)).rows).toEqual([{ id: ids[1] }]);
    await expect(
      t.admin((client) => plantContact(client, a as string, { email: email.toUpperCase() })),
    ).rejects.toMatchObject({ code: "23505" });
  });
});

describe("withTenant and the portal context", () => {
  const A = randomUUID();
  const WS = [A];
  const grant = randomUUID();
  // The contexts are built loosely so a value the type forbids can reach withTenant.
  const ctx = (value: Record<string, unknown>) => value as unknown as TenantCtx;

  it.each([
    [
      "a write workspace",
      { principalKind: "portal", portalGrantId: grant, workspaceIds: WS, writeWorkspaceId: A },
    ],
    [
      "a principal id",
      { principalKind: "portal", portalGrantId: grant, workspaceIds: WS, principalId: randomUUID() },
    ],
  ])("refuses a portal context with %s", async (_title, value) => {
    await expect(withTenant(t.pool("app"), ctx(value), async () => "ran")).rejects.toThrow();
  });

  it.each(["user", "service", "job"])(
    "refuses portalGrantId and portalLinkKind on a %s principal",
    async (kind) => {
      for (const extra of [{ portalGrantId: grant }, { portalLinkKind: "review" }]) {
        const value = { principalKind: kind, principalId: randomUUID(), workspaceIds: WS, ...extra };
        await expect(withTenant(t.pool("app"), ctx(value), async () => "ran")).rejects.toThrow();
      }
    },
  );

  it("sets the link kind of a portal context for the transaction", async () => {
    const value = {
      principalKind: "portal",
      portalGrantId: grant,
      workspaceIds: WS,
      portalLinkKind: "review",
    };
    const seen = await withTenant(t.pool("app"), ctx(value), (tx) =>
      tx.query("SELECT current_setting('app.portal_link_kind', true) AS kind"),
    );
    expect(seen.rows).toEqual([{ kind: "review" }]);
  });
});

describe("portal_decide input and locks", () => {
  it.each([
    ["workspace", 0],
    ["request", 1],
    ["decision", 2],
    ["provider facts", 4],
    ["address digest", 6],
    ["address", 7],
    ["claimed name", 8],
    ["claimed email", 9],
  ])("answers 22023 for a missing %s and records nothing", async (_title, at) => {
    const w = await world();
    const params = portalDecideParams(w.ws, w.request, FACTS, requestId(), IP) as unknown[];
    params[at] = null;
    const answer = await portalExec(t.pool("app"), portalCtx(w.ws, w.grant), "review", PORTAL_DECIDE, params);
    expect(answer.error?.code).toBe("22023");
    const kept = await t.rows("SELECT count(*)::int AS n FROM app.approval_decisions WHERE request_id = $1", [
      w.request,
    ]);
    expect(kept).toEqual([{ n: 0 }]);
  });

  it.each([
    ["a revoked grant", "review", "revoked_at = now()"],
    ["an expired grant", "review", "expires_at = now() - interval '1 minute'"],
    ["a link of another kind", "calendar", "id = id"],
  ] as const)("a refusal for %s does not wait for the policy row", async (_title, kind, change) => {
    const w = await world();
    await t.rows(`UPDATE app.portal_grants SET ${change} WHERE id = $1`, [w.grant]);
    const client = await openPortalTx(t.pool("app"), portalCtx(w.ws, w.grant), kind);
    try {
      await client.query("SET LOCAL lock_timeout = '1500ms'");
      const params = portalDecideParams(w.ws, w.request, FACTS, requestId(), IP);
      // Someone holds the policy row, so a call that reached for it would wait and give up with 55P03.
      const refused = await t.admin(async (holder) => {
        await holder.query("BEGIN");
        try {
          const lock = "SELECT id FROM app.approval_policies WHERE workspace_id = $1 FOR UPDATE";
          await holder.query(lock, [w.ws]);
          return await client.query(PORTAL_DECIDE, params).catch((error: { code?: string }) => error.code);
        } finally {
          await holder.query("ROLLBACK");
        }
      });
      expect(refused).toBe("42501");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

describe("the requests a portal session lists", () => {
  it("come in pages of 50 by request id, each page starting after the cursor", async () => {
    const { ws, grant, requests } = await t.admin(async (client) => {
      const made = await freshWorkspace(client);
      const contact = await plantContact(client, made);
      const { policy, plan } = await plantPortalPolicy(client, made, [contact]);
      const items = [];
      const ids: string[] = [];
      for (let at = 0; at < 51; at += 1) {
        const planted = await plantPost(client, made);
        items.push({ post: planted.post, version: planted.version });
        ids.push(await plantRequest(client, made, { planted, policy, plan }));
      }
      const planted = await plantGrant(client, made, contact, { items });
      return { ws: made, grant: planted.grant, requests: ids.sort() };
    });
    const page = async (after: string | null) =>
      (
        await portalExec(t.pool("app"), portalCtx(ws, grant), "review", LIST, [
          ws,
          false,
          after === null ? null : JSON.stringify({ request_id: after }),
        ])
      ).rows.map((row) => row.request_id as string);
    const first = await page(null);
    const second = await page(first[first.length - 1] ?? null);
    expect([first.length, second.length]).toEqual([50, 1]);
    expect([...first, ...second]).toEqual(requests);
  });
});

describe("what the list shows of a request that waits", () => {
  const listAs = async (ws: string, grant: string, decided: boolean) =>
    (await portalExec(t.pool("app"), portalCtx(ws, grant), "review", LIST, [ws, decided, null])).rows;

  it("counts the comments still open for the contact on the current version, and no other", async () => {
    const w = await world();
    const comment = (visibility: string, resolved: boolean, kind = "member", author: string = U.editor) =>
      t.rows(
        `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id,
           body, resolved_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'a comment', ${resolved ? "now()" : "NULL"})`,
        [w.ws, w.post, w.version, visibility, kind, author],
      );
    await comment("client", false);
    await comment("client", false, "portal", w.contact);
    await comment("client", true);
    await comment("team", false);
    await comment("client", false, "portal", randomUUID());
    const [row] = await listAs(w.ws, w.grant, false);
    expect(row?.open_comments).toBe(2);
  });

  it("no longer lists a request this contact decided under an earlier grant, and keeps it out of the new grant's history", async () => {
    const { ws, request, contact, items, first } = await t.admin(async (client) => {
      const made = await freshWorkspace(client);
      const reviewer = await plantContact(client, made);
      const other = await plantContact(client, made);
      const planted = await plantPost(client, made);
      const { policy, plan } = await plantPortalPolicy(client, made, [reviewer, other], 2);
      const asked = await plantRequest(client, made, { planted, policy, plan });
      const list = [{ post: planted.post, version: planted.version }];
      const one = await plantGrant(client, made, reviewer, { items: list });
      return { ws: made, request: asked, contact: reviewer, items: list, first: one.grant };
    });
    const decided = await portalExec(
      t.pool("app"),
      portalCtx(ws, first),
      "review",
      PORTAL_DECIDE,
      portalDecideParams(ws, request, FACTS, requestId(), IP),
    );
    expect(decided.error).toBeUndefined();
    const second = await t.admin(async (client) => {
      await client.query("UPDATE app.portal_grants SET revoked_at = now() WHERE id = $1", [first]);
      return (await plantGrant(client, ws, contact, { items })).grant;
    });
    expect(await listAs(ws, second, false)).toEqual([]);
    expect(await listAs(ws, second, true)).toEqual([]);
  });
});

describe("decision addresses", () => {
  it("purge_expired removes decision IPs past 30 days and keeps newer ones", async () => {
    const w = await world();
    const plant = (age: string) =>
      t.rows(
        `WITH d AS (
           INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
           VALUES ($1, $4, 1, 'portal', gen_random_uuid(), 'approve', 0) RETURNING id)
         INSERT INTO app.portal_decision_ips (decision_id, workspace_id, ip, ip_hmac, created_at)
         SELECT d.id, $1, '\\x7f000001', $2, now() - $3::interval FROM d RETURNING decision_id`,
        [w.ws, digest(`ip-${randomUUID()}`), age, w.request],
      );
    const old = (await plant("31 days"))[0]?.decision_id;
    const young = (await plant("29 days"))[0]?.decision_id;
    const purged = await t.exec(
      JOB("maintenance", w.ws),
      "SELECT removed FROM app.purge_expired($1)",
      ["app.portal_decision_ips"],
      "worker",
    );
    expect(purged.error).toBeUndefined();
    const kept = "SELECT decision_id FROM app.portal_decision_ips WHERE workspace_id = $1";
    const left = await t.rows(kept, [w.ws]);
    expect(left.map((row) => row.decision_id)).toEqual([young]);
    expect(left.map((row) => row.decision_id)).not.toContain(old);
  });

  it.each([
    ["an IPv4 address", "203.0.113.7", "cb007107"],
    ["an IPv6 address", "2001:db8::1", "20010db8000000000000000000000001"],
  ])("a portal decision stores %s and its digest under the decision", async (_title, address, hex) => {
    const w = await world();
    const params = portalDecideParams(w.ws, w.request, FACTS, requestId(), IP, "approve", null, address);
    const decided = await portalExec(
      t.pool("app"),
      portalCtx(w.ws, w.grant),
      "review",
      PORTAL_DECIDE,
      params,
    );
    expect(decided.error).toBeUndefined();
    const stored = await t.rows(
      `SELECT encode(i.ip, 'hex') AS ip, i.ip_hmac = $2 AS same_digest, d.request_id
       FROM app.portal_decision_ips i JOIN app.approval_decisions d ON d.workspace_id = i.workspace_id AND d.id = i.decision_id
       WHERE i.workspace_id = $1`,
      [w.ws, IP],
    );
    expect(stored).toEqual([{ ip: hex, same_digest: true, request_id: w.request }]);
  });

  it("a decision address cannot name a decision that does not exist", async () => {
    const w = await world();
    await expect(
      t.rows(
        `INSERT INTO app.portal_decision_ips (decision_id, workspace_id, ip, ip_hmac)
         VALUES (gen_random_uuid(), $1, '\\x7f000001', $2)`,
        [w.ws, IP],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });
});

const DISABLE = "SELECT app.portal_contact_disable($1, $2)";
const ENABLE = "SELECT app.portal_contact_enable($1, $2)";
const manager = (ws: string) => seat(U.admin, ws);
const stateOf = async (w: World) =>
  (
    await t.rows(
      `SELECT c.status, g.revoked_at IS NOT NULL AS grant_ended,
        (SELECT bool_and(i.revoked_at IS NOT NULL) FROM app.client_review_items i WHERE i.grant_id = g.id) AS items_ended,
        (SELECT r.state FROM app.approval_requests r WHERE r.id = $3) AS request
       FROM app.portal_contacts c JOIN app.portal_grants g ON g.portal_contact_id = c.id
       WHERE c.id = $1 AND g.id = $2`,
      [w.contact, w.grant, w.request],
    )
  )[0];
const emailOf = async (w: World) =>
  (await t.rows("SELECT email FROM app.portal_contacts WHERE id = $1", [w.contact]))[0]?.email;

describe("a disabled portal contact", () => {
  it("loses every grant, and the review that waited for them alone ends", async () => {
    const w = await world();
    expect((await t.exec(manager(w.ws), DISABLE, [w.ws, w.contact])).error).toBeUndefined();
    expect(await stateOf(w)).toEqual({
      status: "disabled",
      grant_ended: true,
      items_ended: true,
      request: "no_eligible_approver",
    });
    const audit = "SELECT count(*)::int AS n FROM app.audit_logs WHERE action = $1 AND resource_id = $2";
    expect(await t.rows(audit, ["portal.contact_disabled", w.contact])).toEqual([{ n: 1 }]);
  });

  it("finds nothing behind a session that was open", async () => {
    const w = await world();
    const open = () =>
      portalExec(t.pool("app"), JOB("portal_context", w.ws), null, "SELECT * FROM app.portal_context($1)", [
        w.device,
      ]);
    expect((await open()).rows).toHaveLength(1);
    await t.exec(manager(w.ws), DISABLE, [w.ws, w.contact]);
    expect((await open()).rows).toEqual([]);
  });

  it("cannot be sent a link, and is not added a second time", async () => {
    const w = await world();
    await t.exec(manager(w.ws), DISABLE, [w.ws, w.contact]);
    const issue = `SELECT app.issue_portal_grant($1, $2, 'workspace_review_scope', NULL, $3,
      now() + interval '1 day')`;
    const issued = await t.exec(manager(w.ws), issue, [w.ws, w.contact, digest(`late-${w.ws}`)]);
    expect(issued.error?.message).toMatch(/contact_disabled/);
    const add = "SELECT app.add_portal_contact($1, $2, NULL, 'en')";
    const again = await t.exec(manager(w.ws), add, [w.ws, await emailOf(w)]);
    expect(again.error?.message).toMatch(/contact_exists/);
  });

  it("is let back by enabling, which gives no old grant back", async () => {
    const w = await world();
    await t.exec(manager(w.ws), DISABLE, [w.ws, w.contact]);
    expect((await t.exec(manager(w.ws), ENABLE, [w.ws, w.contact])).error).toBeUndefined();
    expect(await stateOf(w)).toMatchObject({ status: "active", grant_ended: true, items_ended: true });
  });

  it.each([
    ["an editor", (w: World) => seat(U.editor, w.ws)],
    ["a manager of another workspace", () => seat(U.admin, WB)],
    ["an API key", (w: World) => SERVICE(w.ws)],
    ["the client's own session", (w: World) => portalCtx(w.ws, w.grant)],
  ])("is neither disabled nor enabled by %s", async (_who, ctxOf) => {
    const w = await world();
    for (const sql of [DISABLE, ENABLE]) {
      expect((await t.exec(ctxOf(w), sql, [w.ws, w.contact])).error).toMatchObject({ code: "42501" });
    }
    expect(await stateOf(w)).toMatchObject({ status: "active", grant_ended: false });
  });
});

describe("a decision and a disable at once", () => {
  it.each(["decide", "disable"] as const)("end in one order, the %s first", async (first) => {
    const w = await world();
    const params = portalDecideParams(w.ws, w.request, FACTS, requestId(), IP);
    const press = {
      decide: {
        open: () => openPortalTx(t.pool("app"), portalCtx(w.ws, w.grant), "review"),
        sql: PORTAL_DECIDE,
        params: params as unknown[],
      },
      disable: {
        open: () => openTx(t.pool("app"), manager(w.ws)),
        sql: DISABLE,
        params: [w.ws, w.contact] as unknown[],
      },
    };
    const second = first === "decide" ? "disable" : "decide";
    const outcome = await holdThenRace(
      (sql, values) => t.rows(sql, values),
      await press[first].open(),
      await press[second].open(),
      (client, n) => {
        const own = press[n === 1 ? first : second];
        return client.query(own.sql, own.params);
      },
    );
    expect((outcome.secondError as { code?: string } | undefined)?.code).not.toBe("40P01");
    const disabled = "SELECT status FROM app.portal_contacts WHERE id = $1";
    expect(await t.rows(disabled, [w.contact])).toEqual([{ status: "disabled" }]);
  });
});

describe("a disabled contact who had already decided", () => {
  it("keeps the decision, and the review goes on with who is left", async () => {
    const made = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const [first, second] = [await plantContact(client, ws), await plantContact(client, ws)];
      const planted = await plantPost(client, ws);
      const { policy, plan } = await plantPortalPolicy(client, ws, [first, second], 2);
      const request = await plantRequest(client, ws, { planted, policy, plan });
      const items = [{ post: planted.post, version: planted.version }];
      const { grant } = await plantGrant(client, ws, first, { items });
      return { ws, contact: first, grant, request };
    });
    const params = portalDecideParams(made.ws, made.request, FACTS, requestId(), IP);
    await portalExec(t.pool("app"), portalCtx(made.ws, made.grant), "review", PORTAL_DECIDE, params);
    await t.exec(manager(made.ws), DISABLE, [made.ws, made.contact]);
    const left = `SELECT (SELECT count(*)::int FROM app.approval_decisions WHERE request_id = $1) AS decisions,
      (SELECT state FROM app.approval_requests WHERE id = $1) AS state`;
    // One of two approvals is given, and the other contact can still give the second.
    expect(await t.rows(left, [made.request])).toEqual([{ decisions: 1, state: "open" }]);
  });
});
