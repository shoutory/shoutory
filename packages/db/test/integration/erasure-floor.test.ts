import { beforeAll, describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantHolderOf } from "../support/custom-roles-seed.js";
import {
  brokenAuditRows,
  CLIENT_EMAIL,
  CLIENT_NAME,
  type Decisions,
  jobAs,
  ledgerRowsOf,
  plantDecisions,
  plantScene,
  type Scene,
  SQL,
  seatIn,
  subjectHmac,
} from "../support/erasure-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

const t = approvalDb();
const NOW = () => new Date();

const ask = (s: Scene, who: string, kind: "user" | "portal_contact", subject: string) =>
  t.exec(seatIn(s, who), SQL.requestErasure, [kind, subject, s.ws, requestId(), IP, subjectHmac(subject)]);
const apply = (id: unknown) => t.exec(jobAs("erasure"), SQL.applyErasure, [id, NOW()], "worker");

describe("a decision never depends on the identity or grant it names", () => {
  let s: Scene;
  let d: Decisions;
  beforeAll(async () => {
    s = await t.admin((client) => plantScene(client, "decisions"));
    d = await t.admin((client) => plantDecisions(client, s));
  });

  it("deleting the contact's identity, the grant and the contact succeeds and leaves every decision row byte-identical", async () => {
    const before = await t.admin((client) => ledgerRowsOf(client, s.ws));
    await t.admin(async (client) => {
      await client.query("DELETE FROM app.portal_contact_identities WHERE id = $1", [d.identity]);
      await client.query("DELETE FROM app.portal_grants WHERE id = $1", [s.portalGrant]);
      await client.query("DELETE FROM app.portal_contacts WHERE id = $1", [s.contact]);
    });
    const after = await t.admin((client) => ledgerRowsOf(client, s.ws));
    expect(after.decisions).toBe(before.decisions);
    expect(after.audit).toBe(before.audit);
    expect(after.decisions.length).toBeGreaterThan(0);
    // The rows that outlive the contact hold only opaque ids, never a copy of the contact's email or name.
    for (const text of [after.decisions, after.audit]) {
      expect(text).not.toContain(CLIENT_EMAIL);
      expect(text).not.toContain(CLIENT_NAME);
    }
  });
});

describe("erasing a member deletes their identity and nothing a decision or the audit log holds", () => {
  it("removes the profile and memberships, leaves decision and audit rows byte-identical, and the chain still verifies", async () => {
    const s = await t.admin((client) => plantScene(client, "erase-member"));
    await t.admin((client) => plantDecisions(client, s));
    const before = await t.admin((client) => ledgerRowsOf(client, s.ws));
    const asked = await ask(s, s.admin, "user", s.admin);
    expect(asked.error).toBeUndefined();
    expect((await apply(asked.rows[0]?.id)).error).toBeUndefined();
    const gone = await t.rows(
      `SELECT (SELECT count(*) FROM auth."user" WHERE id = $1) AS users,
              (SELECT count(*) FROM app.workspace_members WHERE user_id = $1) AS memberships`,
      [s.admin],
    );
    expect(gone).toEqual([{ users: "0", memberships: "0" }]);
    const after = await t.admin((client) => ledgerRowsOf(client, s.ws));
    expect(after.decisions).toBe(before.decisions);
    expect(after.audit.startsWith(before.audit)).toBe(true);
    expect(await t.admin((client) => brokenAuditRows(client, s.ws))).toEqual([]);
  });

  it("only the person asks for their own erasure, and nobody else's", async () => {
    const s = await t.admin((client) => plantScene(client, "erase-asker"));
    expect((await ask(s, s.editor, "user", s.member)).error?.code).toBe("42501");
    expect((await ask(s, s.owner, "user", s.member)).error?.code).toBe("42501");
  });

  it("refuses to erase the sole Owner of a workspace and names the workspace", async () => {
    const s = await t.admin((client) => plantScene(client, "erase-sole-owner"));
    const answer = await ask(s, s.owner, "user", s.owner);
    expect(answer.error?.message).toContain("sole_owner");
    expect(answer.error?.message).toContain(s.ws);
    const kept = await t.rows('SELECT count(*) AS users FROM auth."user" WHERE id = $1', [s.owner]);
    expect(kept).toEqual([{ users: "1" }]);
  });
});

describe("an ordinary erasure never leaves a workspace without an Owner", () => {
  it("is refused by the Owner guard when the person became the sole Owner after asking", async () => {
    const s = await t.admin((client) => plantScene(client, "erase-owner-late"));
    const id = await t.admin(async (client) => {
      const made = await client.query(
        `INSERT INTO app.erasure_requests (subject_kind, subject_id, requested_by, subject_hmac, state, created_at)
         VALUES ('user', $1, $1, $2, 'queued', now()) RETURNING id`,
        [s.owner, subjectHmac(s.owner)],
      );
      return made.rows[0].id as string;
    });
    const applied = await apply(id);
    expect(applied.error?.message).toContain("must have exactly one owner");
    expect(await t.rows('SELECT 1 FROM auth."user" WHERE id = $1', [s.owner])).toHaveLength(1);
  });
});

describe("asking for the same erasure twice", () => {
  it.each([
    ["a member", "user"],
    ["a portal contact", "portal_contact"],
  ] as const)("answers %s's queued request again instead of queueing a second one", async (_who, kind) => {
    const s = await t.admin((client) => plantScene(client, `ask-twice-${kind.replace("_", "-")}`));
    const [asker, subject] = kind === "user" ? [s.admin, s.admin] : [s.owner, s.contact];
    const first = await ask(s, asker, kind, subject);
    const second = await ask(s, asker, kind, subject);
    expect(first.error).toBeUndefined();
    expect(second.rows[0]?.id).toBe(first.rows[0]?.id);
    expect(
      await t.rows("SELECT id FROM app.erasure_requests WHERE subject_id = $1 AND state = 'queued'", [
        subject,
      ]),
    ).toHaveLength(1);
    const audit = await t.rows(
      "SELECT 1 FROM app.audit_logs WHERE action = 'erasure.requested' AND resource_id = $1",
      [String(first.rows[0]?.id)],
    );
    expect(audit).toHaveLength(1);
  });
});

describe("applying the same erasure from two sessions", () => {
  it("writes one ledger row: the second applier waits for the request row and does nothing", async () => {
    const s = await t.admin((client) => plantScene(client, "apply-twice"));
    const asked = await ask(s, s.admin, "user", s.admin);
    const id = asked.rows[0]?.id;
    const result = await holdThenRace(
      t.rows,
      await openTx(t.pool("worker"), jobAs("erasure")),
      await openTx(t.pool("worker"), jobAs("erasure")),
      async (client) => client.query(SQL.applyErasure, [id, NOW()]),
    );
    expect(result.secondError).toBeUndefined();
    expect(
      await t.rows("SELECT id FROM app.erasure_ledger WHERE subject_hmac = $1", [subjectHmac(s.admin)]),
    ).toHaveLength(1);
  });
});

describe("erasing a portal contact deletes their identity rows and nothing a decision holds", () => {
  it("removes the contact, identity and decision IPs, and leaves decision and audit rows byte-identical", async () => {
    const s = await t.admin((client) => plantScene(client, "erase-contact"));
    const d = await t.admin((client) => plantDecisions(client, s));
    const before = await t.admin((client) => ledgerRowsOf(client, s.ws));
    const holder = await t.admin((client) => plantHolderOf(client, s.ws, ["posts.view", "portal.manage"]));
    const asked = await ask(s, holder.id, "portal_contact", s.contact);
    expect(asked.error).toBeUndefined();
    expect((await apply(asked.rows[0]?.id)).error).toBeUndefined();
    const gone = await t.rows(
      `SELECT (SELECT count(*) FROM app.portal_contacts WHERE id = $1) AS contacts,
              (SELECT count(*) FROM app.portal_contact_identities WHERE id = $2) AS identities,
              (SELECT count(*) FROM app.portal_decision_ips WHERE decision_id = $3) AS ips`,
      [s.contact, d.identity, d.portalDecision],
    );
    expect(gone).toEqual([{ contacts: "0", identities: "0", ips: "0" }]);
    const after = await t.admin((client) => ledgerRowsOf(client, s.ws));
    expect(after.decisions).toBe(before.decisions);
    expect(after.audit.startsWith(before.audit)).toBe(true);
    expect(await t.admin((client) => brokenAuditRows(client, s.ws))).toEqual([]);
  });

  it("is asked for by a holder of portal.manage only", async () => {
    const s = await t.admin((client) => plantScene(client, "erase-contact-ask"));
    const without = await t.admin((client) => plantHolderOf(client, s.ws, ["posts.view", "settings.manage"]));
    expect((await ask(s, s.editor, "portal_contact", s.contact)).error?.code).toBe("SH403");
    expect((await ask(s, without.id, "portal_contact", s.contact)).error?.code).toBe("SH403");
  });

  it("a contact of another workspace cannot be erased through this one", async () => {
    const s = await t.admin((client) => plantScene(client, "erase-contact-a"));
    const other = await t.admin((client) => plantScene(client, "erase-contact-b"));
    const answer = await ask(s, s.owner, "portal_contact", other.contact);
    expect(answer.error?.code).toBe("42501");
    const kept = await t.rows("SELECT count(*) AS contacts FROM app.portal_contacts WHERE id = $1", [
      other.contact,
    ]);
    expect(kept).toEqual([{ contacts: "1" }]);
  });
});
