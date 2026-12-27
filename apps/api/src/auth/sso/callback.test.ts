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

  it("cuts a long name between characters, never inside one", () => {
    const name = `${"x".repeat(199)}😀 tail`;
    expect(readIdentity(claims({ name }), "groups").name).toBe(`${"x".repeat(199)}😀`);
  });

  it("reads the groups from the claim the organization names", () => {
    expect(readIdentity(claims({ roles: ["x"], groups: ["y"] }), "roles").groups).toEqual(["x"]);
  });

  it("has no groups when the claim is absent", () => {
    expect(readIdentity(claims(), "groups").groups).toEqual([]);
  });

  it.each([
    ["the string false", "false"],
    ["the number 1", 1],
    ["false", false],
    ["null", null],
    ["no claim at all", undefined],
  ])("does not count email_verified as %s", (_title, value) => {
    expect(reasonOf({ email_verified: value })).toBe("email_unverified");
  });

  it.each([
    ["the boolean true", true],
    ["the string true", "true"],
  ])("counts email_verified as %s", (_title, value) => {
    expect(reasonOf({ email_verified: value })).toBeUndefined();
  });

  it("refuses an id token with no email", () => {
    expect(reasonOf({ email: undefined })).toBe("email_unverified");
  });
});

describe("an email claim that is not an address", () => {
  it.each([
    ["has no at sign", "not-an-address"],
    ["has a line break", "person@home.example.test\r\nbcc:x@example.test"],
    ["has an ampersand before the at sign", "a&b@home.example.test"],
    ["has no domain ending", "person@home"],
    ["is longer than 320 characters", `${"a".repeat(310)}@example.test`],
  ])("is refused when it %s", (_title, email) => {
    expect(reasonOf({ email })).toBe("email_invalid");
  });
});

describe("a Microsoft Entra ID token", () => {
  const ENTRA = "https://login.microsoftonline.com/0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d/v2.0";
  const NO_CLAIM = { email_verified: undefined };
  it.each([
    ["the boolean true", true],
    ["the string true", "true"],
  ])("counts an Entra token whose xms_edov is %s", (_title, value) => {
    expect(reasonOf({ ...NO_CLAIM, iss: ENTRA, xms_edov: value })).toBeUndefined();
  });

  it.each([
    ["xms_edov false", { iss: ENTRA, xms_edov: false }],
    ["xms_edov the string false", { iss: ENTRA, xms_edov: "false" }],
    ["no xms_edov", { iss: ENTRA }],
    ["xms_edov from an issuer that is not Microsoft", { iss: "https://idp.fixture.example", xms_edov: true }],
    ["the common tenant", { iss: "https://login.microsoftonline.com/common/v2.0", xms_edov: true }],
    [
      "the organizations tenant",
      { iss: "https://login.microsoftonline.com/organizations/v2.0", xms_edov: true },
    ],
    [
      "an upper-case tenant id",
      {
        iss: "https://login.microsoftonline.com/0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D/v2.0",
        xms_edov: true,
      },
    ],
    [
      "a look-alike host",
      {
        iss: ENTRA.replace("login.microsoftonline.com", "login.microsoftonline.com.evil.test"),
        xms_edov: true,
      },
    ],
    ["a v1 issuer", { iss: ENTRA.replace("/v2.0", "/"), xms_edov: true }],
  ])("refuses an Entra-style token with %s", (_title, over) => {
    expect(reasonOf({ ...NO_CLAIM, ...over })).toBe("email_unverified");
  });

  it("refuses an Entra token with a verified domain owner but no email", () => {
    expect(reasonOf({ ...NO_CLAIM, iss: ENTRA, xms_edov: true, email: undefined })).toBe("email_unverified");
  });
});

describe("the groups of an id token", () => {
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
