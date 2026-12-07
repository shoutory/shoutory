import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { IP, requestId } from "./approval-db.js";
import { plantUser } from "./custom-roles-seed.js";

type Db = ReturnType<typeof import("./approval-db.js").approvalDb>;

export interface SsoScene {
  org: string;
  otherOrg: string;
  owner: string;
  owner2: string;
  owner3: string;
  admin: string;
  member: string;
  otherOwner: string;
  /** The person who signs in through the provider; no member row until a sign-in makes one. */
  stranger: { id: string; email: string };
  domain: string;
  otherDomain: string;
}

/** One organization with three Owners, an Admin and a member, and a second organization with one Owner. */
export async function plantSsoScene(admin: Client): Promise<SsoScene> {
  const tag = randomUUID().slice(0, 8);
  const org = async (label: string) =>
    (
      await admin.query(
        "INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'team') RETURNING id",
        [`sso-${label}-${tag}`],
      )
    ).rows[0].id as string;
  const [home, other] = [await org("home"), await org("other")];
  const join = async (orgId: string, label: string, role: string) => {
    const user = await plantUser(admin, `sso-${label}`);
    await admin.query(
      "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, $3)",
      [orgId, user.id, role],
    );
    return user.id;
  };
  return {
    org: home,
    otherOrg: other,
    owner: await join(home, "owner", "owner"),
    owner2: await join(home, "owner2", "owner"),
    owner3: await join(home, "owner3", "owner"),
    admin: await join(home, "admin", "admin"),
    member: await join(home, "member", "member"),
    otherOwner: await join(other, "other-owner", "owner"),
    stranger: await plantUser(admin, "sso-stranger"),
    domain: `home-${tag}.example.test`,
    otherDomain: `other-${tag}.example.test`,
  };
}

/** A password and an enrolled second factor, as the break-glass rule reads them. */
export async function giveFactors(
  admin: Client,
  userId: string,
  have: { password: boolean; totp: boolean },
): Promise<void> {
  if (have.password) {
    await admin.query(
      `INSERT INTO auth.account (account_id, provider_id, user_id, password) VALUES ($1::text, 'credential', $1::uuid, 'hash-test-1')`,
      [userId],
    );
  }
  if (have.totp) {
    await admin.query(
      `INSERT INTO auth.two_factor (secret, backup_codes, user_id, verified) VALUES ('secret-1', 'codes-1', $1, true)`,
      [userId],
    );
    await admin.query('UPDATE auth."user" SET two_factor_enabled = true WHERE id = $1', [userId]);
  }
}

export interface Sealed {
  keyId: string;
  iv: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
  wrapIv: Buffer;
  wrapTag: Buffer;
  wrappedDek: Buffer;
}

// Shaped like a sealed secret; the database only stores it, so the bytes need no meaning here.
export const sealed = (): Sealed => ({
  keyId: "k1",
  iv: randomBytes(12),
  ciphertext: randomBytes(24),
  tag: randomBytes(16),
  wrapIv: randomBytes(12),
  wrapTag: randomBytes(16),
  wrappedDek: randomBytes(32),
});

export interface ProviderInput {
  issuer?: string;
  clientId?: string;
  groupsClaim?: string;
  adminMapping?: boolean;
}

const SAVE = `SELECT app.sso_provider_save($1, $2, $3, $4, $5, 1, $6, $7, $8, $9, $10, $11, $12, $13, $14) AS id`;

export const saveProvider = (t: Db, who: string, org: string, o: ProviderInput = {}) => {
  const s = sealed();
  return t.exec({ principalKind: "user", principalId: who }, SAVE, [
    org,
    o.issuer ?? "https://idp.example.test",
    o.clientId ?? "client-1",
    o.groupsClaim ?? "groups",
    o.adminMapping ?? false,
    s.keyId,
    s.iv,
    s.ciphertext,
    s.tag,
    s.wrapIv,
    s.wrapTag,
    s.wrappedDek,
    requestId(),
    IP,
  ]);
};

/** A provider row planted directly, so a test of something else does not depend on the save definer. */
export async function plantProvider(admin: Client, org: string, o: ProviderInput = {}): Promise<string> {
  const s = sealed();
  return (
    await admin.query(
      `INSERT INTO app.sso_providers (organization_id, issuer, client_id, groups_claim, admin_mapping_enabled,
         secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv,
         secret_wrap_tag, secret_wrapped_dek)
       VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
      [
        org,
        o.issuer ?? "https://idp.example.test",
        o.clientId ?? "client-1",
        o.groupsClaim ?? "groups",
        o.adminMapping ?? false,
        s.keyId,
        s.iv,
        s.ciphertext,
        s.tag,
        s.wrapIv,
        s.wrapTag,
        s.wrappedDek,
      ],
    )
  ).rows[0].id as string;
}

/** A domain row planted directly: verified when `verified` is true, enforced when `enforced` is. */
export async function plantDomain(
  admin: Client,
  org: string,
  domain: string,
  o: { verified?: boolean; enforced?: boolean } = {},
): Promise<string> {
  return (
    await admin.query(
      `INSERT INTO app.organization_sso_domains (organization_id, domain, verified_at, enforced)
       VALUES ($1, $2, CASE WHEN $3::boolean THEN now() END, $4) RETURNING id`,
      [org, domain, o.verified ?? true, o.enforced ?? false],
    )
  ).rows[0].id as string;
}

export const ownerCtx = (userId: string) => ({ principalKind: "user" as const, principalId: userId });
export { IP, requestId };
