import { SealedSecret } from "@shoutory/core/crypto";
import { describe, expect, it } from "vitest";
import { checkSender, senderChallenge } from "./branding-sender.js";

const NOW = new SealedSecret("pepper-after-the-change-0123456789abc");
const BEFORE = new SealedSecret("pepper-before-the-change-0123456789ab");
const ORG = "0199f000-0000-7000-8000-000000000001";
const ADDRESS = "news@client.example.test";

describe("the ownership record of a sending domain", () => {
  it.each([
    ["is taken with that pepper still loaded", [BEFORE], "present"],
    ["is missing once it is not", [], "missing"],
  ])("published under a previous pepper, %s", async (_title, previousPeppers, state) => {
    const published = senderChallenge(BEFORE, ORG, ADDRESS).value;
    const found = await checkSender({
      organizationId: ORG,
      address: ADDRESS,
      pepper: NOW,
      previousPeppers,
      resolveTxt: async (name) => (name.startsWith("_shoutory-sender.") ? [published] : []),
      dkimSelector: undefined,
    });
    expect(found.records.find((record) => record.kind === "ownership")?.state).toBe(state);
  });
});
