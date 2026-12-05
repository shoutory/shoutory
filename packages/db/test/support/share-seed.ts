import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantChannel } from "./approval-seed.js";
import { OA, U } from "./members-seed.js";

// Plants share links and the posts they show by plain SQL as the superuser, so no feature code is involved.

export type ShareKind = "calendar" | "preview";
export type ShareState = "live" | "revoked" | "expired" | "consumed";

export const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

export interface PlantedLink {
  link: string;
  token: Buffer;
  device: Buffer | null;
}

export async function plantShareLink(
  admin: Client,
  ws: string,
  kind: ShareKind,
  o: {
    state?: ShareState;
    item?: { post: string; version: string };
    device?: Buffer | null;
    commented?: boolean;
  } = {},
): Promise<PlantedLink> {
  const state = o.state ?? "live";
  const token = digest(`share-token-${randomUUID()}`);
  const device = o.device === undefined ? null : o.device;
  const link = (
    await admin.query(
      `INSERT INTO app.share_links (workspace_id, kind, token_hash, device_cookie_hash, expires_at, revoked_at,
         consumed_at, comment_at, created_by)
       VALUES ($1, $2, $3, $4, ${state === "expired" ? "now() - interval '1 hour'" : "now() + interval '14 days'"},
         ${state === "revoked" ? "now()" : "NULL"}, ${state === "consumed" ? "now()" : "NULL"},
         ${o.commented ? "now()" : "NULL"}, $5) RETURNING id`,
      [ws, kind, token, device, U.admin],
    )
  ).rows[0].id as string;
  if (o.item) {
    await admin.query(
      "INSERT INTO app.share_link_items (workspace_id, link_id, post_id, version_id) VALUES ($1, $2, $3, $4)",
      [ws, link, o.item.post, o.item.version],
    );
  }
  return { link, token, device };
}

export const shareCtx = (ws: string, link: string): TenantCtx => ({
  principalKind: "portal",
  portalGrantId: link,
  organizationId: OA,
  workspaceIds: [ws],
});

export interface SharedPost {
  post: string;
  version: string;
  variant: string;
  channel: string;
}

// One target of a post with its frozen version, as a calendar shows it. The newer version stands for an unapproved edit.
export async function plantShown(
  admin: Client,
  ws: string,
  o: {
    scheduleState?: string;
    opState?: string | null;
    text?: string;
    newerText?: string;
    dueSeconds?: number;
    media?: string;
  } = {},
): Promise<SharedPost> {
  const channel = await plantChannel(admin, ws);
  const post = (
    await admin.query(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status)
       VALUES ($1, 'user', $2, 'scheduled') RETURNING id`,
      [ws, U.editor],
    )
  ).rows[0].id as string;
  const snapshotOf = (text: string) => ({
    version: 1,
    draft: {
      variants: [
        {
          channel_id: channel,
          locale: null,
          post_type: o.media ? "image" : "text",
          text,
          parts: [],
          settings: { canary: "share-canary-setting" },
          media: o.media ? [{ media_id: o.media, alt_text: null, crop: null }] : [],
        },
      ],
    },
    resolved: { variants: [] },
    media: {},
    manifestDigest: {},
  });
  const version = await plantStoredVersion(admin, ws, post, 1, snapshotOf(o.text ?? "share-shown-text"));
  let current = version;
  if (o.newerText !== undefined)
    current = await plantStoredVersion(admin, ws, post, 2, snapshotOf(o.newerText));
  await admin.query("UPDATE app.posts SET current_version_id = $3 WHERE workspace_id = $1 AND id = $2", [
    ws,
    post,
    current,
  ]);
  const variant = (
    await admin.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, local_due, due_tz, due_at,
         frozen_version_id)
       VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5::float8), 'UTC',
         now() + make_interval(secs => $5::float8), $6) RETURNING id`,
      [
        ws,
        post,
        channel,
        o.scheduleState ?? "scheduled",
        o.dueSeconds ?? 86_400,
        o.scheduleState === "draft" || o.scheduleState === "needs_approval" ? null : version,
      ],
    )
  ).rows[0].id as string;
  if (o.opState) await plantTargetOperation(admin, ws, variant, channel, o.opState);
  return { post, version, variant, channel };
}

async function plantStoredVersion(
  admin: Client,
  ws: string,
  post: string,
  no: number,
  snapshot: unknown,
): Promise<string> {
  return (
    await admin.query(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, $3, 'scheduled', $4::jsonb, $5, $6) RETURNING id`,
      [ws, post, no, JSON.stringify(snapshot), digest(`${post}-${no}`), U.editor],
    )
  ).rows[0].id as string;
}

async function plantTargetOperation(
  admin: Client,
  ws: string,
  variant: string,
  channel: string,
  state: string,
): Promise<void> {
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(
      `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
         fencing_token, last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, blocked_since,
         reason_code)
       VALUES ($1, $2, $3, 'approval-floor', 'publish.approval-floor', 'publish', $4, 'none', 1, 'S', now(),
         now() + interval '2 hours', $5, $6, CASE WHEN $4 = 'blocked_reconnect' THEN now() END,
         CASE WHEN $4 = 'blocked_reconnect' THEN 'pending' END)`,
      [ws, variant, channel, state, `share-${randomUUID()}`, U.editor],
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

export async function plantMedium(admin: Client, ws: string, name: string): Promise<string> {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, byte_size, sha256, state, source,
       created_by)
     VALUES ($1, $2, $3, 'picture.png', 'image/png', 1000, $4, 'ready', 'upload', $5)`,
    [id, ws, `ws/${ws}/${name}`, digest(name), U.editor],
  );
  for (const profile of ["thumb", "stripped"]) {
    await admin.query(
      `INSERT INTO app.media_derivatives (workspace_id, media_id, profile, object_key, state, sha256, byte_size)
       VALUES ($1, $2, $3, $4, 'ready', $5, 100)`,
      [ws, id, profile, `ws/${ws}/${name}-${profile}`, digest(`${name}-${profile}`)],
    );
  }
  return id;
}
