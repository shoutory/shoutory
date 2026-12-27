import { parseEgressAllowCidrs, parseKeyRing, parsePreviousPeppers } from "@shoutory/core/config";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperVersion } from "@shoutory/core/crypto/digest";
import type { KeyProvider } from "@shoutory/core/keys";
import { labelPepper } from "@shoutory/db/context/pepper";
import { type AppPool, createAppPool } from "@shoutory/db/pool";
import { sealedKeyIds } from "@shoutory/db/startup";
import { closeEgress } from "@shoutory/provider-sdk/egress";
import { type LoadedRing, loadKeyRing } from "../../keys/loader.js";
import type { Composition } from "../../main.js";
import type { CliIo } from "../main.js";
import { closedKinds } from "./unopenable.js";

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
    const pepper = env.SHOUTORY_HMAC_PEPPER;
    // A row this command's connections write, as a restore does, names the pepper it was made with.
    const label = pepper ? labelPepper(new SealedSecret(pepper)) : undefined;
    const pool = createAppPool(url, () => io.stderr("database pool error"), undefined, undefined, label);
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

// The names of the peppers that stored digests were made with and that this environment does not hold.
async function unloadedPeppers(pool: AppPool, env: NodeJS.ProcessEnv): Promise<string[]> {
  const pepper = env.SHOUTORY_HMAC_PEPPER;
  const given = [...(pepper ? [new SealedSecret(pepper)] : []), ...parsePreviousPeppers(env)];
  const loaded = new Set(given.map(pepperVersion));
  const found = await pool.query<{ version: string }>("SELECT version FROM app.pepper_versions_held()");
  return found.rows.map((row) => row.version).filter((version) => !loaded.has(version));
}

/**
 * `shoutory secrets check`: exits 0 only when every key id that sealed rows hold is loaded and is the active one, its
 * loaded value opens every row sealed under it, and every pepper that a stored digest names is loaded. Otherwise it
 * names the key ids with no loaded key and those loaded but not active, each on their own line; for each key with a
 * row it does not open, how many of each kind stay closed; and the names of the peppers that are not loaded.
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
    const loaded = held.filter((id) => keys.has(id));
    const closed = await closedKinds(pool, keys, loaded);
    for (const [id, kinds] of closed)
      io.stderr(`cannot be opened with the loaded key: ${id} (${kinds.join(", ")})`);
    const peppers = await unloadedPeppers(pool, env);
    if (peppers.length > 0)
      io.stderr(`stored values name a pepper that is not loaded: ${peppers.join(", ")}`);
    if (missing.length + retired.length + closed.size + peppers.length > 0) return 1;
    io.stdout(`ok: every sealed row is under the active key ${keys.activeKeyId()}`);
    return 0;
  } finally {
    await close();
  }
}
