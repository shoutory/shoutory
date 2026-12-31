import { describe, expect, it } from "vitest";
import { absentLedgers, report } from "./restore.js";

const holding = (...held: string[]) => ({
  list: async (prefix: string) => ({ keys: held.filter((key) => key.startsWith(prefix)), next: null }),
});

const printedFor = async (...held: string[]) => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (line: string) => void out.push(line), stderr: (line: string) => void err.push(line) };
  const result = { replayed: 0, failed: [], ownerless: [], ownerlessOrganizations: [] };
  const access = { replayed: 0, failed: [], notes: [] };
  report(io as never, result, access, await absentLedgers(holding(...held)));
  return { counts: JSON.parse(out[0] ?? ""), err };
};

describe("what a restore prints", () => {
  it.each([
    { held: [], erasure: null, access: null, missing: ["erasure", "access"] },
    { held: ["erasure-ledger/one.json"], erasure: 0, access: null, missing: ["access"] },
    { held: ["access-ledger/1-one.json"], erasure: null, access: 0, missing: ["erasure"] },
    { held: ["erasure-ledger/one.json", "access-ledger/1-one.json"], erasure: 0, access: 0, missing: [] },
  ])("says which ledger is not there, not that it replayed 0: $missing", async (row) => {
    const { counts, err } = await printedFor(...row.held);
    expect([counts.replayed, counts.access_replayed]).toEqual([row.erasure, row.access]);
    expect(err).toEqual(
      row.missing.map((kind) => expect.stringContaining(`there is no ${kind} ledger to replay`)),
    );
  });

  it("names the command that assigns an Owner, for a workspace and for an organization", () => {
    const printed: string[] = [];
    const io = { stdout: () => undefined, stderr: (line: string) => void printed.push(line) };
    const result = { replayed: 1, failed: [], ownerless: ["ws-1"], ownerlessOrganizations: ["org-1"] };
    report(io as never, result as never, { replayed: 0, failed: [], notes: [] } as never, []);
    expect(printed).toEqual([
      expect.stringMatching(/^workspace ws-1 has no Owner.*shoutory workspace set-owner ws-1 --email/),
      expect.stringMatching(
        /^organization org-1 has no Owner.*shoutory organization set-owner org-1 --email/,
      ),
    ]);
  });
});
