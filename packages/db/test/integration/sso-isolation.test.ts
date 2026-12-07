import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import {
  IP,
  ownerCtx,
  plantDomain,
  plantProvider,
  plantSsoScene,
  requestId,
  type SsoScene,
  saveProvider,
} from "../support/sso-seed.js";

const t = approvalDb();

const TABLES = [
  "sso_providers",
  "sso_identity",
  "organization_sso_domains",
  "sso_group_mappings",
  "sso_session_tokens",
  "organization_key_salts",
] as const;

// Every write of the company sign-in panel, as the one statement that makes it.
const WRITES: Record<string, (scene: SsoScene, domainId: string) => [string, unknown[]]> = {
  "save the provider": (s) => [
    "SELECT app.sso_provider_save($1, 'https://idp.example.test', 'c', 'groups', false, 1, 'k1', $2, $2, $3, $2, $3, $4, $5, $6)",
    [s.org, Buffer.alloc(12), Buffer.alloc(16), Buffer.alloc(32), requestId(), IP],
  ],
  "add a domain": (s) => [
    "SELECT app.sso_domain_add($1, 'new-domain.example.test', $2, $3)",
    [s.org, requestId(), IP],
  ],
  "mark a domain verified": (s, id) => [
    "SELECT app.sso_domain_mark_verified($1, $2, $3, $4)",
    [s.org, id, requestId(), IP],
  ],
  "set enforcement": (s, id) => [
    "SELECT app.sso_enforcement_set($1, $2, true, $3, $4)",
    [s.org, id, requestId(), IP],
  ],
  "set a break-glass Owner": (s) => [
    "SELECT app.sso_break_glass_set($1, $2, true, $3, $4)",
    [s.org, s.owner2, requestId(), IP],
  ],
  "set a group mapping": (s) => [
    "SELECT app.sso_mapping_set($1, 'staff', 'member', $2, $3)",
    [s.org, requestId(), IP],
  ],
  "set the session lifetime": (s) => [
    "SELECT app.sso_session_hours_set($1, 8, $2, $3)",
    [s.org, requestId(), IP],
  ],
};

async function world() {
  return t.admin(async (client) => {
    const scene = await plantSsoScene(client);
    await plantProvider(client, scene.org);
    const domainId = await plantDomain(client, scene.org, scene.domain, { verified: false });
    return { scene, domainId };
  });
}

describe("company sign-in: only an Owner of the organization writes", () => {
  it.each(Object.keys(WRITES))("%s: a member of another organization is refused", async (name) => {
    const { scene, domainId } = await world();
    const [sql, params] = WRITES[name]?.(scene, domainId) ?? ["", []];
    const answer = await t.exec(ownerCtx(scene.otherOwner), sql, params);
    expect(answer.error?.code).toBe("42501");
  });

  it.each(Object.keys(WRITES))("%s: an Admin and a plain member are refused as too low", async (name) => {
    const { scene, domainId } = await world();
    const [sql, params] = WRITES[name]?.(scene, domainId) ?? ["", []];
    const asAdmin = await t.exec(ownerCtx(scene.admin), sql, params);
    const asMember = await t.exec(ownerCtx(scene.member), sql, params);
    expect([asAdmin.error?.code, asMember.error?.code]).toEqual(["SH403", "SH403"]);
  });

  it("an Owner saves the provider, and the row belongs to the Owner's organization", async () => {
    const { scene } = await t.admin(async (client) => ({ scene: await plantSsoScene(client) }));
    const saved = await saveProvider(t, scene.owner, scene.org);
    expect(saved.error).toBeUndefined();
    const owner = await t.rows("SELECT organization_id FROM app.sso_providers WHERE id = $1", [
      saved.rows[0]?.id,
    ]);
    expect(owner).toEqual([{ organization_id: scene.org }]);
  });
});

describe("company sign-in: rows are the organization's own", () => {
  it.each(TABLES.filter((table) => table !== "sso_identity" && table !== "sso_group_mappings"))(
    "%s: the app role of organization B reads none of organization A's rows",
    async (table) => {
      const { scene } = await world();
      await t.admin(async (client) => {
        if (table === "organization_key_salts") {
          await client.query(
            "INSERT INTO app.organization_key_salts (organization_id, salt) VALUES ($1, $2)",
            [scene.org, Buffer.alloc(32, 3)],
          );
        }
      });
      const seen = await t.exec(
        { principalKind: "user", principalId: scene.otherOwner, organizationId: scene.otherOrg },
        `SELECT count(*)::int AS n FROM app.${table} WHERE organization_id = $1`,
        [scene.org],
      );
      expect(seen.rows[0]?.n).toBe(0);
    },
  );

  it.each(["sso_identity", "sso_group_mappings"])(
    "%s: no screen reads it, so the app role holds no read privilege on it",
    async (table) => {
      const { scene } = await world();
      const read = await t.exec(
        { principalKind: "user", principalId: scene.owner, organizationId: scene.org },
        `SELECT count(*) FROM app.${table}`,
      );
      expect(read.error?.code).toBe("42501");
    },
  );

  it("the app role cannot read the sealed client secret of its own organization either", async () => {
    const { scene } = await world();
    const read = await t.exec(
      { principalKind: "user", principalId: scene.owner, organizationId: scene.org },
      "SELECT secret_ciphertext FROM app.sso_providers",
    );
    expect(read.error?.code).toBe("42501");
  });

  it.each(TABLES)("%s: the app role holds no write privilege (definers only)", async (table) => {
    const { scene } = await world();
    const write = await t.exec(
      { principalKind: "user", principalId: scene.owner, organizationId: scene.org },
      `DELETE FROM app.${table}`,
    );
    expect(write.error?.code).toBe("42501");
  });

  it("one provider per organization", async () => {
    const { scene } = await world();
    const second = await t.admin((client) =>
      plantProvider(client, scene.org, { issuer: "https://other-idp.example.test" }).then(
        () => undefined,
        (error: { code?: string }) => error.code,
      ),
    );
    expect(second).toBe("23505");
  });
});

describe("company sign-in: the session lifetime of an organization", () => {
  it.each([
    [0, false],
    [1, true],
    [24, true],
    [25, false],
  ])("%i hours: accepted is %s", async (hours, accepted) => {
    const { scene } = await world();
    const set = await t.exec(ownerCtx(scene.owner), "SELECT app.sso_session_hours_set($1, $2, $3, $4)", [
      scene.org,
      hours,
      requestId(),
      IP,
    ]);
    expect(set.error === undefined).toBe(accepted);
  });

  it("a new organization has the default of 12 hours", async () => {
    const { scene } = await world();
    const rows = await t.rows("SELECT sso_session_max_hours AS h FROM app.organizations WHERE id = $1", [
      scene.org,
    ]);
    expect(rows).toEqual([{ h: 12 }]);
  });
});
