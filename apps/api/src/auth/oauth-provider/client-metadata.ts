import { cleanName } from "@shoutory/core/names/clean-name";
import { z } from "zod";
import { checkRedirectUris, isNativeUri } from "./callbacks.js";
import { grantableOf, OAUTH_SCOPES, scopesAsked } from "./provider.js";

const FIELDS = {
  client_name: z.string().max(1000).optional(),
  client_uri: z.string().max(2048).optional(),
  redirect_uris: z.array(z.string().max(2048)).min(1).max(10),
  application_type: z.enum(["web", "native"]).optional(),
  token_endpoint_auth_method: z.literal("none").optional(),
  grant_types: z.array(z.string().max(128)).min(1).max(10).optional(),
  response_types: z.array(z.literal("code")).length(1).optional(),
  scope: z.string().max(512).optional(),
};
// A field we do not know is dropped here (RFC 7591 section 2), so it is neither stored nor logged.
const DCR_BODY = z.object(FIELDS);
// A published document serves many servers, so it may prefer a method with a key as long as it offers `none` too.
const CIMD_DOCUMENT = z
  .object({
    client_id: z.string(),
    ...FIELDS,
    token_endpoint_auth_method: z.string().max(64).optional(),
    token_endpoint_auth_methods_supported: z.array(z.string().max(64)).max(10).optional(),
  })
  .refine(
    ({ token_endpoint_auth_method: preferred, token_endpoint_auth_methods_supported: offered }) =>
      preferred === undefined || preferred === "none" || offered?.includes("none") === true,
  );

// Each of these asks for a secret, a key or a trust we never give a stranger.
const FORBIDDEN_KEYS = [
  "client_secret",
  "client_secret_expires_at",
  "jwks",
  "jwks_uri",
  "software_statement",
  "registration_access_token",
  "registration_client_uri",
  "skip_consent",
];
// The address of a document's keys is dropped unread: nothing here verifies with a key, so it is never fetched.
const FORBIDDEN_IN_DOCUMENT = FORBIDDEN_KEYS.filter((key) => key !== "jwks_uri");

export const carriesForbidden = (body: object, keys: readonly string[] = FORBIDDEN_KEYS): boolean =>
  keys.some((key) => key in body);

const SCOPES_OF_CATALOG: ReadonlySet<string> = new Set(OAUTH_SCOPES);
type Grant = "authorization_code" | "refresh_token";
const DEFAULT_GRANTS: Grant[] = ["authorization_code", "refresh_token"];

// The grants we do not serve are left out; without the code grant there is no way in.
function grantsOf(offered: readonly string[] | undefined): Grant[] | undefined {
  if (offered === undefined) return DEFAULT_GRANTS;
  const kept = DEFAULT_GRANTS.filter((grant) => offered.includes(grant));
  return kept.includes("authorization_code") ? kept : undefined;
}

// The address a client gives for its home page is read and then dropped: nothing shown to a person comes from it.
export interface ClientMetadata {
  readonly client_name?: string;
  readonly redirect_uris: string[];
  readonly application_type: "web" | "native";
  readonly token_endpoint_auth_method: "none";
  readonly grant_types: ("authorization_code" | "refresh_token")[];
  readonly response_types: "code"[];
  readonly scope?: string;
}
// The error names are those of RFC 7591 section 3.2.2, so a registration answer can carry them as they are.
export type Vetted =
  | { readonly ok: true; readonly metadata: ClientMetadata }
  | { readonly ok: false; readonly error: "invalid_client_metadata" | "invalid_redirect_uri" };

const BAD_METADATA: Vetted = { ok: false, error: "invalid_client_metadata" };
const BAD_REDIRECT: Vetted = { ok: false, error: "invalid_redirect_uri" };
type Parsed = Omit<z.infer<typeof DCR_BODY>, "token_endpoint_auth_method">;

const scopesAreCatalog = (scope: string | undefined): boolean =>
  scope === undefined || grantableOf(scope.split(" ")).every((one) => SCOPES_OF_CATALOG.has(one));

// A client may name what only a key holds; it is registered without it, and with no list when nothing else is named.
function registeredScope(scope: string | undefined): { scope?: string } {
  const kept = grantableOf(scopesAsked(scope ?? null)).join(" ");
  return kept === "" ? {} : { scope: kept };
}

// A document is public by nature, so it may be a native app whose callbacks are all on the loopback; a registration
// that says nothing is a web client.
function vet(parsed: Parsed, kind: "cimd" | "dcr" | "k08", clientId: string | undefined): Vetted {
  const inferNative = kind === "cimd" && parsed.redirect_uris.every(isNativeUri);
  const applicationType = parsed.application_type ?? (inferNative ? "native" : "web");
  const verdict = checkRedirectUris(parsed.redirect_uris, {
    kind,
    applicationType,
    authMethod: "none",
    ...(clientId === undefined ? {} : { clientId }),
  });
  if (!verdict.ok) return BAD_REDIRECT;
  const grants = grantsOf(parsed.grant_types);
  if (grants === undefined || !scopesAreCatalog(parsed.scope)) return BAD_METADATA;
  const name = cleanName(parsed.client_name ?? "");
  return {
    ok: true,
    metadata: {
      ...(name === "" ? {} : { client_name: name }),
      redirect_uris: parsed.redirect_uris,
      application_type: applicationType,
      token_endpoint_auth_method: "none",
      grant_types: grants,
      response_types: ["code"],
      ...registeredScope(parsed.scope),
    },
  };
}

/** The body of a dynamic registration: the fields we read, unknown ones dropped and forbidden ones refused. */
export function vetDcrBody(body: unknown): Vetted {
  const parsed = DCR_BODY.safeParse(body);
  if (!parsed.success || carriesForbidden(body as object)) return BAD_METADATA;
  return vet(parsed.data, "dcr", undefined);
}

/** What an Owner or Admin types to register a third-party app: a name, callbacks and web or native, and nothing else. */
export const appBody = z.strictObject({
  name: FIELDS.client_name.unwrap().min(1),
  redirect_uris: FIELDS.redirect_uris,
  application_type: FIELDS.application_type,
});

export function vetApp({ name, ...rest }: z.infer<typeof appBody>): Vetted {
  const vetted = vet({ ...rest, client_name: name }, "k08", undefined);
  return vetted.ok && vetted.metadata.client_name === undefined ? BAD_METADATA : vetted;
}

/** A fetched client document: it names the address it was fetched from, asks for no secret or key, and lists callbacks the rules allow. */
export function vetCimdDocument(clientId: string, document: unknown): Vetted {
  if (typeof document !== "object" || document === null || Array.isArray(document)) return BAD_METADATA;
  if (carriesForbidden(document, FORBIDDEN_IN_DOCUMENT)) return BAD_METADATA;
  const parsed = CIMD_DOCUMENT.safeParse(document);
  if (!parsed.success || parsed.data.client_id !== clientId) return BAD_METADATA;
  return vet(parsed.data, "cimd", clientId);
}
