import { createPrivateKey, createPublicKey, type KeyObject, sign, verify } from "node:crypto";

export const AUDIT_SIGNATURE_ALG = "ed25519";

export type AuditEnv = Readonly<Record<string, string | undefined>>;

// The key ids are the ones of the key encryption keys: lower-case letters, digits and hyphens.
const KEY_ID = /^[a-z0-9-]{1,32}$/;
const SIGNING_KEY = "SHOUTORY_AUDIT_SIGNING_KEY";
const SIGNING_KEY_ID = "SHOUTORY_AUDIT_SIGNING_KEY_ID";
const PUBLIC_PREFIX = "SHOUTORY_AUDIT_PUBLIC_KEY_";
const PUBLIC_SUFFIX = /^[A-Za-z0-9_-]{1,32}$/;
// An Ed25519 private key is a PKCS#8 document that wraps a 32-byte seed; a public key is an SPKI document.
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const SEED_BYTES = 32;

/** A refusal that names the variable and never carries its value. */
export class AuditKeyError extends Error {
  constructor(
    readonly variable: string,
    message: string,
  ) {
    super(message);
    this.name = "AuditKeyError";
  }
}

/** Signs with the one private key of the instance; the key lives in a private field and never in a generated view. */
export class AuditSigner {
  readonly #key: KeyObject;
  constructor(
    readonly keyId: string,
    key: KeyObject,
  ) {
    this.#key = key;
  }

  sign(message: Buffer): Buffer {
    return sign(null, message, this.#key);
  }

  publicKey(): KeyObject {
    return createPublicKey(this.#key);
  }

  toJSON(): { keyId: string } {
    return { keyId: this.keyId };
  }
}

export interface AuditKeys {
  readonly signer: AuditSigner | undefined;
  /** The public keys by key id: the configured ones, and the public half of the signing key. */
  readonly publicKeys: ReadonlyMap<string, KeyObject>;
}

function decode(variable: string, value: string, prefix: Buffer, total: number): Buffer {
  const bytes = Buffer.from(value, "base64");
  if (
    bytes.length !== total ||
    bytes.toString("base64") !== value ||
    !bytes.subarray(0, prefix.length).equals(prefix)
  ) {
    throw new AuditKeyError(variable, `${variable} must be base64 of an Ed25519 key document`);
  }
  return bytes;
}

// The seed must differ from every other secret of the instance, so one leak does not expose two.
function assertDistinct(env: AuditEnv, text: string, seed: Buffer): void {
  for (const [name, other] of Object.entries(env)) {
    const secret = name === "SHOUTORY_HMAC_PEPPER" || name === "SHOUTORY_SESSION_SECRET";
    const kek = name.startsWith("SHOUTORY_KEK_");
    if (!other || !(secret || kek)) continue;
    if (other === text || (kek && Buffer.from(other, "base64").equals(seed))) {
      throw new AuditKeyError(
        SIGNING_KEY,
        `${SIGNING_KEY} repeats the value of ${name}; every secret must differ`,
      );
    }
  }
}

function parseSigner(env: AuditEnv): AuditSigner | undefined {
  const text = env[SIGNING_KEY];
  const keyId = env[SIGNING_KEY_ID];
  if (text === undefined && keyId === undefined) return undefined;
  if (!text) throw new AuditKeyError(SIGNING_KEY, `${SIGNING_KEY} is required with ${SIGNING_KEY_ID}`);
  if (!keyId || !KEY_ID.test(keyId)) {
    throw new AuditKeyError(
      SIGNING_KEY_ID,
      `${SIGNING_KEY_ID} must be 1 to 32 lower-case letters, digits or hyphens`,
    );
  }
  const der = decode(SIGNING_KEY, text, PKCS8_PREFIX, PKCS8_PREFIX.length + SEED_BYTES);
  const seed = der.subarray(PKCS8_PREFIX.length);
  if (seed.every((byte) => byte === 0))
    throw new AuditKeyError(SIGNING_KEY, `${SIGNING_KEY} must not be all zero`);
  assertDistinct(env, text, seed);
  return new AuditSigner(keyId, createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
}

function parsePublicKeys(env: AuditEnv, variables: Map<string, string>): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  for (const [variable, value] of Object.entries(env)) {
    if (!variable.startsWith(PUBLIC_PREFIX) || value === undefined) continue;
    if (!PUBLIC_SUFFIX.test(variable.slice(PUBLIC_PREFIX.length))) {
      throw new AuditKeyError(variable, `${variable} has a key id outside the id alphabet`);
    }
    const der = decode(variable, value, SPKI_PREFIX, SPKI_PREFIX.length + SEED_BYTES);
    const id = variable.slice(PUBLIC_PREFIX.length).toLowerCase().replaceAll("_", "-");
    keys.set(id, createPublicKey({ key: der, format: "der", type: "spki" }));
    variables.set(id, variable);
  }
  return keys;
}

const spki = (key: KeyObject): Buffer => key.export({ type: "spki", format: "der" });

/** Reads the signing key and the public keys; no signing key is a valid instance (days stay unsigned). */
export function parseAuditKeys(env: AuditEnv): AuditKeys {
  const signer = parseSigner(env);
  const variables = new Map<string, string>();
  const publicKeys = parsePublicKeys(env, variables);
  const configured = signer && publicKeys.get(signer.keyId);
  // One id names one key: a public key under the signing key's id must be its own public half.
  if (signer && configured && !spki(configured).equals(spki(signer.publicKey()))) {
    const variable = variables.get(signer.keyId) ?? PUBLIC_PREFIX;
    throw new AuditKeyError(variable, `${variable} names the signing key's id with a different key`);
  }
  if (signer && !configured) publicKeys.set(signer.keyId, signer.publicKey());
  return { signer, publicKeys };
}

export interface HeadFacts {
  /** The workspace id, or `instance` for the instance chain. */
  readonly chain: string;
  readonly day: string;
  readonly headHashHex: string;
  readonly keyId: string;
}

/** The signed bytes: a fixed label first, so a signature made for this purpose is good for no other. */
export function headMessage(facts: HeadFacts): Buffer {
  const lines = [
    "shoutory.audit.head.v1",
    facts.chain,
    facts.day,
    facts.headHashHex,
    AUDIT_SIGNATURE_ALG,
    facts.keyId,
  ];
  return Buffer.from(lines.join("\n"), "utf8");
}

export const INSTANCE_CHAIN = "instance";

export const HEAD_OBJECT_FOLDER = "audit-heads/";

/** One object per chain and day, outside the database; the day comes first, so one day's objects share a folder. */
export function headObjectKey(chain: string, day: string): string {
  return `${HEAD_OBJECT_FOLDER}${day}/${chain}.json`;
}

const HEAD_OBJECT_KEY = /^audit-heads\/(\d{4}-\d{2}-\d{2})\/([A-Za-z0-9-]+)\.json$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether the text is a lower-case UUID, the form of every workspace and user id. */
export const isUuid = (text: string): boolean => UUID.test(text);

/** The chain and day a head object key names, or nothing for any other key; a chain is a workspace id or the instance. */
export function parseHeadObjectKey(
  key: string,
): { readonly chain: string; readonly day: string } | undefined {
  const found = HEAD_OBJECT_KEY.exec(key);
  const [, day, chain] = found ?? [];
  if (day === undefined || chain === undefined) return undefined;
  return chain === INSTANCE_CHAIN || isUuid(chain) ? { day, chain } : undefined;
}

/** The exact bytes of the head object: the same facts and signature always give the same text. */
export function headObjectBody(facts: HeadFacts, signature: Buffer): string {
  return JSON.stringify({
    v: 1,
    chain: facts.chain,
    day: facts.day,
    head_hash: facts.headHashHex,
    alg: AUDIT_SIGNATURE_ALG,
    key_id: facts.keyId,
    signature: signature.toString("base64"),
  });
}

/** What a head object says, or nothing when the text is not one the job wrote. */
export function parseHeadObject(
  text: string,
): { readonly headHashHex: string; readonly keyId: string; readonly signature: Buffer } | undefined {
  try {
    const found: unknown = JSON.parse(text);
    if (typeof found !== "object" || found === null) return undefined;
    const { head_hash: head, key_id: keyId, signature, alg } = found as Record<string, unknown>;
    if (alg !== AUDIT_SIGNATURE_ALG || typeof head !== "string" || typeof keyId !== "string")
      return undefined;
    if (typeof signature !== "string") return undefined;
    return { headHashHex: head, keyId, signature: Buffer.from(signature, "base64") };
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Whether the text is a real calendar day written as `YYYY-MM-DD`. */
export function isUtcDay(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return DAY.test(value) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** The last UTC day that may be signed: it ended before the previous UTC day began (a full day of grace). */
export const lastClosableDay = (now: Date): string =>
  new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS - 2 * DAY_MS).toISOString().slice(0, 10);

export type SignatureCheck = "valid" | "invalid" | "unknown_key";

export function checkHeadSignature(keys: AuditKeys, facts: HeadFacts, signature: Buffer): SignatureCheck {
  const key = keys.publicKeys.get(facts.keyId);
  if (!key) return "unknown_key";
  return verify(null, headMessage(facts), key, signature) ? "valid" : "invalid";
}
