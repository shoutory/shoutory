import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { withSystem } from "@shoutory/db/context/system";
import { withAdvisoryLock } from "@shoutory/db/locks";
import { createAppPool } from "@shoutory/db/pool";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { NAMED, type Place, placeIn, REPLAYED, type Staged } from "../support/restore-acts.js";
import {
  addMember,
  ask,
  connectApp,
  createKey,
  erasePerson,
  type Member,
  mailedToken,
  ownerOf,
  PASSWORD,
  signIn,
  startApi,
} from "../support/restore-api.js";
import { LINKS, type Link } from "../support/restore-links.js";
import { objectReads } from "../support/restore-mocks.js";
import {
  ledgerObjects,
  PEPPER,
  type Running,
  relayAll,
  restoreInstanceWorld,
  type World,
} from "../support/restore-world.js";
import { totpAt } from "./auth/harness.js";

vi.mock("@shoutory/provider-registry", async () =>
  (await import("../support/restore-mocks.js")).fixtureProviders(),
);
vi.mock("../../src/channels/provider-egress.js", () => ({ providerEgress: () => () => fetch }));
vi.mock("../../src/storage/fs-driver.js", async (original) => {
  const actual = await original<typeof import("../../src/storage/fs-driver.js")>();
  const { faultyStorage } = await import("../support/restore-mocks.js");
  return { createFsDriver: (root: string) => faultyStorage(actual.createFsDriver(root)) };
});

const SETUP_MS = 180_000;
// The shared install stages every act on one instance.
const SHARED_MS = 420_000;
const ROW_MS = 90_000;
// Mail must be configured for a change of address; nothing is delivered, the link is read from the row.
const MAIL = {
  SHOUTORY_SMTP_URL: "smtp://mailer-test:smtp-test-secret-1@mail.invalid:587",
  SHOUTORY_MAIL_FROM: "noreply@mail.example.test",
};
const NEW_PASSWORD = "another-password-5678";

const readPosts = (api: Running, workspace: string, how: { cookie?: string; key?: string }) =>
  ask(api, `/api/v1/workspaces/${workspace}/posts`, how);

const signsIn = async (api: Running, email: string, password = PASSWORD) =>
  (await signIn(api, email, password)).status;

async function post(api: Running, path: string, cookie: string, body: unknown) {
  const answer = await ask(api, path, { cookie, body });
  if (answer.status >= 400) throw new Error(`${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer;
}

// A second factor switched on the way a person does it.
async function enrolled(api: Running, email: string) {
  const session = await signIn(api, email);
  const jar = new Map(session.cookie.split("; ").map((pair) => [pair.split("=")[0], pair]));
  const step = async (path: string, body: unknown) => {
    const answer = await post(api, path, [...jar.values()].join("; "), body);
    for (const pair of answer.cookie.split("; ").filter(Boolean)) jar.set(pair.split("=")[0], pair);
    return answer;
  };
  const enabled = await step("/api/auth/two-factor/enable", { password: PASSWORD });
  const { totpURI, backupCodes } = enabled.body as { totpURI: string; backupCodes: string[] };
  const secret = new URL(totpURI).searchParams.get("secret") ?? "";
  await step("/api/auth/two-factor/verify-totp", { code: totpAt(secret) });
  return { step, backupCodes };
}

// The password and then one recovery code: the status of the last step the server took.
async function signsInWithCode(api: Running, email: string, code: string): Promise<number> {
  const challenge = await signIn(api, email);
  if (challenge.status !== 200) return challenge.status;
  const answer = await ask(api, "/api/auth/two-factor/verify-backup-code", {
    cookie: challenge.cookie,
    body: { code },
  });
  return answer.status;
}

async function changeAddress(world: World, api: Running, from: string, to: string): Promise<void> {
  const session = await signIn(api, from);
  await post(api, "/api/auth/email-change", session.cookie, { newEmail: to });
  const token = await mailedToken(world, to);
  await post(api, "/api/auth/email-change/confirm", session.cookie, { token });
}

// What a review link answers when opened: "opened", or "dead" for one that is gone.
async function opensLink(api: Running, kind: "portal" | "share", token: string, share = {}) {
  const page = await ask(api, `/api/${kind}/page`);
  const nonce = (page.body.data as { nonce?: string } | undefined)?.nonce;
  const answer = await ask(api, `/api/${kind}/open`, {
    cookie: page.cookie,
    body: { token, nonce, remember: false, ...share },
  });
  return (answer.body.data as { state?: string } | undefined)?.state ?? `answered ${answer.status}`;
}

async function plantPortalLink(world: World, workspace: string, createdBy: string) {
  const token = randomBytes(32).toString("base64url");
  const digest = createHash("sha256").update(Buffer.from(token, "base64url")).digest();
  await world.rows(
    `WITH contact AS (
       INSERT INTO app.portal_contacts (workspace_id, email, display_name, locale)
       VALUES ($1, $2, 'reviewer', 'en') RETURNING id)
     INSERT INTO app.portal_grants (workspace_id, portal_contact_id, scope, expires_at, created_by, token_hash)
     SELECT $1, id, 'workspace_review_scope', now() + interval '14 days', $3, $4 FROM contact`,
    [workspace, `${randomUUID()}@example.test`, createdBy, digest],
  );
  return token;
}

async function shareLink(api: Running, cookie: string, workspace: string) {
  const path = `/api/v1/workspaces/${workspace}/share-links`;
  const made = await post(api, path, cookie, { kind: "calendar", expires_in_days: 7 });
  return String(String((made.body.data as { url?: string }).url).split("token=")[1]);
}

async function epochOf(world: World, userId: string): Promise<number> {
  const [row] = await world.rows('SELECT known_browser_epoch AS epoch FROM auth."user" WHERE id = $1', [
    userId,
  ]);
  return Number(row?.epoch);
}

async function install(env: Record<string, string> = {}) {
  const world = await restoreInstanceWorld(env);
  const workspace = await world.seed.workspace();
  const owner = await ownerOf(world, workspace);
  await world.rows("INSERT INTO app.instance_admins (user_id) VALUES ($1)", [owner.userId]);
  await relayAll(world);
  return { world, workspace, owner };
}

const statusesOf = async (world: World, workspace: string) =>
  (
    await world.rows(
      `SELECT c.status FROM app.portal_grants g JOIN app.portal_contacts c
         ON c.workspace_id = g.workspace_id AND c.id = g.portal_contact_id
       WHERE g.workspace_id = $1 ORDER BY g.created_at, g.id`,
      [workspace],
    )
  ).map((row) => row.status);

// Two contacts whose links only expired; after the backup one is disabled, and one disabled and enabled again.
async function disabledAfterBackup(world: World, workspace: string, owner: Member): Promise<string> {
  const off = await plantPortalLink(world, workspace, owner.userId);
  await plantPortalLink(world, workspace, owner.userId);
  await world.rows(
    "UPDATE app.portal_grants SET expires_at = now() - interval '1 second' WHERE workspace_id = $1",
    [workspace],
  );
  const [first, second] = (
    await world.rows(
      "SELECT portal_contact_id AS id FROM app.portal_grants WHERE workspace_id = $1 ORDER BY created_at, id",
      [workspace],
    )
  ).map((row) => String(row.id));
  await world.backup();
  const live = await startApi(world);
  const { cookie } = await signIn(live, owner.email);
  for (const [contact, action] of [
    [first, "disable"],
    [second, "disable"],
    [second, "enable"],
  ]) {
    const path = `/api/v1/workspaces/${workspace}/portal/contacts/${contact}/${action}`;
    const answer = await ask(live, path, { cookie, method: "POST" });
    if (answer.status >= 400) throw new Error(`${action}: ${answer.status}`);
  }
  await live.stop();
  await relayAll(world);
  await world.putBack();
  return off;
}

it(
  "a contact disabled after the backup is disabled again and gets no new link, and one enabled again ends active",
  async () => {
    const { world, workspace, owner } = await install(MAIL);
    try {
      const token = await disabledAfterBackup(world, workspace, owner);
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      expect(await statusesOf(world, workspace)).toEqual(["disabled", "active"]);
      const grants = "SELECT count(*)::int AS n FROM app.portal_grants WHERE workspace_id = $1";
      const before = await world.rows(grants, [workspace]);
      const api = await startApi(world);
      const page = await ask(api, "/api/portal/page");
      const nonce = (page.body.data as { nonce?: string } | undefined)?.nonce;
      const answer = await ask(api, "/api/portal/new-link", { cookie: page.cookie, body: { token, nonce } });
      expect(answer.status).toBe(200);
      expect(await world.rows(grants, [workspace])).toEqual(before);
    } finally {
      await world.close();
    }
  },
  SETUP_MS,
);

const loggedOf = async (world: World, userId: string) =>
  (
    await world.rows(
      `SELECT id FROM app.audit_logs WHERE (resource_id = $1 OR actor_ref = $1)
         AND action NOT IN ('auth.sign_in', 'auth.step_up')`,
      [userId],
    )
  ).length;

const entries = (world: World) => ledgerObjects(world, "access-ledger/");

// Every change of a way to sign in, in an order one account can live through.
function factorActs(api: Running, user: Member): Record<string, () => Promise<unknown>> {
  let factor = {} as Awaited<ReturnType<typeof enrolled>>;
  return {
    "factor switched on": async () => {
      factor = await enrolled(api, user.email);
    },
    "new recovery codes": async () => {
      const path = "/api/auth/two-factor/generate-backup-codes";
      const made = await factor.step(path, { password: PASSWORD });
      factor.backupCodes.splice(0, 1, String((made.body.backupCodes as string[])[0]));
    },
    "a recovery code used": () => signsInWithCode(api, user.email, String(factor.backupCodes[0])),
    "factor switched off": () => factor.step("/api/auth/two-factor/disable", { password: PASSWORD }),
    "password changed": async () => {
      const session = await signIn(api, user.email);
      const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
      await post(api, "/api/auth/change-password", session.cookie, body);
    },
  };
}

// The row is there as soon as the request has answered; the entry once the worker has relayed it.
async function leftBy(world: World, userId: string, act: () => Promise<unknown>) {
  const rowsBefore = await loggedOf(world, userId);
  const entriesBefore = (await entries(world)).length;
  await act();
  const row = (await loggedOf(world, userId)) > rowsBefore;
  await relayAll(world);
  return { row, entry: (await entries(world)).length > entriesBefore };
}

it(
  "a password change, a factor switched on or off, new recovery codes and a used code each leave an audit row and an access entry that holds no account id",
  async () => {
    const { world, workspace } = await install();
    try {
      const user = await addMember(world, workspace, "editor");
      const acts = factorActs(await startApi(world), user);
      const left: Record<string, unknown> = {};
      for (const [name, act] of Object.entries(acts)) left[name] = await leftBy(world, user.userId, act);
      const both = { row: true, entry: true };
      expect(left).toEqual(Object.fromEntries(Object.keys(acts).map((name) => [name, both])));
      expect((await entries(world)).join("\n")).not.toContain(user.userId);
    } finally {
      await world.close();
    }
  },
  SETUP_MS,
);

it(
  "the only active instance admin whose address changed after the backup is named by `restore` and not suspended",
  async () => {
    const { world, owner } = await install(MAIL);
    try {
      await world.backup();
      const live = await startApi(world);
      await changeAddress(world, live, owner.email, `${randomUUID()}@example.test`);
      await live.stop();
      await relayAll(world);
      await world.putBack();
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      expect([...restored.out, ...restored.err].join("\n")).toContain(owner.userId);
      const sql = 'SELECT suspended_at FROM auth."user" WHERE id = $1';
      const [account] = await world.rows(sql, [owner.userId]);
      expect(account?.suspended_at).toBeNull();
    } finally {
      await world.close();
    }
  },
  SETUP_MS,
);

async function changePassword(api: Running, email: string, from: string, to: string): Promise<void> {
  const session = await signIn(api, email, from);
  const body = { currentPassword: from, newPassword: to };
  await post(api, "/api/auth/change-password", session.cookie, body);
}

// The backup already holds one change; with `erasedSince` the person changes again and is erased after it.
async function copyHoldingOneChange(world: World, user: Member, erasedSince: boolean): Promise<void> {
  const live = await startApi(world);
  await changePassword(live, user.email, PASSWORD, NEW_PASSWORD);
  await relayAll(world);
  await world.backup();
  if (erasedSince) {
    await changePassword(live, user.email, NEW_PASSWORD, PASSWORD);
    await relayAll(world);
    await erasePerson(world, live, user);
  }
  await live.stop();
  await world.putBack();
}

it.each([
  {
    name: "an access entry whose act the backup already holds is skipped without an error",
    erasedSince: false,
  },
  {
    name: "an access entry of a person erased since the backup is skipped without an error",
    erasedSince: true,
  },
])(
  "$name",
  async ({ erasedSince }) => {
    const { world, workspace } = await install();
    try {
      const user = await addMember(world, workspace, "editor");
      await copyHoldingOneChange(world, user, erasedSince);
      // The entry is in storage for `restore` to meet.
      expect((await entries(world)).length).toBeGreaterThan(0);
      const restored = await world.restore();
      expect(restored.exitCode, restored.err.join("\n")).toBe(0);
      const api = await startApi(world);
      expect(await signsIn(api, user.email, NEW_PASSWORD)).toBe(erasedSince ? 401 : 200);
    } finally {
      await world.close();
    }
  },
  SETUP_MS,
);

const demote = async (
  api: Running,
  world: World,
  workspace: string,
  owner: Member,
  who: Member,
  role: string,
) => {
  await world.rows("DELETE FROM app.rate_buckets");
  const { cookie } = await signIn(api, owner.email);
  const path = `/api/v1/workspaces/${workspace}/members/${who.userId}`;
  const answer = await ask(api, path, { cookie, method: "PATCH", body: { role_key: role } });
  if (answer.status >= 400) throw new Error(`role: ${answer.status} ${JSON.stringify(answer.body)}`);
};

type Three = Record<"changed" | "removed" | "demoted", Member>;

const roleName = async (world: World, workspace: string, who: Member) =>
  (
    await world.rows(
      `SELECT r.key FROM app.workspace_members m JOIN app.roles r ON r.id = m.role_id
       WHERE m.workspace_id = $1 AND m.user_id = $2`,
      [workspace, who.userId],
    )
  )[0]?.key ?? null;

// Three things taken away after the backup.
async function takenFromThree(world: World, workspace: string, owner: Member, three: Three): Promise<void> {
  const live = await startApi(world);
  await changePassword(live, three.changed.email, PASSWORD, NEW_PASSWORD);
  const { cookie } = await signIn(live, owner.email);
  const path = `/api/v1/workspaces/${workspace}/members/${three.removed.userId}`;
  await ask(live, path, { cookie, method: "DELETE" });
  await demote(live, world, workspace, owner, three.demoted, "viewer");
  await live.stop();
  await relayAll(world);
}

async function setBySomeone(world: World, workspace: string, owner: Member, three: Three): Promise<void> {
  const api = await startApi(world);
  await world.rows("DELETE FROM app.rate_buckets");
  await ask(api, "/api/auth/request-password-reset", { body: { email: three.changed.email } });
  const token = await mailedToken(world, three.changed.email);
  await post(api, "/api/auth/reset-password", "", { token, newPassword: NEW_PASSWORD });
  await world.rows(
    `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
     VALUES ($1, $2, (SELECT r.id FROM app.roles r WHERE r.workspace_id IS NULL AND r.key = 'editor'))`,
    [workspace, three.removed.userId],
  );
  await demote(api, world, workspace, owner, three.demoted, "admin");
  await api.stop();
}

it(
  "a second `restore` keeps a password set, a member added and a role given after the first",
  async () => {
    const { world, workspace, owner } = await install(MAIL);
    try {
      const three = {
        changed: await addMember(world, workspace, "editor"),
        removed: await addMember(world, workspace, "editor"),
        demoted: await addMember(world, workspace, "editor"),
      };
      await world.backup();
      await takenFromThree(world, workspace, owner, three);
      await world.putBack();
      const first = await world.restore();
      expect(first.exitCode, first.err.join("\n")).toBe(0);
      const roles = () =>
        Promise.all([three.removed, three.demoted].map((who) => roleName(world, workspace, who)));
      expect(await roles()).toEqual([null, "viewer"]);
      await setBySomeone(world, workspace, owner, three);
      await relayAll(world);
      const second = await world.restore();
      expect(second.exitCode, second.err.join("\n")).toBe(0);
      expect(await roles()).toEqual(["editor", "admin"]);
      const api = await startApi(world);
      expect(await signsIn(api, three.changed.email, NEW_PASSWORD)).toBe(200);
    } finally {
      await world.close();
    }
  },
  SETUP_MS,
);

// An entry done again by the restore job itself, as two runs that both found it missing would.
async function replayedTwice(world: World, user: Member, between: () => Promise<unknown>): Promise<void> {
  const pool = createAppPool(world.workerUrl(), () => undefined);
  const entry = randomUUID();
  const replay = () =>
    withSystem(pool, "restore", (tx) =>
      tx.query(
        "SELECT app.restore_access($1, 'auth.password_change', NULL, NULL, 'user', $2, $3, '{}'::jsonb)",
        [entry, user.userId, user.userId],
      ),
    );
  try {
    await replay();
    await between();
    await replay();
  } finally {
    await pool.end();
  }
}

describe("two runs of `restore`", () => {
  let one: Awaited<ReturnType<typeof install>>;
  beforeAll(async () => {
    one = await install();
  }, SETUP_MS);
  afterAll(() => one.world.close(), ROW_MS);

  it(
    "at once: the second says that one is running and ends with 1",
    async () => {
      // The lock a running `restore` holds, held here while the command runs.
      const pool = createAppPool(one.world.workerUrl(), () => undefined);
      const second = await withAdvisoryLock(pool, "restore", () => one.world.restore()).finally(() =>
        pool.end(),
      );
      expect(second?.exitCode, second?.out.join("\n")).toBe(1);
      expect(second?.err.join("\n")).toContain("a `restore` is already running");
      const after = await one.world.restore();
      expect(after.exitCode, after.err.join("\n")).toBe(0);
    },
    ROW_MS,
  );

  it(
    "an entry replayed once is not done again, so a password set in between stays",
    async () => {
      const user = await addMember(one.world, one.workspace, "editor");
      await replayedTwice(one.world, user, async () => {
        expect(await passwordsLeft(one.world, [user])).toEqual([]);
        await one.world.rows(
          "UPDATE auth.account SET password = 'set-since' WHERE user_id = $1 AND provider_id = 'credential'",
          [user.userId],
        );
      });
      expect(await passwordsLeft(one.world, [user])).toHaveLength(1);
    },
    ROW_MS,
  );
});

describe("the replay of a contact's access", () => {
  let one: Awaited<ReturnType<typeof install>>;
  beforeAll(async () => {
    one = await install();
  }, SETUP_MS);
  afterAll(() => one.world.close(), ROW_MS);

  it(
    "a contact's entry replayed once is not done again, so a contact enabled in between stays active",
    async () => {
      const contact = await plantContact(one.world, one.workspace);
      const entry = randomUUID();
      await asRestore(one.world, async (replay) => {
        expect(await replay(entry, one.workspace, contact)).toBeNull();
        expect(await contactStatus(one.world, contact)).toBe("disabled");
        await one.world.rows("UPDATE app.portal_contacts SET status = 'active' WHERE id = $1", [contact]);
        expect(await replay(entry, one.workspace, contact)).toBe("");
      });
      expect(await contactStatus(one.world, contact)).toBe("active");
    },
    ROW_MS,
  );

  it(
    "a contact's entry in a workspace the copy does not hold answers nothing",
    async () => {
      await asRestore(one.world, async (replay) => {
        expect(await replay(randomUUID(), randomUUID(), randomUUID())).toBe("");
      });
    },
    ROW_MS,
  );

  it(
    "a contact's replay is refused outside the restore job",
    async () => {
      const contact = await plantContact(one.world, one.workspace);
      await expect(
        asRestore(one.world, (replay) => replay(randomUUID(), one.workspace, contact), "erasure"),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await contactStatus(one.world, contact)).toBe("active");
    },
    ROW_MS,
  );
});

async function plantContact(world: World, workspace: string): Promise<string> {
  const [row] = await world.rows(
    `INSERT INTO app.portal_contacts (workspace_id, email, display_name, locale)
     VALUES ($1, $2, 'reviewer', 'en') RETURNING id`,
    [workspace, `${randomUUID()}@example.test`],
  );
  return String(row?.id);
}

const contactStatus = async (world: World, contact: string) =>
  (await world.rows("SELECT status FROM app.portal_contacts WHERE id = $1", [contact]))[0]?.status;

type ContactReplay = (
  entry: string,
  workspace: string,
  contact: string,
) => Promise<string | null | undefined>;

async function asRestore(
  world: World,
  act: (replay: ContactReplay) => Promise<unknown>,
  purpose: "restore" | "erasure" = "restore",
): Promise<void> {
  const pool = createAppPool(world.workerUrl(), () => undefined);
  const replay: ContactReplay = async (entry, workspace, contact) => {
    const done = await withSystem(pool, purpose, (tx) =>
      tx.query<{ note: string | null }>(
        "SELECT app.restore_access_contact($1, 'portal.contact_disabled', $2, $3) AS note",
        [entry, workspace, contact],
      ),
    );
    return done.rows[0]?.note;
  };
  try {
    await act(replay);
  } finally {
    await pool.end();
  }
}

// One install, one backup, and everything taken away after it: the rows below only look.
let world: World;
let api: Running;
let workspace: string;
let owner: Member;
const people = {} as Record<"removed" | "changed" | "recovery" | "suspended" | "mover" | "returned", Member>;
let goneSpace: string;
const held = {} as Record<
  "revokedKey" | "keptKey" | "grant" | "code" | "portal" | "share" | "adminLink" | "newAddress",
  string
> & { epoch: number };
const accepted: Record<string, unknown> = {};
let beforeRestore: number;
let restored: { exitCode: number; out: string[]; err: string[] };

async function peopleOfTheInstall(): Promise<void> {
  ({ world, workspace, owner } = await install(MAIL));
  for (const name of ["removed", "changed", "recovery", "suspended", "mover", "returned"] as const) {
    people[name] = await addMember(world, workspace, "editor");
  }
}

async function ownerMakes(live: Running): Promise<void> {
  const { cookie } = await signIn(live, owner.email);
  held.keptKey = (await createKey(world, live, cookie, workspace)).key;
  held.revokedKey = (await createKey(world, live, cookie, workspace)).key;
  held.grant = await connectApp(live, cookie, workspace);
  held.portal = await plantPortalLink(world, workspace, owner.userId);
  held.share = await shareLink(live, cookie, workspace);
  const link = await world.command(["admin", "link", "--email", owner.email]);
  held.adminLink = String(link.out.join("\n").split("#")[1]?.split("\n")[0]);
  held.epoch = await epochOf(world, owner.userId);
}

// Everything that exists when the backup is taken, and proof that it works then.
async function provedBeforeBackup(live: Running): Promise<void> {
  held.code = String((await enrolled(live, people.recovery.email)).backupCodes[0]);
  accepted["API key"] = (await readPosts(live, workspace, { key: held.revokedKey })).status;
  accepted["app grant"] = (await readPosts(live, workspace, { key: held.grant })).status;
  const member = await signIn(live, people.removed.email);
  accepted.member = (await readPosts(live, workspace, { cookie: member.cookie })).status;
  accepted["suspended user"] = await signsIn(live, people.suspended.email);
  accepted["old password"] = await signsIn(live, people.changed.email);
  accepted["old recovery code"] = await signsIn(live, people.recovery.email);
}

async function ownerTakesAway(live: Running, cookie: string): Promise<void> {
  const at = `/api/v1/workspaces/${workspace}`;
  const listed = await ask(live, `${at}/api-keys`, { cookie });
  const doomed = (listed.body.data as { id: string; public_id: string }[]).find((key) =>
    held.revokedKey.includes(key.public_id),
  );
  await ask(live, `/api/v1/api-keys/${doomed?.id}`, { cookie, method: "DELETE" });
  const apps = await ask(live, "/api/me/connected-apps", { cookie });
  const grant = (apps.body.data as { grants: { id: string }[] }[])[0]?.grants[0];
  await ask(live, `/api/me/connected-apps/grants/${grant?.id}`, { cookie, method: "DELETE" });
  await ask(live, `${at}/members/${people.removed.userId}`, { cookie, method: "DELETE" });
  const suspension = `/api/v1/admin/users/${people.suspended.userId}/suspension`;
  await post(live, suspension, cookie, { suspended: true });
  for (const [table, route] of [
    ["portal_grants", "portal/grants"],
    ["share_links", "share-links"],
  ]) {
    const [row] = await world.rows(`SELECT id FROM app.${table} WHERE workspace_id = $1`, [workspace]);
    await post(live, `${at}/${route}/${row?.id}/revoke`, cookie, {});
  }
}

// What the live instance does after the backup, each through the product's own route.
async function takenAway(live: Running): Promise<void> {
  await ownerTakesAway(live, (await signIn(live, owner.email)).cookie);
  await changePassword(live, people.changed.email, PASSWORD, NEW_PASSWORD);
  await signsInWithCode(live, people.recovery.email, held.code);
  held.newAddress = `${randomUUID()}@example.test`;
  await changeAddress(world, live, people.mover.email, held.newAddress);
}

// Changes their address, then is suspended and reactivated.
async function changedThenReactivated(live: Running): Promise<void> {
  await changeAddress(world, live, people.returned.email, `${randomUUID()}@example.test`);
  await world.rows("DELETE FROM app.rate_buckets");
  const { cookie } = await signIn(live, owner.email);
  for (const suspended of [true, false])
    await post(live, `/api/v1/admin/users/${people.returned.userId}/suspension`, cookie, { suspended });
}

// A key revoked and a deletion asked for in a workspace the backup does not hold.
async function actedInANewWorkspace(live: Running): Promise<void> {
  const place = await placeIn(world, owner);
  goneSpace = place.workspace;
  for (const action of ["api_key.revoked", "workspace.deletion_requested"]) {
    const staged = await REPLAYED.find((row) => row.action === action)?.prepare(place, live);
    await staged?.act(live);
  }
}

const acts = new Map<string, Staged>();
const links = new Map<string, Awaited<ReturnType<Link["make"]>>>();
let linkPlace: Place;

// What each act and link needs, made on the live instance before the backup.
async function madeBeforeBackup(live: Running): Promise<void> {
  for (const act of REPLAYED) acts.set(act.action, await act.prepare(await placeIn(world, owner), live));
  linkPlace = await placeIn(world, owner);
  for (const link of LINKS) links.set(link.name, await link.make(linkPlace, live));
}

async function actedAfterBackup(live: Running): Promise<void> {
  await takenAway(live);
  await changedThenReactivated(live);
  await actedInANewWorkspace(live);
  for (const staged of acts.values()) await staged.act(live);
  const place = await placeIn(world, owner);
  for (const named of NAMED) await named.act(place, live);
}

async function restoredAfterTaking(): Promise<void> {
  await peopleOfTheInstall();
  const live = await startApi(world);
  await ownerMakes(live);
  await provedBeforeBackup(live);
  await madeBeforeBackup(live);
  await live.stop();
  await world.backup();
  const later = await startApi(world);
  await actedAfterBackup(later);
  await later.stop();
  await relayAll(world);
  await world.putBack();
  const early = await startApi(world);
  beforeRestore = (await readPosts(early, workspace, { key: held.revokedKey })).status;
  await early.stop();
  restored = await world.restore();
  api = await startApi(world);
}

const ownerSigns = () => signIn(api, owner.email);

const AFTER: Record<string, () => Promise<unknown>> = {
  "API key": async () => (await readPosts(api, workspace, { key: held.revokedKey })).status,
  "app grant": async () => (await readPosts(api, workspace, { key: held.grant })).status,
  member: async () => {
    const session = await signIn(api, people.removed.email);
    return (await readPosts(api, workspace, { cookie: session.cookie })).status;
  },
  "suspended user": () => signsIn(api, people.suspended.email),
  "old password": () => signsIn(api, people.changed.email),
  "old recovery code": () => signsInWithCode(api, people.recovery.email, held.code),
};

async function refusedAfter(name: string): Promise<void> {
  expect(restored.exitCode, restored.err.join("\n")).toBe(0);
  expect(accepted[name]).toBe(200);
  // The instance serves: what nobody took away still works.
  expect((await readPosts(api, workspace, { key: held.keptKey })).status).toBe(200);
  expect((await ownerSigns()).status).toBe(200);
  expect([401, 403, 404]).toContain(await AFTER[name]?.());
}

async function linksAreDead(): Promise<void> {
  const { cookie } = await ownerSigns();
  const freshPortal = await plantPortalLink(world, workspace, owner.userId);
  const freshShare = await shareLink(api, cookie, workspace);
  const calendar = { kind: "calendar" };
  expect([
    await opensLink(api, "portal", freshPortal),
    await opensLink(api, "share", freshShare, calendar),
  ]).toEqual(["opened", "opened"]);
  expect([
    await opensLink(api, "portal", held.portal),
    await opensLink(api, "share", held.share, calendar),
  ]).toEqual(["dead", "dead"]);
}

async function suspendedAndNamed(who: Member): Promise<void> {
  const sql = 'SELECT suspended_at FROM auth."user" WHERE id = $1';
  const [account] = await world.rows(sql, [who.userId]);
  expect(account?.suspended_at).not.toBeNull();
  const sessions = "SELECT id FROM auth.session WHERE user_id = $1";
  expect(await world.rows(sessions, [who.userId])).toEqual([]);
  expect([...restored.out, ...restored.err].join("\n")).toContain(who.userId);
}

async function resetSignsNobodyIn(email: string): Promise<void> {
  await world.rows("DELETE FROM app.rate_buckets");
  await ask(api, "/api/auth/request-password-reset", { body: { email } });
  const token = await mailedToken(world, email).catch(() => "");
  if (token !== "") {
    await ask(api, "/api/auth/reset-password", { body: { token, newPassword: NEW_PASSWORD } });
  }
  expect(await signsIn(api, email, NEW_PASSWORD)).not.toBe(200);
  expect(await signsIn(api, email)).not.toBe(200);
  expect((await ownerSigns()).status).toBe(200);
}

async function reactivatedStaysSuspended(): Promise<void> {
  expect(restored.exitCode, restored.err.join("\n")).toBe(0);
  await suspendedAndNamed(people.returned);
  await resetSignsNobodyIn(people.returned.email);
}

async function nothingLeftOfTheNewWorkspace(): Promise<void> {
  expect(restored.exitCode, restored.err.join("\n")).toBe(0);
  const left = await world.rows(
    `SELECT 'audit' AS kind FROM app.audit_logs WHERE workspace_id = $1
     UNION ALL SELECT 'erasure' FROM app.erasure_requests WHERE subject_id = $1`,
    [goneSpace],
  );
  expect(left).toEqual([]);
}

async function entriesNameNobody(): Promise<void> {
  const written = await entries(world);
  expect(written.length).toBeGreaterThan(0);
  const ids = Object.values(people).map((person) => person.userId);
  const known = [held.newAddress, people.mover.email, ...ids];
  expect(known.filter((value) => written.join("\n").includes(value))).toEqual([]);
}

async function actHeld(action: string): Promise<void> {
  expect(restored.exitCode, restored.err.join("\n")).toBe(0);
  const act = REPLAYED.find((row) => row.action === action);
  expect(await acts.get(action)?.look(api)).toEqual(act?.kept);
}

async function linkRefused(name: string): Promise<void> {
  expect(restored.exitCode, restored.err.join("\n")).toBe(0);
  const fresh = await LINKS.find((link) => link.name === name)?.make(linkPlace, api);
  expect([await links.get(name)?.(api), await fresh?.(api)]).toEqual(["refused", "works"]);
}

describe("after `restore`, what was taken away since the backup stays away", () => {
  beforeAll(restoredAfterTaking, SHARED_MS);
  afterAll(() => world.close(), ROW_MS);

  it.each(REPLAYED.map((act) => act.action))("%s done after the backup still holds", actHeld, ROW_MS);

  it.each(LINKS.map((link) => link.name))("%s made before the backup is refused", linkRefused, ROW_MS);

  it("`restore` names the changes an operator must look at", () => {
    const output = [...restored.out, ...restored.err].join("\n");
    expect(NAMED.map((named) => named.action).filter((action) => !output.includes(action))).toEqual([]);
  });

  it("a key revoked after the backup is already refused before `restore` runs", () => {
    expect(accepted["API key"]).toBe(200);
    // The whole instance is closed until the operator restores it.
    expect(beforeRestore).toBe(503);
  });

  it.each(Object.keys(AFTER))("the %s of the backup is refused", refusedAfter);

  it("a review link and a share link of the backup are dead, and links made since open", linksAreDead);

  it("an admin link printed before the backup and never used is refused", async () => {
    const body = { token: held.adminLink, password: NEW_PASSWORD };
    const answer = await ask(api, "/api/auth/admin-link", { body });
    expect(answer.status, JSON.stringify(answer.body)).toBeGreaterThanOrEqual(400);
    expect((await ownerSigns()).status).toBe(200);
  });

  it("every known-browser cookie is void: each account's count of them moves a million on", async () => {
    expect(await epochOf(world, owner.userId)).toBeGreaterThanOrEqual(held.epoch + 1_000_000);
  });

  it("an account whose address changed after the backup is suspended, its sessions are ended and `restore` names it", () =>
    suspendedAndNamed(people.mover));
  it("a reset through the old address signs nobody in", () => resetSignsNobodyIn(people.mover.email));
  it(
    "an account whose address changed and that was then suspended and reactivated stays suspended",
    reactivatedStaysSuspended,
  );
  it("acts in a workspace the backup does not hold leave no row anywhere", nothingLeftOfTheNewWorkspace);
  it("the access entries name no address and no account id", entriesNameNobody);
});

// A file that is no entry, under a key a ledger would give.
async function plant(world: World, key: string): Promise<void> {
  const path = join(world.dirs.ledger, key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "not an entry");
}

// Two passwords changed after the backup, and one broken object in each ledger.
async function twoChangesAndTwoBrokenObjects(world: World, users: Member[]): Promise<string[]> {
  await world.backup();
  const live = await startApi(world);
  for (const user of users) await changePassword(live, user.email, PASSWORD, NEW_PASSWORD);
  await live.stop();
  await relayAll(world);
  const broken = [`access-ledger/${Date.now()}-${randomUUID()}.json`, `erasure-ledger/${randomUUID()}.json`];
  for (const key of broken) await plant(world, key);
  await world.putBack();
  return broken;
}

const passwordsLeft = async (world: World, users: Member[]) =>
  world.rows(
    `SELECT id FROM auth.account WHERE provider_id = 'credential' AND password IS NOT NULL
     AND user_id = ANY ($1)`,
    [users.map((user) => user.userId)],
  );

it(
  "an object `restore` cannot read is named by its key and the others are replayed; once it is gone a second run ends and reads none it already knows",
  async () => {
    const { world, workspace } = await install();
    try {
      const users = [
        await addMember(world, workspace, "editor"),
        await addMember(world, workspace, "editor"),
      ];
      const broken = await twoChangesAndTwoBrokenObjects(world, users);
      const first = await world.restore();
      const output = [...first.out, ...first.err].join("\n");
      expect([first.exitCode, broken.filter((key) => !output.includes(key))]).toEqual([1, []]);
      expect(await passwordsLeft(world, users)).toEqual([]);
      for (const key of broken) await rm(join(world.dirs.ledger, key));
      objectReads.length = 0;
      const second = await world.restore();
      expect(second.exitCode, second.err.join("\n")).toBe(0);
      expect(objectReads.filter((key) => key.startsWith("access-ledger/"))).toEqual([]);
    } finally {
      await world.close();
    }
  },
  SETUP_MS,
);

type Stored = Record<string, unknown> & { at: string; person: string };

async function writeUnder(world: World, key: string, entry: object): Promise<string> {
  await writeFile(join(world.dirs.ledger, key), JSON.stringify(entry));
  return key;
}

const newKey = (entry: Stored, id: string) => `access-ledger/${Date.parse(entry.at)}-${id}.json`;

// The key and the content of the one password entry that is about this person.
async function passwordEntryOf(world: World, user: Member): Promise<[string, Stored]> {
  const person = pepperDigest(new SealedSecret(PEPPER), "access_person", user.userId);
  const store = createFsDriver(world.dirs.ledger);
  for (const key of (await store.list("access-ledger/")).keys) {
    const entry = (await new Response(await store.get(key)).json()) as Stored;
    if (entry.action === "auth.password_change" && entry.person === person) return [key, entry];
  }
  throw new Error("no password entry");
}

// A true entry changed in place, two made up for a third person, and a true one copied under another key.
async function tamperedWith(world: World, good: Member, changed: Member, never: Member): Promise<string[]> {
  const [, real] = await passwordEntryOf(world, good);
  const [changedKey, altered] = await passwordEntryOf(world, changed);
  const person = pepperDigest(new SealedSecret(PEPPER), "access_person", never.userId);
  const [unsigned, forged, moved] = [randomUUID(), randomUUID(), randomUUID()];
  const { digest: _digest, ...bare } = real;
  return [
    await writeUnder(world, changedKey, { ...altered, action: "user.suspended" }),
    await writeUnder(world, newKey(real, unsigned), { ...bare, id: unsigned, person }),
    await writeUnder(world, newKey(real, forged), { ...real, id: forged, person }),
    await writeUnder(world, newKey(real, moved), { ...real }),
  ];
}

const suspendedOf = async (world: World, users: Member[]) =>
  world.rows('SELECT id FROM auth."user" WHERE suspended_at IS NOT NULL AND id = ANY ($1)', [
    users.map((user) => user.userId),
  ]);

it(
  "a planted entry and a changed one are named and nothing of them happens, and the good ones are done",
  async () => {
    const { world, workspace } = await install();
    try {
      const good = await addMember(world, workspace, "editor");
      const changed = await addMember(world, workspace, "editor");
      const never = await addMember(world, workspace, "editor");
      await world.backup();
      const live = await startApi(world);
      for (const user of [good, changed]) await changePassword(live, user.email, PASSWORD, NEW_PASSWORD);
      await live.stop();
      await relayAll(world);
      const bad = await tamperedWith(world, good, changed, never);
      await world.putBack();
      const restored = await world.restore();
      const output = [...restored.out, ...restored.err].join("\n");
      expect([restored.exitCode, bad.filter((key) => !output.includes(key))]).toEqual([1, []]);
      expect(await passwordsLeft(world, [good])).toEqual([]);
      expect(await passwordsLeft(world, [changed, never])).toHaveLength(2);
      expect(await suspendedOf(world, [changed])).toEqual([]);
    } finally {
      await world.close();
    }
  },
  SETUP_MS,
);
