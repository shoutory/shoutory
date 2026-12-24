import { type Aad, FORMAT_VERSION, open, type StoredSecret, seal } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { createOperatorPolicy, type OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { z } from "zod";
import { discover } from "../auth/sso/discovery.js";
import { tokenRequest } from "../auth/sso/token-request.js";
import type { Logger } from "../logging/logger.js";

export interface SsoSweepDeps {
  /** The worker role: it claims and settles through the sweep definers. */
  readonly pool: AppPool;
  /** The auth role's pool: the sessions live in its schema, so it ends the ones the provider refused. */
  readonly authPool: AppPool;
  readonly keys: KeyProvider;
  /** The egress fetch of the provider calls, redirects refused. */
  readonly fetch: typeof fetch;
  readonly logger: Logger;
  readonly now: () => number;
  /** The operator's egress policy; absent, the one with no private range allowed. */
  readonly operator?: OperatorPolicy;
  readonly closing?: AbortSignal | undefined;
}

export interface SsoSweepResult {
  readonly checked: number;
  readonly ended: number;
}

// Sessions are claimed this many at a time, each held under a lease so two workers never ask the provider for one. The
// lease outlasts the worst case of one claim: 20 sessions, each with a discovery call and a token call of 10 seconds.
const BATCH = 20;
const ENDED_BATCH = 100;
const LEASE = "10 minutes";
// A run claims again until nothing is due, but not after this long; the next run takes up the rest.
const RUN_MS = 10 * 60_000;

const row = z.object({
  session_id: z.uuid(),
  organization_id: z.uuid(),
  version: z.coerce.number().int(),
  secret_generation: z.number().int(),
  secret_format_version: z.number().int(),
  secret_key_id: z.string(),
  secret_iv: z.instanceof(Buffer),
  secret_ciphertext: z.instanceof(Buffer),
  secret_auth_tag: z.instanceof(Buffer),
  secret_wrap_iv: z.instanceof(Buffer),
  secret_wrap_tag: z.instanceof(Buffer),
  secret_wrapped_dek: z.instanceof(Buffer),
  provider_id: z.uuid(),
  issuer: z.string(),
  client_id: z.string(),
  provider_generation: z.number().int(),
  provider_format_version: z.number().int(),
  provider_key_id: z.string(),
  provider_iv: z.instanceof(Buffer),
  provider_ciphertext: z.instanceof(Buffer),
  provider_auth_tag: z.instanceof(Buffer),
  provider_wrap_iv: z.instanceof(Buffer),
  provider_wrap_tag: z.instanceof(Buffer),
  provider_wrapped_dek: z.instanceof(Buffer),
  salt: z.instanceof(Buffer),
});
type Claimed = z.infer<typeof row>;

const aad = (
  scopeId: string,
  ownerId: string,
  credentialKind: Aad["credentialKind"],
  generation: number,
): Aad => ({ formatVersion: FORMAT_VERSION, scopeId, ownerId, credentialKind, generation });

const refreshAnswer = z.object({ refresh_token: z.string().min(1).optional() });
const refusalAnswer = z.object({ error: z.string() });

type Outcome =
  | { readonly kind: "checked" }
  | { readonly kind: "ended" }
  | { readonly kind: "rotated"; readonly token: string };

// Only a confirmed refusal ends a session: the provider says `invalid_grant` (RFC 6749 5.2) or `invalid_token`
// (RFC 6750 3.1). A timeout, a server error and any other answer keep it until the organization's own lifetime.
async function askProvider(deps: SsoSweepDeps, claimed: Claimed): Promise<Outcome> {
  const stored = (prefix: "secret" | "provider"): StoredSecret => ({
    formatVersion: claimed[`${prefix}_format_version`],
    keyId: claimed[`${prefix}_key_id`],
    iv: claimed[`${prefix}_iv`],
    ciphertext: claimed[`${prefix}_ciphertext`],
    tag: claimed[`${prefix}_auth_tag`],
    wrapIv: claimed[`${prefix}_wrap_iv`],
    wrapTag: claimed[`${prefix}_wrap_tag`],
    wrappedDek: claimed[`${prefix}_wrapped_dek`],
  });
  const clientSecret = open(
    stored("provider"),
    aad(claimed.organization_id, claimed.provider_id, "sso_client_secret", claimed.provider_generation),
    deps.keys,
    claimed.salt,
  ).expose();
  const refresh = open(
    stored("secret"),
    aad(claimed.organization_id, claimed.session_id, "sso_refresh_token", claimed.secret_generation),
    deps.keys,
    claimed.salt,
  ).expose();
  const operator = deps.operator ?? createOperatorPolicy({ allowCidrs: [] });
  const found = await discover({ issuer: claimed.issuer, fetch: deps.fetch, operator });
  const answer = await tokenRequest(
    deps.fetch,
    { clientId: claimed.client_id, clientSecret },
    found,
    new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
  );
  const body: unknown = await answer.json().catch(() => undefined);
  if (answer.status === 200) {
    const next = refreshAnswer.safeParse(body);
    const token = next.success ? next.data.refresh_token : undefined;
    return token !== undefined && token !== refresh ? { kind: "rotated", token } : { kind: "checked" };
  }
  const refused = refusalAnswer.safeParse(body);
  const confirmed = refused.success && ["invalid_grant", "invalid_token"].includes(refused.data.error);
  return { kind: confirmed ? "ended" : "checked" };
}

async function outcomeOf(deps: SsoSweepDeps, claimed: Claimed): Promise<Outcome> {
  try {
    return await askProvider(deps, claimed);
  } catch (error) {
    deps.logger.warn(
      { event: "sso_session_check_failed", err: error },
      "a company sign-in session could not be checked",
    );
    return { kind: "checked" };
  }
}

function settle(deps: SsoSweepDeps, claimed: Claimed, outcome: Outcome): Promise<unknown> {
  const sealed =
    outcome.kind === "rotated"
      ? seal(
          outcome.token,
          aad(
            claimed.organization_id,
            claimed.session_id,
            "sso_refresh_token",
            claimed.secret_generation + 1,
          ),
          deps.keys,
          claimed.salt,
        )
      : undefined;
  return withSystem(deps.pool, "sso_sweep", (tx) =>
    tx.query("SELECT app.sso_sweep_settle($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)", [
      claimed.session_id,
      claimed.version,
      outcome.kind,
      sealed?.keyId ?? null,
      sealed?.iv ?? null,
      sealed?.ciphertext ?? null,
      sealed?.tag ?? null,
      sealed?.wrapIv ?? null,
      sealed?.wrapTag ?? null,
      sealed?.wrappedDek ?? null,
      sealed?.formatVersion ?? null,
    ]),
  );
}

const endSession = (deps: SsoSweepDeps, sessionId: string) =>
  deps.authPool.query("DELETE FROM auth.session WHERE id = $1", [sessionId]);

// A session is ended as soon as its settle marks it, so a slow provider call later in the run never keeps it. This
// ends every marked one that is left, so a run that died after the mark finishes it next time.
async function endMarked(deps: SsoSweepDeps): Promise<number> {
  const marked = await withSystem(deps.pool, "sso_sweep", (tx) =>
    tx.query("SELECT session_id FROM app.sso_sweep_ended($1)", [ENDED_BATCH]),
  );
  for (const { session_id } of marked.rows) await endSession(deps, session_id);
  return marked.rows.length;
}

async function checkClaimed(deps: SsoSweepDeps): Promise<SsoSweepResult> {
  const found = await withSystem(deps.pool, "sso_sweep", (tx) =>
    tx.query("SELECT * FROM app.sso_sweep_claim($1, $2::interval)", [BATCH, LEASE]),
  );
  let checked = 0;
  let ended = 0;
  for (const raw of found.rows) {
    // A claimed session left here is claimed again once its lease has passed.
    if (deps.closing?.aborted) break;
    const claimed = row.parse(raw);
    const outcome = await outcomeOf(deps, claimed);
    await settle(deps, claimed, outcome);
    checked += 1;
    if (outcome.kind === "ended") {
      await endSession(deps, claimed.session_id);
      ended += 1;
    }
  }
  return { checked, ended };
}

/** Asks each provider whether the person it signed in still has access; only a confirmed refusal ends the session. */
export async function sweepSsoSessions(deps: SsoSweepDeps): Promise<SsoSweepResult> {
  const until = deps.now() + RUN_MS;
  let checked = 0;
  let ended = 0;
  while (deps.now() < until && !deps.closing?.aborted) {
    const claimed = await checkClaimed(deps);
    if (claimed.checked === 0) break;
    checked += claimed.checked;
    ended += claimed.ended;
  }
  return { checked, ended: ended + (await endMarked(deps)) };
}
