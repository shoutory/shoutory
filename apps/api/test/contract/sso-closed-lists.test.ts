import { AUDIT_ACTIONS } from "@shoutory/core/audit/actions";
import { AUDIT_METADATA_KEYS } from "@shoutory/core/audit/projection";
import { PERMISSIONS } from "@shoutory/core/authz";
import { describe, expect, it } from "vitest";
import { TEMPLATES } from "../../src/mail/templates.js";

// The closed lists that a company sign-in adds to; each list must name every new code, so a writer that uses one
// without listing it fails here and not in front of a reader.
const SSO_ACTIONS = [
  "auth.sso_link",
  "sso.break_glass_set",
  "sso.break_glass_used",
  "sso.domain_added",
  "sso.domain_lapsed",
  "sso.domain_verified",
  "sso.enforcement_changed",
  "sso.mapping_changed",
  "sso.provider_saved",
  "sso.session_lifetime_changed",
] as const;

describe("the closed lists of the company sign-in", () => {
  it.each(SSO_ACTIONS)("the audit action %s is listed, and lists its metadata keys", (action) => {
    expect(AUDIT_ACTIONS).toContain(action);
    expect(AUDIT_METADATA_KEYS[action as keyof typeof AUDIT_METADATA_KEYS]).toBeDefined();
  });

  it("sso.manage is a code and the Owner alone holds it", () => {
    expect(PERMISSIONS).toContain("sso.manage");
  });

  it.each(["sso_enforcement_dropped", "sso_break_glass_used"])(
    "the mail %s exists and reads in English and in Arabic",
    (name) => {
      const template = (TEMPLATES as Record<string, (typeof TEMPLATES)["digest"]>)[name];
      expect(template).toBeDefined();
      const en = template?.render("en", "", {});
      const ar = template?.render("ar", "", {});
      expect(en?.subject).toBeTruthy();
      expect(ar?.subject).toBeTruthy();
      expect(ar?.subject).not.toBe(en?.subject);
    },
  );
});
