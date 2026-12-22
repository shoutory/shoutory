import type { AppPool } from "@shoutory/db/pool";
import { audiencesOf } from "./provider.js";

/** The one client the device grant serves: our own command line. */
export const CLI_CLIENT_ID = "shoutory-cli";

const SCOPES_OF_CLI = [
  "offline_access",
  "posts:read",
  "posts:create",
  "posts:schedule",
  "drafts:create",
  "channels:read",
  "media:read",
  "posts:delete",
];
const GRANTS_OF_CLI = ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"];

// `disabled` is left out of the update: an operator who turned the command line off stays obeyed across restarts.
const UPSERT = `INSERT INTO auth.oauth_client (client_id, name, redirect_uris, scopes, grant_types, response_types,
    token_endpoint_auth_method, application_type, registration_kind)
  VALUES ($1, 'Shoutory CLI', ARRAY[]::text[], $2, $3, ARRAY[]::text[], 'none', 'native', 'manual')
  ON CONFLICT ON CONSTRAINT oauth_client_client_id_key DO UPDATE SET name = EXCLUDED.name,
    redirect_uris = EXCLUDED.redirect_uris, scopes = EXCLUDED.scopes, grant_types = EXCLUDED.grant_types,
    response_types = EXCLUDED.response_types, token_endpoint_auth_method = EXCLUDED.token_endpoint_auth_method,
    application_type = EXCLUDED.application_type, registration_kind = EXCLUDED.registration_kind,
    updated_at = now()`;

/**
 * Writes the command line's client, linked to the API of this origin only. Runs at every start, after the library has
 * created its resource rows, and two instances may run it at once.
 */
export async function upsertCliClient(pool: AppPool, publicOrigin: string): Promise<void> {
  const { api } = audiencesOf(publicOrigin);
  await pool.query(UPSERT, [CLI_CLIENT_ID, SCOPES_OF_CLI, GRANTS_OF_CLI]);
  await pool.query(
    `INSERT INTO auth.oauth_client_resource (client_id, resource_id) VALUES ($1, $2)
     ON CONFLICT ON CONSTRAINT oauth_client_resource_pair_key DO NOTHING`,
    [CLI_CLIENT_ID, api],
  );
  await pool.query("DELETE FROM auth.oauth_client_resource WHERE client_id = $1 AND resource_id <> $2", [
    CLI_CLIENT_ID,
    api,
  ]);
}
