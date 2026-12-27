import { randomUUID } from "node:crypto";
import { open, type StoredSecret } from "@shoutory/core/crypto";
import { createAppPool } from "@shoutory/db/pool";
import { hashPassword } from "better-auth/crypto";
import { runErasures } from "../../src/jobs/erasure.js";
import { createLogger } from "../../src/logging/logger.js";
import { emailLinkAad } from "../../src/mail/enqueue.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { ledgerKeys } from "./ledger-credentials.js";
import { ORIGIN, type Running, relayAll, type World } from "./restore-world.js";

// The API of a restored instance, asked over HTTP as a browser and a key ask it. A restore ends every session, so a
// person signs in again with a password the backup holds.

export const PASSWORD = "password-test-1234";

export interface Member {
  readonly userId: string;
  readonly email: string;
}

/** Gives a seeded account a password, stored as the library stores one. */
export async function givePassword(world: World, userId: string): Promise<Member> {
  const hash = await hashPassword(PASSWORD);
  await world.rows(
    "INSERT INTO auth.account (user_id, account_id, provider_id, password) VALUES ($1, $2, 'credential', $3)",
    [userId, userId, hash],
  );
  const [user] = await world.rows('SELECT email FROM auth."user" WHERE id = $1', [userId]);
  return { userId, email: String(user?.email) };
}

export async function ownerOf(world: World, workspace: string): Promise<Member> {
  const [owner] = await world.rows("SELECT user_id FROM app.workspace_members WHERE workspace_id = $1", [
    workspace,
  ]);
  return givePassword(world, String(owner?.user_id));
}

/** One more account in the workspace and its organization, with a built-in role. */
export async function addMember(world: World, workspace: string, role: string): Promise<Member> {
  const userId = randomUUID();
  await world.rows('INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)', [
    userId,
    role,
    `${userId}@example.test`,
  ]);
  await world.rows(
    `INSERT INTO app.organization_members (organization_id, user_id, org_role)
     SELECT organization_id, $2, 'member' FROM app.workspaces WHERE id = $1`,
    [workspace, userId],
  );
  await world.rows(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = $3))`,
    [workspace, userId, role],
  );
  return givePassword(world, userId);
}

export interface Ask {
  readonly cookie?: string;
  readonly key?: string;
  readonly body?: unknown;
  readonly method?: string;
  readonly headers?: Record<string, string>;
}

const BROWSER = { "sec-fetch-site": "same-origin", "x-shoutory-client": "web", origin: ORIGIN };

export async function ask(api: Running, path: string, how: Ask = {}) {
  const method = how.method ?? (how.body === undefined ? "GET" : "POST");
  const response = await fetch(`${api.url()}${path}`, {
    method,
    headers: {
      ...(how.key === undefined ? BROWSER : { authorization: `Bearer ${how.key}` }),
      ...(how.body === undefined ? {} : { "content-type": "application/json" }),
      ...(method === "GET" ? {} : { "idempotency-key": randomUUID() }),
      ...(how.cookie === undefined ? {} : { cookie: how.cookie }),
      ...how.headers,
    },
    ...(how.body === undefined ? {} : { body: JSON.stringify(how.body) }),
  });
  const text = await response.text();
  const cookies = response.headers.getSetCookie().map((line) => line.split(";")[0]);
  return {
    status: response.status,
    cookie: cookies.join("; "),
    body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, unknown>,
  };
}

export const signIn = (api: Running, email: string, password = PASSWORD) =>
  ask(api, "/api/auth/sign-in/email", { body: { email, password } });

export async function startApi(world: World): Promise<Running> {
  const api = world.start("api");
  await api.started;
  return api;
}

/** An API key the signed-in person creates for the workspace, as the settings screen does. */
export async function createKey(
  world: World,
  api: Running,
  cookie: string,
  workspace: string,
  scopes = ["posts:read", "posts:schedule"],
) {
  const [row] = await world.rows("SELECT organization_id AS id FROM app.workspaces WHERE id = $1", [
    workspace,
  ]);
  const made = await ask(api, `/api/v1/organizations/${row?.id}/api-keys`, {
    cookie,
    body: { name: "restore", scopes, workspace_ids: [workspace] },
  });
  if (made.status !== 201) throw new Error(`no key: ${made.status} ${JSON.stringify(made.body)}`);
  return made.body.data as { id: string; key: string };
}

/** The token of the newest mail link written to an address, opened with the instance's keys as the sender does. */
export async function mailedToken(world: World, recipient: string): Promise<string> {
  const [row] = await world.rows(
    "SELECT * FROM app.email_outbox WHERE recipient = $1 AND link_ciphertext IS NOT NULL ORDER BY created_at DESC",
    [recipient],
  );
  if (row === undefined) throw new Error(`no link was mailed to ${recipient}`);
  const stored = {
    formatVersion: row.link_format_version,
    keyId: row.link_key_id,
    iv: row.link_iv,
    ciphertext: row.link_ciphertext,
    tag: row.link_auth_tag,
    wrapIv: row.link_wrap_iv,
    wrapTag: row.link_wrap_tag,
    wrappedDek: row.link_wrapped_dek,
  } as StoredSecret;
  const aad = emailLinkAad(String(row.id), row.workspace_id as string | null, Number(row.link_generation));
  return String(
    open(stored, aad, ledgerKeys)
      .expose()
      .split(/token=|\/org-invite#/)[1],
  );
}

const CLI = "shoutory-cli";

/** An app the person connects to one workspace, by the device grant the command line uses. */
export async function connectApp(
  api: Running,
  cookie: string,
  workspace: string,
  scope = "offline_access posts:read",
): Promise<string> {
  const form = (path: string, fields: Record<string, string>) =>
    fetch(`${api.url()}${path}`, { method: "POST", body: new URLSearchParams(fields) }).then(
      async (answer) => (await answer.json()) as Record<string, string>,
    );
  const resource = `${ORIGIN}/api/v1`;
  const code = await form("/api/auth/device/code", {
    client_id: CLI,
    scope,
    resource,
  });
  await ask(api, "/api/auth/device/lookup", { cookie, body: { user_code: code.user_code } });
  await ask(api, "/api/auth/device/approve", {
    cookie,
    body: { user_code: code.user_code, workspace_ids: [workspace] },
  });
  const issued = await form("/api/auth/oauth2/token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    client_id: CLI,
    device_code: String(code.device_code),
    resource,
  });
  if (issued.access_token === undefined) throw new Error(`no grant: ${JSON.stringify(issued)}`);
  return issued.access_token;
}

/** The person asks to be erased, the erasure job runs, and the ledger entry is written by the worker. */
export async function erasePerson(world: World, api: Running, member: Member): Promise<void> {
  const session = await signIn(api, member.email);
  const asked = await ask(api, "/api/v1/me/erasure", { cookie: session.cookie, body: { confirm: true } });
  if (asked.status !== 201) throw new Error(`no erasure: ${asked.status} ${JSON.stringify(asked.body)}`);
  const pool = createAppPool(world.workerUrl(), () => undefined);
  try {
    const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
    const storage = createFsDriver(world.dirs.media);
    const ledger = createFsDriver(world.dirs.ledger);
    await runErasures({ pool, storage, ledger, now: new Date(), logger });
  } finally {
    await pool.end();
  }
  await relayAll(world);
}

/** A started API and the cookie of the workspace's Owner on it. */
export async function ownerSession(world: World, workspace: string) {
  const owner = await ownerOf(world, workspace);
  const api = await startApi(world);
  const session = await signIn(api, owner.email);
  if (session.status !== 200) throw new Error(`the owner could not sign in: ${session.status}`);
  return { api, cookie: session.cookie, owner };
}
