import { renderMentions } from "@shoutory/core/content/mentions";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { describe, expect, it } from "vitest";
import { builtInManifests } from "../../src/index.js";

// A mention is stored as one neutral token and written the way each provider spells it. Every built-in provider writes an
// account as `@handle` (or documents no other way), so each one's manifest must turn the token into exactly those bytes.
const manifests = createRegistry(builtInManifests).manifests;

describe("a mention token through each built-in provider", () => {
  it.each(manifests.map((manifest) => [manifest.id, manifest] as const))(
    "%s writes the handle as the provider spells it",
    (_id, manifest) => {
      const text = "Thanks {{mention:alice@example.social}}, and {{mention:bob}}!";
      expect(renderMentions(text, manifest.mentionSyntax)).toBe("Thanks @alice@example.social, and @bob!");
    },
  );

  it.each(manifests.map((manifest) => [manifest.id, manifest] as const))(
    "%s names its documentation when it declares a syntax, and a lookup only with a syntax",
    (_id, manifest) => {
      if (manifest.mentionSyntax) {
        expect(manifest.mentionSyntax.source).toMatch(/^https:\/\//);
        expect(manifest.mentionSyntax.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
      if (manifest.capabilities.includes("mentions_lookup")) expect(manifest.mentionSyntax).toBeDefined();
    },
  );
});
