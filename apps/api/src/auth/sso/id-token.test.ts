import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { type IdTokenCheck, verifyIdToken, verifyProviderIdToken } from "./id-token.js";
import { type SsoReason, SsoRefusal } from "./refusal.js";

const NOW = 1_800_000_000_000;
const ISSUER = "https://idp.fixture.example";
const CLIENT = "client-fixture-1";
const NONCE = "nonce-fixture-1";
const seconds = (ms: number) => Math.floor(ms / 1000);

interface Keys {
  signer: CryptoKey;
  other: CryptoKey;
  jwk: JWK;
}
let keys: Keys;

beforeAll(async () => {
  const main = await generateKeyPair("ES256");
  const other = await generateKeyPair("ES256");
  keys = {
    signer: main.privateKey,
    other: other.privateKey,
    jwk: { ...(await exportJWK(main.publicKey)), kid: "k1", alg: "ES256", use: "sig" },
  };
});

const check = (): IdTokenCheck => ({
  issuer: ISSUER,
  clientId: CLIENT,
  nonce: NONCE,
  keys: createLocalJWKSet({ keys: [keys.jwk] }),
  now: () => NOW,
});

type Claims = Record<string, unknown>;
const good = (): Claims => ({
  iss: ISSUER,
  sub: "subject-1",
  aud: CLIENT,
  exp: seconds(NOW) + 600,
  iat: seconds(NOW),
  nonce: NONCE,
  email: "a@home.example.test",
  email_verified: true,
});

async function sign(claims: Claims, key: CryptoKey = keys.signer): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ alg: "ES256", kid: "k1" }).sign(key);
}

// An unsecured token: header {"alg":"none"}, no signature part.
const unsecured = (claims: Claims): string =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.`;

async function refusalOf(token: string): Promise<SsoReason | undefined> {
  try {
    await verifyIdToken(token, check());
  } catch (error) {
    return error instanceof SsoRefusal ? error.reason : undefined;
  }
  return undefined;
}

describe("the id token of a company sign-in", () => {
  it("is accepted when every claim is right, and gives back the claims", async () => {
    const claims = await verifyIdToken(await sign(good()), check());
    expect([claims.sub, claims.email, claims.nonce]).toEqual(["subject-1", "a@home.example.test", NONCE]);
  });

  it("is accepted with a list of audiences that names the client and an azp that is the client", async () => {
    const token = await sign({ ...good(), aud: [CLIENT, "another"], azp: CLIENT });
    await expect(verifyIdToken(token, check())).resolves.toMatchObject({ sub: "subject-1" });
  });

  it("is accepted with a list of audiences that names the client and no azp", async () => {
    const token = await sign({ ...good(), aud: [CLIENT, "another"] });
    await expect(verifyIdToken(token, check())).resolves.toMatchObject({ sub: "subject-1" });
  });

  const CASES: [string, () => Promise<string>, SsoReason][] = [
    ["another issuer", () => sign({ ...good(), iss: "https://evil.fixture.example" }), "wrong_issuer"],
    ["no issuer", () => sign({ ...good(), iss: undefined }), "wrong_issuer"],
    ["another audience", () => sign({ ...good(), aud: "someone-else" }), "wrong_audience"],
    ["a list of audiences without the client", () => sign({ ...good(), aud: ["a", "b"] }), "wrong_audience"],
    [
      "an azp that is not the client",
      () => sign({ ...good(), aud: [CLIENT, "x"], azp: "x" }),
      "wrong_authorized_party",
    ],
    ["an expiry in the past", () => sign({ ...good(), exp: seconds(NOW) - 1 }), "expired"],
    ["an expiry equal to now", () => sign({ ...good(), exp: seconds(NOW) }), "expired"],
    ["no expiry", () => sign({ ...good(), exp: undefined }), "expired"],
    ["no nonce", () => sign({ ...good(), nonce: undefined }), "nonce_missing"],
    ["another nonce", () => sign({ ...good(), nonce: "replayed-nonce" }), "nonce_mismatch"],
    ["no subject", () => sign({ ...good(), sub: undefined }), "subject_missing"],
    ["an empty subject", () => sign({ ...good(), sub: "" }), "subject_missing"],
    ["a signature by another key", () => sign(good(), keys.other), "bad_signature"],
    ["alg none", async () => unsecured(good()), "alg_not_allowed"],
    [
      "a symmetric algorithm keyed with the public key",
      async () =>
        new SignJWT(good())
          .setProtectedHeader({ alg: "HS256", kid: "k1" })
          .sign(new TextEncoder().encode(JSON.stringify(keys.jwk))),
      "alg_not_allowed",
    ],
  ];

  it.each(CASES)("is refused with %s", async (_title, make, reason) => {
    expect(await refusalOf(await make())).toBe(reason);
  });
});

describe("the id token of a company sign-in: tampering and time", () => {
  it("is refused when its payload was altered after signing", async () => {
    const [head, , signature] = (await sign(good())).split(".");
    const forged = Buffer.from(JSON.stringify({ ...good(), sub: "admin" })).toString("base64url");
    expect(await refusalOf(`${head}.${forged}.${signature}`)).toBe("bad_signature");
  });

  it("reads the provider's keys through the fetch it is handed, and nowhere else", async () => {
    const asked: string[] = [];
    const served: typeof fetch = async (input) => {
      asked.push(String(input));
      return new Response(JSON.stringify({ keys: [keys.jwk] }), { status: 200 });
    };
    const { keys: _unused, ...rest } = check();
    const claims = await verifyProviderIdToken(await sign(good()), {
      ...rest,
      jwksUri: "https://idp.fixture.example/keys-one",
      fetch: served,
    });
    expect([claims.sub, asked]).toEqual(["subject-1", ["https://idp.fixture.example/keys-one"]]);
  });

  it("is judged by the injected clock, not the machine's", async () => {
    const token = await sign({ ...good(), exp: seconds(NOW) + 60 });
    const late = { ...check(), now: () => NOW + 61_000 };
    await expect(verifyIdToken(token, late)).rejects.toMatchObject({ reason: "expired" });
  });
});
