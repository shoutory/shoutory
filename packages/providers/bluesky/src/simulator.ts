import { createHash, createPublicKey, verify } from "node:crypto";
import type {
  MatrixFault,
  MatrixOperation,
  StoredPost,
} from "@shoutory/provider-sdk/conformance/fault-matrix";
import { checkDpopProof, pkceMatches } from "@shoutory/testkit/simulator/auth";
import {
  type Handler,
  type SimReply,
  type Simulator,
  startSimulator,
} from "@shoutory/testkit/simulator/server";
import { videoRoutes } from "./simulator-video.js";

// One Bluesky account (its handle, DID document, PDS and authorization server) as the atproto pages document them, each
// route with its page (all read 2026-11-27): atproto.com/specs/oauth (protected-resource and authorization-server
// metadata, PAR, DPoP nonces answered 400 by the authorization server and 401 with WWW-Authenticate by the PDS, the token
// answer with `sub` and `scope`), atproto.com/specs/handle (the HTTPS document), atproto.com/specs/did, the XRPC
// lexicons com.atproto.repo.createRecord, getRecord, deleteRecord and uploadBlob, and app.bsky.feed.post (3000 bytes, 300
// graphemes). A createRecord on a key that holds a record is answered 500 by a real PDS: its repository throws "There is
// already a value at key" and createRecord maps only the swap error (packages/repo/src/mst/mst.ts and
// packages/pds/src/api/com/atproto/repo/createRecord.ts of github.com/bluesky-social/atproto, main at 6470e09f, read
// 2026-12-29); `duplicateRkey` can play an overwrite as well. A deleteRecord of a key that holds none is answered 200
// with no `commit` (recorded from a real PDS 2026-12-29). A real getRecord of a missing record answers 400
// `RecordNotFound`. Requests may share one nonce, and a server should take a recently stale one (atproto.com/specs/oauth,
// and rfc-editor.org/rfc/rfc9449.html section 8 on when a server gives a new one, both read 2026-12-25): the nonce here
// holds until a test arms a challenge.

export const WORLD = {
  did: "did:plc:alicealicealicealicealic",
  handle: "alice.example",
  didWeb: "did:web:bob.example",
  pdsHost: "pds.example",
  issuer: "https://auth.example",
} as const;

export interface SimulatorSettings {
  /** The `sub` the token endpoint answers with. */
  readonly sub?: string;
  readonly scope?: string;
  /** False: the DID document does not list the handle back. */
  readonly claimsHandle?: boolean;
  /** False: the handle has no `/.well-known/atproto-did` document. */
  readonly wellKnown?: boolean;
  /** The authorization server the PDS names in its protected-resource metadata. */
  readonly resourceIssuer?: string;
  /** How many requests each server refuses with a new nonce before it takes a proof; 1 by default. */
  readonly nonceChallenges?: number;
  /** False: a proof without the server's nonce is accepted. */
  readonly nonces?: boolean;
  /** The access tokens the PDS takes; when not given, any token is taken. */
  readonly tokens?: readonly string[];
  /** The refresh grant answers this status with an OAuth error body. */
  readonly refreshStatus?: number;
  /** The OAuth error name of that answer (`invalid_grant` by default); null leaves the body empty. */
  readonly refreshError?: string | null;
  /** What createRecord does on a key that holds a record already. */
  readonly duplicateRkey?: "overwrite" | "error";
  /** What the handle's HTTPS document holds instead of the DID. */
  readonly handleDid?: string;
  /** The `resource` the PDS's protected-resource document names. */
  readonly resource?: string;
  /** The `issuer` the authorization server's metadata states about itself. */
  readonly metadataIssuer?: string;
  /** `http`: the token endpoint of the metadata is not an https address. */
  readonly endpoints?: "http";
  /** The key set the client serves: when given, a client assertion must verify against it. */
  readonly clientJwks?: { readonly keys: readonly Record<string, unknown>[] };
  /** `no_s256`: the authorization server does not list the S256 challenge method. */
  readonly authServer?: "no_s256";
  /** An error body repeats the request it answers, as a careless server might. */
  readonly echo?: boolean;
  /** The CID of the picture the account's profile record holds; without it the account has no profile record. */
  readonly avatar?: string;
}

export interface BlueskySimulatorOptions extends SimulatorSettings {
  readonly now: () => Date;
  /** The largest body taken, for a run that uploads large videos. */
  readonly maxBodyBytes?: number | undefined;
}

export interface BlueskySimulator extends Simulator {
  arm(operation: ArmedCall, fault: MatrixFault): void;
  stored(): readonly StoredPost[];
  /** How many createRecord requests reached the handler (a nonce refusal is not one). */
  created(): number;
  records(): ReadonlyMap<string, StoredRecord>;
  /** The server puts another nonce in force, as it does every few minutes. */
  rotateNonce(role: "auth" | "pds"): void;
  /** The tokens every grant of this simulator hands out, for a run that scans its own logs for them. */
  issuedTokens(): { readonly accessToken: string; readonly refreshToken: string };
}

export interface StoredRecord {
  readonly uri: string;
  readonly cid: string;
  readonly value: Record<string, unknown>;
}

const POST = "app.bsky.feed.post";
const TID = /^[234567abcdefghij][234567a-z]{12}$/;
const MAX_POST_BYTES = 3000;
const MAX_POST_GRAPHEMES = 300;
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 2_000_000;
const ACCESS_TOKEN = "bluesky-access-token-canary-1";
const REFRESH_TOKEN = "bluesky-refresh-token-canary-1";

type ArmedCall = MatrixOperation | "upload" | "uploadVideo";

const ROUTES: Readonly<Record<ArmedCall, string>> = {
  upload: "POST /xrpc/com.atproto.repo.uploadBlob",
  uploadVideo: "POST /xrpc/app.bsky.video.uploadVideo",
  commit: "POST /xrpc/com.atproto.repo.createRecord",
  readBack: "GET /xrpc/com.atproto.repo.getRecord",
  delete: "POST /xrpc/com.atproto.repo.deleteRecord",
  edit: "POST /xrpc/com.atproto.repo.putRecord",
};

interface Nonce {
  challenges: number;
  counter: number;
  value: string;
}

interface State {
  readonly now: () => Date;
  readonly settings: SimulatorSettings;
  readonly nonces: Record<"auth" | "pds", Nonce>;
  readonly proofs: Set<string>;
  readonly records: Map<string, StoredRecord>;
  readonly blobs: Map<string, number>;
  /** The pushed requests, newest last: the code grant is checked against the newest. */
  readonly pushed: {
    readonly requestUri: string;
    readonly clientId: string;
    readonly state: string;
    readonly challenge: string;
    readonly redirectUri: string;
    used: boolean;
  }[];
  created: number;
  counter: number;
}

type Request = Parameters<Handler>[0];
type Context = Parameters<Handler>[1];

const fresh = (settings: SimulatorSettings, role: string): Nonce => ({
  challenges: settings.nonces === false ? 0 : (settings.nonceChallenges ?? 1),
  counter: 0,
  value: `${role}-nonce-0`,
});

const fail = (status: number, error: string, headers: Record<string, string> = {}): SimReply => ({
  status,
  headers,
  body: { error },
});

const failing = (state: State, request: Request, status: number, error: string): SimReply =>
  state.settings.echo === true
    ? {
        status,
        body: {
          error,
          request: { path: request.path, headers: request.headers, body: request.body.toString("utf8") },
        },
      }
    : fail(status, error);

// Hands out the nonce in force and leaves it in force, so the retry of one request cannot spoil another's.
function challenge(role: "auth" | "pds", nonce: Nonce): SimReply {
  const headers = { "dpop-nonce": nonce.value };
  if (role === "auth") return fail(400, "use_dpop_nonce", headers);
  return {
    status: 401,
    headers: { ...headers, "www-authenticate": 'DPoP error="use_dpop_nonce"' },
    body: { error: "use_dpop_nonce", message: "Authorization server requires nonce in DPoP proof" },
  };
}

function tokenRefused(state: State, request: Request): SimReply | undefined {
  const { tokens } = state.settings;
  const sent = request.headers.authorization?.replace(/^DPoP /, "") ?? "";
  if (tokens === undefined || tokens.includes(sent)) return undefined;
  return {
    status: 401,
    headers: { "www-authenticate": 'DPoP error="invalid_token"' },
    body: { error: "invalid_token", message: "Malformed token" },
  };
}

// RFC 9449: a proof is checked against the method and URL of the request; a server asking for a nonce refuses before it
// does anything.
function guard(state: State, role: "auth" | "pds", request: Request): SimReply | undefined {
  const nonce = state.nonces[role];
  const proof = request.headers.dpop;
  if (proof === undefined) return fail(role === "pds" ? 401 : 400, "invalid_dpop_proof");
  if (nonce.challenges > 0) {
    // An armed challenge is the one thing that changes the nonce.
    nonce.challenges -= 1;
    nonce.value = `${role}-nonce-${++nonce.counter}`;
    return challenge(role, nonce);
  }
  const base = role === "auth" ? WORLD.issuer : `https://${WORLD.pdsHost}`;
  const verdict = checkDpopProof(proof, {
    method: request.method,
    url: `${base}${request.path}`,
    now: state.now(),
    nonce: nonce.value,
    seen: state.proofs,
  });
  if (verdict === "ok" || (verdict === "use_dpop_nonce" && state.settings.nonces === false))
    return role === "pds" ? tokenRefused(state, request) : undefined;
  return verdict === "use_dpop_nonce" ? challenge(role, nonce) : fail(role === "pds" ? 401 : 400, verdict);
}

const form = (request: Request) => Object.fromEntries(new URLSearchParams(request.body.toString("utf8")));

const claimsOf = (jwt: string | undefined) => claimsOfPart(jwt?.split(".")[1]);

function claimsOfPart(part: string | undefined): Record<string, unknown> | undefined {
  if (part === undefined) return undefined;
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

// RFC 7523: the assertion names the client as issuer and subject and the authorization server as audience, and when the
// client's key set is known (the one it serves) the signature must verify against the key its `kid` names.
function signatureHolds(assertion: string | undefined, jwks: SimulatorSettings["clientJwks"]): boolean {
  if (jwks === undefined) return true;
  const [head = "", body = "", signature = ""] = assertion?.split(".") ?? [];
  const kid = claimsOfPart(head)?.kid;
  const jwk = jwks.keys.find((key) => key.kid === kid);
  if (jwk === undefined) return false;
  const key = createPublicKey({ key: jwk, format: "jwk" });
  return verify(
    "sha256",
    Buffer.from(`${head}.${body}`),
    { key, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
}

const isLocalhostClient = (clientId: string) => clientId.startsWith("http://localhost?");

// atproto.com/specs/oauth, "Localhost Client Development" (read 2026-12-29): the client id's query declares the callback
// addresses, whose path is compared and whose port is not, and the scopes (`atproto` alone when it names none).
function localhostAllows(fields: Record<string, string>): boolean {
  const declared = new URL(fields.client_id ?? "").searchParams;
  const asked = URL.canParse(fields.redirect_uri ?? "") ? new URL(fields.redirect_uri ?? "") : undefined;
  const named = declared.getAll("redirect_uri");
  const callbacks = named.length > 0 ? named : ["http://127.0.0.1/", "http://[::1]/"];
  const scopes = (declared.get("scope") ?? "atproto").split(" ");
  return (
    callbacks.some((one) => {
      const { protocol, hostname, pathname } = new URL(one);
      return asked?.protocol === protocol && asked.hostname === hostname && asked.pathname === pathname;
    }) && (fields.scope ?? "").split(" ").every((scope) => scopes.includes(scope))
  );
}

function clientRefused(state: State, fields: Record<string, string>): SimReply | undefined {
  // A localhost client is public: it has no key, so an assertion from it is refused.
  if (isLocalhostClient(fields.client_id ?? ""))
    return fields.client_assertion === undefined ? undefined : fail(401, "invalid_client");
  const claims = claimsOf(fields.client_assertion);
  const sound =
    fields.client_assertion_type === "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" &&
    claims?.iss === fields.client_id &&
    claims?.sub === fields.client_id &&
    claims?.aud === WORLD.issuer &&
    typeof claims?.jti === "string" &&
    signatureHolds(fields.client_assertion, state.settings.clientJwks);
  return sound ? undefined : fail(401, "invalid_client");
}

// PKCE (RFC 7636) and the redirect address (RFC 6749 section 4.1.3) of the code grant are the ones the pushed request named.
function codeRefused(state: State, fields: Record<string, string>): SimReply | undefined {
  const pushed = state.pushed.at(-1);
  if (pushed === undefined || fields.grant_type !== "authorization_code") return undefined;
  const holds =
    pkceMatches(fields.code_verifier ?? "", pushed.challenge) && fields.redirect_uri === pushed.redirectUri;
  return holds ? undefined : fail(400, "invalid_grant");
}

const document = (state: State): Record<string, Handler> => ({
  "GET /.well-known/atproto-did": () =>
    state.settings.wellKnown === false
      ? { status: 404, body: "" }
      : {
          status: 200,
          headers: { "content-type": "text/plain" },
          body: state.settings.handleDid ?? WORLD.did,
        },
  "GET /:did": (request) => {
    if (request.params.did !== WORLD.did) return fail(404, "NotFound");
    const alsoKnownAs = state.settings.claimsHandle === false ? [] : [`at://${WORLD.handle}`];
    return { status: 200, body: didDocument(WORLD.did, alsoKnownAs) };
  },
  "GET /.well-known/did.json": () => ({ status: 200, body: didDocument(WORLD.didWeb, []) }),
  "GET /.well-known/oauth-protected-resource": () => ({
    status: 200,
    body: {
      resource: state.settings.resource ?? `https://${WORLD.pdsHost}`,
      authorization_servers: [state.settings.resourceIssuer ?? WORLD.issuer],
    },
  }),
  "GET /.well-known/oauth-authorization-server": () => ({
    status: 200,
    body: {
      issuer: state.settings.metadataIssuer ?? WORLD.issuer,
      token_endpoint: `${state.settings.endpoints === "http" ? "http://auth.example" : WORLD.issuer}/oauth/token`,
      pushed_authorization_request_endpoint: `${WORLD.issuer}/oauth/par`,
      authorization_endpoint: `${WORLD.issuer}/oauth/authorize`,
      require_pushed_authorization_requests: true,
      authorization_response_iss_parameter_supported: true,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: state.settings.authServer === "no_s256" ? [] : ["S256"],
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      token_endpoint_auth_signing_alg_values_supported: ["ES256"],
      dpop_signing_alg_values_supported: ["ES256"],
      scopes_supported: ["atproto", "transition:generic"],
      client_id_metadata_document_supported: true,
    },
  }),
});

const didDocument = (id: string, alsoKnownAs: string[]) => ({
  id,
  alsoKnownAs,
  service: [
    {
      id: "#atproto_pds",
      type: "AtprotoPersonalDataServer",
      serviceEndpoint: `https://${WORLD.pdsHost}`,
    },
  ],
});

// The browser's step: the pushed request is found by its `request_uri` and the browser goes back to the redirect address
// with `code`, `state` and `iss` (atproto.com/specs/oauth, "Summary of Authorization Flow", read 2026-11-29). The atproto
// page does not say how an unknown or reused request URI is answered; RFC 9126 section 4 (read 2026-11-29) says a request
// URI is used once, so such a request is refused as `invalid_request` (RFC 9126 section 2.3) and never redirected. VERIFY
// against a real authorization server.
const authorize =
  (state: State): Handler =>
  (request) => {
    const pushed = state.pushed.find((entry) => entry.requestUri === request.query.get("request_uri"));
    if (pushed === undefined || pushed.used || pushed.clientId !== request.query.get("client_id")) {
      return fail(400, "invalid_request");
    }
    pushed.used = true;
    const back = new URL(pushed.redirectUri);
    back.searchParams.set("code", `bluesky-code-${++state.counter}`);
    back.searchParams.set("state", pushed.state);
    back.searchParams.set("iss", WORLD.issuer);
    return { status: 302, headers: { location: back.href } };
  };

const authorizationServer = (state: State): Record<string, Handler> => ({
  "POST /oauth/par": (request) => {
    const fields = form(request);
    const refused = guard(state, "auth", request) ?? clientRefused(state, fields);
    if (refused) return refused;
    const valid =
      fields.response_type === "code" &&
      fields.code_challenge_method === "S256" &&
      Boolean(fields.code_challenge) &&
      fields.scope?.split(" ").includes("atproto") === true;
    if (!valid) return fail(400, "invalid_request");
    if (isLocalhostClient(fields.client_id ?? "") && !localhostAllows(fields))
      return fail(400, "invalid_request");
    const requestUri = `urn:ietf:params:oauth:request_uri:req-${++state.counter}`;
    state.pushed.push({
      requestUri,
      clientId: fields.client_id ?? "",
      state: fields.state ?? "",
      challenge: fields.code_challenge ?? "",
      redirectUri: fields.redirect_uri ?? "",
      used: false,
    });
    return { status: 201, body: { request_uri: requestUri, expires_in: 90 } };
  },
  "GET /oauth/authorize": authorize(state),
  "POST /oauth/token": (request) => {
    const fields = form(request);
    const refused =
      guard(state, "auth", request) ?? clientRefused(state, fields) ?? codeRefused(state, fields);
    if (refused) return refused;
    if (fields.grant_type === "refresh_token" && state.settings.refreshStatus !== undefined) {
      const { refreshStatus, refreshError } = state.settings;
      if (refreshError === null) return { status: refreshStatus };
      return failing(state, request, refreshStatus, refreshError ?? "invalid_grant");
    }
    if (fields.grant_type !== "refresh_token" && fields.grant_type !== "authorization_code") {
      return fail(400, "unsupported_grant_type");
    }
    return {
      status: 200,
      headers: { "dpop-nonce": state.nonces.auth.value, "cache-control": "no-store" },
      body: {
        access_token: ACCESS_TOKEN,
        refresh_token: REFRESH_TOKEN,
        token_type: "DPoP",
        expires_in: 1800,
        scope: state.settings.scope ?? "atproto transition:generic",
        sub: state.settings.sub ?? WORLD.did,
      },
    };
  },
});

const cidOf = (text: string) => `bafyrei${createHash("sha256").update(text).digest("hex").slice(0, 40)}`;
const uriOf = (rkey: string) => `at://${WORLD.did}/${POST}/${rkey}`;

const jsonBody = (request: Request): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(request.body.toString("utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const graphemes = (text: string) =>
  [...new Intl.Segmenter("und", { granularity: "grapheme" }).segment(text)].length;

// app.bsky.feed.post: 3000 bytes and 300 graphemes of text, at most four images each with a blob that was uploaded.
function invalidPost(state: State, record: Record<string, unknown>): string | undefined {
  const text = record.text;
  if (typeof text !== "string" || typeof record.createdAt !== "string")
    return "the record has no text or createdAt";
  if (Buffer.byteLength(text) > MAX_POST_BYTES || graphemes(text) > MAX_POST_GRAPHEMES)
    return "the text is too long";
  type Blob = { ref?: { $link?: string } } | undefined;
  const embed = record.embed as
    | { images?: { image?: Blob }[]; video?: Blob; external?: { thumb?: Blob } }
    | undefined;
  const images = embed?.images ?? [];
  if (images.length > MAX_IMAGES) return "too many images";
  const thumb = embed?.external?.thumb;
  const blobs = [
    ...images.map((one) => one.image),
    ...(embed?.video ? [embed.video] : []),
    ...(thumb ? [thumb] : []),
  ];
  const unknownBlob = blobs.some((one) => !state.blobs.has(one?.ref?.$link ?? ""));
  return unknownBlob ? "a blob was never uploaded" : undefined;
}

// The commit a repository write made.
function commitAt(state: State): { cid: string; rev: string } {
  const rev = `simulator-rev-${++state.counter}`;
  return { cid: cidOf(rev), rev };
}

function createRecord(state: State, request: Request, context: Context): SimReply {
  const refused = guard(state, "pds", request);
  if (refused) return refused;
  state.created += 1;
  const body = jsonBody(request);
  const { rkey, record, repo, collection } = body ?? {};
  const valid =
    repo === WORLD.did &&
    collection === POST &&
    typeof rkey === "string" &&
    TID.test(rkey) &&
    typeof record === "object";
  const problem = valid ? invalidPost(state, record as Record<string, unknown>) : "the request is not valid";
  if (problem !== undefined || typeof rkey !== "string")
    return failing(state, request, 400, "InvalidRequest");
  if (state.records.has(rkey) && state.settings.duplicateRkey === "error") {
    // The body an XRPC server gives any error it did not map.
    return { status: 500, body: { error: "InternalServerError", message: "Internal Server Error" } };
  }
  const value = record as Record<string, unknown>;
  const stored = { uri: uriOf(rkey), cid: cidOf(JSON.stringify(value)), value };
  state.records.set(rkey, stored);
  context.effect();
  const body200 = { uri: stored.uri, cid: stored.cid, commit: commitAt(state), validationStatus: "valid" };
  return { status: 200, body: body200 };
}

// The account's own profile (app.bsky.actor.profile, key `self`), its picture as a blob reference.
function profileOf(cid: string): SimReply {
  const avatar = { $type: "blob", ref: { $link: cid }, mimeType: "image/jpeg", size: 1024 };
  const uri = `at://${WORLD.did}/app.bsky.actor.profile/self`;
  return { status: 200, body: { uri, cid, value: { $type: "app.bsky.actor.profile", avatar } } };
}

function getRecord(state: State, request: Request): SimReply {
  const refused = guard(state, "pds", request);
  if (refused) return refused;
  const rkey = request.query.get("rkey") ?? "";
  const profile = request.query.get("collection") === "app.bsky.actor.profile" && rkey === "self";
  const { avatar } = state.settings;
  if (profile && avatar !== undefined && request.query.get("repo") === WORLD.did) return profileOf(avatar);
  const known = request.query.get("repo") === WORLD.did && request.query.get("collection") === POST;
  const found = known ? state.records.get(rkey) : undefined;
  return found === undefined ? fail(400, "RecordNotFound") : { status: 200, body: found };
}

function deleteRecord(state: State, request: Request, context: Context): SimReply {
  const refused = guard(state, "pds", request);
  if (refused) return refused;
  const { rkey } = jsonBody(request) ?? {};
  if (typeof rkey !== "string" || !state.records.delete(rkey)) return { status: 200, body: {} };
  context.effect();
  return { status: 200, body: { commit: commitAt(state) } };
}

function uploadBlob(state: State, request: Request): SimReply {
  const refused = guard(state, "pds", request);
  if (refused) return refused;
  const mimeType = request.headers["content-type"] ?? "";
  if (!mimeType.startsWith("image/") || request.body.length === 0) return fail(400, "InvalidRequest");
  if (request.body.length > MAX_IMAGE_BYTES) return fail(413, "PayloadTooLarge");
  const cid = cidOf(request.body.toString("base64"));
  state.blobs.set(cid, request.body.length);
  return {
    status: 200,
    body: { blob: { $type: "blob", ref: { $link: cid }, mimeType, size: request.body.length } },
  };
}

const answerTo = (fault: MatrixFault) => {
  if (fault.kind !== "respond") return fault;
  return {
    kind: "respond" as const,
    status: fault.status,
    body: {
      error: fault.providerCode ?? "InternalServerError",
      ...(fault.echoId === undefined ? {} : { id: fault.echoId }),
    },
    ...(fault.retryAfter === undefined ? {} : { headers: { "retry-after": fault.retryAfter } }),
    ...(fault.afterEffect === undefined ? {} : { afterEffect: fault.afterEffect }),
  };
};

const storedPost = ({ uri, value }: StoredRecord): StoredPost & { embed?: string } => {
  const reply = value.reply as { parent?: { uri?: string } } | undefined;
  const embed = value.embed as { $type?: string } | undefined;
  return {
    externalId: uri,
    text: String(value.text),
    ...(embed?.$type === undefined ? {} : { embed: embed.$type }),
    ...(reply?.parent?.uri === undefined ? {} : { replyToExternalId: reply.parent.uri }),
  };
};

export async function startBlueskySimulator(options: BlueskySimulatorOptions): Promise<BlueskySimulator> {
  const { now, maxBodyBytes, ...settings } = options;
  const state: State = {
    now,
    settings,
    nonces: { auth: fresh(settings, "auth"), pds: fresh(settings, "pds") },
    proofs: new Set(),
    pushed: [],
    records: new Map(),
    blobs: new Map(),
    created: 0,
    counter: 0,
  };
  const routes = {
    ...document(state),
    ...authorizationServer(state),
    [ROUTES.commit]: (request, context) => createRecord(state, request, context),
    [ROUTES.readBack]: (request) => getRecord(state, request),
    [ROUTES.delete]: (request, context) => deleteRecord(state, request, context),
    [ROUTES.upload]: (request) => uploadBlob(state, request),
    ...videoRoutes(state.blobs, (request) => guard(state, "pds", request)),
    // A hosted PDS hands this one on to its sign-in server, which takes no DPoP token
    // (https://github.com/bluesky-social/atproto/discussions/3528, the maintainer's answer of 2025-02-13, read
    // 2027-01-01). VERIFY: no live recording of it.
    "GET /xrpc/com.atproto.server.getSession": (request) =>
      guard(state, "pds", request) ?? {
        status: 400,
        body: { error: "InvalidRequest", message: "DPoP requests cannot be proxied" },
      },
  } satisfies Record<string, Handler>;
  const simulator = await startSimulator(routes, { maxBodyBytes });
  return {
    ...simulator,
    issuedTokens: () => ({ accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN }),
    arm(operation, fault): void {
      // The matrix plays "the post is not there" as a 404 on a delete: here that post is really gone, so the read that
      // follows a 404 on a delete finds it gone too.
      if (operation === "delete" && fault.kind === "respond" && fault.status === 404) state.records.clear();
      simulator.faults.failNext(ROUTES[operation], answerTo(fault));
    },
    stored: () => [...state.records.values()].map(storedPost),
    created: () => state.created,
    records: () => state.records,
    rotateNonce(role): void {
      const nonce = state.nonces[role];
      nonce.value = `${role}-nonce-${++nonce.counter}`;
    },
  };
}
