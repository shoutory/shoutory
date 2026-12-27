import { describe, expect, it } from "vitest";
import { report } from "./restore.js";

describe("what a restore prints", () => {
  it("names the command that assigns an Owner, for a workspace and for an organization", () => {
    const printed: string[] = [];
    const io = { stdout: () => undefined, stderr: (line: string) => void printed.push(line) };
    const result = { replayed: 1, failed: [], ownerless: ["ws-1"], ownerlessOrganizations: ["org-1"] };
    report(io as never, result as never, { replayed: 0, failed: [], notes: [] } as never);
    expect(printed).toEqual([
      expect.stringMatching(/^workspace ws-1 has no Owner.*shoutory workspace set-owner ws-1 --email/),
      expect.stringMatching(
        /^organization org-1 has no Owner.*shoutory organization set-owner org-1 --email/,
      ),
    ]);
  });
});
