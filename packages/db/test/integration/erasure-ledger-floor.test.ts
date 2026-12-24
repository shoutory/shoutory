import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantClient } from "../support/clients-seed.js";
import {
  brokenAuditRows,
  GRACE_DAYS,
  jobAs,
  later,
  plantDecisions,
  plantOperationOf,
  plantScene,
  type Scene,
  SQL,
  seatIn,
  subjectHmac,
  untilPurged,
} from "../support/erasure-seed.js";

const t = approvalDb();

const askErasure = (s: Scene, user: string) =>
  t.exec(seatIn(s, user), SQL.requestErasure, ["user", user, s.ws, requestId(), IP, subjectHmac(user)]);
const apply = (id: unknown) => t.exec(jobAs("erasure"), SQL.applyErasure, [id, new Date()], "worker");
const ledgerCount = async (kind: string) =>
  Number((await t.rows("SELECT count(*) AS n FROM app.erasure_ledger WHERE kind = $1", [kind]))[0]?.n);
const ledgerOutbox = () =>
  t.rows("SELECT payload FROM app.outbox WHERE type = 'erasure.ledger_written' ORDER BY id");

describe("the erasure ledger row and its outbox row commit together", () => {
  it("leaves neither the ledger row, the outbox row nor the erasure when the outbox insert fails, and writes both on the retry", async () => {
    const s = await t.admin((client) => plantScene(client, "ledger-atomic"));
    const asked = await askErasure(s, s.member);
    expect(asked.error).toBeUndefined();
    const beforeLedger = await ledgerCount("person");
    const beforeOutbox = (await ledgerOutbox()).length;
    await t.admin(async (client) => {
      await client.query(
        `CREATE FUNCTION public.fail_ledger_outbox() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN IF NEW.type = 'erasure.ledger_written' THEN RAISE EXCEPTION 'forced failure'; END IF; RETURN NEW; END $$`,
      );
      await client.query(
        "CREATE TRIGGER fail_ledger_outbox BEFORE INSERT ON app.outbox FOR EACH ROW EXECUTE FUNCTION public.fail_ledger_outbox()",
      );
    });
    try {
      const failed = await apply(asked.rows[0]?.id);
      expect(failed.error?.message).toContain("forced failure");
      expect(await ledgerCount("person")).toBe(beforeLedger);
      expect((await ledgerOutbox()).length).toBe(beforeOutbox);
      expect(await t.rows('SELECT id FROM auth."user" WHERE id = $1', [s.member])).toHaveLength(1);
    } finally {
      await t.admin(async (client) => {
        await client.query("DROP TRIGGER fail_ledger_outbox ON app.outbox");
        await client.query("DROP FUNCTION public.fail_ledger_outbox()");
      });
    }
    expect((await apply(asked.rows[0]?.id)).error).toBeUndefined();
    expect(await ledgerCount("person")).toBe(beforeLedger + 1);
    const outbox = await ledgerOutbox();
    expect(outbox.length).toBe(beforeOutbox + 1);
    const entry = await t.rows(
      "SELECT id::text AS id FROM app.erasure_ledger WHERE kind = 'person' ORDER BY id DESC LIMIT 1",
    );
    expect(outbox.at(-1)?.payload).toEqual({ ledger_id: entry[0]?.id });
  });

  it("holds no personal data in the ledger row or the outbox row", async () => {
    const s = await t.admin((client) => plantScene(client, "ledger-no-pii"));
    const email = (await t.rows('SELECT email FROM auth."user" WHERE id = $1', [s.editor]))[0]
      ?.email as string;
    const asked = await askErasure(s, s.editor);
    expect((await apply(asked.rows[0]?.id)).error).toBeUndefined();
    const text = JSON.stringify([
      await t.rows("SELECT * FROM app.erasure_ledger"),
      await t.rows("SELECT payload FROM app.outbox WHERE type = 'erasure.ledger_written'"),
    ]);
    for (const personal of [email, s.editor]) expect(text).not.toContain(personal);
  });
});

describe("a member erasure never updates an audit row", () => {
  it("leaves the xmin of every earlier audit row unchanged and the chain verifying", async () => {
    const s = await t.admin((client) => plantScene(client, "e12-chain"));
    await t.admin((client) => plantDecisions(client, s));
    const stamps = () =>
      t.rows(
        "SELECT id, xmin::text AS written_by FROM app.audit_logs WHERE workspace_id = $1 ORDER BY at, id",
        [s.ws],
      );
    const before = await stamps();
    expect(before.length).toBeGreaterThan(0);
    const asked = await askErasure(s, s.admin);
    expect((await apply(asked.rows[0]?.id)).error).toBeUndefined();
    const after = await stamps();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(await t.admin((client) => brokenAuditRows(client, s.ws))).toEqual([]);
  });
});

const FAIL_ON_SALT = `
  CREATE FUNCTION public.fail_org_salt_delete() RETURNS trigger LANGUAGE plpgsql AS
  $$ BEGIN RAISE EXCEPTION 'forced stop'; END $$`;

// An organization of two workspaces whose Owner has asked for its deletion.
async function organization(label: string) {
  const first = await t.admin((client) => plantScene(client, label));
  const second = await t.admin((client) => plantClient(client, first.org, `${label}-second`));
  const owner = (
    await t.rows(
      "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
      [first.org],
    )
  )[0]?.user_id as string;
  const name = (await t.rows("SELECT name FROM app.organizations WHERE id = $1", [first.org]))[0]
    ?.name as string;
  const ctx = { principalKind: "user" as const, principalId: owner, organizationId: first.org };
  const asked = await t.exec(ctx, SQL.requestOrgDeletion, [
    first.org,
    name,
    new Date(),
    requestId(),
    IP,
    subjectHmac(first.org),
  ]);
  expect(asked.error).toBeUndefined();
  return { first, second };
}
const purgeOrg = (org: string) =>
  untilPurged(() => t.exec(jobAs("purge"), SQL.purgeOrg, [org, later(GRACE_DAYS + 1)], "worker"));
const present = async (org: string, ws: string[]) => ({
  workspaces: (await t.rows("SELECT id FROM app.workspaces WHERE id = ANY ($1)", [ws])).length,
  organization: (await t.rows("SELECT id FROM app.organizations WHERE id = $1", [org])).length,
  salt: (await t.rows("SELECT 1 FROM app.organization_key_salts WHERE organization_id = $1", [org])).length,
});

describe("an organization purge removes its workspaces, then its own rows, then writes the ledger entry", () => {
  it("takes the free workspace first, waits on the busy one, and ends the organization only after both are gone", async () => {
    const { first, second } = await organization("org-order");
    const all = [first.ws, second];
    await t.admin((client) => plantOperationOf(client, first, { state: "dispatching", effect: "possible" }));
    const beforeLedger = await ledgerCount("organization");

    expect((await purgeOrg(first.org)).rows[0]?.outcome).toBe("waiting");
    expect(await present(first.org, all)).toEqual({ workspaces: 1, organization: 1, salt: 1 });
    expect(await ledgerCount("organization")).toBe(beforeLedger);

    await t.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        "UPDATE app.operations SET state = 'failed', reason_code = NULL WHERE workspace_id = $1",
        [first.ws],
      );
      await client.query("COMMIT");
    });
    expect((await purgeOrg(first.org)).rows[0]?.outcome).toBe("purged");
    expect(await present(first.org, all)).toEqual({ workspaces: 0, organization: 0, salt: 0 });
    expect(await ledgerCount("organization")).toBe(beforeLedger + 1);
  });
});

describe("an organization purge that stops midway", () => {
  it("a run stopped before the salt is deleted resumes to the same end and writes one ledger entry", async () => {
    const { first, second } = await organization("org-resume");
    const all = [first.ws, second];
    const beforeLedger = await ledgerCount("organization");
    await t.admin(async (client) => {
      await client.query(FAIL_ON_SALT);
      await client.query(
        "CREATE TRIGGER fail_org_salt_delete BEFORE DELETE ON app.organization_key_salts FOR EACH ROW EXECUTE FUNCTION public.fail_org_salt_delete()",
      );
    });
    try {
      expect((await purgeOrg(first.org)).error?.message).toContain("forced stop");
      expect(await ledgerCount("organization")).toBe(beforeLedger);
      expect((await present(first.org, all)).organization).toBe(1);
    } finally {
      await t.admin(async (client) => {
        await client.query("DROP TRIGGER fail_org_salt_delete ON app.organization_key_salts");
        await client.query("DROP FUNCTION public.fail_org_salt_delete()");
      });
    }
    expect((await purgeOrg(first.org)).rows[0]?.outcome).toBe("purged");
    expect(await present(first.org, all)).toEqual({ workspaces: 0, organization: 0, salt: 0 });
    expect(await ledgerCount("organization")).toBe(beforeLedger + 1);
    expect((await purgeOrg(first.org)).rows[0]?.outcome).toBe("gone");
    expect(await ledgerCount("organization")).toBe(beforeLedger + 1);
  });
});
