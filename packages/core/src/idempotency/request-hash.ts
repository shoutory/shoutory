import { createHash } from "node:crypto";
import { canonicalJson } from "../content/snapshot.js";

/** What a request is, for telling a repeat of it from another request that reuses its key. */
export interface RequestFingerprint {
  readonly method: string;
  /** The route as declared, with its `{parameter}` names, never the resolved path. */
  readonly template: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string | readonly string[]>>;
  readonly body: unknown;
}

// Key order and white space never change the hash: the canonical form sorts keys and prints no spaces.
export function requestHash(fingerprint: RequestFingerprint): Buffer {
  const canonical = canonicalJson(
    {
      method: fingerprint.method.toUpperCase(),
      template: fingerprint.template,
      params: fingerprint.params,
      query: fingerprint.query,
      body: fingerprint.body ?? null,
    },
    true,
  );
  return createHash("sha256").update(canonical, "utf8").digest();
}
