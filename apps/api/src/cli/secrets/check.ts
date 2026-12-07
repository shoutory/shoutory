import { parseEgressAllowCidrs, parseKeyRing } from "@shoutory/core/config";
import type { KeyProvider } from "@shoutory/core/keys";
import { type AppPool, createAppPool } from "@shoutory/db/pool";
import { sealedKeyIds } from "@shoutory/db/startup";
import { closeEgress } from "@shoutory/provider-sdk/egress";
import { type LoadedRing, loadKeyRing } from "../../keys/loader.js";
import type { Composition } from "../../main.js";
import type { CliIo } from "../main.js";

export interface Custody {
  readonly pool: AppPool;
  readonly keys: KeyProvider;
  close(): Promise<void>;
}

// The ring comes from the composition's loader when it has one, otherwise from the environment.
export async function openCustody(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  composition: Composition | undefined,
  seen: LoadedRing,
): Promise<Custody> {
  const url = env.SHOUTORY_DATABASE_URL_WORKER;
  if (!url)
    throw new Error("SHOUTORY_DATABASE_URL_WORKER is not set; the secrets commands run as the worker role");
  const loaded =
    composition?.keys === undefined
      ? undefined
      : await loadKeyRing(env, composition.keys, parseEgressAllowCidrs(env), seen);
  try {
    const keys = loaded?.keys ?? parseKeyRing(env);
    const pool = createAppPool(url, () => io.stderr("database pool error"));
    return {
      keys,
      pool,
      close: async () => {
        try {
          await pool.end();
        } finally {
          if (loaded) await closeEgress(loaded.operator);
        }
      },
    };
  } catch (error) {
    // The loader may have opened connections on its policy; nothing else will close it now.
    if (loaded) await closeEgress(loaded.operator);
    throw error;
  }
}

/**
 * `shoutory secrets check`: exits 0 only when every key id that sealed rows hold is loaded and is the active one.
 * Otherwise it names the key ids, those with no loaded key apart from those that are loaded but not active.
 */
export async function checkCommand(
  env: NodeJS.ProcessEnv,
  io: CliIo,
  composition: Composition | undefined,
  seen: LoadedRing,
): Promise<number> {
  const { pool, keys, close } = await openCustody(env, io, composition, seen);
  try {
    const held = await sealedKeyIds(pool);
    const missing = held.filter((id) => !keys.has(id));
    const retired = held.filter((id) => keys.has(id) && id !== keys.activeKeyId());
    if (missing.length > 0) io.stderr(`not loaded: ${missing.join(", ")}`);
    if (retired.length > 0) io.stderr(`not active: ${retired.join(", ")}`);
    if (missing.length + retired.length > 0) return 1;
    io.stdout(`ok: every sealed row is under the active key ${keys.activeKeyId()}`);
    return 0;
  } finally {
    await close();
  }
}
