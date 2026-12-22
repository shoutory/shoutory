import { randomUUID } from "node:crypto";
import { EnvelopeError, open, seal } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import type { TenantTx } from "@shoutory/db/context";
import { describe, expect, it } from "vitest";
import { openEndpoint, webhookSecretAad } from "./secret.js";

const keys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 7).toString("base64"),
});
const SALT = Buffer.alloc(32, 9);
const [WS, OTHER_WS, ENDPOINT, OTHER_ENDPOINT] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const stored = () => seal("whsec-binding-secret-1", webhookSecretAad(WS, ENDPOINT, 1), keys, SALT);

const OVERLAP_END = new Date("2026-12-23T10:00:00Z");

// The one row the database answers for an endpoint that has been rotated once.
function rotatedEndpoint(damaged: boolean): TenantTx {
  const columns = (prefix: string, secret: string, generation: number) => {
    const held = seal(secret, webhookSecretAad(WS, ENDPOINT, generation), keys, SALT);
    return {
      [`${prefix}format_version`]: held.formatVersion,
      [`${prefix}key_id`]: held.keyId,
      [`${prefix}iv`]: held.iv,
      [`${prefix}ciphertext`]: held.ciphertext,
      [`${prefix}auth_tag`]: held.tag,
      [`${prefix}wrap_iv`]: held.wrapIv,
      [`${prefix}wrap_tag`]: held.wrapTag,
      [`${prefix}wrapped_dek`]: held.wrappedDek,
    };
  };
  const row = {
    id: ENDPOINT,
    url: "https://hooks.example.test/in",
    generation: 2,
    previous_generation: 1,
    overlap_until: OVERLAP_END,
    salt: SALT,
    ...columns("secret_", "whsec-current-1", 2),
    ...columns("previous_secret_", "whsec-old-1", damaged ? 7 : 1),
  };
  return { query: async () => ({ rows: [row] }) } as unknown as TenantTx;
}

describe("the previous secret of a rotated endpoint", () => {
  const during = OVERLAP_END.getTime() - 1;
  const after = OVERLAP_END.getTime();

  it.each([
    ["is opened while the overlap runs", during, false, "ready", "whsec-old-1"],
    ["is left sealed once the overlap has ended", after, false, "ready", undefined],
    [
      "that cannot be opened makes the endpoint unusable during the overlap",
      during,
      true,
      "unusable",
      undefined,
    ],
    ["that cannot be opened is ignored once the overlap has ended", after, true, "ready", undefined],
  ])("%s", async (_name, now, damaged, state, previous) => {
    const opened = await openEndpoint(rotatedEndpoint(damaged), keys, WS, ENDPOINT, now);
    expect([opened.state, opened.state === "ready" ? opened.previous : undefined]).toEqual([state, previous]);
  });
});

describe("a sealed webhook secret is bound to its endpoint", () => {
  it("opens under its own workspace, endpoint and generation", () => {
    expect(open(stored(), webhookSecretAad(WS, ENDPOINT, 1), keys, SALT).expose()).toBe(
      "whsec-binding-secret-1",
    );
  });

  it.each([
    ["another endpoint id", webhookSecretAad(WS, OTHER_ENDPOINT, 1)],
    ["another workspace", webhookSecretAad(OTHER_WS, ENDPOINT, 1)],
    ["another generation", webhookSecretAad(WS, ENDPOINT, 2)],
  ])("a ciphertext copied under %s fails to open", (_name, aad) => {
    expect(() => open(stored(), aad, keys, SALT)).toThrow(EnvelopeError);
  });

  it("fails to open under the salt of another workspace, so a shredded salt shreds the secret", () => {
    expect(() => open(stored(), webhookSecretAad(WS, ENDPOINT, 1), keys, Buffer.alloc(32, 1))).toThrow(
      EnvelopeError,
    );
  });

  it("is a kind of its own: another kind's AAD over the same ids does not open it", () => {
    const foreign = { ...webhookSecretAad(WS, ENDPOINT, 1), credentialKind: "notification_target" as const };
    expect(() => open(stored(), foreign, keys, SALT)).toThrow(EnvelopeError);
  });
});
