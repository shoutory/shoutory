import { type Aad, FORMAT_VERSION } from "../crypto/envelope.js";

/** An AI key is bound to its owner (the workspace, or the organization), its row and its generation. */
export const aiKeyAad = (scopeId: string, keyId: string, generation: number): Aad => ({
  formatVersion: FORMAT_VERSION,
  scopeId,
  ownerId: keyId,
  credentialKind: "ai_key",
  generation,
});
