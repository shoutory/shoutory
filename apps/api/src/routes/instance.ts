import type { AppPool } from "@shoutory/db/pool";
import { type App, defineRoute } from "../http/define-route.js";

// Cached for at most 5 s, so the database sees at most one call per 5 s per process whatever the request rate (flood
// protection beyond that is the operator's proxy, as for every public read).
const CACHE_MS = 5_000;

interface SignupMode {
  readonly open: boolean;
  readonly admin: boolean;
}

export function registerInstance(
  app: App,
  pool: AppPool,
  now: () => number,
  instance: { readonly mailConfigured: boolean },
): void {
  let cached: { readonly at: number; readonly answer: Promise<SignupMode> } | undefined;
  const mode = (): Promise<SignupMode> => {
    const at = now();
    // A clock that steps back counts as lapsed: the entry would otherwise outlive its 5 s.
    if (cached && at >= cached.at && at - cached.at < CACHE_MS) return cached.answer;
    const answer = pool
      .query("SELECT app.signup_open() AS open, app.instance_admin_exists() AS admin")
      .then((found) => ({ open: found.rows[0]?.open === true, admin: found.rows[0]?.admin === true }));
    const entry = { at, answer };
    cached = entry;
    // A failed read is never kept: the next request asks again.
    answer.catch(() => {
      if (cached === entry) cached = undefined;
    });
    return answer;
  };
  defineRoute(app, {
    method: "get",
    path: "/api/v1/instance/signup",
    policy: "public",
    access: "none",
    handler: async () => ({ ...(await mode()), mail: instance.mailConfigured }),
  });
}
