import { normalizeInstanceHost } from "@shoutory/core/connect/host";
import type { OriginPolicy } from "@shoutory/core/http/origin-policy";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { HealthProvider } from "../../channels/health.js";
import { callDefiner, holdSession } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageAnswer, pageQuery } from "../../http/input.js";
import { digestOfSecret, newSecret } from "../../portal/session.js";
import { linkBaseOf } from "../../security/origin-policy.js";
import { linkable, needsInstanceHost } from "../providers/providers.js";

// The agency side of the share links. Every route needs settings.manage and the definers check the rank again. The
// link is shown once, in the answer to its creation: only the digest of its token is stored, so nothing can show it
// again, and a list never carries a token, a digest or a device.
const BASE = "/api/v1/workspaces/{workspace_id}/share-links";
const MANAGE = { workspace: "workspace_id", permission: "share.manage" } as const;
const lowerUuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: lowerUuid });
const linkParams = z.strictObject({ workspace_id: lowerUuid, link_id: lowerUuid });
const KINDS = ["calendar", "preview", "connect"] as const;
const createBody = z.strictObject({
  kind: z.enum(KINDS),
  post_id: lowerUuid.optional(),
  expires_in_days: z.int().min(1).max(90),
  // A connect link names the one provider it connects, the host it fixes when the provider has hosts, and the account
  // the agency expects.
  provider_id: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,31}$/)
    .optional(),
  instance_host: z.string().max(2048).optional(),
  expected_account: z.string().trim().min(1).max(256).optional(),
});
const listQuery = pageQuery.extend({ kind: z.enum(KINDS).optional() });

const LIST = `SELECT l.id, l.kind, l.expires_at, l.revoked_at, l.consumed_at, l.created_at,
    (SELECT left(v.snapshot -> 'draft' -> 'variants' -> 0 ->> 'text', 80) FROM app.share_link_items AS i
      JOIN app.post_versions AS v ON v.workspace_id = i.workspace_id AND v.id = i.version_id
      WHERE i.workspace_id = l.workspace_id AND i.link_id = l.id) AS post_title,
    c.provider_id, c.instance_host
  FROM app.share_links AS l
  LEFT JOIN app.share_link_connect AS c ON c.workspace_id = l.workspace_id AND c.link_id = l.id
  WHERE l.workspace_id = $1 AND ($2::uuid IS NULL OR l.id < $2) AND ($3::text IS NULL OR l.kind = $3)
  ORDER BY l.id DESC LIMIT $4`;

type Providers = Readonly<Record<string, HealthProvider>>;

// The provider, host and expected account a connect link is made with. Only a provider that can be linked is named, and
// one that has hosts takes the host the link fixes, reduced to its stored form as a member's connect reduces it; any
// other kind of link names none of the three, which the definer refuses.
function connectFacts(
  body: z.infer<typeof createBody>,
  providers: Providers,
): [string | null, string | null, string | null] {
  if (body.kind !== "connect") {
    return [body.provider_id ?? null, body.instance_host ?? null, body.expected_account ?? null];
  }
  const provider =
    body.provider_id !== undefined && Object.hasOwn(providers, body.provider_id)
      ? providers[body.provider_id]
      : undefined;
  if (provider === undefined || !linkable(provider)) {
    throw new Refusal("validation_failed", "the provider cannot be connected through a link");
  }
  return [body.provider_id ?? null, linkHostOf(provider, body.instance_host), body.expected_account ?? null];
}

// A provider with hosts needs one, in its stored form; any other takes none.
function linkHostOf(provider: HealthProvider, typed: string | undefined): string | null {
  const host = needsInstanceHost(provider) ? normalizeInstanceHost(typed ?? "") : undefined;
  if (needsInstanceHost(provider) ? host === undefined : typed !== undefined) {
    throw new Refusal("unprocessable_content", "the instance host of the link is not valid", {
      details: { reason: "host_invalid" },
    });
  }
  return host ?? null;
}

// The link outlives the request, so the session that asks for it must still stand when it is made.
async function mayConnect(tx: TenantTx, permissions: ReadonlySet<string>, sessionId: string): Promise<void> {
  if (!permissions.has("channels.manage")) {
    throw new Refusal("forbidden", "creating a connect link needs channels.manage");
  }
  await holdSession(tx, sessionId);
}

// A connect link finishes on the app host: the provider redirects there and the portal cookie is host-only.
function shareUrl(policy: OriginPolicy, organizationId: string, kind: string, token: string): string {
  const base = linkBaseOf(policy, kind === "connect" ? "app" : "portal", organizationId);
  return `${base}/share/${kind}#token=${token}`;
}

export function registerShareLinks(app: App, providers: Providers, policy: OriginPolicy): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: MANAGE,
    params,
    query: listQuery,
    handler: async ({ c, tx, scope, query }) => {
      const found = await tx.query(LIST, [
        scope.workspaceId,
        query.cursor ?? null,
        query.kind ?? null,
        query.limit,
      ]);
      return pageAnswer(c, found.rows, query.limit);
    },
  });
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: MANAGE,
    idempotent: "no_answer",
    status: 201,
    params,
    body: createBody,
    handler: async ({ c, tx, scope, body }) => {
      if (body.kind === "connect") await mayConnect(tx, scope.permissions, c.get("session").id);
      const token = newSecret();
      await callDefiner(
        tx,
        `SELECT app.create_share_link($1, $2, $3, now() + make_interval(days => $4), $5, $6, $7, $8) AS made`,
        [
          scope.workspaceId,
          body.kind,
          body.post_id ?? null,
          body.expires_in_days,
          digestOfSecret(token),
          ...connectFacts(body, providers),
        ],
      );
      return { url: shareUrl(policy, scope.organizationId, body.kind, token) };
    },
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{link_id}/revoke`,
    policy: "session",
    access: MANAGE,
    params: linkParams,
    handler: async ({ tx, scope, params: path }) => {
      await callDefiner(tx, "SELECT app.revoke_share_link($1, $2)", [scope.workspaceId, path.link_id]);
      return { id: path.link_id };
    },
  });
}
