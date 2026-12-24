import { createHash } from "node:crypto";
import { type Handler, respond, text } from "./forward.js";
import { AUTH_BASE } from "./paths.js";

// Whoever holds the link reads where it leads before they have an account.
const peek: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("invite_peek", ctx.ip);
  const digest = createHash("sha256")
    .update(Buffer.from(text(ctx, "token"), "base64url"))
    .digest();
  const found = await ctx.auth.sso.pool.query<{ link: unknown }>(
    "SELECT app.invitation_peek($1, $2) AS link",
    [text(ctx, "kind"), digest],
  );
  return respond(ctx.c, { data: found.rows[0]?.link }, []);
};

export const INVITATION_PEEK_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/invite/peek`]: peek,
};
