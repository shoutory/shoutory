import { randomBytes, randomUUID } from "node:crypto";
import { seal } from "@shoutory/core/crypto";
import { expect } from "vitest";
import { type Grant, type OidcSim, SIM_CLIENT_SECRET, SIM_ISSUER } from "../../support/oidc-sim.js";
import { type Fixture, Jar, keys, ORIGIN } from "./harness.js";

type Admin = Parameters<Parameters<Fixture["admin"]>[0]>[0];

let counter = 0;
/** A number that is new on each call, for names that must not collide inside one run. */
export const nextNumber = (): number => ++counter;
export const currentNumber = (): number => counter;

export interface Company {
  readonly org: string;
  readonly domain: string;
}

// An organization always has an Owner; a person who joins through the provider is a member beside them.
async function plantOrganization(client: Admin, tag: string): Promise<{ id: string; salt: Buffer }> {
  const id = (
    await client.query(
      "INSERT INTO app.organizations (name, slug, type) VALUES ($1, $1, 'team') RETURNING id",
      [`sso-cb-${tag}`],
    )
  ).rows[0].id as string;
  const owner = (
    await client.query(
      `INSERT INTO auth."user" (name, email, email_verified) VALUES ('owner', $1, true) RETURNING id`,
      [`owner-${tag}@elsewhere.example.test`],
    )
  ).rows[0].id as string;
  await client.query(
    "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'owner')",
    [id, owner],
  );
  const salt = randomBytes(32);
  await client.query("INSERT INTO app.organization_key_salts (organization_id, salt) VALUES ($1, $2)", [
    id,
    salt,
  ]);
  return { id, salt };
}

// The client secret is sealed the way the save route seals it.
async function plantProvider(client: Admin, org: string, salt: Buffer, admin: boolean): Promise<void> {
  const providerId = randomUUID();
  const aad = {
    formatVersion: 1,
    scopeId: org,
    ownerId: providerId,
    credentialKind: "sso_client_secret",
    generation: 0,
  } as const;
  const s = seal(SIM_CLIENT_SECRET, aad, keys, salt);
  await client.query(
    `INSERT INTO app.sso_providers (id, organization_id, issuer, client_id, admin_mapping_enabled, secret_format_version,
       secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
     VALUES ($1, $2, $3, 'client-fixture-1', $4, 1, $5, $6, $7, $8, $9, $10, $11)`,
    [
      providerId,
      org,
      SIM_ISSUER,
      admin,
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

/** An organization with a provider and a domain, verified unless said otherwise. */
export async function company(
  fx: Fixture,
  o: { verified?: boolean; admin?: boolean; enforced?: boolean } = {},
): Promise<Company> {
  const tag = `${nextNumber()}-${randomUUID().slice(0, 6)}`;
  const domain = `company-${tag}.example.test`;
  const org = await fx.admin(async (client) => {
    const { id, salt } = await plantOrganization(client, tag);
    await plantProvider(client, id, salt, o.admin === true);
    await client.query(
      `INSERT INTO app.organization_sso_domains (organization_id, domain, verified_at, enforced)
       VALUES ($1, $2, CASE WHEN $3::boolean THEN now() END, $4)`,
      [id, domain, o.verified !== false, o.enforced === true],
    );
    return id;
  });
  return { org, domain };
}

export const where = (response: Response) => {
  const url = new URL(response.headers.get("location") ?? "", ORIGIN);
  return { path: url.pathname, reason: url.searchParams.get("reason") };
};

export interface Attempt {
  readonly grant: Grant;
  /** Changes the query the provider sends the browser back with (a state, an `iss`). */
  readonly query?: (query: Record<string, string>) => Record<string, string>;
  readonly twice?: boolean;
}

/** The whole round trip: the start, the provider's answer and the callback, with the browser's cookies between. */
export async function attempt(
  fx: Fixture,
  sim: OidcSim,
  email: string,
  o: Attempt,
): Promise<{ response: Response; jar: Jar }> {
  const jar = new Jar();
  const started = await fx.request("/api/auth/sso/start", { body: { email }, headers: jar.header });
  expect(started.status).toBe(200);
  jar.add(started);
  const query = sim.authorize(new URL(((await started.json()) as { url: string }).url), o.grant);
  const go = (q: Record<string, string>) =>
    fx.request(`/api/auth/callback/sso?${new URLSearchParams(q)}`, {
      method: "GET",
      headers: { ...jar.header, "sec-fetch-site": "cross-site" },
    });
  const first = await go(o.query ? o.query(query) : query);
  jar.add(first);
  return { response: o.twice ? await go(query) : first, jar };
}

export const sessionsOf = (fx: Fixture) =>
  fx.admin(async (client) => Number((await client.query("SELECT count(*) FROM auth.session")).rows[0].count));
