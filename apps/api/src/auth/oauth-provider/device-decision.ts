import { Refusal } from "../../errors/refusal.js";
import { callDefiner, holdSession } from "../../routes/definer-refusal.js";
import { type Ctx, type Handler, libraryHeaders, respond, text } from "../forward.js";
import { AUTH_BASE } from "../paths.js";
import { CLI_CLIENT_ID } from "./cli-client.js";
import { deleteStepUp } from "./delete-step-up.js";
import { deviceApi } from "./device-plugin.js";

interface Held {
  readonly userCode: string;
  readonly userId?: string | null;
  readonly expiresAt: Date;
  readonly status: string;
  readonly scope?: string | null;
  readonly requestAddress?: string | null;
  readonly createdAt?: Date;
}

// A code may be typed in any case, with or without its hyphen.
const typed = (ctx: Ctx): string =>
  text(ctx, "user_code")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase();

const scopesOf = (held: Held): string[] => (held.scope ?? "").split(" ").filter((scope) => scope !== "");

// One answer for a code that is unknown, expired, used, denied or another person's.
const unusable = (why: string) => new Refusal("not_found", `the code cannot be used: ${why}`);

async function findHeld(ctx: Ctx): Promise<Held | undefined> {
  const { adapter } = await ctx.auth.library.$context;
  const found = await adapter.findOne<Held>({
    model: "deviceCode",
    where: [{ field: "userCode", value: typed(ctx) }],
  });
  if (!found || found.userId !== ctx.c.get("session").userId) return undefined;
  return found.status === "pending" && found.expiresAt.getTime() > ctx.auth.now() ? found : undefined;
}

/**
 * The code the person named, when they hold it. A guess is paid for before anything is read, and given back only when
 * it turns out to be no guess.
 */
async function guessed(ctx: Ctx, claim: boolean): Promise<Held> {
  const { userId } = ctx.c.get("session");
  await ctx.auth.throttle.spend("device_guess_user", userId);
  await ctx.auth.throttle.spendIp("device_guess_ip", ctx.ip);
  if (claim) {
    const api = deviceApi(ctx.auth.library.api);
    const answer = await api.deviceVerify({
      query: { user_code: typed(ctx) },
      headers: libraryHeaders(ctx),
      asResponse: true,
    });
    if (answer.status >= 500) throw new Refusal("internal_error", "the code could not be claimed");
  }
  const held = await findHeld(ctx);
  if (!held) throw unusable("not held by this person");
  await ctx.auth.throttle.refund("device_guess_user", userId);
  await ctx.auth.throttle.refundIp("device_guess_ip", ctx.ip);
  return held;
}

// The library refuses a code that another request decided in the meantime; that is one more unusable code.
async function decide(ctx: Ctx, call: "deviceApprove" | "deviceDeny", held: Held): Promise<void> {
  const answer = await deviceApi(ctx.auth.library.api)[call]({
    body: { userCode: held.userCode },
    headers: libraryHeaders(ctx),
    asResponse: true,
  });
  if (answer.status >= 500) throw new Refusal("internal_error", "the decision was not recorded");
  if (!answer.ok) throw unusable("already decided");
}

const lookup: Handler = async (ctx) => {
  const held = await guessed(ctx, true);
  if (!ctx.inUserTx) throw new Error("the lookup runs with a session");
  const shown = await ctx.inUserTx(async (tx) => ({
    client: await tx.query<{ name: string }>("SELECT name FROM app.oauth_client_display($1)", [
      CLI_CLIENT_ID,
    ]),
    reached: await tx.query("SELECT * FROM app.oauth_client_reach($1)", [CLI_CLIENT_ID]),
  }));
  const data = {
    app_name: shown.client.rows[0]?.name ?? CLI_CLIENT_ID,
    requested_at: held.createdAt?.toISOString(),
    address: held.requestAddress ?? null,
    scopes: scopesOf(held),
    reached: shown.reached.rows,
  };
  return respond(ctx.c, { data }, []);
};

// The grants and the library's approval are one unit: a refused grant approves nothing, and a failed approval rolls
// the grants back. The scopes are the ones stored on the code, never ones the browser names.
const approve: Handler = async (ctx) => {
  const held = await guessed(ctx, false);
  const scopes = scopesOf(held);
  if (!ctx.inUserTx) throw new Error("an approval runs with a session");
  const stale = await deleteStepUp(ctx, scopes);
  await ctx.inUserTx(async (tx) => {
    await holdSession(tx, ctx.c.get("session").id);
    await callDefiner(tx, "SELECT app.grant_workspace_consent($1, $2, $3, $4, $5)", [
      CLI_CLIENT_ID,
      ctx.body.workspace_ids,
      scopes,
      ctx.c.get("requestId"),
      ctx.auth.ipHmac(ctx.ip),
    ]);
    if (stale) throw stale;
    await decide(ctx, "deviceApprove", held);
  });
  return respond(ctx.c, { data: { approved: true } }, []);
};

const deny: Handler = async (ctx) => {
  await decide(ctx, "deviceDeny", await guessed(ctx, false));
  return respond(ctx.c, { data: { denied: true } }, []);
};

export const DEVICE_DECISION_HANDLERS: Readonly<Record<string, Handler>> = {
  [`POST ${AUTH_BASE}/device/lookup`]: lookup,
  [`POST ${AUTH_BASE}/device/approve`]: approve,
  [`POST ${AUTH_BASE}/device/deny`]: deny,
};
