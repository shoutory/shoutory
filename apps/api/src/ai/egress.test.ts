import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { describe, expect, it } from "vitest";
import { aiFetchFor } from "./egress.js";

// What the client of one call cannot reach, whatever it asks for: anything but the address it was made for.
const sent: EgressRequest[] = [];
const ai = {
  egress: async (request: EgressRequest): Promise<EgressResponse> => {
    sent.push(request);
    return { status: 200, headers: {}, body: new Uint8Array(), url: request.url };
  },
  operator: createOperatorPolicy({ allowCidrs: [] }),
  localServers: [],
};
const bound = aiFetchFor(ai, { timeoutMs: 1_000, maxBytes: 1_024 })(new URL("https://api.openai.com/v1"));

describe("the fetch of one AI call", () => {
  it("asks its own origin, follows no redirect and keeps its limits", async () => {
    await bound("https://api.openai.com/v1/models");
    expect(sent.at(-1)).toMatchObject({ followRedirects: false, timeoutMs: 1_000, maxBytes: 1_024 });
  });

  it.each([
    "https://api.anthropic.com/v1/models",
    "https://api.openai.com.example.test/v1/models",
    "http://api.openai.com/v1/models",
    "https://api.openai.com:8443/v1/models",
  ])("sends nothing to another host, port or scheme: %s", async (url) => {
    sent.length = 0;
    await expect(bound(url)).rejects.toMatchObject({ cause: { egress: "host_not_allowed" } });
    expect(sent).toEqual([]);
  });
});
