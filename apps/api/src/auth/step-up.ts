import type { AppPool } from "@shoutory/db/pool";
import { Refusal } from "../errors/refusal.js";
import { ssoRequired } from "./sso/enforcement.js";

const HOLDER = `SELECT u.email, EXISTS (SELECT 1 FROM auth.account a
    WHERE a.user_id = u.id AND a.provider_id = 'credential') AS password FROM auth."user" u WHERE u.id = $1`;

type Method = "password" | "totp" | "backup_code";

interface Holder {
  readonly id: string;
  readonly userId: string;
  readonly twoFactorEnabled: boolean;
}

export interface StepUp {
  /** With the second factor on, only a `totp` or `backup_code` record counts, so a person without the device can still step up. */
  require(session: Holder): Promise<void>;
  /** The refusal `require` would throw, for a caller that reads now and refuses later, inside a transaction. */
  refusalFor(session: Holder): Promise<Refusal | undefined>;
  record(session: { readonly id: string; readonly userId: string }, method: Method): Promise<void>;
}

export function createStepUp(pool: AppPool): StepUp {
  const has = async (session: Holder): Promise<boolean> => {
    // The newest record in the window is the one the definer returns, so a later password check replaces a totp one.
    const found = await pool.query("SELECT method FROM app.step_up_read($1, $2)", [
      session.id,
      session.userId,
    ]);
    const method = found.rows[0]?.method as Method | undefined;
    return method !== undefined && (!session.twoFactorEnabled || method !== "password");
  };
  // What the person can confirm with. One who has no password is told so, and whether a company sign-in stops them
  // from setting one.
  const wayToConfirm = async (session: Holder): Promise<Record<string, string>> => {
    if (session.twoFactorEnabled) return { method: "totp" };
    const found = await pool.query<{ email: string; password: boolean }>(HOLDER, [session.userId]);
    const holder = found.rows[0];
    if (holder === undefined || holder.password) return { method: "password" };
    return { method: "none", ...((await ssoRequired(pool, holder.email)) && { reset: "sso" }) };
  };
  const refusalFor = async (session: Holder): Promise<Refusal | undefined> => {
    if (await has(session)) return undefined;
    return new Refusal("step_up_required", "no authentication in the last ten minutes", {
      details: await wayToConfirm(session),
    });
  };
  return {
    refusalFor,
    async require(session) {
      const refusal = await refusalFor(session);
      if (refusal) throw refusal;
    },
    async record(session, method) {
      await pool.query("SELECT app.step_up_record($1, $2, $3)", [session.id, session.userId, method]);
    },
  };
}
