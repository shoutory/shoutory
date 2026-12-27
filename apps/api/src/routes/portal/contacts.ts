import type { OriginPolicy } from "@shoutory/core/http/origin-policy";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner, holdSession } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageAnswer, pageQuery } from "../../http/input.js";
import { requireMail } from "../../mail/configured.js";
import { queueReviewMail } from "../../portal/review-mail.js";
import { digestOfSecret, newSecret } from "../../portal/session.js";
import { linkBaseOf } from "../../security/origin-policy.js";

// The agency side of the review links: the contacts a link can go to, and the grants made for them. The definers check
// the caller's permission again. A mailed link exists only in the mail, sealed in the outbox; a copied one is answered
// once, to the member who made it.
const BASE = "/api/v1/workspaces/{workspace_id}/portal";
const MANAGE = { workspace: "workspace_id", permission: "portal.manage" } as const;
const DANGER = { workspace: "workspace_id", permission: "workspace.danger" } as const;
const workspaceId = z.uuid().transform((id) => id.toLowerCase());
const lowerUuid = z.uuid().transform((id) => id.toLowerCase());
const params = z.strictObject({ workspace_id: workspaceId });
const grantParams = z.strictObject({ workspace_id: workspaceId, grant_id: lowerUuid });
const contactBody = z.strictObject({
  email: z.email().max(320),
  display_name: z.string().min(1).max(200).optional(),
  locale: z.string().min(2).max(35),
});
const issueBody = z.strictObject({ contact_id: lowerUuid, scope: z.literal("workspace_review_scope") });
const handBody = z.strictObject({ contact_id: lowerUuid });
const switchBody = z.strictObject({ enabled: z.boolean() });

const CONTACTS = `SELECT c.id, c.email, c.display_name, c.locale, c.status, c.created_at,
    coalesce(n.steps, '{}') AS needed_in_steps
  FROM app.portal_contacts AS c
  LEFT JOIN (SELECT portal_contact_id, array_agg(step_no ORDER BY step_no) AS steps
    FROM app.portal_contact_needed_steps($1) GROUP BY portal_contact_id) AS n ON n.portal_contact_id = c.id
  WHERE c.workspace_id = $1 AND ($2::uuid IS NULL OR c.id > $2) ORDER BY c.id LIMIT $3`;
const GRANTS = `SELECT g.id, g.portal_contact_id, c.email AS contact_email, g.scope, g.expires_at, g.revoked_at,
    g.token_consumed_at, g.created_at, g.handed,
    CASE WHEN g.handed THEN NOT app.portal_maker_ok(g.workspace_id, g.created_by) ELSE false END AS stopped
  FROM app.portal_grants AS g
  JOIN app.portal_contacts AS c ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
  WHERE g.workspace_id = $1 AND ($2::uuid IS NULL OR g.id < $2) ORDER BY g.id DESC LIMIT $3`;

function registerContacts(app: App): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/contacts`,
    policy: "session",
    access: MANAGE,
    params,
    query: pageQuery,
    handler: async ({ c, tx, scope, query }) =>
      pageAnswer(
        c,
        (await tx.query(CONTACTS, [scope.workspaceId, query.cursor ?? null, query.limit])).rows,
        query.limit,
      ),
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/contacts`,
    policy: "session",
    access: MANAGE,
    status: 201,
    params,
    body: contactBody,
    handler: async ({ tx, scope, body }) => {
      const made = await callDefiner<{ id: string }>(
        tx,
        "SELECT app.add_portal_contact($1, $2, $3, $4) AS id",
        [scope.workspaceId, body.email, body.display_name ?? null, body.locale],
      );
      return { id: made.id };
    },
  });
}

const contactParams = z.strictObject({ workspace_id: workspaceId, contact_id: lowerUuid });

// Disabling ends every review link of the contact; enabling gives none back.
function registerContactStatus(app: App): void {
  for (const action of ["disable", "enable"] as const) {
    defineRoute(app, {
      method: "post",
      path: `${BASE}/contacts/{contact_id}/${action}`,
      policy: "session",
      access: MANAGE,
      params: contactParams,
      handler: async ({ tx, scope, params: path }) => {
        await callDefiner(tx, `SELECT app.portal_contact_${action}($1, $2)`, [
          scope.workspaceId,
          path.contact_id,
        ]);
        return { id: path.contact_id };
      },
    });
  }
}

type Issued = { readonly id: string };

// The grant and its mail are one transaction: a rollback sends nothing, and a commit loses nothing.
async function issueAndMail(
  auth: AuthService,
  policy: OriginPolicy,
  tx: TenantTx,
  scope: { readonly workspaceId: string; readonly organizationId: string },
  contact: string,
): Promise<Issued> {
  const workspace = scope.workspaceId;
  const token = newSecret();
  const made = await callDefiner<Issued>(
    tx,
    "SELECT app.issue_portal_grant($1, $2, 'workspace_review_scope', NULL, $3, now() + interval '14 days') AS id",
    [workspace, contact, digestOfSecret(token)],
  );
  const found = await tx.query<{ email: string; locale: string }>(
    "SELECT email, locale FROM app.portal_contacts WHERE workspace_id = $1 AND id = $2",
    [workspace, contact],
  );
  const row = found.rows[0];
  if (!row) throw new Error("the contact of an issued grant is missing");
  await queueReviewMail(tx, auth, policy, { ...scope, ...row }, token);
  return made;
}

function registerGrants(app: App, auth: AuthService, policy: OriginPolicy): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/grants`,
    policy: "session",
    access: MANAGE,
    params,
    query: pageQuery,
    handler: async ({ c, tx, scope, query }) =>
      pageAnswer(
        c,
        (await tx.query(GRANTS, [scope.workspaceId, query.cursor ?? null, query.limit])).rows,
        query.limit,
      ),
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/grants`,
    policy: "session",
    access: MANAGE,
    idempotent: "store",
    status: 201,
    params,
    body: issueBody,
    handler: async ({ c, tx, scope, body }) => {
      requireMail(auth);
      await auth.throttle.spend("portal_mail", c.get("session").userId);
      return issueAndMail(auth, policy, tx, scope, body.contact_id);
    },
  });
}

// A grant holds only the digest of its token, so a resend is a new grant for the same contact, which ends the old one.
function registerGrantActions(app: App, auth: AuthService, policy: OriginPolicy): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/grants/{grant_id}/resend`,
    policy: "session",
    access: MANAGE,
    params: grantParams,
    handler: async ({ c, tx, scope, params: path }) => {
      requireMail(auth);
      await auth.throttle.spend("portal_mail", c.get("session").userId);
      const held = await tx.query<{ portal_contact_id: string; scope: string }>(
        "SELECT portal_contact_id, scope FROM app.portal_grants WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, path.grant_id],
      );
      const grant = held.rows[0];
      if (!grant) throw new Refusal("not_found", "no such grant");
      if (grant.scope !== "workspace_review_scope") {
        throw new Refusal("unprocessable_content", "only a review grant can be sent again");
      }
      return issueAndMail(auth, policy, tx, scope, grant.portal_contact_id);
    },
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/grants/{grant_id}/revoke`,
    policy: "session",
    access: MANAGE,
    params: grantParams,
    handler: async ({ tx, scope, params: path }) => {
      await callDefiner(tx, "SELECT app.revoke_portal_grant($1, $2)", [scope.workspaceId, path.grant_id]);
      return { id: path.grant_id };
    },
  });
}

// The switch that lets the team copy links, and the copied link itself. Neither asks for mail.
function registerHanded(app: App, auth: AuthService, policy: OriginPolicy): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/handed-links`,
    policy: "session",
    access: MANAGE,
    params,
    handler: async ({ tx, scope }) => {
      const found = await tx.query<{ enabled: boolean }>(
        "SELECT portal_handed_links AS enabled FROM app.workspaces WHERE id = $1",
        [scope.workspaceId],
      );
      return found.rows[0];
    },
  });
  defineRoute(app, {
    method: "put",
    path: `${BASE}/handed-links`,
    policy: "step_up",
    access: DANGER,
    params,
    body: switchBody,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      await callDefiner(tx, "SELECT app.portal_handed_links_set($1, $2, $3, $4)", [
        scope.workspaceId,
        body.enabled,
        c.get("requestId"),
        auth.ipHmac(clientAddress),
      ]);
      return { enabled: body.enabled };
    },
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/grants/handed`,
    policy: "session",
    access: MANAGE,
    // The answer carries the link, so no replay of it is ever stored.
    idempotent: "no_answer",
    status: 201,
    params,
    body: handBody,
    handler: async ({ c, tx, scope, body }) => {
      // A copied link is a way in that lasts, so a take-over that ends this session must also end what it makes.
      await holdSession(tx, c.get("session").id);
      await auth.throttle.spend("portal_mail", c.get("session").userId);
      const token = newSecret();
      await callDefiner(
        tx,
        `SELECT app.issue_portal_grant($1, $2, 'workspace_review_scope', NULL, $3, now() + interval '14 days', true)`,
        [scope.workspaceId, body.contact_id, digestOfSecret(token)],
      );
      const base = linkBaseOf(policy, "portal", scope.organizationId);
      return { url: `${base}/review#token=${token}` };
    },
  });
}

export function registerPortalContacts(app: App, auth: AuthService, policy: OriginPolicy): void {
  registerHanded(app, auth, policy);
  registerContacts(app);
  registerContactStatus(app);
  registerGrants(app, auth, policy);
  registerGrantActions(app, auth, policy);
}
