import type { Ctx } from "../forward.js";

/**
 * The step-up refusal a consent that lets an app delete posts is waiting to throw. It is read before the transaction
 * opens, and thrown after the grant, so a person who may not delete here is refused outright and not asked first.
 */
export const deleteStepUp = async (ctx: Ctx, scopes: readonly string[]) =>
  scopes.includes("posts:delete") ? ctx.auth.stepUp.refusalFor(ctx.c.get("session")) : undefined;
