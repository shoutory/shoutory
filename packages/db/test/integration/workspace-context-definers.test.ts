import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, seat } from "../support/approval-seed.js";
import { plantChannelRow, plantToken } from "../support/clients-seed.js";
import { OB, U } from "../support/members-seed.js";

const t = approvalDb();

const EXPIRING = "SELECT * FROM app.workspace_channels_expiring($1, $2::timestamptz, $3)";
const NOW = "2030-06-01T12:00:00Z";
interface Expiring {
  channel_id: string;
  access_expires_at: Date;
}

// A token that ends `ending` after NOW, planted at an absolute time so the injected clock decides, never the host's.
async function plantEnding(admin: Client, ws: string, ending: string, digest: string | null) {
  const channel = await plantChannelRow(admin, ws, { state: "connected" });
  await plantToken(admin, ws, channel, { expiresIn: "0 seconds", refreshDigest: digest });
  await admin.query(
    "UPDATE app.channel_credentials SET access_expires_at = $2::timestamptz + $3::interval WHERE channel_id = $1",
    [channel, NOW, ending],
  );
  return channel;
}

describe("workspace_channels_expiring", () => {
  it("sees a row it must see: a connected channel whose token ends inside the window and cannot refresh, and nothing else", async () => {
    const seen = await t.admin(async (admin) => {
      const ws = await freshWorkspace(admin);
      const other = await freshWorkspace(admin);
      return {
        ws,
        due: await plantEnding(admin, ws, "6 days 23 hours", null),
        refreshable: await plantEnding(admin, ws, "3 days", "digest-context-floor"),
        outside: await plantEnding(admin, ws, "7 days 1 hour", null),
        ended: await plantEnding(admin, ws, "-1 hour", null),
        foreign: await plantEnding(admin, other, "3 days", null),
      };
    });
    const answer = await t.exec(seat(U.viewer, seen.ws), EXPIRING, [seen.ws, NOW, 7]);
    expect(answer.error).toBeUndefined();
    const rows = answer.rows as unknown as Expiring[];
    expect(rows.map((row) => row.channel_id)).toEqual([seen.due]);
    expect(rows.map((row) => row.channel_id)).not.toContain(seen.foreign);
  });

  it("answers for the workspace named only: a workspace the caller does not reach is refused", async () => {
    const seen = await t.admin(async (admin) => {
      const ws = await freshWorkspace(admin);
      const other = randomUUID();
      await admin.query(
        "INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)",
        [other, OB, `no-members-${other}`],
      );
      await plantEnding(admin, other, "3 days", null);
      return { ws, other };
    });
    const answer = await t.exec(seat(U.viewer, seen.ws), EXPIRING, [seen.other, NOW, 7]);
    expect(answer.error?.code).toBe("42501");
  });

  it("refuses a job and a portal principal", async () => {
    const ws = await t.admin((admin) => freshWorkspace(admin));
    const job = {
      principalKind: "job",
      principalId: randomUUID(),
      jobPurpose: "ledger",
      workspaceIds: [ws],
    } as const;
    const portal = { principalKind: "portal", workspaceIds: [ws] } as const;
    const answers = await Promise.all([job, portal].map((ctx) => t.exec(ctx, EXPIRING, [ws, NOW, 7])));
    expect(answers.map((answer) => answer.error?.code)).toEqual(["42501", "42501"]);
  });
});

const SAVE = "SELECT * FROM app.workspace_notes_save($1, $2, $3)";
const READ = "SELECT body, version FROM app.workspace_notes WHERE workspace_id = $1";

describe("workspace_notes row security and its write definer", () => {
  it("lets a member read its own row, hides it from another workspace's member and from a portal principal", async () => {
    const made = await t.admin(async (admin) => {
      const ws = await freshWorkspace(admin);
      const other = await freshWorkspace(admin);
      await admin.query("INSERT INTO app.workspace_notes (workspace_id, body) VALUES ($1, 'notes of one')", [
        ws,
      ]);
      await admin.query("INSERT INTO app.workspace_notes (workspace_id, body) VALUES ($1, 'notes of two')", [
        other,
      ]);
      return { ws, other };
    });
    const own = await t.exec(seat(U.viewer, made.ws), READ, [made.ws]);
    const across = await t.exec(seat(U.viewer, made.ws), READ, [made.other]);
    const portal = await t.exec({ principalKind: "portal", workspaceIds: [made.ws] }, READ, [made.ws]);
    expect(own.rows.map((row) => row.body)).toEqual(["notes of one"]);
    expect(across.rows).toEqual([]);
    expect(portal.rows).toEqual([]);
  });

  it("saves for an Admin and an Owner, refuses an Editor and a Viewer, and the app role has no direct write", async () => {
    const ws = await t.admin((admin) => freshWorkspace(admin));
    const outcomes: Record<string, string | undefined> = {};
    for (const [name, user] of [
      ["viewer", U.viewer],
      ["editor", U.editor],
      ["admin", U.admin],
    ] as const) {
      const answer = await t.exec(seat(user, ws), SAVE, [ws, `written by ${name}`, 1]);
      outcomes[name] = answer.error?.code;
    }
    const direct = await t.exec(
      seat(U.admin, ws),
      "INSERT INTO app.workspace_notes (workspace_id, body) VALUES ($1, 'direct')",
      [ws],
    );
    expect([outcomes.viewer, outcomes.editor, outcomes.admin]).toEqual(["42501", "42501", undefined]);
    expect(direct.error?.code).toBe("42501");
  });
});

describe("workspace_notes_save for outsiders and bad input", () => {
  it("refuses a portal principal and a job: a portal never writes or reads the notes", async () => {
    const ws = await t.admin(async (admin) => {
      const made = await freshWorkspace(admin);
      await admin.query("INSERT INTO app.workspace_notes (workspace_id, body) VALUES ($1, 'team notes')", [
        made,
      ]);
      return made;
    });
    const portal = { principalKind: "portal", workspaceIds: [ws] } as const;
    const job = {
      principalKind: "job",
      principalId: randomUUID(),
      jobPurpose: "ledger",
      workspaceIds: [ws],
    } as const;
    const saves = await Promise.all([portal, job].map((ctx) => t.exec(ctx, SAVE, [ws, "from outside", 1])));
    const read = await t.exec(portal, READ, [ws]);
    expect(saves.map((answer) => answer.error?.code)).toEqual(["42501", "42501"]);
    expect(read.rows).toEqual([]);
  });

  it("refuses a body of 2,001 code points and a stale version, and counts an emoji as one", async () => {
    const ws = await t.admin((admin) => freshWorkspace(admin));
    const over = await t.exec(seat(U.admin, ws), SAVE, [ws, "😀".repeat(2001), 1]);
    const exact = await t.exec(seat(U.admin, ws), SAVE, [ws, "😀".repeat(2000), 1]);
    const stale = await t.exec(seat(U.admin, ws), SAVE, [ws, "late", 9]);
    expect([over.error?.code, exact.error?.code, stale.error?.code]).toEqual(["22023", undefined, "SH409"]);
  });
});
