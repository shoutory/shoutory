import { AUDIT_ACTIONS } from "@shoutory/core/audit/actions";
import { AUDIT_METADATA_KEYS } from "@shoutory/core/audit/projection";
import { describe, expect, it } from "vitest";

// A writer that uses an action without listing it fails here and not in front of a reader. The product name and the
// sender address are never metadata keys: an audit export would carry them to people who may not see them.
const BRANDING_ACTIONS = [
  ["branding.organization_saved", []],
  ["branding.sender_checked", ["verified"]],
  ["branding.workspace_saved", []],
] as const;

describe("the closed lists of white-label branding", () => {
  it.each(BRANDING_ACTIONS)("the audit action %s is listed with the metadata keys %j", (action, keys) => {
    expect(AUDIT_ACTIONS).toContain(action);
    expect([...(AUDIT_METADATA_KEYS[action as keyof typeof AUDIT_METADATA_KEYS] ?? ["unlisted"])]).toEqual(
      keys,
    );
  });
});
