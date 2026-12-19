import { randomUUID } from "node:crypto";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { type Fixture, PEPPER } from "../integration/auth/harness.js";
import { seedFrozenVersion } from "./ledger-seed.js";
import { cookieNamed, DEVICE_COOKIE, digestOf, NONCE_COOKIE, newToken, type Page } from "./portal.js";
import { seedChannel, seedWorkspace, unique } from "./tenancy.js";

export const SHARE_PAGE = "/api/share/page";
export const SHARE_OPEN = "/api/share/open";
export const SHARE_CALENDAR = "/api/share/calendar";
export const SHARE_PREVIEW = "/api/share/preview";
export const SHARE_COMMENT = "/api/share/preview/comment";
export const SHARE_MEDIA = "/api/share/media";

export type ShareKind = "calendar" | "preview";

// Values that must never reach a share answer; each is planted on a field the allow-list leaves out.
export const CANARY = {
  setting: "share-canary-setting-value",
  newer: "share-canary-newer-unapproved",
  team: "share-canary-team-comment",
  label: "share-canary-label-name",
  campaign: "share-canary-campaign-name",
  channelHandle: "share-canary-channel-handle",
  organization: "share-canary-organization-name",
};

export interface Shared {
  readonly ws: string;
  readonly post: string;
  readonly version: string;
  readonly variant: string;
  readonly channel: string;
  readonly author: string;
}

type Db = Parameters<Parameters<Fixture["admin"]>[0]>[0];

// A scheduled target whose frozen text is shown, with a newer unapproved version and every canary planted around it.
export async function plantShared(
  fx: Fixture,
  org: string,
  author: string,
  o: { workspace?: string; opState?: string } = {},
): Promise<Shared> {
  const ws = o.workspace ?? (await seedWorkspace(fx, org));
  const channel = await seedChannel(fx, ws, "connected", unique("share-channel"), "fixture_oauth");
  return fx.admin(async (client: Db) => {
    await client.query("UPDATE app.channels SET handle = $2 WHERE id = $1", [channel, CANARY.channelHandle]);
    await client.query("UPDATE app.organizations SET name = $2 WHERE id = $1", [org, CANARY.organization]);
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'scheduled') RETURNING id",
        [ws, author],
      )
    ).rows[0].id as string;
    const version = await seedFrozenVersion(client, ws, post, channel);
    await client.query(
      `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{draft,variants,0,settings}', $2::jsonb)
       WHERE id = $1`,
      [version, JSON.stringify({ canary: CANARY.setting })],
    );
    const newer = (
      await client.query(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
         SELECT workspace_id, post_id, 2, 'scheduled',
           jsonb_set(snapshot, '{draft,variants,0,text}', to_jsonb($2::text)), decode(repeat('cd', 32), 'hex'), $3
         FROM app.post_versions WHERE id = $1 RETURNING id`,
        [version, CANARY.newer, author],
      )
    ).rows[0].id as string;
    const queue = (
      await client.query(
        "INSERT INTO app.queues (workspace_id, name, tz, paused_at) VALUES ($1, $2, 'UTC', now()) RETURNING id",
        [ws, "share-canary-paused-queue"],
      )
    ).rows[0].id as string;
    await client.query("UPDATE app.posts SET current_version_id = $2, queue_id = $3 WHERE id = $1", [
      post,
      newer,
      queue,
    ]);
    const variant = (
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at, local_due, due_tz,
           frozen_version_id)
         VALUES ($1, $2, $3, 'scheduled', now() + interval '1 day', now() + interval '1 day', 'UTC', $4) RETURNING id`,
        [ws, post, channel, version],
      )
    ).rows[0].id as string;
    await plantFilings(client, { ws, post, version, author });
    if (o.opState) await plantOperation(client, { ws, variant, channel, author, state: o.opState });
    return { ws, post, version, variant, channel, author };
  });
}

// The fields a share answer must leave out: a label, a campaign and a team-only comment.
async function plantFilings(
  client: Db,
  w: { ws: string; post: string; version: string; author: string },
): Promise<void> {
  const label = (
    await client.query(
      "INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, $2, 'red') RETURNING id",
      [w.ws, CANARY.label],
    )
  ).rows[0].id as string;
  await client.query("INSERT INTO app.post_labels (workspace_id, post_id, label_id) VALUES ($1, $2, $3)", [
    w.ws,
    w.post,
    label,
  ]);
  const campaign = (
    await client.query(
      "INSERT INTO app.campaigns (workspace_id, name, colour) VALUES ($1, $2, 'blue') RETURNING id",
      [w.ws, CANARY.campaign],
    )
  ).rows[0].id as string;
  await client.query("UPDATE app.posts SET campaign_id = $2 WHERE id = $1", [w.post, campaign]);
  await client.query(
    `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
     VALUES ($1, $2, $3, 'team', 'member', $4, $5)`,
    [w.ws, w.post, w.version, w.author, CANARY.team],
  );
}

async function plantOperation(
  client: Db,
  w: { ws: string; variant: string; channel: string; author: string; state: string },
): Promise<void> {
  await client.query("BEGIN");
  await client.query("SET LOCAL session_replication_role = replica");
  await client.query(
    `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
       fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at,
       lateness_deadline)
     VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'publish', $4, 'none', 1, 'S', $5, $6, 60,
       now(), now(), now() + interval '2 hours')`,
    [w.ws, w.variant, w.channel, w.state, randomUUID(), w.author],
  );
  await client.query("COMMIT");
}

export type ShareState = "live" | "consumed" | "revoked" | "expired";

export interface ShareWorld {
  readonly ws: string;
  readonly link: string;
  readonly kind: ShareKind;
  readonly token: string;
  readonly device: string;
  readonly cookie: string;
}

// A link planted by plain SQL; a consumed link holds the digest of `device`, the cookie of the browser that opened it.
export async function plantShare(
  fx: Fixture,
  ws: string,
  createdBy: string,
  kind: ShareKind,
  o: { state?: ShareState; item?: { post: string; version: string }; commented?: boolean } = {},
): Promise<ShareWorld> {
  const state = o.state ?? "live";
  const token = newToken();
  const device = newToken();
  const link = await fx.admin(async (client: Db) => {
    const made = (
      await client.query(
        `INSERT INTO app.share_links (workspace_id, kind, token_hash, device_cookie_hash, expires_at, revoked_at,
           consumed_at, comment_at, created_by)
         VALUES ($1, $2, $3, $4, ${state === "expired" ? "now() - interval '1 hour'" : "now() + interval '14 days'"},
           ${state === "revoked" ? "now()" : "NULL"}, ${kind === "preview" && state === "consumed" ? "now()" : "NULL"},
           ${o.commented ? "now()" : "NULL"}, $5) RETURNING id`,
        [ws, kind, digestOf(token), state === "consumed" ? digestOf(device) : null, createdBy],
      )
    ).rows[0].id as string;
    if (o.item) {
      await client.query(
        "INSERT INTO app.share_link_items (workspace_id, link_id, post_id, version_id) VALUES ($1, $2, $3, $4)",
        [ws, made, o.item.post, o.item.version],
      );
    }
    return made;
  });
  return { ws, link, kind, token, device, cookie: `${DEVICE_COOKIE}=${device}` };
}

export async function loadSharePage(fx: Fixture, peer?: string): Promise<Page> {
  const response = await fx.request(SHARE_PAGE, peer ? { peer } : {});
  const body = (await response.clone().json()) as { data?: { nonce?: string } };
  return {
    nonce: body.data?.nonce ?? "",
    cookie: `${NONCE_COOKIE}=${cookieNamed(response, NONCE_COOKIE)?.value ?? ""}`,
    response,
  };
}

export async function postShareOpen(
  fx: Fixture,
  token: string,
  kind: ShareKind,
  o: { peer?: string; device?: string; nonce?: string | null; cookieNonce?: boolean } = {},
) {
  const page = await loadSharePage(fx, o.peer);
  const cookie = [
    o.cookieNonce === false ? "" : page.cookie,
    o.device === undefined ? "" : `${DEVICE_COOKIE}=${o.device}`,
  ]
    .filter(Boolean)
    .join("; ");
  const response = await fx.request(SHARE_OPEN, {
    ...(o.peer ? { peer: o.peer } : {}),
    headers: cookie ? { cookie } : {},
    body: { token, kind, ...(o.nonce === null ? {} : { nonce: o.nonce ?? page.nonce }), remember: false },
  });
  return { response, body: (await response.clone().json()) as { data?: { state?: string } } };
}

const pepper = new SealedSecret(PEPPER);

/** Empties a bucket the way a run of failures would, after one request has made its row. */
export async function drainBucket(fx: Fixture, scope: string, subject: string): Promise<void> {
  await fx.admin((client) =>
    client.query(
      "UPDATE app.rate_buckets SET tokens = 0, refilled_at = clock_timestamp() + interval '1 hour' WHERE scope = $1 AND key = $2",
      [scope, pepperDigest(pepper, scope, subject)],
    ),
  );
}

let keyNo = 0;
export const shareCall = (
  fx: Fixture,
  cookie: string | undefined,
  method: string,
  path: string,
  body?: unknown,
  peer?: string,
) =>
  fx.request(path, {
    method,
    headers: {
      ...(cookie === undefined ? {} : { cookie }),
      ...(method === "POST" ? { "idempotency-key": `share-key-${++keyNo}` } : {}),
    },
    ...(body === undefined ? {} : { body }),
    ...(peer === undefined ? {} : { peer }),
  });
