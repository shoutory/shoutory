import { SealedSecret } from "@shoutory/core/crypto";
import { describe, expect, it } from "vitest";
import { knownBrowserCookie, knownNonce } from "./known-browser.js";

const pepper = new SealedSecret("known-pepper-for-tests-0123456789ab");
const account = { userId: "0192a000-0000-7000-8000-000000000001", epoch: 3 };
const NONCE = "nonce-1";

const line = knownBrowserCookie(pepper, account, NONCE);
const value = (line.split(";")[0] ?? "").split("=")[1] ?? "";
const [user = "", nonce = "", epoch = "", mac = ""] = value.split(".");

describe("the known-browser cookie", () => {
  it("is a host cookie that scripts cannot read, for 400 days", () => {
    expect(line).toBe(
      `__Host-shoutory_known=${value}; Max-Age=34560000; Path=/; HttpOnly; Secure; SameSite=Lax`,
    );
  });

  it("gives its nonce to the account and epoch it was signed for", () => {
    expect(knownNonce(pepper, value, account)).toBe(NONCE);
  });

  it.each([
    ["no cookie", undefined, account],
    ["another account", value, { ...account, userId: "0192a000-0000-7000-8000-000000000002" }],
    ["a later epoch", value, { ...account, epoch: 4 }],
    ["a changed user", [`${user}0`, nonce, epoch, mac].join("."), account],
    ["a changed nonce", [user, "nonce-2", epoch, mac].join("."), account],
    ["a changed epoch", [user, nonce, "4", mac].join("."), { ...account, epoch: 4 }],
    ["a changed mac", [user, nonce, epoch, `${mac.slice(1)}0`].join("."), account],
    ["a missing part", [user, nonce, epoch].join("."), account],
    ["an extra part", `${value}.x`, account],
  ])("counts as unknown with %s", (_name, presented, expected) => {
    expect(knownNonce(pepper, presented, expected)).toBeUndefined();
  });

  it("is unknown when another purpose signed it", () => {
    const other = new SealedSecret("another-pepper-for-tests-0123456789");
    expect(knownNonce(other, value, account)).toBeUndefined();
  });
});
