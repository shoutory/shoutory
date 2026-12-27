import { randomBytes, randomUUID } from "node:crypto";
import { type Aad, FORMAT_VERSION, seal } from "@shoutory/core/crypto";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { checkUrl } from "@shoutory/provider-sdk/egress/policy";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { challengeValue, foldDomain, provingPepper } from "../../auth/sso/domains.js";
import { SsoRefusal } from "../../auth/sso/refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const organizationParams = z.strictObject({ organization_id: uuid });
const domainParams = z.strictObject({ organization_id: uuid, domain_id: uuid });
const memberParams = z.strictObject({ organization_id: uuid, user_id: uuid });

const provider = z.strictObject({
  issuer: z.string().min(9).max(512),
  client_id: z.string().min(1).max(256),
  client_secret: z.string().min(1).max(4096),
  groups_claim: z
    .string()
    .regex(/^[A-Za-z0-9_.:/-]{1,64}$/)
    .default("groups"),
  admin_mapping_enabled: z.boolean().default(false),
});
const newDomain = z.strictObject({ domain: z.string().min(3).max(253) });
const enforcement = z.strictObject({ enforced: z.boolean() });
const breakGlass = z.strictObject({ on: z.boolean() });
const mapping = z.strictObject({
  idp_group: z.string().min(1).max(256),
  role_key: z.enum(["admin", "member", "billing"]).nullable(),
});
const lifetime = z.strictObject({ hours: z.number().int().min(1).max(24) });

const BASE = "/api/v1/organizations/{organization_id}/sso";

const secretAad = (organizationId: string, providerId: string, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId: organizationId,
  ownerId: providerId,
  credentialKind: "sso_client_secret",
  generation,
});

// Only an address the egress guard would let the operator's policy reach is accepted; nothing is sent here.
function requireAllowedIssuer(auth: AuthService, issuer: string): void {
  try {
    checkUrl(
      `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
      { kind: "user_url" },
      auth.sso.operator,
    );
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    throw new Refusal("unprocessable_content", "this address is not allowed", {
      details: { reason: "address_not_allowed" },
    });
  }
}

interface Panel {
  provider?: ({ secret_generation?: number } & Record<string, unknown>) | null | undefined;
  domains?: Array<{ domain: string; verified_at: string | null } & Record<string, unknown>>;
}

const SHOWN_PROVIDER_FIELDS = ["id", "issuer", "client_id", "groups_claim", "admin_mapping_enabled"] as const;

// Only the named fields are answered, so a column the database adds to the provider never reaches the panel.
const shownProvider = (provider: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(SHOWN_PROVIDER_FIELDS.map((field) => [field, provider[field]]));

// A domain that is not verified shows the record to publish; it is worked out from the pepper, never stored. The
// provider's secret generation is for the save route's own use and never leaves the server.
function withRecords(auth: AuthService, organizationId: string, config: Panel | null): Panel | null {
  if (config?.domains === undefined) return config;
  return {
    ...config,
    provider: config.provider ? shownProvider(config.provider) : config.provider,
    domains: config.domains.map((row) =>
      row.verified_at === null
        ? {
            ...row,
            record_name: `_shoutory-challenge.${row.domain}`,
            record_value: challengeValue(auth.mail.pepper, organizationId, row.domain),
          }
        : row,
    ),
  };
}

function registerRead(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: "user",
    params: organizationParams,
    handler: ({ params, inUserTx }) =>
      inUserTx(async (tx) => {
        const found = await tx.query<{ config: Panel | null }>("SELECT app.sso_config($1) AS config", [
          params.organization_id,
        ]);
        return withRecords(auth, params.organization_id, found.rows[0]?.config ?? null);
      }),
  });
}

function registerProvider(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "put",
    path: `${BASE}/provider`,
    policy: "step_up",
    access: "user",
    params: organizationParams,
    body: provider,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      requireAllowedIssuer(auth, body.issuer);
      await inUserTx(async (tx) => {
        const org = params.organization_id;
        const held = await tx.query<{ config: { provider?: { id: string; secret_generation: number } } }>(
          "SELECT app.sso_config($1) AS config",
          [org],
        );
        const current = held.rows[0]?.config.provider;
        const providerId = current?.id ?? randomUUID();
        const generation = current ? current.secret_generation + 1 : 0;
        const salted = await tx.query<{ salt: Buffer }>(
          "SELECT app.organization_salt_ensure($1, $2) AS salt",
          [org, randomBytes(32)],
        );
        const salt = salted.rows[0]?.salt;
        if (!salt) throw new Error("organization_salt_ensure returned no salt");
        const s = seal(body.client_secret, secretAad(org, providerId, generation), auth.mail.keys, salt);
        await tx.query(
          "SELECT app.sso_provider_save($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)",
          [
            org,
            body.issuer,
            body.client_id,
            body.groups_claim,
            body.admin_mapping_enabled,
            s.formatVersion,
            s.keyId,
            s.iv,
            s.ciphertext,
            s.tag,
            s.wrapIv,
            s.wrapTag,
            s.wrappedDek,
            c.get("requestId"),
            auth.ipHmac(clientAddress),
            providerId,
            generation,
          ],
        );
      });
      return { saved: true };
    },
  });
}

function registerDomains(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/domains`,
    policy: "step_up",
    access: "user",
    status: 201,
    params: organizationParams,
    body: newDomain,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      const domain = foldDomain(body.domain);
      if (domain === undefined) throw new Refusal("validation_failed", "the domain is not a host name");
      const value = challengeValue(auth.mail.pepper, params.organization_id, domain);
      const made = await inUserTx((tx) =>
        tx.query<{ id: string }>("SELECT app.sso_domain_add($1, $2, $3, $4) AS id", [
          params.organization_id,
          domain,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]),
      );
      return {
        id: made.rows[0]?.id,
        domain,
        record_name: `_shoutory-challenge.${domain}`,
        record_value: value,
      };
    },
  });
}

async function checkDomain(
  auth: AuthService,
  organizationId: string,
  domain: string,
): Promise<string | undefined> {
  const resolveTxt = auth.sso.resolveTxt;
  if (resolveTxt === undefined) throw new Refusal("service_unavailable", "domains cannot be checked here");
  try {
    const peppers = [auth.mail.pepper, ...(auth.mail.previousPeppers ?? [])];
    return await provingPepper({ organizationId, domain, peppers, resolveTxt });
  } catch (error) {
    if (error instanceof SsoRefusal) {
      // The domain look-up gives one of two words; the other names of its errors belong to sign-in.
      const reason = error.reason === "too_large" ? "domain_records_too_large" : "lookup_failed";
      throw new Refusal("unprocessable_content", "the domain check failed", { details: { reason } });
    }
    throw error;
  }
}

function registerDomainCheck(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/domains/{domain_id}/check`,
    policy: "step_up",
    access: "user",
    params: domainParams,
    handler: async ({ c, params, clientAddress, inUserTx }) => {
      const opened = await inUserTx((tx) =>
        tx.query<{ domain: string; verified: boolean }>(
          "SELECT domain, verified FROM app.sso_domain_open($1, $2)",
          [params.organization_id, params.domain_id],
        ),
      );
      const row = opened.rows[0];
      if (!row) throw new Refusal("not_found", "no such domain");
      if (row.verified) return { verified: true };
      const pepper = await checkDomain(auth, params.organization_id, row.domain);
      if (pepper === undefined) return { verified: false };
      await inUserTx((tx) =>
        tx.query("SELECT app.sso_domain_mark_verified($1, $2, $3, $4, $5)", [
          params.organization_id,
          params.domain_id,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
          pepper,
        ]),
      );
      return { verified: true };
    },
  });
}

function registerSettings(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "put",
    path: `${BASE}/domains/{domain_id}/enforcement`,
    policy: "step_up",
    access: "user",
    params: domainParams,
    body: enforcement,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      await inUserTx((tx) =>
        tx.query("SELECT app.sso_enforcement_set($1, $2, $3, $4, $5)", [
          params.organization_id,
          params.domain_id,
          body.enforced,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]),
      );
    },
  });
  defineRoute(app, {
    method: "put",
    path: `${BASE}/break-glass/{user_id}`,
    policy: "step_up",
    access: "user",
    params: memberParams,
    body: breakGlass,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      await inUserTx((tx) =>
        tx.query("SELECT app.sso_break_glass_set($1, $2, $3, $4, $5)", [
          params.organization_id,
          params.user_id,
          body.on,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]),
      );
    },
  });
}

function registerMappings(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "put",
    path: `${BASE}/mappings`,
    policy: "step_up",
    access: "user",
    params: organizationParams,
    body: mapping,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      await inUserTx((tx) =>
        tx.query("SELECT app.sso_mapping_set($1, $2, $3, $4, $5)", [
          params.organization_id,
          body.idp_group,
          body.role_key,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]),
      );
    },
  });
  defineRoute(app, {
    method: "put",
    path: `${BASE}/session-lifetime`,
    policy: "step_up",
    access: "user",
    params: organizationParams,
    body: lifetime,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      await inUserTx((tx) =>
        tx.query("SELECT app.sso_session_hours_set($1, $2, $3, $4)", [
          params.organization_id,
          body.hours,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]),
      );
    },
  });
}

export function registerSso(app: App, auth: AuthService): void {
  registerRead(app, auth);
  registerProvider(app, auth);
  registerDomains(app, auth);
  registerDomainCheck(app, auth);
  registerSettings(app, auth);
  registerMappings(app, auth);
}
