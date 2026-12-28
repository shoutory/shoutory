import { createHash, randomBytes } from "node:crypto";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { revokeAllSessions } from "../../auth/sessions.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { pageAnswer, pageQuery } from "../../http/input.js";
import type { Logger } from "../../logging/logger.js";
import { mailLanguage } from "../../mail/chosen-language.js";
import { requireMail } from "../../mail/configured.js";
import { enqueueMail } from "../../mail/enqueue.js";
import { inviterVars } from "../../mail/templates.js";

const uuid = z.uuid().transform((id) => id.toLowerCase());
const organizationParams = z.strictObject({ organization_id: uuid });
const memberParams = z.strictObject({ organization_id: uuid, user_id: uuid });
const invitationParams = z.strictObject({ organization_id: uuid, invitation_id: uuid });

const HOUR = 3600;
const MAX_EXPIRY = 14 * 24 * HOUR;
const invite = z.strictObject({
  email: z.email().max(254),
  org_role: z.enum(["admin", "member", "billing"]),
  expires_in: z.number().int().min(HOUR).max(MAX_EXPIRY).optional(),
  // False: nothing is mailed and the answer alone carries the link.
  send_mail: z.boolean().default(true),
});
const accept = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

const PAGE = 100;

// The caller's own organization is not readable in a user-only transaction, so its name for the mail comes from the
// switcher definer, page by page.
async function organizationName(tx: TenantTx, id: string): Promise<string> {
  let after: string | null = null;
  for (;;) {
    const page: { rows: Array<{ organization_id: string; name: string }> } = await tx.query(
      "SELECT organization_id, name FROM app.my_organizations($1, $2)",
      [PAGE, after],
    );
    const hit = page.rows.find((row) => row.organization_id === id);
    if (hit) return hit.name;
    const last = page.rows[page.rows.length - 1];
    if (page.rows.length < PAGE || !last) throw new Error("organization missing from the caller's list");
    after = last.organization_id;
  }
}

function registerMembers(app: App, auth: AuthService, logger: Logger): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/organizations/{organization_id}/members",
    policy: "session",
    access: "user",
    params: organizationParams,
    query: pageQuery,
    handler: async ({ c, params, query, inUserTx }) => {
      const rows = await inUserTx(async (tx) => {
        const found = await tx.query(
          "SELECT user_id, name, image, org_role FROM app.organization_member_list($1, $2, $3)",
          [params.organization_id, query.limit, query.cursor ?? null],
        );
        return found.rows;
      });
      return pageAnswer(c, rows, query.limit, "user_id");
    },
  });
  defineRoute(app, {
    method: "delete",
    path: "/api/v1/organizations/{organization_id}/members/{user_id}",
    policy: "step_up",
    access: "user",
    params: memberParams,
    handler: async ({ c, params, clientAddress, inUserTx }) => {
      await inUserTx(async (tx) => {
        await tx.query("SELECT app.organization_member_remove($1, $2, $3, $4)", [
          params.organization_id,
          params.user_id,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]);
      });
      // The removal has committed, so a failure here is not the caller's: the outbox row ends the sessions on retry.
      try {
        await revokeAllSessions(auth, params.user_id);
      } catch (error) {
        logger.error(
          { requestId: c.get("requestId"), err: error },
          "the sessions of a removed member were not ended; the outbox row retries",
        );
      }
    },
  });
}

function registerInvitationList(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/organizations/{organization_id}/invitations",
    policy: "session",
    access: "user",
    params: organizationParams,
    query: pageQuery,
    handler: async ({ c, params, query, inUserTx }) => {
      const rows = await inUserTx(async (tx) => {
        const found = await tx.query(
          "SELECT id, email, org_role, expires_at FROM app.organization_invitation_list($1, $2, $3)",
          [params.organization_id, query.limit, query.cursor ?? null],
        );
        return found.rows;
      });
      return pageAnswer(c, rows, query.limit);
    },
  });
}

// 32 random bytes and the digest that is stored. The token goes after `#` in its link, so it reaches no server log.
function newToken() {
  const bytes = randomBytes(32);
  return { token: bytes.toString("base64url"), digest: createHash("sha256").update(bytes).digest() };
}

function registerInvitationCreate(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/organizations/{organization_id}/invitations",
    policy: "step_up",
    access: "user",
    status: 201,
    params: organizationParams,
    body: invite,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      if (body.send_mail) requireMail(auth);
      await auth.throttle.spend("invite", c.get("session").userId);
      await auth.throttle.spendIp("invite", clientAddress);
      const { token, digest } = newToken();
      const link = `${auth.publicOrigin}/org-invite#${token}`;
      const span = body.expires_in === undefined ? null : `${body.expires_in} seconds`;
      // The row and its mail are one transaction: a rollback sends nothing and a commit loses nothing.
      const id = await inUserTx(async (tx) => {
        const made = await tx.query<{ id: string }>(
          "SELECT app.organization_invitation_create($1, $2, $3, $4::interval, $5, $6, $7, $8) AS id",
          [
            params.organization_id,
            body.email,
            body.org_role,
            span,
            digest,
            c.get("requestId"),
            auth.ipHmac(clientAddress),
            !body.send_mail,
          ],
        );
        const created = made.rows[0]?.id;
        if (!created) throw new Error("organization_invitation_create returned no id");
        if (!body.send_mail) return created;
        await enqueueMail(
          tx,
          {
            workspaceId: null,
            recipient: body.email,
            template: "invitation",
            locale: await mailLanguage(tx, body.email, c.req.raw.headers),
            vars: {
              ...inviterVars(c.get("session").name),
              workspaceName: await organizationName(tx, params.organization_id),
              role: body.org_role,
            },
            link,
          },
          auth.mail,
        );
        return created;
      });
      const answer = { id, email: body.email.toLowerCase(), org_role: body.org_role };
      return body.send_mail ? answer : { ...answer, link };
    },
  });
}

// The old link ends and one for the same person takes its place, in one transaction; an expired one too.
function registerInvitationNewLink(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/organizations/{organization_id}/invitations/{invitation_id}/link",
    policy: "step_up",
    access: "user",
    status: 201,
    params: invitationParams,
    handler: async ({ c, params, clientAddress, inUserTx }) => {
      await auth.throttle.spend("invite", c.get("session").userId);
      await auth.throttle.spendIp("invite", clientAddress);
      const { token, digest } = newToken();
      const link = `${auth.publicOrigin}/org-invite#${token}`;
      const made = await inUserTx(async (tx) => {
        const found = await tx.query<{ made: { id: string; email: string; org_role: string } }>(
          "SELECT app.organization_invitation_reissue($1, $2, $3, $4, $5) AS made",
          [
            params.organization_id,
            params.invitation_id,
            digest,
            c.get("requestId"),
            auth.ipHmac(clientAddress),
          ],
        );
        const row = found.rows[0]?.made;
        if (!row) throw new Error("organization_invitation_reissue returned nothing");
        return row;
      });
      return { ...made, link };
    },
  });
}

function registerInvitationRevoke(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "delete",
    path: "/api/v1/organizations/{organization_id}/invitations/{invitation_id}",
    policy: "session",
    access: "user",
    params: invitationParams,
    handler: ({ c, params, clientAddress, inUserTx }) =>
      inUserTx(async (tx) => {
        await tx.query("SELECT app.organization_invitation_revoke($1, $2, $3, $4)", [
          params.organization_id,
          params.invitation_id,
          c.get("requestId"),
          auth.ipHmac(clientAddress),
        ]);
      }),
  });
}

// The link opens the SPA page, which reads nothing; only this POST consumes the token.
function registerInvitationAccept(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/organization-invitations/accept",
    policy: "session",
    access: "user",
    body: accept,
    handler: async ({ c, body, clientAddress, inUserTx }) => {
      await auth.throttle.spendIp("link_confirm", clientAddress);
      await auth.throttle.spend("invite_accept", c.get("session").userId);
      const digest = createHash("sha256").update(Buffer.from(body.token, "base64url")).digest();
      const joined = await inUserTx(async (tx) => {
        const found = await tx.query<{ organization_id: string }>(
          "SELECT app.organization_invitation_accept($1, $2, $3, $4) AS organization_id",
          [digest, c.get("requestId"), auth.ipHmac(clientAddress), !auth.mailConfigured],
        );
        const org = found.rows[0]?.organization_id;
        if (!org) throw new Error("organization_invitation_accept returned no id");
        return org;
      });
      return { organization_id: joined };
    },
  });
}

export function registerOrganizationMembers(app: App, auth: AuthService, logger: Logger): void {
  registerMembers(app, auth, logger);
  registerInvitationList(app);
  registerInvitationCreate(app, auth);
  registerInvitationNewLink(app, auth);
  registerInvitationRevoke(app, auth);
  registerInvitationAccept(app, auth);
}
