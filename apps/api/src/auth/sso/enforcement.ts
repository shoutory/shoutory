import { withHeldClient } from "@shoutory/db/locks";
import { Refusal } from "../../errors/refusal.js";
import type { Ctx } from "../forward.js";
import { rolledBack } from "../social-accounts.js";
import { foldedAddress } from "./domains.js";

/** Whether the address is on a verified domain that requires company sign-in (a break-glass Owner is never refused). */
export async function ssoRequired(pool: Ctx["auth"]["sso"]["pool"], email: string): Promise<boolean> {
  const folded = foldedAddress(email);
  if (folded === undefined) return false;
  const found = await pool.query<{ refused: boolean }>("SELECT app.sso_enforced($1) AS refused", [folded]);
  return found.rows[0]?.refused === true;
}

/** Every path that can make a session asks this first; the answer is the same for a known and an unknown address. */
export async function refuseIfEnforced(ctx: Ctx, email: string): Promise<void> {
  if (await ssoRequired(ctx.auth.sso.pool, email)) {
    throw new Refusal("sso_required", "this address signs in with the company account");
  }
}

/**
 * The one Owner left who can sign in by password and code keeps the second factor while a domain is enforced. The
 * check takes the organization row lock and holds it until `change` has finished, so two Owners turning their second
 * factor off at once take turns and the second one is counted after the first.
 */
export async function keepLastBreakGlass<T>(ctx: Ctx, userId: string, change: () => Promise<T>): Promise<T> {
  return withHeldClient(ctx.auth.sso.pool, async (client, doom) => {
    try {
      await client.query("BEGIN");
      const found = await client.query<{ last: boolean }>("SELECT app.sso_last_break_glass($1) AS last", [
        userId,
      ]);
      if (found.rows[0]?.last === true) {
        throw new Refusal("conflict", "a break-glass owner is needed first", {
          details: { reason: "no_break_glass" },
        });
      }
      const answer = await change();
      await client.query("COMMIT");
      return answer;
    } catch (error) {
      if (!(await rolledBack(client))) doom();
      throw error;
    }
  });
}

/** A break-glass Owner got in by password: the organization's log records it and every Owner is mailed. */
export async function announceBreakGlass(ctx: Ctx, email: string): Promise<void> {
  await ctx.auth.sso.pool.query("SELECT app.sso_break_glass_used($1, $2, $3)", [
    email,
    ctx.c.get("requestId"),
    ctx.auth.ipHmac(ctx.ip),
  ]);
}
