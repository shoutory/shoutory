import { randomBytes, randomUUID } from "node:crypto";
import type { AiProviderKind } from "@shoutory/core/ai";
import { aiKeyAad } from "@shoutory/core/ai/key-aad";
import { SealedSecret, seal } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import type { TenantCtx } from "@shoutory/db/context";
import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { resolveAiKey } from "../../src/ai/resolve.js";

// Which key a call of a workspace uses, and where it goes.
const env = readTestEnv();
const keys = new EnvKeyProvider({
  SHOUTORY_ACTIVE_KEY_ID: "k1",
  SHOUTORY_KEK_K1: Buffer.alloc(32, 3).toString("base64"),
});
const [ORG, WS, OWNER, EDITOR] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const salts = { workspace: randomBytes(32), org: randomBytes(32) };

let db: TestDatabase;
const sql = async (text: string, params: unknown[] = []) =>
  withAdminClient(env, db.name, async (admin) => (await admin.query(text, params)).rows);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  for (const [id, name] of [
    [OWNER, "resolve-owner"],
    [EDITOR, "resolve-editor"],
  ])
    await sql(`INSERT INTO auth."user" (id, name, email) VALUES ($1, $2, $2 || '@example.test')`, [id, name]);
  await sql(
    "INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, 'resolve', 'resolve', 'team')",
    [ORG],
  );
  await sql(
    "INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, 'resolve', 'resolve')",
    [WS, ORG],
  );
  for (const [user, role] of [
    [OWNER, "owner"],
    [EDITOR, "editor"],
  ])
    await sql(
      `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
       SELECT $1, $2, r.id FROM app.roles AS r WHERE r.workspace_id IS NULL AND r.key = $3`,
      [WS, user, role],
    );
  await sql("INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES ($1, $2)", [
    WS,
    salts.workspace,
  ]);
  await sql("INSERT INTO app.organization_key_salts (organization_id, salt) VALUES ($1, $2)", [
    ORG,
    salts.org,
  ]);
});
afterAll(() => db.drop());
beforeEach(async () => {
  await sql("DELETE FROM app.ai_credentials");
  await sql("DELETE FROM app.ai_host_allowlist");
});

interface Planted {
  scope: "workspace" | "org";
  secret: string;
  kind?: AiProviderKind;
  entry?: string;
  revoked?: boolean;
  granted?: boolean;
}

async function plant(o: Planted): Promise<string> {
  const id = randomUUID();
  const scopeId = o.scope === "org" ? ORG : WS;
  const salt = o.scope === "org" ? salts.org : salts.workspace;
  const s = seal(o.secret, aiKeyAad(scopeId, id, 1), keys, salt);
  const parts = [s.formatVersion, s.keyId, s.iv, s.ciphertext, s.tag, s.wrapIv, s.wrapTag, s.wrappedDek];
  await sql(
    `INSERT INTO app.ai_credentials (id, scope, organization_id, workspace_id, provider_kind, host_entry_id, label,
       created_by, revoked_at, key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv,
       key_wrap_tag, key_wrapped_dek)
     VALUES ($1, $2, $3, $4, $5, $6, 'planted', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      id,
      o.scope,
      ORG,
      o.scope === "org" ? null : WS,
      o.kind ?? "openai",
      o.entry ?? null,
      OWNER,
      o.revoked ? new Date() : null,
      ...(o.revoked ? parts.map(() => null) : parts),
    ],
  );
  if (o.granted) await grant(id);
  return id;
}
const grant = (key: string) =>
  sql(
    `INSERT INTO app.ai_credential_workspaces (organization_id, credential_id, workspace_id, granted_by)
     VALUES ($1, $2, $3, $4)`,
    [ORG, key, WS, OWNER],
  );
const entry = async (host: string): Promise<string> =>
  (
    await sql(
      `INSERT INTO app.ai_host_allowlist (organization_id, provider_kind, scheme, host, port, base_path, created_by)
       VALUES ($1, 'openai_compatible', 'https', $2, 443, '/v1', $3) RETURNING id`,
      [ORG, host, OWNER],
    )
  )[0]?.id as string;

const asUser = (id: string): TenantCtx => ({ principalKind: "user", principalId: id });
const AS_JOB: TenantCtx = { principalKind: "job", workspaceIds: [WS] };

const send = vi.fn<typeof fetch>(async () => new Response('{"data":[]}', { status: 200 }));
const fetchFor = () => send;
const sourceKey = vi.fn(async () => new SealedSecret("managed-canary-0001"));

interface Wanted {
  kind?: AiProviderKind;
  entry?: string;
  principal?: TenantCtx;
  source?: boolean;
}
const resolve = (w: Wanted = {}) =>
  resolveAiKey(
    { pool: db.pool("app"), keys, fetchFor, ...(w.source ? { source: { keyFor: sourceKey } } : {}) },
    {
      principal: w.principal ?? asUser(EDITOR),
      workspaceId: WS,
      kind: w.kind ?? "openai",
      ...(w.entry ? { hostEntryId: w.entry } : {}),
    },
  );

/** The key the resolved client sends and the address it sends it to. */
async function used(w: Wanted = {}) {
  send.mockClear();
  const found = await resolve(w);
  if (!found) return null;
  await found.client.listModels();
  const [input, init] = send.mock.calls[0] ?? [];
  const url = new URL(String(input));
  const secret = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "");
  return { from: found.keySource, id: found.credentialId, secret, url: `${url.origin}${url.pathname}` };
}
const OPENAI = "https://api.openai.com/v1/models";

describe("which key a call uses", () => {
  it.each([
    ["a workspace key", [{ scope: "workspace", secret: "ws-1" }], "workspace", "ws-1"],
    [
      "a workspace key over a granted organization key",
      [
        { scope: "org", secret: "org-1", granted: true },
        { scope: "workspace", secret: "ws-1" },
      ],
      "workspace",
      "ws-1",
    ],
    ["a granted organization key", [{ scope: "org", secret: "org-1", granted: true }], "org", "org-1"],
    [
      "a granted organization key where the workspace's is revoked",
      [
        { scope: "workspace", secret: "ws-1", revoked: true },
        { scope: "org", secret: "org-1", granted: true },
      ],
      "org",
      "org-1",
    ],
    ["no organization key that was not granted", [{ scope: "org", secret: "org-1" }], null, ""],
    ["no revoked key", [{ scope: "workspace", secret: "ws-1", revoked: true }], null, ""],
    ["no key of another provider", [{ scope: "workspace", secret: "ws-1", kind: "groq" }], null, ""],
    ["no key at all", [], null, ""],
  ] as const)("%s", async (_name, planted, from, secret) => {
    const ids: string[] = [];
    for (const key of planted) ids.push(await plant(key));
    const got = await used();
    if (from === null) return void expect(got).toBeNull();
    const id = ids[planted.findIndex((key) => key.secret === secret)];
    expect(got).toEqual({ from, id, secret, url: OPENAI });
  });

  it("stops at the next call once the grant is removed", async () => {
    await plant({ scope: "org", secret: "org-1", granted: true });
    expect(await used()).not.toBeNull();
    await sql("DELETE FROM app.ai_credential_workspaces");
    expect(await used()).toBeNull();
  });

  it("serves a background job of the workspace", async () => {
    await plant({ scope: "workspace", secret: "ws-1" });
    expect(await used({ principal: AS_JOB })).toMatchObject({ from: "workspace", secret: "ws-1" });
  });

  it("takes the server of the named entry, address and key together", async () => {
    const [first, second] = [await entry("one.example.test"), await entry("two.example.test")];
    for (const [server, secret] of [
      [first, "one-1"],
      [second, "two-1"],
    ] as const)
      await plant({ scope: "workspace", secret, kind: "openai_compatible", entry: server });
    expect(await used({ kind: "openai_compatible", entry: second })).toMatchObject({
      secret: "two-1",
      url: "https://two.example.test/v1/models",
    });
  });
});

describe("a key source of the deployment", () => {
  beforeEach(() => void sourceKey.mockClear());

  it("is asked only where the workspace and its organization have no key", async () => {
    expect(await used({ source: true })).toEqual({
      from: "managed",
      id: null,
      secret: "managed-canary-0001",
      url: OPENAI,
    });
    expect(sourceKey).toHaveBeenCalledExactlyOnceWith(WS, "openai");
    sourceKey.mockClear();
    await plant({ scope: "workspace", secret: "ws-1" });
    expect(await used({ source: true })).toMatchObject({ from: "workspace" });
    expect(sourceKey).not.toHaveBeenCalled();
  });

  it("is never asked for a server of the customer's own", async () => {
    const server = await entry("one.example.test");
    expect(await used({ kind: "openai_compatible", entry: server, source: true })).toBeNull();
    expect(sourceKey).not.toHaveBeenCalled();
  });

  it("is never asked for a person the definer refuses", async () => {
    await expect(resolve({ principal: asUser(randomUUID()), source: true })).rejects.toMatchObject({
      code: "42501",
    });
    expect(sourceKey).not.toHaveBeenCalled();
  });
});
