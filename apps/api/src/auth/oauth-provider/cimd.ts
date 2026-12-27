import type { CimdOptions } from "@better-auth/cimd";
import type { AppPool } from "@shoutory/db/pool";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { fetchOf } from "@shoutory/provider-sdk/egress/fetch-adapter";
import { Refusal } from "../../errors/refusal.js";
import type { Logger } from "../../logging/logger.js";
import { ipSubject, type Throttle } from "../throttle.js";
import { vetCimdDocument } from "./client-metadata.js";
import { CLIENT_ID_MAX, currentCaller, type RegistrationAudit } from "./registration-audit.js";

// A document is a few fields; the cap and the time are the draft's own advice for a fetch a stranger can trigger.
const DOCUMENT_BYTES = 5120;
const DOCUMENT_TIMEOUT_MS = 5000;
const JSON_TYPE = /^application\/json\s*(;|$)/i;

export interface CimdDeps {
  /** The one egress client: refuses private, loopback and metadata addresses and pins the address it checked. */
  readonly fetch: (request: EgressRequest) => Promise<EgressResponse>;
  readonly throttle: Throttle;
  readonly pool: AppPool;
  readonly audit: RegistrationAudit;
  readonly logger: Logger;
}

const errorClassOf = (error: unknown): string => {
  if (error instanceof EgressError) return error.class;
  return error instanceof Error ? error.name : "unknown";
};

type Gate = NonNullable<CimdOptions["isMetadataDocumentUrlAllowed"]>;

const urlOf = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

// A body that is not JSON reads as nothing, which the checks refuse like any document that is not an object.
async function jsonOf(answer: Response): Promise<unknown> {
  try {
    return JSON.parse(await answer.text());
  } catch {
    return undefined;
  }
}

/**
 * The library reads whatever this returns as the document, so the checks run here, before it sees a byte: the answer is
 * a 200 JSON document, it names the address it came from, asks for no secret or key, and lists allowed callbacks. What
 * the library gets back is our cleaned copy, not the remote text. Nothing of the remote answer reaches an error or the
 * audit row: a refusal says only that the document is refused.
 */
function vettedFetch(
  deps: CimdDeps,
  base: typeof fetch,
): NonNullable<CimdOptions["fetchClientMetadataResource"]> {
  const refuse = async (reason: "invalid_client_metadata" | "invalid_redirect_uri"): Promise<never> => {
    await deps.audit.refused("cimd", reason);
    throw new Error("the client metadata document is refused");
  };
  return async (input, init) => {
    const url = urlOf(input);
    const answer = await base(url, init).catch((error: unknown) => {
      // The host and what went wrong only: the address and the document are a stranger's.
      deps.logger.warn(
        { host: new URL(url).hostname, errorClass: errorClassOf(error) },
        "a client metadata fetch failed",
      );
      return refuse("invalid_client_metadata");
    });
    if (answer.status !== 200 || !JSON_TYPE.test(answer.headers.get("content-type") ?? "")) {
      return refuse("invalid_client_metadata");
    }
    const vetted = vetCimdDocument(url, await jsonOf(answer));
    if (!vetted.ok) return refuse(vetted.error);
    const headers = new Headers({ "content-type": "application/json" });
    const caching = answer.headers.get("cache-control");
    if (caching !== null) headers.set("cache-control", caching);
    return new Response(JSON.stringify({ client_id: url, ...vetted.metadata }), { status: 200, headers });
  };
}

// The three buckets are spent before a fetch starts, so a refusal makes no network call.
const bucketGate =
  (deps: CimdDeps): Gate =>
  async (clientIdUrl) => {
    const caller = currentCaller();
    if (caller === undefined) throw new Refusal("internal_error", "a document fetch has no caller");
    const allowed =
      clientIdUrl.length <= CLIENT_ID_MAX &&
      (await deps.throttle.tryTake("cimd_fetch_ip", ipSubject(caller.address))) &&
      (await deps.throttle.tryTake("cimd_fetch_host", new URL(clientIdUrl).hostname.toLowerCase())) &&
      (await deps.throttle.tryTake("cimd_fetch_global", "all"));
    if (!allowed) await deps.audit.paced("cimd", "throttled");
    return allowed;
  };

export function cimdOptions(deps: CimdDeps): CimdOptions {
  return {
    fetchClientMetadataResource: vettedFetch(
      deps,
      fetchOf(deps.fetch, {
        timeoutMs: DOCUMENT_TIMEOUT_MS,
        followRedirects: false,
        maxBytes: DOCUMENT_BYTES,
      }),
    ),
    isMetadataDocumentUrlAllowed: bucketGate(deps),
    // A refused document is fetched again by the next request that names it; the buckets are the pacing.
    metadataFetchPolicy: { minimumFetchInterval: 0 },
    originBoundFields: [],
    // A failure leaves the column default, which is a dynamic registration: never shown as verified.
    onClientCreated: async ({ client }) => {
      await deps.pool.query(
        "UPDATE auth.oauth_client SET registration_kind = 'cimd' WHERE client_id = $1 AND registration_kind = 'dcr'",
        [client.clientId],
      );
      await deps.audit.registered(client.clientId, "cimd");
    },
  };
}
