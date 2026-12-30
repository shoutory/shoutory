import { createHash, randomBytes, randomUUID } from "node:crypto";
import { openKeyClient, unstoredKeyClient } from "@shoutory/ai/key-use";
import { AI_PROVIDER_KINDS, type AiProvider, type AiProviderKind } from "@shoutory/core/ai";
import { aiKeyAad } from "@shoutory/core/ai/key-aad";
import { SealedSecret, seal } from "@shoutory/core/crypto";
import { headerKey } from "@shoutory/core/crypto/header-key";
import type { KeyProvider } from "@shoutory/core/keys";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { ensureSettingsSalt, sealedParams } from "../channels/credentials.js";
import { callDefiner, callDefinerRows } from "../errors/definer-refusal.js";
import { Refusal } from "../errors/refusal.js";
import { nameOf } from "../names.js";
import { type AiCallLimits, aiFetchFor } from "./egress.js";
import type { AiOptions } from "./options.js";
import { keyRow, storedKeyOf } from "./stored-key.js";

// What the workspace routes and the organization routes do with a key; every right is checked by the definers.

const uuid = z.uuid().transform((id) => id.toLowerCase());
const provider = z.enum(AI_PROVIDER_KINDS);
export const serverFits = (body: { provider: string; server_id?: string | undefined }) =>
  (body.provider === "openai_compatible") === (body.server_id !== undefined);
export const SERVER_RULE = {
  path: ["server_id"],
  message: "a server goes with openai_compatible, and only with it",
};

export const newKeyBody = z
  .strictObject({
    provider,
    label: nameOf(64),
    key: headerKey,
    server_id: uuid.optional(),
  })
  .refine(serverFits, SERVER_RULE);
export const rotateBody = z.strictObject({ key: headerKey });
// A saved key or a typed one, never a mix: a saved key is tested against its own server, so it takes no other field.
export const testBody = z
  .strictObject({
    key_id: uuid.optional(),
    provider: provider.optional(),
    key: headerKey.optional(),
    server_id: uuid.optional(),
  })
  .refine((body) => {
    const typed = [body.provider, body.key, body.server_id];
    if (body.key_id !== undefined) return typed.every((field) => field === undefined);
    return (
      body.provider !== undefined &&
      body.key !== undefined &&
      serverFits({ ...body, provider: body.provider })
    );
  }, "name a saved key alone, or a provider with a key and, for openai_compatible only, a server");

/** Whose keys: exactly one of the two is named. */
export interface KeyOwner {
  readonly organizationId: string | null;
  readonly workspaceId: string | null;
}

export interface Writer {
  readonly tx: TenantTx;
  readonly keys: KeyProvider;
  readonly requestId: string;
  readonly ip: Buffer;
}

export interface KeyServer {
  readonly id: string;
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
  readonly base_path: string;
}

const idOf = (owner: KeyOwner) => (owner.workspaceId ?? owner.organizationId) as string;
const lastFour = (key: string) => (key.length >= 12 ? key.slice(-4) : null);

async function saltOf(tx: TenantTx, owner: KeyOwner): Promise<Buffer> {
  if (owner.workspaceId !== null) return ensureSettingsSalt(tx, owner.workspaceId);
  const { salt } = await callDefiner<{ salt: Buffer }>(tx, "SELECT app.ai_org_salt_ensure($1, $2) AS salt", [
    owner.organizationId,
    randomBytes(32),
  ]);
  return salt;
}

async function sealedRow(tx: TenantTx, owner: KeyOwner, keyId: string) {
  const [row] = await callDefinerRows(tx, "SELECT * FROM app.ai_key_sealed($1, $2, $3)", [
    owner.organizationId,
    owner.workspaceId,
    keyId,
  ]);
  if (!row) throw new Refusal("not_found", "no such key");
  return keyRow.parse(row);
}

async function sealFor(writer: Writer, owner: KeyOwner, id: string, generation: number, key: string) {
  const salt = await saltOf(writer.tx, owner);
  return sealedParams(seal(key, aiKeyAad(idOf(owner), id, generation), writer.keys, salt));
}

export async function createKey(writer: Writer, owner: KeyOwner, body: z.infer<typeof newKeyBody>) {
  const id = randomUUID();
  const sealed = await sealFor(writer, owner, id, 1, body.key);
  await callDefiner(
    writer.tx,
    "SELECT app.ai_key_create($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)",
    [
      owner.organizationId,
      owner.workspaceId,
      id,
      body.provider,
      body.server_id ?? null,
      body.label,
      lastFour(body.key),
      ...sealed,
      writer.requestId,
      writer.ip,
    ],
  );
  return { id };
}

export async function rotateKey(writer: Writer, owner: KeyOwner, keyId: string, key: string): Promise<void> {
  const held = await sealedRow(writer.tx, owner, keyId);
  const generation = held.generation + 1;
  const sealed = await sealFor(writer, owner, keyId, generation, key);
  await callDefiner(
    writer.tx,
    "SELECT app.ai_key_rotate($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)",
    [
      owner.organizationId,
      owner.workspaceId,
      keyId,
      generation,
      lastFour(key),
      ...sealed,
      writer.requestId,
      writer.ip,
    ],
  );
}

export async function revokeKey(writer: Writer, owner: KeyOwner, keyId: string): Promise<void> {
  await callDefiner(writer.tx, "SELECT app.ai_key_revoke($1, $2, $3, $4, $5)", [
    owner.organizationId,
    owner.workspaceId,
    keyId,
    writer.requestId,
    writer.ip,
  ]);
}

// The bucket is named by a digest, so the throttle table holds no tenant id. A key test and a list of models cost a
// provider the same request, so they share a rate and count apart. The writing assistant's price question and its
// run each have a rate of their own.
export async function spendAiToken(
  tx: TenantTx,
  what: string,
  ownerId: string,
  rate: "ai_key_test" | "ai_writing_estimate" | "ai_writing_run" = "ai_key_test",
): Promise<void> {
  const bucket = createHash("sha256").update(`${what}\0${ownerId}`).digest("hex");
  const taken = await tx.query<{ allowed: boolean; retry_after_seconds: number }>(
    "SELECT * FROM app.bucket_take($1, $2, 1)",
    [bucket, rate],
  );
  const row = taken.rows[0];
  if (row?.allowed !== true) {
    throw new Refusal("too_many_requests", "too many requests to a provider", {
      retryAfterSeconds: Math.min(Math.max(1, row?.retry_after_seconds ?? 1), 60),
    });
  }
}

const TEST_LIMITS: AiCallLimits = { timeoutMs: 10_000, maxBytes: 1024 * 1024 };

export interface TestDeps {
  readonly ai: AiOptions;
  readonly keys: KeyProvider;
}

function typedClient(
  deps: TestDeps,
  body: z.infer<typeof testBody>,
  servers: readonly KeyServer[],
): AiProvider {
  // The body's rule holds both for a body with no saved key.
  const { provider: kind, key } = body as { provider: AiProviderKind; key: string };
  const entry = servers.find((one) => one.id === body.server_id);
  if (body.server_id !== undefined && !entry) throw new Refusal("not_found", "no such server");
  const server = entry
    ? { scheme: entry.scheme, host: entry.host, port: entry.port, basePath: entry.base_path }
    : null;
  return unstoredKeyClient(kind, server, new SealedSecret(key), aiFetchFor(deps.ai, TEST_LIMITS));
}

/**
 * The client of one test, with its token taken. `servers` are those the caller may name, read in this transaction;
 * the call itself is made after it.
 */
export async function testClient(
  tx: TenantTx,
  deps: TestDeps,
  owner: KeyOwner,
  body: z.infer<typeof testBody>,
  servers: readonly KeyServer[],
): Promise<AiProvider> {
  const client =
    body.key_id !== undefined
      ? openKeyClient(
          storedKeyOf(await sealedRow(tx, owner, body.key_id)),
          deps.keys,
          aiFetchFor(deps.ai, TEST_LIMITS),
        )
      : typedClient(deps, body, servers);
  await spendAiToken(tx, "ai_key_test", idOf(owner));
  return client;
}
