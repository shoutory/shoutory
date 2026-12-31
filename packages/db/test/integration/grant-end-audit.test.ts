import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb, requestId } from "../support/approval-db.js";
import { freshWorkspace } from "../support/approval-seed.js";
import { plantUser } from "../support/custom-roles-seed.js";
import { jobAs, SQL, subjectHmac } from "../support/erasure-seed.js";
import { OA } from "../support/members-seed.js";

const t = approvalDb();

// The roads that end a person's app grants from inside the database, where no route writes the line.
type Road =
  | "hand-over"
  | "replayed hand-over"
  | "replayed workspace removal"
  | "replayed organization removal"
  | "erasure";

async function plantGrantee(client: Client, ws: string) {
  const { id: person } = await plantUser(client, "grantee");
  await client.query('UPDATE auth."user" SET email_verified = false WHERE id = $1', [person]);
  await client.query(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     SELECT $1, $2, id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'`,
    [ws, person],
  );
  await client.query(
    "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'member')",
    [OA, person],
  );
  const app = `ended-app-${randomUUID()}`;
  await client.query(
    "INSERT INTO auth.oauth_client (client_id, redirect_uris) VALUES ($1, '{https://client.example.test/cb}')",
    [app],
  );
  const grant = await client.query(
    `INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
     VALUES ($1, $2, $3, '{posts:read}') RETURNING id`,
    [app, person, ws],
  );
  return { person, app, grant: grant.rows[0].id as string };
}

// [the action replayed, the organization, the workspace and the kind of target it names]
const REPLAYS = {
  "replayed hand-over": ["auth.account_handover", null, false, "user"],
  "replayed workspace removal": ["member.removed", OA, true, "member"],
  "replayed organization removal": ["organization.member_removed", OA, false, "member"],
} as const;

async function walk(road: Road, ws: string, person: string) {
  if (road === "hand-over") {
    return t.admin((client) =>
      client.query("SELECT app.account_handover($1, NULL, 'mail', $2, NULL)", [person, requestId()]),
    );
  }
  if (road === "erasure") {
    const [asked] = await t.rows(
      `INSERT INTO app.erasure_requests (id, subject_kind, subject_id, requested_by, subject_hmac, state, created_at)
       VALUES (uuidv7(), 'user', $1, $1, $2, 'queued', now()) RETURNING id`,
      [person, subjectHmac(person)],
    );
    const done = await t.exec(jobAs("erasure"), SQL.applyErasure, [asked?.id, new Date()], "worker");
    expect(done.error?.message).toBeUndefined();
    return;
  }
  const [action, org, named, kind] = REPLAYS[road];
  const done = await t.exec(
    jobAs("restore"),
    "SELECT app.restore_access($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb)",
    [randomUUID(), action, org, named ? ws : null, kind, person, person],
    "worker",
  );
  expect(done.error?.message).toBeUndefined();
}

describe("every app grant that ends has its audit line", () => {
  it.each<Road>([
    "hand-over",
    "replayed hand-over",
    "replayed workspace removal",
    "replayed organization removal",
    "erasure",
  ])("%s", async (road) => {
    const made = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      return { ws, ...(await plantGrantee(client, ws)) };
    });
    await walk(road, made.ws, made.person);
    const written = await t.rows(
      `SELECT workspace_id, metadata FROM app.audit_logs
       WHERE action = 'oauth.grant_revoked' AND resource_kind = 'oauth_grant' AND resource_id = $1`,
      [made.grant],
    );
    expect(written).toEqual([{ workspace_id: made.ws, metadata: { client_id: made.app } }]);
  });
});
