import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { U } from "./members-seed.js";
import { digest, shareCtx } from "./share-seed.js";

// Plants connect links and the channels a link connects around by plain SQL as the superuser, so no feature code is
// involved. The link's facts are its provider, the host fixed on it and the account the agency expects.

export type ConnectState = "live" | "revoked" | "expired";

export interface PlantedConnect {
  link: string;
  token: Buffer;
  device: Buffer;
}

export async function plantConnectLink(
  admin: Client,
  ws: string,
  o: {
    state?: ConnectState;
    provider?: string;
    host?: string | null;
    expected?: string | null;
    device?: Buffer;
  } = {},
): Promise<PlantedConnect> {
  const state = o.state ?? "live";
  const token = digest(`connect-token-${randomUUID()}`);
  const device = o.device ?? digest(`connect-device-${randomUUID()}`);
  const link = (
    await admin.query(
      `INSERT INTO app.share_links (workspace_id, kind, token_hash, expires_at, revoked_at, created_by)
       VALUES ($1, 'connect', $2, ${state === "expired" ? "now() - interval '1 hour'" : "now() + interval '14 days'"},
         ${state === "revoked" ? "now()" : "NULL"}, $3) RETURNING id`,
      [ws, token, U.admin],
    )
  ).rows[0].id as string;
  await plantDevice(admin, ws, link, device);
  await admin.query(
    `INSERT INTO app.share_link_connect (workspace_id, link_id, provider_id, instance_host, expected_account)
     VALUES ($1, $2, $3, $4, $5)`,
    [ws, link, o.provider ?? "fixture_oauth", o.host ?? null, o.expected ?? null],
  );
  return { link, token, device };
}

// A connect link keeps one session per device that opened it.
export async function plantDevice(admin: Client, ws: string, link: string, device: Buffer): Promise<void> {
  await admin.query(
    "INSERT INTO app.share_link_devices (workspace_id, link_id, device_cookie_hash) VALUES ($1, $2, $3)",
    [ws, link, device],
  );
}

export const connectCtx = (ws: string, link: string) => shareCtx(ws, link);

export const sealed = () => [
  1,
  "k1",
  randomBytes(12),
  randomBytes(48),
  randomBytes(16),
  randomBytes(12),
  randomBytes(16),
  randomBytes(48),
];

// A channel of the workspace with an active credential of generation 1, as a member's connect leaves it.
export async function plantConnected(
  admin: Client,
  ws: string,
  o: { account: string; state?: string; provider?: string },
): Promise<string> {
  const state = o.state ?? "connected";
  const channel = (
    await admin.query(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name,
         connection_state, state_reason, reconnect_deadline)
       VALUES ($1, $2, 'profile', $3, 'member connected', $4,
         CASE WHEN $4 = 'disabled' THEN 'admin_disabled' END,
         CASE WHEN $4 = 'disabled' THEN now() + interval '10 days' END) RETURNING id`,
      [ws, o.provider ?? "fixture_oauth", o.account, state],
    )
  ).rows[0].id as string;
  const [format, key, iv, ciphertext, tag, wrapIv, wrapTag, dek] = sealed();
  await admin.query(
    `INSERT INTO app.channel_credentials (workspace_id, channel_id, generation, kind, format_version, key_id, iv,
       ciphertext, auth_tag, wrap_iv, wrap_tag, wrapped_dek, access_expires_at, refresh_token_digest, state)
     VALUES ($1, $2, 1, 'channel_token', $3, $4, $5, $6, $7, $8, $9, $10, now() + interval '1 hour', 'digest-member',
       'active')`,
    [ws, channel, format, key, iv, ciphertext, tag, wrapIv, wrapTag, dek],
  );
  return channel;
}
