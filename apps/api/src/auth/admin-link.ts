import { pepperDigest } from "@shoutory/core/crypto/digest";
import { Refusal } from "../errors/refusal.js";
import { type Ctx, type Handler, respond, text } from "./forward.js";
import { AUTH_BASE } from "./paths.js";
import { allowSignup } from "./signup-gate.js";
import { ssoRequired } from "./sso/enforcement.js";
import { onceMore } from "./transaction.js";

// The command and the page name a link by the same keyed digest; the link itself is never stored.
export const adminLinkDigest = (pepper: Parameters<typeof pepperDigest>[0], token: string): string =>
  pepperDigest(pepper, "admin_link", token);

// `text` renders an absent field as a word; the optional fields of this route are empty instead.
const given = (ctx: Ctx, key: string): string => (ctx.body[key] === undefined ? "" : text(ctx, key));
const unusable = () => new Refusal("link_unusable", "the link is unusable");
const incomplete = () => new Refusal("validation_failed", "the request lacks what this link needs");

interface Used {
  readonly userId: string;
  /** For an account that already exists: the hash the spend writes, in its own transaction. */
  readonly passwordHash?: string;
  /** What follows a spent link; it answers the cookies. */
  readonly after?: () => Promise<string[]>;
  /** Removes what this call made, for a link that could not be spent after all. */
  readonly undo?: () => Promise<void>;
}

const hashOf = async (ctx: Ctx, password: string): Promise<string> =>
  (await ctx.auth.library.$context).password.hash(password);

// The link names an account: it gets the password, as a password reset would set it, and no session. The password is
// screened and hashed before the link is spent, so a refused one does not burn it, and the spend writes it.
async function recover(ctx: Ctx, userId: string): Promise<Used> {
  const password = given(ctx, "password");
  if (!password) throw incomplete();
  const { internalAdapter } = await ctx.auth.library.$context;
  const user = await internalAdapter.findUserById(userId);
  // The command refused such an address too; its domain may have changed over since.
  if (!user || (await ssoRequired(ctx.auth.sso.pool, user.email))) throw unusable();
  const outcome = await ctx.auth.passwords.screen(password);
  const passwordHash = await hashOf(ctx, password);
  const settle = () => ctx.auth.passwords.settle(userId, outcome);
  // A password that could not be screened is marked first, so no crash leaves it unmarked. A clean one clears the
  // mark only once it is the password.
  if (outcome === "unavailable") await settle();
  const after = async () => {
    if (outcome !== "unavailable") await settle();
    // Spending ended the sessions; this ends one the old password may have opened since.
    await internalAdapter.deleteUserSessions(userId);
    await ctx.auth.throttle.refundAccount(user.email);
    return [await ctx.auth.knownBrowsers.remember(userId)];
  };
  return { userId, passwordHash, after };
}

async function newAccount(ctx: Ctx, email: string): Promise<Used> {
  const [name, password] = [given(ctx, "name"), given(ctx, "password")];
  if (!name || !password) throw incomplete();
  // Such an address signs in through its company, so a password account for it could not sign in.
  if (await ssoRequired(ctx.auth.sso.pool, email)) {
    throw new Refusal("sso_required", "this address signs in with the company account");
  }
  const outcome = await ctx.auth.passwords.screen(password);
  const { internalAdapter } = await ctx.auth.library.$context;
  if (await internalAdapter.findUserByEmail(email)) {
    throw new Refusal("conflict", "the address has an account", { details: { reason: "email_taken" } });
  }
  const made = { name, email, emailVerified: false };
  const user = await allowSignup(email, () => internalAdapter.createUser(made, { method: "email-password" }));
  const undo = () => internalAdapter.deleteUser(user.id);
  try {
    const hash = await hashOf(ctx, password);
    await internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: hash,
    });
    await ctx.auth.passwords.settle(user.id, outcome);
  } catch (error) {
    await undo();
    throw error;
  }
  return { userId: user.id, undo };
}

async function signedInAccount(ctx: Ctx): Promise<Used> {
  const session = (await ctx.auth.resolveSession(ctx.c.req.raw.headers))?.session;
  if (!session) throw new Refusal("unauthenticated", "no session and no new account");
  return { userId: session.userId };
}

function accountFor(ctx: Ctx, bound: string | null): Promise<Used> {
  if (bound !== null) return recover(ctx, bound);
  const email = given(ctx, "email").toLowerCase();
  return email ? newAccount(ctx, email) : signedInAccount(ctx);
}

async function spend(ctx: Ctx, digest: string, used: Used): Promise<void> {
  try {
    // Spending may take an account over, which can deadlock with a password write of the library.
    const answer = await onceMore(() =>
      ctx.auth.sso.pool.query<{ spent: boolean }>(
        "SELECT app.admin_link_spend($1, $2, $3, $4, $5) AS spent",
        [digest, used.userId, used.passwordHash ?? null, ctx.c.get("requestId"), ctx.auth.ipHmac(ctx.ip)],
      ),
    );
    if (answer.rows[0]?.spent !== true) throw unusable();
  } catch (error) {
    await used.undo?.();
    throw error;
  }
}

// The link is claimed before any account is made, so a used, expired or losing link makes none. A use that fails
// gives the claim back, so a refused password does not burn the link.
const useAdminLink: Handler = async (ctx) => {
  await ctx.auth.throttle.spendIp("link_confirm", ctx.ip);
  const digest = adminLinkDigest(ctx.auth.mail.pepper, text(ctx, "token"));
  const pool = ctx.auth.sso.pool;
  const claimed = await pool.query<{ bound_user: string | null }>("SELECT * FROM app.admin_link_claim($1)", [
    digest,
  ]);
  const link = claimed.rows[0];
  if (!link) throw unusable();
  let used: Used;
  try {
    used = await accountFor(ctx, link.bound_user);
    await spend(ctx, digest, used);
  } catch (error) {
    await pool.query("SELECT app.admin_link_release($1)", [digest]);
    throw error;
  }
  const cookies = used.after ? await used.after() : [];
  return respond(ctx.c, { status: true }, cookies);
};

export const ADMIN_LINK_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/admin-link`]: useAdminLink,
};
