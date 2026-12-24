import { randomBytes } from "node:crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { withHeldClient } from "@shoutory/db/locks";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import { requireMail } from "../mail/configured.js";
import { enqueueMail, type MailInput } from "../mail/enqueue.js";
import { mailLocale, requestLocale } from "../mail/templates.js";
import { type Ctx, type Handler, respond, text } from "./forward.js";
import { AUTH_BASE } from "./paths.js";
import { rolledBack } from "./social-accounts.js";
import { foldedAddress } from "./sso/domains.js";

const TOKEN_BYTES = 32;
const PENDING_SECONDS = 60 * 60;

type Client = Parameters<Parameters<typeof withHeldClient>[1]>[0];
type Mail = Omit<MailInput, "workspaceId" | "vars">;

const digestOf = (ctx: Ctx, token: string): string =>
  pepperDigest(ctx.auth.mail.pepper, "email_change", token);

const queue = (ctx: Ctx, client: Client, mail: Mail): Promise<string> =>
  enqueueMail(client, { workspaceId: null, vars: {}, ...mail }, ctx.auth.mail);

async function inTransaction<T>(ctx: Ctx, work: (client: Client) => Promise<T>): Promise<T> {
  return withHeldClient(ctx.auth.sso.pool, async (client, doom) => {
    try {
      await client.query("BEGIN");
      const answer = await work(client);
      await client.query("COMMIT");
      return answer;
    } catch (error) {
      if (!(await rolledBack(client))) doom();
      throw error;
    }
  });
}

// An account with no password has nothing to sign in with at the new address.
async function requirePassword(ctx: Ctx, userId: string): Promise<void> {
  const found = await ctx.auth.sso.pool.query(
    "SELECT 1 FROM auth.account WHERE user_id = $1 AND provider_id = 'credential' AND password IS NOT NULL",
    [userId],
  );
  if (found.rows.length === 0) {
    throw new Refusal("forbidden", "the account has no password", { details: { reason: "no_password" } });
  }
}

// The spelling the database finds a domain by; an address with none is kept as it is.
const heldAs = (address: string): string => foldedAddress(address) ?? address;

// Asked of the domain alone, so the break-glass Owner of an enforced domain is refused as well.
async function refuseHeld(ctx: Ctx, address: string): Promise<void> {
  const found = await ctx.auth.sso.pool.query<{ held: boolean }>("SELECT app.email_change_held($1) AS held", [
    heldAs(address),
  ]);
  if (found.rows[0]?.held === true) {
    throw new Refusal("sso_required", "this address signs in with the company account");
  }
}

interface Asking {
  readonly userId: string;
  readonly sessionId: string;
  readonly from: string;
  readonly to: string;
}

const pendingOf = (userId: string): string => `email-change:${userId}`;

/** Drops a change that was asked for and not yet confirmed. */
export async function cancelPending(ctx: Ctx, userId: string): Promise<void> {
  await ctx.auth.sso.pool.query("DELETE FROM auth.verification WHERE identifier = $1", [pendingOf(userId)]);
}

// One pending change for each account: the lock on the account makes a second request wait and then replace it.
async function keepPending(ctx: Ctx, client: Client, { userId, sessionId, from, to }: Asking, token: string) {
  const identifier = pendingOf(userId);
  await client.query('SELECT 1 FROM auth."user" WHERE id = $1 FOR UPDATE', [userId]);
  // A reset may have ended this session while the request waited for the lock; it cancels the request with it.
  const live = await client.query("SELECT 1 FROM auth.session WHERE id = $1", [sessionId]);
  if (live.rows.length === 0) throw new Refusal("unauthenticated", "the session has ended");
  await client.query("DELETE FROM auth.verification WHERE identifier = $1", [identifier]);
  await client.query(
    `INSERT INTO auth.verification (identifier, value, expires_at)
       VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3))`,
    // The two checked spellings let the confirmation ask about the domains again.
    [
      identifier,
      JSON.stringify({ digest: digestOf(ctx, token), from, to, checked: [heldAs(from), heldAs(to)] }),
      PENDING_SECONDS,
    ],
  );
}

// Nothing here asks whether the new address is taken, so a free and a taken one get the same answer at the same cost.
const requestChange: Handler = async (ctx) => {
  requireMail(ctx.auth);
  const { id: sessionId, userId, email } = ctx.c.get("session");
  const to = text(ctx, "newEmail").toLowerCase();
  await ctx.auth.throttle.spend("email_change", userId);
  await ctx.auth.throttle.spendIp("email_change", ctx.ip);
  // The person's own address, so saying it reveals nothing.
  if (to === email.toLowerCase()) {
    throw new Refusal("validation_failed", "the address is the account's own", {
      details: { reason: "same_address" },
    });
  }
  await requirePassword(ctx, userId);
  await refuseHeld(ctx, email);
  await refuseHeld(ctx, to);
  const token = `${userId}.${randomBytes(TOKEN_BYTES).toString("base64url")}`;
  const locale = requestLocale(ctx.c.req.raw.headers);
  const page = (path: string) => `${ctx.auth.publicOrigin}${path}`;
  await inTransaction(ctx, async (client) => {
    await keepPending(ctx, client, { userId, sessionId, from: email, to }, token);
    const link = page(`/auth/email-change#token=${token}`);
    await queue(ctx, client, { recipient: to, template: "email_change_confirm", locale, link });
    const reset = page("/forgot");
    await queue(ctx, client, { recipient: email, template: "email_change_asked", locale, link: reset });
  });
  return respond(ctx.c, { status: true }, []);
};

const unusable = () => new Refusal("link_unusable", "the link is unusable");
const accountId = z.uuid();

const deadlockLost = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "40P01";

// The confirmation shares rows with writers that lock them in another order; the loser runs once more.
async function onceMore<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!deadlockLost(error)) throw error;
    return work();
  }
}

async function change(ctx: Ctx, userId: string, keep: string): Promise<boolean> {
  const locale = await ctx.auth.sso.pool.query<{ locale: string | null }>(
    "SELECT app.user_locale_of($1) AS locale",
    [userId],
  );
  const confirm = async (client: Client) => {
    const done = await client.query<{ old_email: string }>(
      "SELECT old_email FROM app.email_change_confirm($1, $2, $3, $4, $5)",
      [userId, digestOf(ctx, text(ctx, "token")), keep, ctx.c.get("requestId"), ctx.auth.ipHmac(ctx.ip)],
    );
    const old = done.rows[0]?.old_email;
    if (old === undefined) return false;
    const stored = mailLocale(locale.rows[0]?.locale ?? "en");
    await queue(ctx, client, { recipient: old, template: "email_change_done", locale: stored });
    return true;
  };
  return onceMore(() => inTransaction(ctx, confirm));
}

// The token alone is not enough: with it, whoever holds a mistyped address could take the account. So it counts only
// from a session of the account it names, which the change keeps and whose browser is made known again.
const confirmChange: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("link_confirm", ctx.ip);
  const userId = accountId.safeParse(text(ctx, "token").split(".")[0]);
  if (!userId.success) throw unusable();
  const session = ctx.c.get("session");
  // Refused before anything is spent, so the owner can still use the link.
  if (session.userId !== userId.data) {
    throw new Refusal("forbidden", "the link is for another account", {
      details: { reason: "other_account" },
    });
  }
  // A refusal is thrown after the commit, so a link that changed nothing is spent too.
  if (!(await change(ctx, userId.data, session.id))) throw unusable();
  return respond(ctx.c, { status: true }, [await ctx.auth.knownBrowsers.remember(userId.data)]);
};

export const EMAIL_CHANGE_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/email-change`]: requestChange,
  [`POST ${AUTH_BASE}/email-change/confirm`]: confirmChange,
};
