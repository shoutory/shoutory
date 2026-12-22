import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantPolicy,
  plantPost,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

describe("the coverage function", () => {
  const COVERS = "SELECT app.approval_covers($1, $2) AS covered";
  const postOf = (ws: string, origin: string) =>
    t.admin(async (client) => {
      const { post } = await plantPost(client, ws, { state: "draft" });
      await client.query("UPDATE app.posts SET origin = $2 WHERE id = $1", [post, origin]);
      return post;
    });
  const covered = async (ws: string, origin: string) =>
    (await t.exec(seat(U.editor, ws), COVERS, [ws, await postOf(ws, origin)])).rows[0]?.covered;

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
        await markNeedsApproval(client, home, U.editor);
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
    const answer = await t.exec(seat(U.editor, other), COVERS, [ws, await postOf(ws, "ui")]);
    expect(answer.error?.code).toBe("42501");
  });
});

describe("the coverage function for a key of another workspace", () => {
  it("is refused, as a person of another workspace is", async () => {
    const { ws, post, foreign } = await t.admin(async (client) => {
      const home = await freshWorkspace(client);
      const other = await freshWorkspace(client);
      const { key } = await plantAgent(client, { ws: other, createdBy: U.editor });
      const planted = await plantPost(client, home, { state: "draft" });
      return { ws: home, post: planted.post, foreign: keySeat(key, other) };
    });
    const answer = await t.exec(foreign, "SELECT app.approval_covers($1, $2) AS covered", [ws, post]);
    expect(answer.error?.code).toBe("42501");
  });
});

describe("the coverage function by who wrote the post", () => {
  it.each([
    ["a bounded agent's post", "bounded", false],
    ["a supervised agent's post", "supervised", true],
    ["a member's post", null, true],
  ] as const)("under an active policy covers %s: %s", async (_title, mode, expected) => {
    const { ws, post } = await t.admin(async (client) => {
      const home = await freshWorkspace(client);
      await plantPolicy(client, home);
      if (!mode) await markNeedsApproval(client, home, U.editor);
      const author = mode
        ? (await plantAgent(client, { ws: home, createdBy: U.editor, policy: { mode } })).key
        : U.editor;
      const planted = await plantPost(client, home, { state: "draft", author });
      if (mode) {
        await client.query(
          "UPDATE app.posts SET author_kind = 'service', origin_principal = $2 WHERE id = $1",
          [planted.post, author],
        );
      }
      return { ws: home, post: planted.post };
    });
    const asked = await t.exec(seat(U.editor, ws), "SELECT app.approval_covers($1, $2) AS covered", [
      ws,
      post,
    ]);
    expect(asked.rows[0]?.covered).toBe(expected);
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
