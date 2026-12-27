import { createHash } from "node:crypto";
import { runWithTransaction } from "@better-auth/core/context";
import { withUser } from "@shoutory/db/context/scope";
import { z } from "zod";
import { Refusal } from "../errors/refusal.js";
import { type Ctx, type Handler, respond, text } from "./forward.js";
import { AUTH_BASE } from "./paths.js";
import { allowSignup } from "./signup-gate.js";

const ACCEPT = {
  workspace: "SELECT app.invitation_accept($1, $2, $3, true)",
  organization: "SELECT app.organization_invitation_accept($1, $2, $3, true)",
} as const;
const peeked = z.object({
  state: z.string(),
  email: z.string().optional(),
  company_domain: z.boolean().optional(),
});

const emailTaken = () =>
  new Refusal("conflict", "the address has an account", { details: { reason: "email_taken" } });

// The address a live link was made for. A verified company domain signs in through its company, enforced or not.
async function invited(ctx: Ctx, kind: string, digest: Buffer): Promise<string> {
  const found = await ctx.auth.sso.pool.query<{ link: unknown }>(
    "SELECT app.invitation_peek($1, $2) AS link",
    [kind, digest],
  );
  const link = peeked.parse(found.rows[0]?.link);
  if (link.state !== "live" || !link.email) throw new Refusal("link_unusable", "the link is unusable");
  if (link.company_domain)
    throw new Refusal("sso_required", "this address signs in with the company account");
  return link.email;
}

const tokenDigest = (token: string): Buffer =>
  createHash("sha256").update(Buffer.from(token, "base64url")).digest();

// The digest of a live invitation that was sent to this address, of a workspace or of an organization.
export async function standingInvitation(ctx: Ctx, token: string, email: string): Promise<Buffer | null> {
  const digest = tokenDigest(token);
  const found = await ctx.auth.sso.pool.query<{ workspace: unknown; organization: unknown }>(
    `SELECT app.invitation_peek('workspace', $1) AS workspace,
            app.invitation_peek('organization', $1) AS organization`,
    [digest],
  );
  const links = [found.rows[0]?.workspace, found.rows[0]?.organization].map((link) => peeked.parse(link));
  const standing = links.some((link) => link.state === "live" && link.email?.toLowerCase() === email);
  return standing ? digest : null;
}

// The account and its password stand or fall together. It sets a password only for an account it makes.
async function makeAccount(ctx: Ctx, email: string, passwordHash: string): Promise<string> {
  const { adapter, internalAdapter } = await ctx.auth.library.$context;
  if (await internalAdapter.findUserByEmail(email)) throw emailTaken();
  const made = { name: text(ctx, "name"), email, emailVerified: false };
  try {
    return await runWithTransaction(adapter, async () => {
      const user = await allowSignup(email, () =>
        internalAdapter.createUser(made, { method: "email-password" }),
      );
      await internalAdapter.linkAccount({
        userId: user.id,
        providerId: "credential",
        accountId: user.id,
        password: passwordHash,
      });
      return user.id;
    });
  } catch (error) {
    // A join beside this one made the account first.
    if (await internalAdapter.findUserByEmail(email)) throw emailTaken();
    throw error;
  }
}

/**
 * Where no mail is set, whoever holds an invitation's link joins as the invited address, which stays unconfirmed. A
 * join that fails deletes nothing: the account it made has no membership until its person accepts.
 */
const join: Handler = async (ctx) => {
  if (ctx.auth.mailConfigured) {
    throw new Refusal("conflict", "this server sends mail", { details: { reason: "mail_set_up" } });
  }
  await ctx.auth.throttle.spendIp("invite_join", ctx.ip);
  const kind = text(ctx, "kind") as keyof typeof ACCEPT;
  const digest = tokenDigest(text(ctx, "token"));
  const email = await invited(ctx, kind, digest);
  const outcome = await ctx.auth.passwords.screen(text(ctx, "password"));
  const context = await ctx.auth.library.$context;
  const userId = await makeAccount(ctx, email, await context.password.hash(text(ctx, "password")));
  await ctx.auth.passwords.settle(userId, outcome);
  await withUser(ctx.auth.appPool, userId, (tx) =>
    tx.query(ACCEPT[kind], [digest, ctx.c.get("requestId"), ctx.auth.ipHmac(ctx.ip)]),
  );
  return respond(ctx.c, { status: true }, []);
};

export const INVITATION_JOIN_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/invite/join`]: join,
};
