import { APIError } from "better-auth";
import { describe, expect, it } from "vitest";
import { refusalFromAnswer, refusalFromLinkError } from "./error-map.js";

describe("the mailed-link answers", () => {
  it.each([
    ["an unknown or used token", "INVALID_TOKEN"],
    ["an expired token", "TOKEN_EXPIRED"],
    ["a token whose user is gone", "USER_NOT_FOUND"],
  ])("%s answers 400 as link_unusable on the forwarded path", (_name, code) => {
    expect(refusalFromAnswer(400, code).code).toBe("link_unusable");
  });

  it.each(["INVALID_TOKEN", "TOKEN_EXPIRED", "USER_NOT_FOUND"])(
    "%s thrown by the verify is link_unusable",
    (code) => {
      expect(refusalFromLinkError(new APIError("BAD_REQUEST", { message: code, code })).code).toBe(
        "link_unusable",
      );
    },
  );

  it("a refused password stays validation_failed", () => {
    expect(refusalFromAnswer(400, "PASSWORD_TOO_SHORT").code).toBe("validation_failed");
  });
});

// The plugin's verify answers a bad token with a redirect that carries the error in its address, not with a coded error.
describe("the verify redirects of the sign-in link", () => {
  const redirect = (error: string) =>
    new APIError("FOUND", undefined, { Location: `https://app.example.test/?error=${error}` });
  it.each([
    [
      "an unknown, used or expired token, a missing account or a vanished user",
      ["INVALID_TOKEN", "new_user_signup_disabled", "user_not_found"],
      ["link_unusable", "unusable"],
    ],
    ["a session that could not be written", ["failed_to_create_session"], ["service_unavailable", undefined]],
  ])("%s is refused with its own code", (_name, errors, expected) => {
    for (const error of errors) {
      const refusal = refusalFromLinkError(redirect(error));
      expect([refusal.code, refusal.details?.reason], error).toEqual(expected);
    }
  });
});

// A wrong second-factor code is a wrong credential; only the challenge cookie's own error reads as a login that has
// ended.
describe("the auth answer table", () => {
  it.each([
    ["a wrong password", 401, "INVALID_EMAIL_OR_PASSWORD", "invalid_credentials"],
    ["a wrong TOTP code", 401, "INVALID_CODE", "invalid_credentials"],
    ["a wrong recovery code", 401, "INVALID_BACKUP_CODE", "invalid_credentials"],
    ["an expired or missing challenge cookie", 401, "INVALID_TWO_FACTOR_COOKIE", "unauthenticated"],
    ["a 401 with no code", 401, undefined, "unauthenticated"],
    ["an unverified email", 403, "EMAIL_NOT_VERIFIED", "email_not_verified"],
    ["a refused input", 400, "INVALID_CODE_FORMAT", "validation_failed"],
    ["a lock or a replay", 429, undefined, "too_many_requests"],
  ])("%s answers %s %s as %s", (_name, status, code, expected) => {
    expect(refusalFromAnswer(status, code).code).toBe(expected);
  });
});
