import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { IP, ownerCtx, plantProvider, plantSsoScene, requestId, sealed } from "../support/sso-seed.js";

const t = approvalDb();

const SAVE = `SELECT app.sso_provider_save($1, 'https://idp.example.test', 'client-1', 'groups', false, 1, $2, $3, $4, $5,
  $6, $7, $8, $9, $10, NULL, $11) AS id`;
const SWEEP = { principalKind: "job" as const, principalId: randomUUID(), jobPurpose: "sso_sweep" };
const CLAIM = "SELECT session_id, version FROM app.sso_sweep_claim($1, $2::interval)";
const ROTATE = `SELECT app.sso_sweep_settle($1, $2, 'rotated', $3, $4, $5, $6, $7, $8, $9, 1) AS settled`;

async function savedWith(who: string, org: string, sealGeneration: number | null) {
  const s = sealed();
  return t.exec(ownerCtx(who), SAVE, [
    org,
    s.keyId,
    s.iv,
    s.ciphertext,
    s.tag,
    s.wrapIv,
    s.wrapTag,
    s.wrappedDek,
    requestId(),
    IP,
    sealGeneration,
  ]);
}

const providerRow = (org: string) =>
  t.rows(
    "SELECT secret_generation, secret_format_version FROM app.sso_providers WHERE organization_id = $1",
    [org],
  );

describe("saving a provider moves the secret generation on", () => {
  it("a first save is generation 0, and each save after it is one more than the row held", async () => {
    const scene = await t.admin((c) => plantSsoScene(c));
    const first = await savedWith(scene.owner, scene.org, 0);
    const second = await savedWith(scene.owner, scene.org, 1);
    const third = await savedWith(scene.owner, scene.org, 2);
    expect([first.error, second.error, third.error]).toEqual([undefined, undefined, undefined]);
    expect(await providerRow(scene.org)).toEqual([{ secret_generation: 2, secret_format_version: 1 }]);
  });

  it("a save sealed under any other generation is refused and changes nothing", async () => {
    const scene = await t.admin(async (c) => {
      const s = await plantSsoScene(c);
      await plantProvider(c, s.org);
      await c.query("UPDATE app.sso_providers SET secret_generation = 3 WHERE organization_id = $1", [s.org]);
      return s;
    });
    const stale = await savedWith(scene.owner, scene.org, 3);
    const ahead = await savedWith(scene.owner, scene.org, 9);
    expect([stale.error?.code, ahead.error?.code]).toEqual(["SH409", "SH409"]);
    expect(await providerRow(scene.org)).toEqual([{ secret_generation: 3, secret_format_version: 1 }]);
  });
});

describe("the sweep's rotation and the reseal write one row at a time", () => {
  async function claimed() {
    return t.admin(async (c) => {
      const s = await plantSsoScene(c);
      await plantProvider(c, s.org);
      const id = randomUUID();
      const x = sealed();
      await c.query(
        "INSERT INTO auth.session (id, expires_at, token, user_id) VALUES ($1, now() + interval '7 days', $2, $3)",
        [id, `token-${id}`, s.member],
      );
      await c.query(
        `INSERT INTO app.sso_session_tokens (session_id, organization_id, secret_generation, secret_format_version,
           secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv, secret_wrap_tag,
           secret_wrapped_dek) VALUES ($1, $2, 4, 1, $3, $4, $5, $6, $7, $8, $9)`,
        [id, s.org, x.keyId, x.iv, x.ciphertext, x.tag, x.wrapIv, x.wrapTag, x.wrappedDek],
      );
      return id;
    });
  }

  const rotateArgs = (id: string, version: unknown) => {
    const n = sealed();
    return [id, version, n.keyId, n.iv, n.ciphertext, n.tag, n.wrapIv, n.wrapTag, n.wrappedDek];
  };

  it("a rotated answer moves the generation on by one and records the format it was sealed in", async () => {
    const id = await claimed();
    const got = await t.exec(SWEEP, CLAIM, [500, "10 minutes"], "worker");
    const version = got.rows.find((r) => r.session_id === id)?.version;
    const done = await t.exec(SWEEP, ROTATE, rotateArgs(id, version), "worker");
    const row = await t.rows(
      "SELECT secret_generation, secret_format_version FROM app.sso_session_tokens WHERE session_id = $1",
      [id],
    );
    expect([done.rows[0]?.settled, row]).toEqual([
      true,
      [{ secret_generation: 5, secret_format_version: 1 }],
    ]);
  });

  it("a reseal that lands between the claim and the settle makes the settle change nothing", async () => {
    const id = await claimed();
    const got = await t.exec(SWEEP, CLAIM, [500, "10 minutes"], "worker");
    const version = got.rows.find((r) => r.session_id === id)?.version;
    const n = sealed();
    const reseal = await t.exec(
      {
        principalKind: "job" as const,
        principalId: randomUUID(),
        jobPurpose: "sso_session_tokens_reseal_write",
      },
      "SELECT app.sso_session_tokens_reseal_write($1, 4, $2, $3, $4, $5, $6, $7, $8, 1) AS r",
      [id, n.ciphertext, n.iv, n.tag, n.wrapIv, n.wrapTag, n.wrappedDek, "k1"],
      "worker",
    );
    const late = await t.exec(SWEEP, ROTATE, rotateArgs(id, version), "worker");
    expect([reseal.rows[0]?.r, late.rows[0]?.settled]).toEqual(["resealed", false]);
  });
});
