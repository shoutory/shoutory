import { assertNoKekVariables } from "@shoutory/core/config";
import { assertActiveKeyLoaded, type KeyProvider } from "@shoutory/core/keys";
import { closeEgress } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy, type OperatorPolicy } from "@shoutory/provider-sdk/egress/policy";

/**
 * What a key loader may use: the instance's one operator egress policy, so its calls follow the same address rules.
 * @public
 */
export interface KeyLoaderContext {
  readonly operator: OperatorPolicy;
}

/**
 * Builds the key ring once at start, in place of the SHOUTORY_KEK_ variables. A refusal stops the start.
 * @public
 */
export type KeyLoader = (env: NodeJS.ProcessEnv, context: KeyLoaderContext) => Promise<KeyProvider>;

export interface LoadedKeys {
  readonly keys: KeyProvider;
  readonly operator: OperatorPolicy;
}

/** The ring a run loaded, so a failure after the load is printed with its keys scrubbed. */
export interface LoadedRing {
  keys?: KeyProvider;
}

// The operator policy is returned with the ring because the loader may have opened connections on it; the caller
// closes it at the end of its own run.
export async function loadKeyRing(
  env: NodeJS.ProcessEnv,
  loader: KeyLoader,
  allowCidrs: readonly string[],
  loaded: LoadedRing,
): Promise<LoadedKeys> {
  assertNoKekVariables(env);
  const operator = createOperatorPolicy({ allowCidrs });
  try {
    const keys = await loader(env, { operator });
    assertActiveKeyLoaded(keys);
    loaded.keys = keys;
    return { keys, operator };
  } catch (error) {
    await closeEgress(operator);
    throw error;
  }
}
