import { randomUUID } from "node:crypto";
import type { SealedSecret } from "@shoutory/core/crypto";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { provingPepper } from "../auth/sso/domains.js";
import { SsoRefusal } from "../auth/sso/refusal.js";
import type { Logger } from "../logging/logger.js";

// A domain is looked at again after this long, and a run takes at most this many.
const MAX_AGE_DAYS = 30;
const BATCH = 200;

export interface ReverifyDeps {
  readonly pool: AppPool;
  readonly logger: Logger;
  readonly pepper: SealedSecret;
  readonly previousPeppers?: readonly SealedSecret[] | undefined;
  /** The TXT records of a name, read through the egress client. */
  readonly resolveTxt: (name: string) => Promise<string[]>;
}

export interface ReverifyResult {
  readonly checked: number;
  readonly lapsed: number;
}

type Due = { organization_id: string; domain: string };

// A failed look is not a lapse: an answer too large to read, or a resolver that did not answer, leaves the domain as it
// is for the next run, answered with null. Only a name that answers without the record ends the verification.
async function proof(deps: ReverifyDeps, due: Due): Promise<{ pepper: string | undefined } | null> {
  const peppers = [deps.pepper, ...(deps.previousPeppers ?? [])];
  const asked = { organizationId: due.organization_id, domain: due.domain, peppers };
  try {
    return { pepper: await provingPepper({ ...asked, resolveTxt: deps.resolveTxt }) };
  } catch (error) {
    deps.logger.warn(
      {
        event: "sso_domain_check_failed",
        reason: error instanceof SsoRefusal ? error.reason : "unavailable",
      },
      "a company sign-in domain could not be checked",
    );
    return null;
  }
}

/** Looks again at every verified domain that has not been checked for 30 days; a miss ends its verification and its enforcement. */
export async function reverifyDomains(deps: ReverifyDeps): Promise<ReverifyResult> {
  const due = await withSystem(
    deps.pool,
    "sso_domain_reverify",
    async (tx) =>
      (
        await tx.query<Due>(
          "SELECT organization_id, domain FROM app.sso_domain_reverify_due($1, $2::interval)",
          [BATCH, `${MAX_AGE_DAYS} days`],
        )
      ).rows,
  );
  let lapsed = 0;
  for (const row of due) {
    const found = await proof(deps, row);
    if (found === null) continue;
    const { pepper } = found;
    await withSystem(deps.pool, "sso_domain_reverify", (tx) =>
      pepper === undefined
        ? tx.query("SELECT app.sso_domain_reverify_fail($1, $2, $3)", [
            row.organization_id,
            row.domain,
            randomUUID(),
          ])
        : tx.query("SELECT app.sso_domain_reverify_ok($1, $2, $3)", [
            row.organization_id,
            row.domain,
            pepper,
          ]),
    );
    if (pepper === undefined) lapsed += 1;
  }
  return { checked: due.length, lapsed };
}
