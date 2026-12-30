import { randomBytes, randomUUID } from "node:crypto";
import { aiKeyAad } from "@shoutory/core/ai/key-aad";
import { seal } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import { readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";

// A workspace with one editor, a sealed key on a server of its own and the AI settings that choose it.
export const callKeys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 3).toString("base64"),
});

export type Sql = (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

export const sqlOn =
  (db: () => TestDatabase): Sql =>
  (text, params = []) =>
    withAdminClient(readTestEnv(), db().name, async (admin) => (await admin.query(text, params)).rows);

export interface CallWorld {
  readonly org: string;
  readonly ws: string;
  readonly editor: string;
  readonly key: string;
}

export interface Server {
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
}

async function plantPeople(sql: Sql, org: string, ws: string, editor: string): Promise<void> {
  await sql(`INSERT INTO auth."user" (id, name, email) VALUES ($1, 'ai-call', $2)`, [
    editor,
    `${editor}@example.test`,
  ]);
  await sql("INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, $2, $2, 'team')", [
    org,
    `call-${org}`,
  ]);
  await sql("INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)", [
    ws,
    org,
    `call-${ws}`,
  ]);
  const owner = randomUUID();
  await sql(`INSERT INTO auth."user" (id, name, email) VALUES ($1, 'ai-call-owner', $2)`, [
    owner,
    `${owner}@example.test`,
  ]);
  // The Owner first: a workspace holds exactly one.
  for (const [user, role] of [
    [owner, "owner"],
    [editor, "editor"],
  ])
    await sql(
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
       SELECT $1, $2, r.id FROM app.roles AS r WHERE r.workspace_id IS NULL AND r.key = $3`,
      [ws, user, role],
    );
}

async function plantKey(sql: Sql, w: Omit<CallWorld, "key">, entry: string, secret: string): Promise<string> {
  const id = randomUUID();
  const salt = randomBytes(32);
  await sql("INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES ($1, $2)", [w.ws, salt]);
  const s = seal(secret, aiKeyAad(w.ws, id, 1), callKeys, salt);
  await sql(
    `INSERT INTO app.ai_credentials (id, scope, organization_id, workspace_id, provider_kind, host_entry_id, label,
       created_by, key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv, key_wrap_tag,
       key_wrapped_dek)
     VALUES ($1, 'workspace', $2, $3, 'openai_compatible', $4, 'planted', $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      id,
      w.org,
      w.ws,
      entry,
      w.editor,
      s.formatVersion,
      s.keyId,
      s.iv,
      s.ciphertext,
      s.tag,
      s.wrapIv,
      s.wrapTag,
      s.wrappedDek,
    ],
  );
  return id;
}

export async function plantCallWorld(sql: Sql, server: Server, secret: string): Promise<CallWorld> {
  const at = { org: randomUUID(), ws: randomUUID(), editor: randomUUID() };
  await plantPeople(sql, at.org, at.ws, at.editor);
  const [entry] = await sql(
    `INSERT INTO app.ai_host_allowlist (organization_id, provider_kind, scheme, host, port, base_path, created_by)
     VALUES ($1, 'openai_compatible', $2, $3, $4, '/v1', $5) RETURNING id`,
    [at.org, server.scheme, server.host, server.port, at.editor],
  );
  const key = await plantKey(sql, at, entry?.id as string, secret);
  await sql(
    `INSERT INTO app.workspace_ai_settings (workspace_id, provider_kind, host_entry_id, model, daily_credit_cap)
     VALUES ($1, 'openai_compatible', $2, 'model-a', 1000000)`,
    [at.ws, entry?.id],
  );
  return { ...at, key };
}
