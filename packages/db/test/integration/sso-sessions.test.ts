import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import {
  IP,
  ownerCtx,
  plantProvider,
  plantSsoScene,
  requestId,
  type SsoScene,
  sealed,
} from "../support/sso-seed.js";

const t = approvalDb();

const SWEEP = { principalKind: "job" as const, principalId: randomUUID(), jobPurpose: "sso_sweep" };
const CLAIM = "SELECT session_id, version FROM app.sso_sweep_claim($1, $2::interval)";
const SETTLE = "SELECT app.sso_sweep_settle($1, $2, $3) AS settled";
const CAP = "SELECT app.sso_session_cap($1) AS cap";

async function plantSession(client: Client, s: SsoScene, userId: string, o: { refresh?: boolean } = {}) {
  const id = randomUUID();
  await client.query(
    "INSERT INTO auth.session (id, expires_at, token, user_id) VALUES ($1, now() + interval '7 days', $2, $3)",
    [id, `token-${id}`, userId],
  );
  const x = sealed();
  await client.query(
    `INSERT INTO app.sso_session_tokens (session_id, organization_id, secret_format_version, secret_key_id, secret_iv,
       secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag, secret_wrapped_dek)
     VALUES ($1, $2, $10, $3, $4, $5, $6, $7, $8, $9)`,
    o.refresh === false
      ? [id, s.org, null, null, null, null, null, null, null, null]
      : [id, s.org, x.keyId, x.iv, x.ciphertext, x.tag, x.wrapIv, x.wrapTag, x.wrappedDek, 1],
  );
  return id;
}

async function world(sessions = 1) {
  return t.admin(async (client) => {
    const s = await plantSsoScene(client);
    await plantProvider(client, s.org);
    const ids: string[] = [];
    for (let n = 0; n < sessions; n++) ids.push(await plantSession(client, s, s.member));
    return { s, ids };
  });
}

const claim = (lim = 10, lease = "10 minutes") => t.exec(SWEEP, CLAIM, [lim, lease], "worker");

describe("the sweep of provider sessions: lease and compare-and-set", () => {
  it("two workers claiming at once get disjoint sessions", async () => {
    const { ids } = await world(6);
    const [a, b] = await Promise.all([claim(3), claim(3)]);
    const seen = [...(a.rows ?? []), ...(b.rows ?? [])].map((r) => r.session_id as string);
    expect([a.error, b.error]).toEqual([undefined, undefined]);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.sort()).toEqual([...ids].sort());
  });

  it("a claimed session is not claimed again until its lease runs out", async () => {
    const { ids } = await world(1);
    const first = await claim();
    const second = await claim();
    await t.admin((c) =>
      c.query(
        "UPDATE app.sso_session_tokens SET lease_until = now() - interval '1 minute' WHERE session_id = $1",
        [ids[0]],
      ),
    );
    const third = await claim();
    expect([first.rows.length, second.rows.length, third.rows.length]).toEqual([1, 0, 1]);
    expect(Number(third.rows[0]?.version)).toBeGreaterThan(Number(first.rows[0]?.version));
  });
});

describe("the sweep of provider sessions: settling", () => {
  it("a settle with a stale version changes nothing", async () => {
    const { ids } = await world(1);
    const first = await claim();
    await t.admin((c) =>
      c.query(
        "UPDATE app.sso_session_tokens SET lease_until = now() - interval '1 minute' WHERE session_id = $1",
        [ids[0]],
      ),
    );
    await claim();
    const stale = await t.exec(SWEEP, SETTLE, [ids[0], first.rows[0]?.version, "ended"], "worker");
    const alive = await t.rows("SELECT count(*)::int AS n FROM auth.session WHERE id = $1", [ids[0]]);
    expect([stale.rows[0]?.settled, alive]).toEqual([false, [{ n: 1 }]]);
  });
});

describe("the sweep of provider sessions: rotating", () => {
  it("a rotated answer replaces the sealed refresh token under the same version, and a stale one changes nothing", async () => {
    const { ids } = await world(1);
    const claimed = await claim();
    const version = claimed.rows[0]?.version;
    const next = sealed();
    const ROTATE = `SELECT app.sso_sweep_settle($1, $2, 'rotated', $3, $4, $5, $6, $7, $8, $9, 1) AS settled`;
    const args = (v: unknown) => [
      ids[0],
      v,
      next.keyId,
      next.iv,
      next.ciphertext,
      next.tag,
      next.wrapIv,
      next.wrapTag,
      next.wrappedDek,
    ];
    const stale = await t.exec(SWEEP, ROTATE, args(Number(version) + 99), "worker");
    const unchanged = await t.rows(
      "SELECT secret_ciphertext FROM app.sso_session_tokens WHERE session_id = $1",
      [ids[0]],
    );
    const rotated = await t.exec(SWEEP, ROTATE, args(version), "worker");
    const after = await t.rows("SELECT secret_ciphertext FROM app.sso_session_tokens WHERE session_id = $1", [
      ids[0],
    ]);
    expect([stale.rows[0]?.settled, rotated.rows[0]?.settled]).toEqual([false, true]);
    expect(Buffer.compare(after[0]?.secret_ciphertext, next.ciphertext)).toBe(0);
    expect(Buffer.compare(unchanged[0]?.secret_ciphertext, next.ciphertext)).not.toBe(0);
  });
});

describe("the sweep of provider sessions: ending", () => {
  const ENDED = "SELECT session_id FROM app.sso_sweep_ended($1)";

  it("an ended answer only marks the row, which the worker then lists once; a kept answer marks nothing", async () => {
    const { ids } = await world(2);
    const claimed = await claim();
    const version = (id: string) => claimed.rows.find((r) => r.session_id === id)?.version;
    const kept = await t.exec(SWEEP, SETTLE, [ids[0], version(ids[0] as string), "checked"], "worker");
    const ended = await t.exec(SWEEP, SETTLE, [ids[1], version(ids[1] as string), "ended"], "worker");
    const sessions = await t.rows("SELECT id FROM auth.session WHERE id = ANY($1)", [ids]);
    const listed = await t.exec(SWEEP, ENDED, [10], "worker");
    expect([kept.rows[0]?.settled, ended.rows[0]?.settled]).toEqual([true, true]);
    expect(sessions).toHaveLength(2);
    expect(listed.rows.map((r) => r.session_id)).toEqual([ids[1]]);
  });

  it("an ended row is never claimed for a provider call again", async () => {
    const { ids } = await world(1);
    const first = await claim();
    await t.exec(SWEEP, SETTLE, [ids[0], first.rows[0]?.version, "ended"], "worker");
    await t.admin((c) =>
      c.query("UPDATE app.sso_session_tokens SET last_checked_at = now() - interval '1 day'"),
    );
    const again = await claim(500);
    expect(again.rows.map((r) => r.session_id)).not.toContain(ids[0]);
  });

  it("only the sweep's own job lists ended sessions", async () => {
    const refused = await t.exec(null, ENDED, [10], "worker");
    expect(refused.error).toBeDefined();
  });

  it("a session without a provider refresh token is never claimed", async () => {
    const { s } = await world(0);
    await t.admin((c) => plantSession(c, s, s.member, { refresh: false }));
    const answer = await claim();
    expect(answer.error).toBeUndefined();
    expect(answer.rows).toEqual([]);
  });
});

describe("the lifetime of the organization that made the session", () => {
  const CASES = [
    ["inside the default 12 hours", 11, 12, false],
    ["past the default 12 hours", 13, 12, true],
    ["inside a 1 hour setting", 0.5, 1, false],
    ["past a 1 hour setting", 1.5, 1, true],
  ] as const;

  it.each(CASES)("a session %s", async (_title, ageHours, hours, over) => {
    const { s, ids } = await world(1);
    await t.admin(async (c) => {
      await c.query("UPDATE app.organizations SET sso_session_max_hours = $2 WHERE id = $1", [s.org, hours]);
      await c.query(
        "UPDATE auth.session SET created_at = now() - make_interval(hours => 0, mins => $2) WHERE id = $1",
        [ids[0], Math.round(ageHours * 60)],
      );
    });
    const answer = await t.exec(null, CAP, [ids[0]], "auth");
    const cap = new Date(String(answer.rows[0]?.cap)).getTime();
    expect([answer.error, answer.rows[0]?.cap === null]).toEqual([undefined, false]);
    expect(cap < Date.now()).toBe(over);
  });

  it("a session that did not come from a provider has no cap here", async () => {
    const { s } = await world(0);
    const plain = await t.admin(async (c) => {
      const id = randomUUID();
      await c.query(
        "INSERT INTO auth.session (id, expires_at, token, user_id) VALUES ($1, now() + interval '1 day', $2, $3)",
        [id, `token-${id}`, s.member],
      );
      return id;
    });
    const answer = await t.exec(null, CAP, [plain], "auth");
    expect([answer.error, answer.rows[0]?.cap]).toEqual([undefined, null]);
  });

  it("removing the person from the organization ends their provider sessions", async () => {
    const { s, ids } = await world(1);
    const removed = await t.exec(ownerCtx(s.owner), "SELECT app.organization_member_remove($1, $2, $3, $4)", [
      s.org,
      s.member,
      requestId(),
      IP,
    ]);
    const rows = await t.rows("SELECT count(*)::int AS n FROM app.sso_session_tokens WHERE session_id = $1", [
      ids[0],
    ]);
    expect([removed.error, rows]).toEqual([undefined, [{ n: 0 }]]);
  });
});
