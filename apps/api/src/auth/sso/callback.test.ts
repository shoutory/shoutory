import { describe, expect, it } from "vitest";
import { readIdentity } from "./callback.js";
import type { IdTokenClaims } from "./id-token.js";
import { type SsoReason, SsoRefusal } from "./refusal.js";

const claims = (over: Record<string, unknown> = {}): IdTokenClaims => ({
  iss: "https://idp.fixture.example",
  sub: "subject-1",
  aud: "client-1",
  exp: 1_900_000_000,
  nonce: "n",
  email: "Person@Home.Example.Test",
  email_verified: true,
  name: "A Person",
  ...over,
});

function reasonOf(over: Record<string, unknown>, claim = "groups"): SsoReason | undefined {
  try {
    readIdentity(claims(over), claim);
  } catch (error) {
    return error instanceof SsoRefusal ? error.reason : undefined;
  }
  return undefined;
}

describe("what a verified id token says about the person", () => {
  it("gives the subject, the lower-cased email, the name and the groups", () => {
    expect(readIdentity(claims({ groups: ["staff", "ops"] }), "groups")).toEqual({
      sub: "subject-1",
      email: "person@home.example.test",
      name: "A Person",
      groups: ["staff", "ops"],
    });
  });

  it("reads the groups from the claim the organization names", () => {
    expect(readIdentity(claims({ roles: ["x"], groups: ["y"] }), "roles").groups).toEqual(["x"]);
  });

  it("has no groups when the claim is absent", () => {
    expect(readIdentity(claims(), "groups").groups).toEqual([]);
  });

  it.each([
    ["the string false", "false"],
    ["the string true", "true"],
    ["the number 1", 1],
    ["false", false],
    ["null", null],
    ["no claim at all", undefined],
  ])("does not count email_verified as %s", (_title, value) => {
    expect(reasonOf({ email_verified: value })).toBe("email_unverified");
  });

  it("refuses an id token with no email", () => {
    expect(reasonOf({ email: undefined })).toBe("email_unverified");
  });

  const GROUPS: [string, Record<string, unknown>, SsoReason][] = [
    [
      "more than 100 groups",
      { groups: Array.from({ length: 101 }, (_unused, i) => `g${i}`) },
      "groups_too_many",
    ],
    ["a claim larger than 8 KiB", { groups: ["x".repeat(8193)] }, "groups_too_large"],
    [
      "an overage claim",
      { _claim_names: { groups: "src1" }, _claim_sources: { src1: { endpoint: "https://graph.example/x" } } },
      "groups_overage",
    ],
    ["a groups claim that is a string", { groups: "staff" }, "groups_invalid"],
    ["a groups claim holding a number", { groups: ["staff", 7] }, "groups_invalid"],
  ];

  it.each(GROUPS)("fails closed on %s", (_title, over, reason) => {
    expect(reasonOf(over)).toBe(reason);
  });

  it("accepts exactly 100 groups", () => {
    const groups = Array.from({ length: 100 }, (_unused, i) => `g${i}`);
    expect(readIdentity(claims({ groups }), "groups").groups).toHaveLength(100);
  });
});
