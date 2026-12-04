import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantChannel,
  plantPolicy,
  plantPost,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

describe("the coverage function", () => {
  const COVERS = "SELECT app.approval_covers($1, $2) AS covered";
  const covered = async (ws: string, origin: string) =>
    (await t.exec(seat(U.editor, ws), COVERS, [ws, origin])).rows[0]?.covered;

  it.each([
    { title: "no policy", policy: false, active: true, origins: null, expected: [false, false, false] },
    {
      title: "an inactive policy",
      policy: true,
      active: false,
      origins: null,
      expected: [false, false, false],
    },
    {
      title: "the default covers every origin",
      policy: true,
      active: true,
      origins: null,
      expected: [true, true, true],
    },
    {
      title: "a narrowed list covers only its origins",
      policy: true,
      active: true,
      origins: ["csv"],
      expected: [false, true, false],
    },
  ])(
    "coverage covers ui, csv, rss, recurrence, evergreen by default and honours a narrowed origin list: $title",
    async ({ policy, active, origins, expected }) => {
      const ws = await t.admin(async (client) => {
        const home = await freshWorkspace(client);
        if (policy) await plantPolicy(client, home);
        return home;
      });
      await t.rows(
        "UPDATE app.approval_policies SET active = $2, covered_origins = $3 WHERE workspace_id = $1",
        [ws, active, origins],
      );
      expect([await covered(ws, "ui"), await covered(ws, "csv"), await covered(ws, "evergreen")]).toEqual(
        expected,
      );
    },
  );

  it("refuses a caller who is not in the workspace", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const other = await t.admin((client) => freshWorkspace(client));
    const answer = await t.exec(seat(U.editor, other), COVERS, [ws, "ui"]);
    expect(answer.error?.code).toBe("42501");
  });
});

// The fixed text the function hashes; a change of it would silently stale every open request.
const expectedOf = (o: { variant: string; channel: string; hash: Buffer; localDue: string; tz: string }) =>
  createHash("sha256")
    .update(
      ["publish", o.variant, o.channel, "", "text", o.hash.toString("hex"), o.localDue, o.tz].join("|"),
      "utf8",
    )
    .digest("hex");

async function scheduledVariant() {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const channel = await plantChannel(client, ws);
    const planted = await plantPost(client, ws, { state: "scheduled", channels: [channel] });
    const variant = planted.variants[0] as string;
    const frozen = (
      await client.query("SELECT snapshot_hash FROM app.post_versions WHERE id = $1", [planted.version])
    ).rows[0].snapshot_hash as Buffer;
    const due = (
      await client.query(
        `SELECT to_char(local_due, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS local_due, due_tz
         FROM app.post_variants WHERE id = $1`,
        [variant],
      )
    ).rows[0];
    return { ws, channel, variant, frozen, due, planted };
  });
}

describe("the fingerprint function", () => {
  it("hashes the kind, the target, the frozen snapshot hash and the local time, and nothing from the live draft", async () => {
    const made = await scheduledVariant();
    const fingerprint = async () =>
      (
        await t.rows("SELECT app.approval_fingerprint_for($1, $2, $3, NULL) AS fp", [
          made.ws,
          made.variant,
          "publish",
        ])
      )[0]?.fp;
    const expected = expectedOf({
      variant: made.variant,
      channel: made.channel,
      hash: made.frozen,
      localDue: made.due.local_due,
      tz: made.due.due_tz,
    });
    expect(await fingerprint()).toBe(expected);

    // The text of the draft is Arabic with a zero-width non-joiner and an emoji: it is not an input.
    await t.rows(`UPDATE app.post_variants SET "text" = $2 WHERE id = $1`, [
      made.variant,
      "مرحبا‌بالعالم \u{1F600}",
    ]);
    expect(await fingerprint()).toBe(expected);
    const other = await t.admin((client) => plantVersion(client, made.ws, made.planted.post, 2, U.editor));
    await t.rows("UPDATE app.post_variants SET frozen_version_id = $2 WHERE id = $1", [made.variant, other]);
    expect(await fingerprint()).not.toBe(expected);
  });

  it("answers nothing for a variant with no frozen version", async () => {
    const found = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const planted = await plantPost(client, ws, { state: "draft" });
      return { ws, variant: planted.variants[0] as string };
    });
    const answer = await t.rows("SELECT app.approval_fingerprint_for($1, $2, 'publish', NULL) AS fp", [
      found.ws,
      found.variant,
    ]);
    expect(answer[0]?.fp).toBeNull();
  });
});
