import { describe, expect, it } from "vitest";
import { tokenOf } from "./oauth.js";

const answered = (tokens: Record<string, string>) =>
  tokenOf({
    ok: true,
    status: 200,
    text: "",
    json: { token_type: "DPoP", scope: "atproto", sub: "did:plc:x", ...tokens },
    headers: new Headers(),
  });

describe("the tokens of a token answer", () => {
  // It goes in a form body and never in a header; RFC 6749 appendix A.17 allows a space in it.
  it("takes a refresh token that holds a space", () => {
    const tokens = { access_token: "made-up-access", refresh_token: "made up refresh" };
    expect(answered(tokens).refresh_token).toBe("made up refresh");
  });
});
