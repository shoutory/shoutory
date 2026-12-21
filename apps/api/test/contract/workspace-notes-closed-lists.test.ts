import { AUDIT_ACTIONS } from "@shoutory/core/audit/actions";
import { AUDIT_METADATA_KEYS } from "@shoutory/core/audit/projection";
import { describe, expect, it } from "vitest";

// The notes text steers every connected agent, so no audit reader may ever see it as metadata.
describe("the audit action of the workspace notes", () => {
  it("is listed and carries no metadata key", () => {
    expect(AUDIT_ACTIONS).toContain("workspace.notes_saved");
    expect([
      ...(AUDIT_METADATA_KEYS["workspace.notes_saved" as keyof typeof AUDIT_METADATA_KEYS] ?? ["unlisted"]),
    ]).toEqual([]);
  });
});
