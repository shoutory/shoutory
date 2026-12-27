import { randomBytes } from "node:crypto";
import { flags } from "@shoutory/core/flags";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import { adminLinkDigest } from "../../auth/admin-link.js";
import type { AuthService } from "../../auth/auth.js";
import { SOCIAL_PROVIDERS, sealClientSecret, socialRedirectUri } from "../../auth/social-credentials.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { loadFlags } from "../../flags/load.js";
import {
  type App,
  type AppEnv,
  defineRoute,
  type InUserTx,
  type RouteAuth,
} from "../../http/define-route.js";

const flagParams = z.strictObject({
  key: z
    .string()
    .regex(/^[a-z][a-z0-9_-]*$/)
    .max(64),
});
const overrideBody = z.strictObject({ on: z.boolean().nullable() });
const signupBody = z.strictObject({ value: z.boolean() });
const userParams = z.strictObject({ user_id: z.uuid().transform((id) => id.toLowerCase()) });

export const asAdmin = <T>(inUserTx: InUserTx, run: (tx: TenantTx) => Promise<T>): Promise<T> =>
  inUserTx(async (tx) => {
    const check = await tx.query<{ ok: boolean }>("SELECT app.instance_admin_check() AS ok");
    if (check.rows[0]?.ok !== true) throw new Refusal("not_found", "the caller is not an instance admin");
    return run(tx);
  });

function registerReads(app: App): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/admin/flags",
    policy: "session",
    access: "user",
    handler: ({ inUserTx }) =>
      asAdmin(inUserTx, async (tx) => {
        const loaded = await loadFlags(tx);
        const ctx = { snapshot: loaded.snapshot };
        return loaded.flags.map((flag) => ({
          key: flag.key,
          description: flag.description,
          owner: flag.owner,
          remove_by: flag.removeBy,
          default_on: flag.defaultOn,
          instance_override: flag.instanceOverride,
          effective: flags.isOn(ctx, flag.key),
        }));
      }),
  });
  defineRoute(app, {
    method: "get",
    path: "/api/v1/admin/settings",
    policy: "session",
    access: "user",
    handler: ({ inUserTx }) =>
      asAdmin(
        inUserTx,
        async (tx) => (await tx.query("SELECT key, value FROM app.instance_settings_read()")).rows,
      ),
  });
}

/**
 * A write: the admin check comes first and the step-up second, so a non-admin never learns that the route exists from
 * a step-up refusal. (The `step_up` route policy would run before the handler and answer 403 to a non-admin.)
 */
export async function asAdminWrite<T>(
  auth: RouteAuth,
  c: Context<AppEnv>,
  inUserTx: InUserTx,
  run: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  await asAdmin(inUserTx, async () => undefined);
  await auth.requireStepUp(c.get("session"));
  return asAdmin(inUserTx, run);
}

// For a lost password where no mail is set. The link is answered once and only its digest is kept.
function registerPasswordLink(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/admin/users/{user_id}/password-link",
    policy: "session",
    access: "user",
    status: 201,
    params: userParams,
    handler: ({ c, params, clientAddress, inUserTx }) =>
      asAdminWrite(auth, c, inUserTx, async (tx) => {
        if (auth.mailConfigured) {
          throw new Refusal("conflict", "this server sends mail", { details: { reason: "mail_set_up" } });
        }
        // The first letter only tells the page which words to show; the server decides by what it stored.
        const token = `p.${randomBytes(32).toString("base64url")}`;
        const made = await callDefiner<{ seconds: number }>(
          tx,
          "SELECT app.password_link_create($1, $2, $3, $4) AS seconds",
          [
            params.user_id,
            adminLinkDigest(auth.mail.pepper, token),
            c.get("requestId"),
            auth.ipHmac(clientAddress),
          ],
        );
        return { link: `${auth.publicOrigin}/auth/admin#${token}`, expires_in_seconds: made.seconds };
      }),
  });
}

function registerWrites(app: App, auth: AuthService): void {
  const ipHmac = auth.ipHmac;
  defineRoute(app, {
    method: "put",
    path: "/api/v1/admin/flags/{key}/override",
    policy: "session",
    access: "user",
    params: flagParams,
    body: overrideBody,
    handler: ({ c, params, body, clientAddress, inUserTx }) =>
      asAdminWrite(auth, c, inUserTx, async (tx) => {
        await tx.query("SELECT app.feature_flag_override_set($1, $2, $3, $4)", [
          params.key,
          body.on,
          c.get("requestId"),
          ipHmac(clientAddress),
        ]);
        return { key: params.key, on: body.on };
      }),
  });
  defineRoute(app, {
    method: "put",
    path: "/api/v1/admin/settings/signup_enabled",
    policy: "session",
    access: "user",
    body: signupBody,
    handler: ({ c, body, clientAddress, inUserTx }) =>
      asAdminWrite(auth, c, inUserTx, async (tx) => {
        await tx.query("SELECT app.instance_setting_set('signup_enabled', $1::jsonb, $2, $3)", [
          JSON.stringify(body.value),
          c.get("requestId"),
          ipHmac(clientAddress),
        ]);
        return { key: "signup_enabled", value: body.value };
      }),
  });
}

// An empty body removes the provider's credentials; otherwise both fields are given.
const socialParams = z.strictObject({ id: z.enum(SOCIAL_PROVIDERS) });
const socialBody = z
  .strictObject({
    client_id: z.string().min(1).max(512).optional(),
    client_secret: z.string().min(1).max(1024).optional(),
  })
  .refine((body) => (body.client_id === undefined) === (body.client_secret === undefined));

function registerSocialProviders(app: App, auth: AuthService): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/admin/social-providers",
    policy: "session",
    access: "user",
    handler: ({ inUserTx }) =>
      asAdmin(inUserTx, async () => {
        await auth.social.refresh();
        const on = auth.social.configured();
        return SOCIAL_PROVIDERS.map((id) => ({
          id,
          configured: on.includes(id),
          redirect_uri: socialRedirectUri(auth.publicOrigin, id),
        }));
      }),
  });
  defineRoute(app, {
    method: "put",
    path: "/api/v1/admin/social-providers/{id}",
    policy: "session",
    access: "user",
    params: socialParams,
    body: socialBody,
    handler: async ({ c, params, body, clientAddress, inUserTx }) => {
      const saving = body.client_id !== undefined && body.client_secret !== undefined;
      const configured = await asAdminWrite(auth, c, inUserTx, async (tx) => {
        const generation = saving
          ? (
              await callDefiner<{ generation: number }>(
                tx,
                "SELECT app.social_secret_generation($1) AS generation",
                [params.id],
              )
            ).generation
          : 0;
        const sealed = saving
          ? sealClientSecret(auth.mail.keys, params.id, body.client_secret ?? "", generation)
          : null;
        const saved = await callDefiner<{ configured: boolean }>(
          tx,
          "SELECT app.social_provider_set($1, $2, $3::jsonb, $4, $5) AS configured",
          [
            params.id,
            body.client_id ?? null,
            sealed && JSON.stringify(sealed),
            c.get("requestId"),
            auth.ipHmac(clientAddress),
          ],
        );
        return saved.configured;
      });
      auth.social.invalidate();
      return { configured };
    },
  });
}

export function registerAdmin(app: App, auth: AuthService): void {
  registerSocialProviders(app, auth);
  registerReads(app);
  registerWrites(app, auth);
  registerPasswordLink(app, auth);
}
