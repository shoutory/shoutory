import { randomBytes } from "node:crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import { mailLanguage } from "../mail/chosen-language.js";
import { enqueueMail } from "../mail/enqueue.js";
import { pageLinkOn } from "./auth.js";
import { type Ctx, type Handler, respond, text } from "./forward.js";
import { AUTH_BASE } from "./paths.js";
import { refuseIfEnforced } from "./sso/enforcement.js";
import { inTransaction, onceMore } from "./transaction.js";

const TOKEN_BYTES = 32;
const LINK_SECONDS = 60 * 60;

const digestOf = (ctx: Ctx, token: string): string =>
  pepperDigest(ctx.auth.mail.pepper, "choose_password", token);
const pendingOf = (userId: string): string => `choose-password:${userId}`;
const unusable = () => new Refusal("link_unusable", "the link is unusable");

/**
 * Mails an account nobody confirmed the link that hands it to whoever reads its mailbox. One link at a time: a new
 * one replaces the old.
 */
export async function mailChoosePassword(ctx: Ctx, person: { id: string; email: string }): Promise<void> {
  const token = `${person.id}.${randomBytes(TOKEN_BYTES).toString("base64url")}`;
  const pageLink = pageLinkOn(ctx.auth.publicOrigin);
  const link = pageLink("/auth/choose-password", token);
  const locale = await mailLanguage(ctx.auth.sso.pool, person.email, ctx.c.req.raw.headers);
  await inTransaction(ctx, async (client) => {
    // The lock on the account makes two requests take turns.
    await client.query('SELECT 1 FROM auth."user" WHERE id = $1 FOR NO KEY UPDATE', [person.id]);
    await client.query("DELETE FROM auth.verification WHERE identifier = $1", [pendingOf(person.id)]);
    await client.query(
      `INSERT INTO auth.verification (identifier, value, expires_at)
         VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3))`,
      [pendingOf(person.id), digestOf(ctx, token), LINK_SECONDS],
    );
    await enqueueMail(
      client,
      { workspaceId: null, vars: {}, recipient: person.email, template: "choose_password", locale, link },
      ctx.auth.mail,
    );
  });
}

// The address a live link was mailed to.
async function addressOf(ctx: Ctx, userId: string, digest: string): Promise<string> {
  const found = await ctx.auth.sso.pool.query<{ email: string }>(
    `SELECT u.email FROM auth.verification AS v JOIN auth."user" AS u ON u.id = $1
       WHERE v.identifier = $2 AND v.value = $3 AND v.expires_at > clock_timestamp()`,
    [userId, pendingOf(userId), digest],
  );
  const email = found.rows[0]?.email;
  if (email === undefined) throw unusable();
  return email;
}

// A password write of the library takes the account row before the person's, so the two can deadlock.
const confirm = (ctx: Ctx, userId: string, digest: string, passwordHash: string) =>
  onceMore(async () => {
    const done = await ctx.auth.sso.pool.query<{ done: boolean }>(
      "SELECT app.choose_password_confirm($1, $2, $3, $4, $5) AS done",
      [userId, digest, passwordHash, ctx.c.get("requestId"), ctx.auth.ipHmac(ctx.ip)],
    );
    return done.rows[0]?.done === true;
  });

const choosePassword: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("link_confirm", ctx.ip);
  const userId = z.uuid().safeParse(text(ctx, "token").split(".")[0]);
  if (!userId.success) throw unusable();
  const digest = digestOf(ctx, text(ctx, "token"));
  const email = await addressOf(ctx, userId.data, digest);
  // The link stays unspent: a person of an enforced domain has no password to set.
  await refuseIfEnforced(ctx, email);
  const outcome = await ctx.auth.passwords.screen(text(ctx, "newPassword"));
  const context = await ctx.auth.library.$context;
  const passwordHash = await context.password.hash(text(ctx, "newPassword"));
  const settle = () => ctx.auth.passwords.settle(userId.data, outcome);
  // A password that could not be screened is marked first, so no crash leaves it unmarked.
  if (outcome === "unavailable") await settle();
  // A refusal is thrown after the commit, so a link that changed nothing is spent too.
  if (!(await confirm(ctx, userId.data, digest, passwordHash))) throw unusable();
  if (outcome !== "unavailable") await settle();
  await ctx.auth.throttle.refundAccount(email);
  return respond(ctx.c, { status: true }, [await ctx.auth.knownBrowsers.remember(userId.data)]);
};

export const CHOOSE_PASSWORD_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/choose-password`]: choosePassword,
};
