import { createHash, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";

// A provider built from OpenID Connect Core 1.0 and Discovery 1.0 and RFC 9207, answering through a fetch the app is
// handed in place of the network: discovery, the key set, the token endpoint and user info.
export const SIM_ISSUER = "https://idp.fixture.example";
export const SIM_CLIENT_ID = "client-fixture-1";
export const SIM_CLIENT_SECRET = "sso-client-secret-fixture-1";

export interface Grant {
  readonly sub: string;
  readonly email: string;
  /** Claims that replace or add to the id token's own; a value of `undefined` removes the claim. */
  readonly claims?: Record<string, unknown>;
  /** Signs with a key the key set does not hold. */
  readonly foreignKey?: boolean;
  /** An unsecured token instead of a signed one. */
  readonly unsecured?: boolean;
  readonly refreshToken?: string;
  /** The token answer carries an access token and no id token. */
  readonly noIdToken?: boolean;
}

interface Issued {
  readonly grant: Grant;
  readonly nonce: string | undefined;
  readonly challenge: string | undefined;
  readonly redirectUri: string;
}

export class OidcSim {
  readonly seen: { url: string; method: string; body: string }[] = [];
  /** Answers of the token endpoint for a refresh token; the default is a fresh answer. */
  refresh = new Map<string, { status: number; body: Record<string, unknown> }>();
  advertiseIssuer = true;
  documentIssuer = SIM_ISSUER;
  private readonly issued = new Map<string, Issued>();
  private signer!: CryptoKey;
  private stranger!: CryptoKey;
  private jwk!: JWK;
  now = () => Date.now();

  async ready(): Promise<this> {
    const main = await generateKeyPair("ES256");
    const other = await generateKeyPair("ES256");
    this.signer = main.privateKey;
    this.stranger = other.privateKey;
    this.jwk = { ...(await exportJWK(main.publicKey)), kid: "sim-1", alg: "ES256", use: "sig" };
    return this;
  }

  /** The browser's visit to the authorization endpoint: the query the provider sends the browser back with. */
  authorize(url: URL, grant: Grant): Record<string, string> {
    const code = `code-${randomUUID()}`;
    this.issued.set(code, {
      grant,
      nonce: url.searchParams.get("nonce") ?? undefined,
      challenge: url.searchParams.get("code_challenge") ?? undefined,
      redirectUri: url.searchParams.get("redirect_uri") ?? "",
    });
    return {
      code,
      state: url.searchParams.get("state") ?? "",
      ...(this.advertiseIssuer ? { iss: SIM_ISSUER } : {}),
    };
  }

  private async idToken(issued: Issued): Promise<string> {
    const nowSeconds = Math.floor(this.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: SIM_ISSUER,
      sub: issued.grant.sub,
      aud: SIM_CLIENT_ID,
      iat: nowSeconds,
      exp: nowSeconds + 600,
      nonce: issued.nonce,
      email: issued.grant.email,
      email_verified: true,
      ...issued.grant.claims,
    };
    if (issued.grant.unsecured) {
      const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      return `${part({ alg: "none" })}.${part(claims)}.`;
    }
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "ES256", kid: "sim-1" })
      .sign(issued.grant.foreignKey ? this.stranger : this.signer);
  }

  private json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  private async token(params: URLSearchParams): Promise<Response> {
    if (params.get("grant_type") === "refresh_token") {
      const planned = this.refresh.get(params.get("refresh_token") ?? "");
      return planned
        ? this.json(planned.status, planned.body)
        : this.json(200, { access_token: "at", token_type: "Bearer" });
    }
    const issued = this.issued.get(params.get("code") ?? "");
    this.issued.delete(params.get("code") ?? "");
    const verifier = params.get("code_verifier");
    const proved =
      issued?.challenge !== undefined &&
      verifier !== null &&
      createHash("sha256").update(verifier).digest("base64url") === issued.challenge;
    if (!issued || !proved || params.get("redirect_uri") !== issued.redirectUri) {
      return this.json(400, { error: "invalid_grant" });
    }
    return this.json(200, {
      access_token: "access-token-fixture",
      token_type: "Bearer",
      ...(issued.grant.noIdToken ? {} : { id_token: await this.idToken(issued) }),
      ...(issued.grant.refreshToken ? { refresh_token: issued.grant.refreshToken } : {}),
    });
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === "string" ? init.body : "";
    this.seen.push({ url: url.href, method: init?.method ?? "GET", body });
    switch (url.pathname) {
      case "/.well-known/openid-configuration":
        return this.json(200, {
          issuer: this.documentIssuer,
          authorization_endpoint: `${SIM_ISSUER}/authorize`,
          token_endpoint: `${SIM_ISSUER}/token`,
          jwks_uri: `${SIM_ISSUER}/keys`,
          userinfo_endpoint: `${SIM_ISSUER}/userinfo`,
          authorization_response_iss_parameter_supported: this.advertiseIssuer,
          id_token_signing_alg_values_supported: ["ES256"],
        });
      case "/keys":
        return this.json(200, { keys: [this.jwk] });
      case "/token":
        return this.token(new URLSearchParams(body));
      default:
        return this.json(404, { error: "not_found" });
    }
  };
}
