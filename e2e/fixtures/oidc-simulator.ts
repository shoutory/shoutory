// A company identity provider for the e2e stack, built from OpenID Connect Core 1.0 (authorization code flow with PKCE),
// Discovery 1.0 and RFC 9207 (the `iss` parameter on the authorization answer). It runs inside the simulators container
// behind the https host the plan names, so the issuer is that host's address. It reads the plan's names and imports
// nothing else from the repository, so the bundle stays small.
import {
  createHash,
  createSign,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { APP_HOST, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_HOST, OIDC_PERSON } from "./simulators-plan";

const ISSUER = `https://${OIDC_HOST}`;
const CALLBACK_PATH = "/api/auth/callback/sso";
const KEY_ID = "e2e-1";
const MAX_BODY_BYTES = 16_384;
const TOKEN_LIFETIME_SECONDS = 600;

interface Pending {
  readonly nonce: string;
  readonly challenge: string;
  readonly redirectUri: string;
}

interface Provider {
  readonly privateKey: KeyObject;
  readonly jwk: Record<string, unknown>;
  readonly pending: Map<string, Pending>;
}

const DOCUMENT = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
  response_types_supported: ["code"],
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["ES256"],
  scopes_supported: ["openid", "email", "profile"],
  token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
  code_challenge_methods_supported: ["S256"],
  authorization_response_iss_parameter_supported: true,
};

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const same = (a: string, b: string) => {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
};

function reply(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return new URLSearchParams();
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function clientOf(request: IncomingMessage, form: URLSearchParams): { id: string; secret: string } {
  const basic = /^Basic (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  if (basic === undefined)
    return { id: form.get("client_id") ?? "", secret: form.get("client_secret") ?? "" };
  const [id = "", secret = ""] = Buffer.from(basic, "base64").toString("utf8").split(":");
  return { id: decodeURIComponent(id), secret: decodeURIComponent(secret) };
}

function idToken(provider: Provider, nonce: string): string {
  const issuedAt = Math.floor(Date.now() / 1000);
  const head = part({ alg: "ES256", typ: "JWT", kid: KEY_ID });
  const claims = part({
    iss: ISSUER,
    sub: OIDC_PERSON.sub,
    aud: OIDC_CLIENT_ID,
    iat: issuedAt,
    exp: issuedAt + TOKEN_LIFETIME_SECONDS,
    nonce,
    email: OIDC_PERSON.email,
    email_verified: true,
  });
  const signature = createSign("sha256")
    .update(`${head}.${claims}`)
    .sign({ key: provider.privateKey, dsaEncoding: "ieee-p1363" });
  return `${head}.${claims}.${signature.toString("base64url")}`;
}

function redirectOf(query: URLSearchParams): URL | null {
  const raw = query.get("redirect_uri") ?? "";
  const redirect = URL.canParse(raw) ? new URL(raw) : null;
  return redirect?.hostname === APP_HOST && redirect.pathname === CALLBACK_PATH ? redirect : null;
}

// The person is already signed in at the provider, so the authorization endpoint answers at once with the code.
function authorize(provider: Provider, url: URL, response: ServerResponse) {
  const query = url.searchParams;
  const redirect = redirectOf(query);
  const valid =
    query.get("response_type") === "code" &&
    query.get("client_id") === OIDC_CLIENT_ID &&
    (query.get("scope") ?? "").split(" ").includes("openid") &&
    query.get("code_challenge_method") === "S256";
  if (!valid || redirect === null) return reply(response, 400, { error: "invalid_request" });
  const code = `code-${randomUUID()}`;
  provider.pending.set(code, {
    nonce: query.get("nonce") ?? "",
    challenge: query.get("code_challenge") ?? "",
    redirectUri: redirect.href,
  });
  redirect.searchParams.set("code", code);
  redirect.searchParams.set("state", query.get("state") ?? "");
  redirect.searchParams.set("iss", ISSUER);
  response.writeHead(302, { location: redirect.href, "cache-control": "no-store" }).end();
}

async function token(provider: Provider, request: IncomingMessage, response: ServerResponse) {
  const form = await readForm(request);
  const client = clientOf(request, form);
  const code = form.get("code") ?? "";
  const issued = provider.pending.get(code);
  provider.pending.delete(code);
  if (!same(client.id, OIDC_CLIENT_ID) || !same(client.secret, OIDC_CLIENT_SECRET)) {
    return reply(response, 401, { error: "invalid_client" });
  }
  const proof = createHash("sha256")
    .update(form.get("code_verifier") ?? "")
    .digest("base64url");
  const proved = issued !== undefined && same(proof, issued.challenge);
  const exact =
    form.get("grant_type") === "authorization_code" && form.get("redirect_uri") === issued?.redirectUri;
  if (!proved || !exact) return reply(response, 400, { error: "invalid_grant" });
  return reply(response, 200, {
    access_token: `access-${randomUUID()}`,
    token_type: "Bearer",
    expires_in: TOKEN_LIFETIME_SECONDS,
    id_token: idToken(provider, issued.nonce),
  });
}

function route(provider: Provider, request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url ?? "/", ISSUER);
  const name = `${request.method} ${url.pathname}`;
  if (name === "GET /.well-known/openid-configuration") return reply(response, 200, DOCUMENT);
  if (name === "GET /jwks") return reply(response, 200, { keys: [provider.jwk] });
  if (name === "GET /authorize") return authorize(provider, url, response);
  if (name === "POST /token") {
    token(provider, request, response).catch(() =>
      response.headersSent ? response.destroy() : reply(response, 500, {}),
    );
    return;
  }
  reply(response, 404, { error: "not_found" });
}

export function startOidcSimulator(): Promise<{ url: string }> {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const provider: Provider = {
    privateKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid: KEY_ID, alg: "ES256", use: "sig" },
    pending: new Map(),
  };
  const server = createServer((request, response) => route(provider, request, response));
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` });
    }),
  );
}
