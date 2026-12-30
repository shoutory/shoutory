import type { SealedSecret } from "../crypto/envelope.js";
import type { AiProviderKind } from "./provider.js";

/** A server of the customer's own always has its own key. */
export type AiVendorKind = Exclude<AiProviderKind, "openai_compatible">;

/**
 * A deployment's own key for a fixed vendor, asked only when neither the workspace nor its organization has one.
 * The handle goes to that vendor's host and nowhere else.
 */
export interface AiKeySource {
  keyFor(workspaceId: string, kind: AiVendorKind): Promise<SealedSecret | undefined>;
}
