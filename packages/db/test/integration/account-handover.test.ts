import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantUser } from "../support/custom-roles-seed.js";
import { jobAs, plantScene, type Scene, SQL, seatIn, subjectHmac } from "../support/erasure-seed.js";
import { U } from "../support/members-seed.js";
import { plantContact, plantGrant } from "../support/portal-seed.js";
import { holdThenRace, openTx } from "../support/race.js";
import { plantDomain, plantProvider, plantSsoScene } from "../support/sso-seed.js";

const t = approvalDb();
const CONFIRM = "SELECT app.choose_password_confirm($1, $2, $3, $4, $5) AS done";
const DIGEST = "digest-of-a-mailed-link-1";
const confirmArgs = (user: string) => [user, DIGEST, "hash-of-a-chosen-password", requestId(), IP];

// The editor of a workspace, never confirmed, holding a key and with a mailed link to choose the password.
async function unconfirmed(label: string): Promise<Scene> {
  const s = await t.admin((client) => plantScene(client, label));
  await t.rows('UPDATE auth."user" SET email_verified = false WHERE id = $1', [s.editor]);
  const [key] = await t.rows(
    `INSERT INTO app.api_keys (organization_id, public_id, secret_hmac, name, scopes, never_expires_reason,
       created_by_actor_ref)
     VALUES ($1, $2, $3, 'a handover key', ARRAY['posts:create'], 'planted by a test', $4) RETURNING id`,
    [s.org, randomUUID().replaceAll("-", "").slice(0, 16).toUpperCase(), Buffer.alloc(32, 9), s.editor],
  );
  await t.rows(
    "INSERT INTO app.api_key_workspaces (api_key_id, organization_id, workspace_id) VALUES ($1, $2, $3)",
    [key?.id, s.org, s.ws],
  );
  await t.rows(
    `INSERT INTO auth.verification (identifier, value, expires_at)
       VALUES ('choose-password:' || $1::text, $2, now() + interval '1 hour')`,
    [s.editor, DIGEST],
  );
  return s;
}

const askErasure = (s: Scene) =>
  t.exec(seatIn(s, s.editor), SQL.requestErasure, [
    "user",
    s.editor,
    s.ws,
    requestId(),
    IP,
    subjectHmac(s.editor),
  ]);
const PLANT_ERASURE = `INSERT INTO app.erasure_requests (id, subject_kind, subject_id, requested_by, subject_hmac,
    state, created_at)
  VALUES (uuidv7(), 'user', $1, $1, $2, 'queued', now()) RETURNING id`;
const people = (user: string) => t.rows('SELECT email_verified FROM auth."user" WHERE id = $1', [user]);

const REPLAY =
  "SELECT app.restore_access($1, 'auth.account_handover', NULL, NULL, 'user', $2, $3, '{}'::jsonb)";
const LEFT = `SELECT (SELECT count(*)::int FROM auth.account WHERE user_id = $1) AS ways,
  (SELECT count(*)::int FROM auth.two_factor WHERE user_id = $1) AS factors,
  (SELECT count(*)::int FROM app.api_keys WHERE created_by_actor_ref = $1 AND revoked_at IS NULL) AS keys`;

describe("a restore of a copy made before the hand-over", () => {
  it("takes away every way in the copy holds: password, second factor, linked accounts and keys", async () => {
    const s = await unconfirmed("handover-replayed");
    await t.rows(
      `INSERT INTO auth.account (account_id, provider_id, user_id, password)
       VALUES ($1, 'credential', $2, 'set-by-a-stranger'), ('gh-1', 'github', $2, NULL)`,
      [s.editor, s.editor],
    );
    await t.rows("INSERT INTO auth.two_factor (secret, backup_codes, user_id) VALUES ('s', 'c', $1)", [
      s.editor,
    ]);
    const client = await openTx(t.pool("worker"), jobAs("restore"));
    try {
      await client.query(REPLAY, [randomUUID(), s.editor, s.editor]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await t.rows(LEFT, [s.editor])).toEqual([{ ways: 0, factors: 0, keys: 0 }]);
  });
});

describe("the hand-over beside an erasure of the same person", () => {
  it("held open, lets the erasure wait for the person's row and end after it", async () => {
    const s = await unconfirmed("handover-first");
    const first = await openTx(t.pool("auth"), null);
    const second = await openTx(t.pool("worker"), jobAs("erasure"));
    const write = async (client: typeof first, n: 1 | 2) => {
      if (n === 1) return client.query(CONFIRM, confirmArgs(s.editor));
      // Asked after the hand-over looked: planted, since a real request would wait for the audit head it holds.
      const [asked] = await t.rows(PLANT_ERASURE, [s.editor, subjectHmac(s.editor)]);
      return client.query(SQL.applyErasure, [asked?.id, new Date()]);
    };
    const outcome = await holdThenRace(t.rows, first, second, write, 3_000);
    expect(outcome.secondError).toBeUndefined();
    expect(await people(s.editor)).toEqual([]);
  });

  it("waits behind a held erasure and then changes nothing", async () => {
    const s = await unconfirmed("erasure-first");
    const asked = await askErasure(s);
    const first = await openTx(t.pool("worker"), jobAs("erasure"));
    const second = await openTx(t.pool("auth"), null);
    const answers: unknown[] = [];
    const write = async (client: typeof first, n: 1 | 2) => {
      if (n === 1) return client.query(SQL.applyErasure, [asked.rows[0]?.id, new Date()]);
      answers.push((await client.query(CONFIRM, confirmArgs(s.editor))).rows[0]?.done);
    };
    const outcome = await holdThenRace(t.rows, first, second, write, 3_000);
    expect(outcome.secondError).toBeUndefined();
    expect(answers).toEqual([false]);
    expect(await people(s.editor)).toEqual([]);
  });
});

const PASSWORD_LINK = `INSERT INTO app.admin_links (token_digest, user_id, expires_at, kind, made_by)
  VALUES (encode(sha256(convert_to($1::text, 'UTF8')), 'hex'), $1::text::uuid, now() + interval '1 hour',
    'password', $2)`;
const PASSWORD_LINKS = "SELECT token_digest FROM app.admin_links WHERE user_id = $1 AND kind = 'password'";

// Each way of proving the mailbox of an account nobody confirmed, and the account it is about.
async function byMail() {
  const s = await unconfirmed("handover-by-mail");
  return { user: s.editor, run: () => t.exec(null, CONFIRM, confirmArgs(s.editor), "auth") };
}
async function byCompany() {
  const s = await t.admin((client) => plantSsoScene(client));
  const email = `handover@${s.domain}`;
  const { provider, user } = await t.admin(async (client) => {
    const made = await plantProvider(client, s.org, { issuer: "https://idp.example.test" });
    await plantDomain(client, s.org, s.domain, { verified: true });
    const person = await plantUser(client, "handover-sso");
    await client.query('UPDATE auth."user" SET email = $2, email_verified = false WHERE id = $1', [
      person.id,
      email,
    ]);
    return { provider: made, user: person.id };
  });
  const decide = "SELECT outcome FROM app.sso_identity_decide($1, 'sub-handover', $2, 'req-handover', NULL)";
  return { user, run: () => t.exec(null, decide, [provider, email], "auth") };
}

describe("what a hand-over ends beside the ways to sign in", () => {
  it.each([
    ["the mailbox", byMail],
    ["company sign-in", byCompany],
  ])("through %s, a password link an admin handed out before", async (_way, arrange) => {
    const { user, run } = await arrange();
    await t.rows(PASSWORD_LINK, [user, U.owner]);
    expect((await run()).error).toBeUndefined();
    expect(await people(user)).toEqual([{ email_verified: true }]);
    expect(await t.rows(PASSWORD_LINKS, [user])).toEqual([]);
  });
});

describe("what a hand-over ends of a person's doing", () => {
  // A joined account nobody confirmed holds whatever its maker set up; a confirmed one is its person's.
  it.each([
    ["an account nobody confirmed is taken over", false, { ways: 1, factors: 0, keys: 0 }],
    ["a confirmed account keeps its second factor and its keys", true, { ways: 2, factors: 1, keys: 1 }],
  ])("by an admin link bound to it: %s", async (_name, confirmed, left) => {
    const { editor: user } = await unconfirmed("handover-admin-link");
    await t.rows('UPDATE auth."user" SET email_verified = $2 WHERE id = $1', [user, confirmed]);
    await t.rows(
      `INSERT INTO auth.account (account_id, provider_id, user_id, password)
       VALUES ($1::text, 'credential', $1::text::uuid, 'set-by-a-stranger'),
              ('gh-' || $1::text, 'github', $1::text::uuid, NULL)`,
      [user],
    );
    await t.rows("INSERT INTO auth.two_factor (secret, backup_codes, user_id) VALUES ('s', 'c', $1)", [user]);
    const digest = "encode(sha256(convert_to($1::text, 'UTF8')), 'hex')";
    await t.rows(
      `INSERT INTO app.admin_links (token_digest, user_id, expires_at, kind)
       VALUES (${digest}, $1::text::uuid, now() + interval '1 hour', 'admin')`,
      [user],
    );
    const spent = await t.exec(
      null,
      `SELECT app.admin_link_spend(${digest}, $1::text::uuid, 'hash-of-a-chosen-password', 'req-spend', NULL)
         AS done`,
      [user],
      "auth",
    );
    expect(spent.rows).toEqual([{ done: true }]);
    expect(await t.rows(LEFT, [user])).toEqual([left]);
    expect(await people(user)).toEqual([{ email_verified: true }]);
  });

  it("the review links the person copied, in every workspace; a mailed one of theirs stays", async () => {
    const s = await unconfirmed("handover-copied");
    const other = await t.admin((client) => plantScene(client, "handover-copied-elsewhere"));
    const ended = "SELECT revoked_at IS NOT NULL AS ended FROM app.portal_grants WHERE id = $1";
    const items = `SELECT count(*)::int AS live FROM app.client_review_items
      WHERE grant_id = $1 AND revoked_at IS NULL`;
    for (const scene of [s, other]) {
      await t.rows("UPDATE app.portal_grants SET created_by = $2, handed = true WHERE id = $1", [
        scene.portalGrant,
        s.editor,
      ]);
    }
    const mailed = await t.admin(async (client) => {
      const made = await plantGrant(client, s.ws, await plantContact(client, s.ws));
      await client.query("UPDATE app.portal_grants SET created_by = $2 WHERE id = $1", [
        made.grant,
        s.editor,
      ]);
      return made.grant;
    });
    expect((await t.exec(null, CONFIRM, confirmArgs(s.editor), "auth")).error).toBeUndefined();
    for (const scene of [s, other]) {
      expect(await t.rows(ended, [scene.portalGrant])).toEqual([{ ended: true }]);
      expect(await t.rows(items, [scene.portalGrant])).toEqual([{ live: 0 }]);
    }
    expect(await t.rows(ended, [mailed])).toEqual([{ ended: false }]);
  });
});

describe("what a hand-over ends of the links a person made", () => {
  it("the connect links, in every workspace; other kinds and other people's stay", async () => {
    const s = await unconfirmed("handover-connect");
    const other = await t.admin((client) => plantScene(client, "handover-connect-elsewhere"));
    const link = async (ws: string, kind: string, maker: string) => {
      const [made] = await t.rows(
        `INSERT INTO app.share_links (workspace_id, kind, token_hash, created_by)
         VALUES ($1, $2, sha256(convert_to(gen_random_uuid()::text, 'UTF8')), $3) RETURNING id`,
        [ws, kind, maker],
      );
      return made?.id;
    };
    const theirs = [await link(s.ws, "connect", s.editor), await link(other.ws, "connect", s.editor)];
    const kept = [await link(s.ws, "preview", s.editor), await link(other.ws, "connect", other.editor)];
    expect((await t.exec(null, CONFIRM, confirmArgs(s.editor), "auth")).error).toBeUndefined();
    const ended = async (ids: unknown[]) =>
      (
        await t.rows("SELECT revoked_at IS NOT NULL AS ended FROM app.share_links WHERE id = ANY ($1)", [ids])
      ).map((row) => row.ended);
    expect([await ended(theirs), await ended(kept)]).toEqual([
      [true, true],
      [false, false],
    ]);
  });
});
