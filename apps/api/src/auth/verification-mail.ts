import { requireMail } from "../mail/configured.js";
import { mailChoosePassword } from "./choose-password.js";
import { type Ctx, type Handler, libraryHeaders, respond, text } from "./forward.js";

// The least the mail step takes on every path, so one that queues nothing is not told from one that does. The library
// holds its own resend to the same.
const MAIL_STEP_MS = 500;

/**
 * The mail step of a request that names an address and answers every address alike. It takes at least the same time
 * whatever it sends, and a mail that cannot be queued is logged and not answered: only an address with an account
 * would get the failure.
 */
export async function mailStep(ctx: Ctx, send: () => Promise<unknown>): Promise<void> {
  const floor = new Promise((resolve) => setTimeout(resolve, MAIL_STEP_MS));
  try {
    await send();
  } catch (error) {
    ctx.auth.logger.error({ err: error }, "a mail that was asked for could not be queued");
  }
  await floor;
}

// Which unconfirmed account the address has, and whether the password typed is its own. One password hash whatever is
// there: a stored one is checked, else one is made and dropped.
async function asked(ctx: Ctx, email: string) {
  const context = await ctx.auth.library.$context;
  const found = await context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
  const unconfirmed = found && !found.user.emailVerified ? found : undefined;
  const stored = unconfirmed?.accounts.find((account) => account.providerId === "credential")?.password;
  const typed = typeof ctx.body.password === "string" ? ctx.body.password : undefined;
  if (stored && typed !== undefined) {
    const own = await context.password.verify({ hash: stored, password: typed });
    return { person: unconfirmed?.user, own };
  }
  await context.password.hash(typed ?? "");
  return { person: unconfirmed?.user, own: false };
}

// Asked as an anonymous caller. The mail callback reads the language from a request, which an in-process call has only
// when given one.
async function sendVerifyLink(ctx: Ctx, email: string): Promise<void> {
  const headers = libraryHeaders(ctx);
  headers.delete("cookie");
  const request = new Request(ctx.c.req.url, { method: "POST", headers });
  await ctx.auth.library.api.sendVerificationEmail({ body: { email }, headers, request });
}

async function joinedByLink(ctx: Ctx, userId: string): Promise<boolean> {
  const found = await ctx.auth.sso.pool.query<{ joined: boolean }>(
    "SELECT app.account_joined_by_link($1) AS joined",
    [userId],
  );
  return found.rows[0]?.joined === true;
}

/**
 * The confirmation link goes only to whoever also has the account's password, and never to an account that joined by
 * a copied link; otherwise the mailbox gets the link to choose a password. Every address is answered alike.
 */
export const resendVerification: Handler = async (ctx) => {
  requireMail(ctx.auth);
  const email = text(ctx, "email").toLowerCase();
  await ctx.auth.throttle.spend("verification_resend", email);
  await ctx.auth.throttle.spendIp("verification_resend", ctx.ip);
  const { person, own } = await asked(ctx, email);
  await mailStep(ctx, async () => {
    if (!person) return;
    const plain = own && !(await joinedByLink(ctx, person.id));
    await (plain ? sendVerifyLink(ctx, email) : mailChoosePassword(ctx, person));
  });
  return respond(ctx.c, { status: true }, []);
};
