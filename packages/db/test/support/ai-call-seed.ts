import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAiKey, plantEntry, plantGrant } from "./ai-seed.js";
import { IP, requestId } from "./approval-db.js";
import { plantClient, plantMember, plantOrganization, plantUser } from "./clients-seed.js";
import { seatIn } from "./erasure-seed.js";

// A workspace with AI ready to use, and the statements the call tests run against it.
export interface CallScene {
  readonly org: string;
  readonly orgOwner: string;
  readonly ws: string;
  readonly owner: string;
  readonly admin: string;
  readonly ada: string;
  readonly ben: string;
  readonly key: string;
  /** The model server the key and the settings are on, where the scene has one. */
  readonly server?: string;
}

export interface SceneWanted {
  readonly cap?: number;
  readonly scope?: "org" | "workspace";
  readonly server?: boolean | undefined;
}

const OWNER_OF = `SELECT m.user_id FROM app.workspace_members AS m JOIN app.roles AS r ON r.id = m.role_id
  WHERE m.workspace_id = $1 AND r.key = 'owner'`;

async function plantPerson(admin: Client, ws: string, role: string): Promise<string> {
  const user = await plantUser(admin, `ai-${role}`);
  await plantMember(admin, ws, user, role);
  return user;
}

async function plantCallKey(
  admin: Client,
  at: { organization: string; user: string; workspace: string },
  scope: "org" | "workspace",
  server: string | undefined,
): Promise<string> {
  const on = server === undefined ? {} : { kind: "openai_compatible", entry: server };
  if (scope === "workspace") return plantAiKey(admin, { ...at, ...on, scope });
  const key = await plantAiKey(admin, { organization: at.organization, user: at.user, ...on, scope });
  await plantGrant(admin, { ...at, key });
  return key;
}

// An organization of its own each time: an organization holds one live key for a provider.
export async function plantCallScene(admin: Client, wanted: SceneWanted = {}): Promise<CallScene> {
  const { org, owner: orgOwner } = await plantOrganization(admin);
  const ws = await plantClient(admin, org, "ai");
  const at = { organization: org, user: orgOwner, workspace: ws };
  const server = wanted.server ? await plantEntry(admin, org, orgOwner) : undefined;
  const scene = {
    org,
    orgOwner,
    ws,
    owner: (await admin.query(OWNER_OF, [ws])).rows[0]?.user_id as string,
    admin: await plantPerson(admin, ws, "admin"),
    ada: await plantPerson(admin, ws, "editor"),
    ben: await plantPerson(admin, ws, "editor"),
    key: await plantCallKey(admin, at, wanted.scope ?? "workspace", server),
    ...(server === undefined ? {} : { server }),
  };
  await chooseFor(admin, scene, wanted.cap);
  return scene;
}

const kindOf = (s: CallScene) => (s.server === undefined ? "openai" : "openai_compatible");

const chooseFor = (admin: Client, s: CallScene, cap = 5_000_000) =>
  admin.query(
    `INSERT INTO app.workspace_ai_settings (workspace_id, provider_kind, host_entry_id, model, daily_credit_cap)
     VALUES ($1, $2, $3, 'model-a', $4)`,
    [s.ws, kindOf(s), s.server ?? null, cap],
  );

/** Another workspace of the scene's organization on the same organization key, with an editor as its `ada`. */
export async function plantSecondWorkspace(admin: Client, s: CallScene): Promise<CallScene> {
  const ws = await plantClient(admin, s.org, "ai-second");
  await plantGrant(admin, { organization: s.org, key: s.key, workspace: ws, user: s.orgOwner });
  const second = { ...s, ws, ada: await plantPerson(admin, ws, "editor") };
  await chooseFor(admin, second);
  return second;
}

export const removeServer = (s: CallScene): Write => [
  "SELECT app.ai_host_remove($1, $2, $3, $4)",
  [s.org, s.server, requestId(), IP],
];

export type Write = readonly [string, unknown[]];

export const startCall = (
  s: CallScene,
  reserve = 1_000,
  call: string = randomUUID(),
  purpose = "rewrite",
): Write => [
  "SELECT app.ai_call_start($1, $2, $3, 1, $5, $6, 'model-a', $7, NULL, $4)",
  [call, s.ws, s.key, reserve, kindOf(s), s.server ?? null, purpose],
];
export const switchAi = (s: CallScene, on: boolean): Write => [
  "SELECT app.ai_settings_switch($1, $2, $3, $4)",
  [s.ws, on, requestId(), IP],
];
export const chooseProvider = (s: CallScene, kind: string, model = "model-a"): Write => [
  "SELECT app.ai_settings_save($1, $2, NULL, $3, 5000000, $4, $5)",
  [s.ws, kind, model, requestId(), IP],
];
const SAVE = "SELECT app.ai_settings_save($1, $2, NULL, $3, $4, $5, $6)";
export const saveLimit = (s: CallScene, cap: number): Write => [
  SAVE,
  [s.ws, null, null, cap, requestId(), IP],
];
export const saveModel = (s: CallScene, model: string): Write => [
  SAVE,
  [s.ws, "openai", model, null, requestId(), IP],
];
export const revokeKey = (s: CallScene): Write => [
  "SELECT app.ai_key_revoke(NULL, $1, $2, $3, $4)",
  [s.ws, s.key, requestId(), IP],
];
export const takeOffKey = (s: CallScene): Write => [
  "SELECT app.ai_key_ungrant($1, $2, $3, $4, $5)",
  [s.org, s.key, s.ws, requestId(), IP],
];

export const seatOf = (s: CallScene, user: string): TenantCtx => seatIn(s, user);
