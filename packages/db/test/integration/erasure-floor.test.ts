import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantMember, plantOrganization, plantOrgMember, plantUser } from "../support/clients-seed.js";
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
import { asUser, digestOf, plantInvitation } from "../support/members-seed.js";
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
});

describe("erasing a person and the AI answers", () => {
  it("keeps their AI answers for their 30 days, naming nobody", async () => {
    const s = await t.admin((client) => plantScene(client, "erase-ai-person"));
    const answers = "FROM app.ai_generations WHERE workspace_id = $1";
    // One of their own that they used, and one of another person that they used.
    await t.rows(
      `INSERT INTO app.ai_generations (workspace_id, principal_id, ai_call_id, purpose, client_request_id,
         prompt_hash, output, accepted, accepted_by)
       SELECT $1, a.person, uuidv7(), 'rewrite', uuidv7(), sha256('prompt'), a.output, true, $2::uuid
         FROM (VALUES ($2::uuid, 'theirs'), ($3::uuid, 'another one''s')) AS a (person, output)`,
      [s.ws, s.admin, s.editor],
    );
    const asked = await ask(s, s.admin, "user", s.admin);
    expect((await apply(asked.rows[0]?.id)).error).toBeUndefined();
    const purged = await t.exec(
      { principalKind: "job", jobPurpose: "maintenance" },
      "SELECT removed FROM app.purge_expired('app.ai_generations')",
      [],
      "worker",
    );
    expect(purged.error).toBeUndefined();
    const kept = await t.rows(`SELECT output, principal_id, accepted_by ${answers} ORDER BY output`, [s.ws]);
    expect(kept).toEqual([
      { output: "another one's", principal_id: s.editor, accepted_by: null },
      { output: "theirs", principal_id: null, accepted_by: null },
    ]);
  });
});

describe("erasing a member and what names them", () => {
  it("removes the records that name them as the person behind an agent, and no other", async () => {
    const s = await t.admin((client) => plantScene(client, "erase-agent-person"));
    for (const person of [s.admin, s.editor])
      await t.rows("INSERT INTO app.agent_people (workspace_id, agent_id, user_id) VALUES ($1, $2, $3)", [
        s.ws,
        randomUUID(),
        person,
      ]);
    const asked = await ask(s, s.admin, "user", s.admin);
    expect((await apply(asked.rows[0]?.id)).error).toBeUndefined();
    expect(await t.rows("SELECT user_id FROM app.agent_people WHERE workspace_id = $1", [s.ws])).toEqual([
      { user_id: s.editor },
    ]);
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
    expect((answer.error as { detail?: string }).detail).toContain(s.ws);
    const kept = await t.rows('SELECT count(*) AS users FROM auth."user" WHERE id = $1', [s.owner]);
    expect(kept).toEqual([{ users: "1" }]);
  });
});

interface Account {
  user: string;
  org: string;
  ws: string;
}

// A person who owns an organization of the given type and the one workspace in it.
async function account(type: string, user?: string): Promise<Account> {
  return t.admin(async (client) => {
    const owner = user ?? (await plantUser(client, "account"));
    const { org } = await plantOrganization(client, { type, owner });
    const ws = randomUUID();
    await client.query(
      "INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)",
      [ws, org, `account-${ws}`],
    );
    await plantMember(client, ws, owner, "owner");
    return { user: owner, org, ws };
  });
}

const ERASE_SELF = "SELECT app.request_erasure($1, $2, $3, $4, $5, $6, $7::uuid[], $8::bytea[])";

const selfArgs = (a: Account) => [
  "user",
  a.user,
  a.ws,
  requestId(),
  IP,
  subjectHmac(a.user),
  [a.org],
  [subjectHmac(a.org)],
];
const askForSelf = (a: Account) => t.exec(seatIn(a, a.user), ERASE_SELF, selfArgs(a));

const marksOf = async (a: Account) =>
  t.rows(
    `SELECT 'organization' AS kind FROM app.organizations WHERE id = $1 AND deletion_requested_at IS NOT NULL
     UNION ALL SELECT 'workspace' FROM app.workspaces WHERE organization_id = $1 AND deletion_requested_at IS NOT NULL
     UNION ALL SELECT 'request' FROM app.erasure_requests WHERE subject_id IN ($1, $2)`,
    [a.org, a.user],
  );

const REFUSED: [string, string, () => Promise<Account>][] = [
  ["the sole Owner of a team", "sole_owner", () => account("team")],
  ["the sole Owner of an agency", "sole_owner", () => account("agency")],
  [
    "a personal account plus a team",
    "sole_owner",
    async () => {
      const mine = await account("personal");
      await account("team", mine.user);
      return mine;
    },
  ],
  [
    "a personal account with a second member",
    "sole_owner",
    async () => {
      const mine = await account("personal");
      await t.admin(async (client) =>
        plantOrgMember(client, mine.org, await plantUser(client, "second"), "member"),
      );
      return mine;
    },
  ],
  [
    "the last instance admin",
    "last_admin",
    async () => {
      const mine = await account("personal");
      await t.admin((client) =>
        client.query("INSERT INTO app.instance_admins (user_id) VALUES ($1)", [mine.user]),
      );
      return mine;
    },
  ],
];

describe("a person's own erasure takes only a one-person account with it", () => {
  it.each(REFUSED)("refuses %s with %s and marks nothing", async (_who, reason, plant) => {
    const mine = await plant();
    const answer = await askForSelf(mine);
    expect(answer.error?.message).toContain(reason);
    expect(await marksOf(mine)).toEqual([]);
  });

  it("does not wait for a session that only refers to the organization", async () => {
    const mine = await account("personal");
    const holder = await openTx(t.adminPool(), null);
    const asking = await openTx(t.pool("app"), seatIn(mine, mine.user));
    try {
      await holder.query("SELECT 1 FROM app.organizations WHERE id = $1 FOR KEY SHARE", [mine.org]);
      await asking.query("SET LOCAL lock_timeout = '3s'");
      await asking.query(ERASE_SELF, selfArgs(mine));
      await asking.query("COMMIT");
    } finally {
      await asking.query("ROLLBACK");
      asking.release();
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect((await marksOf(mine)).map((row) => row.kind)).toContain("organization");
  });

  it("answers 42501 to the personal organizations of another person", async () => {
    const [mine, other] = [await account("personal"), await account("personal")];
    const answer = await t.exec(seatIn(other, other.user), "SELECT app.personal_organizations($1)", [
      mine.user,
    ]);
    expect(answer.error?.code).toBe("42501");
  });

  it("keeps the Owner of a personal workspace that is only under its own 30-day deletion", async () => {
    const mine = await account("personal");
    await t.admin((client) =>
      client.query("UPDATE app.workspaces SET deletion_requested_at = now() WHERE id = $1", [mine.ws]),
    );
    await expect(
      t.admin((client) =>
        client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1", [mine.ws]),
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

// An invitation into a one-person account, and the call that takes it.
const INVITATIONS: [string, (a: Account, email: string, token: string) => Promise<unknown>, string][] = [
  [
    "a workspace",
    (a, email, token) => t.admin((client) => plantInvitation(client, { token, ws: a.ws, email, by: a.user })),
    "SELECT app.invitation_accept($1, 'req-accept', NULL)",
  ],
  [
    "an organization",
    (a, email, token) =>
      t.admin((client) =>
        client.query(
          `INSERT INTO app.organization_invitations (organization_id, email, org_role, token_hash, expires_at, invited_by)
           VALUES ($1, $2, 'member', $3, now() + interval '1 day', $4)`,
          [a.org, email, digestOf(token), a.user],
        ),
      ),
    "SELECT app.organization_invitation_accept($1, 'req-accept', NULL)",
  ],
];

describe.each(INVITATIONS)("accepting %s invitation beside the owner's erasure", (_what, invite, accept) => {
  async function scene() {
    const mine = await account("personal");
    const joiner = await t.admin((client) => plantUser(client, "joiner"));
    const email = String((await t.rows('SELECT email FROM auth."user" WHERE id = $1', [joiner]))[0]?.email);
    const token = `race-${randomUUID()}`;
    await invite(mine, email.toLowerCase(), token);
    const erase = [
      "user",
      mine.user,
      mine.ws,
      requestId(),
      IP,
      subjectHmac(mine.user),
      [mine.org],
      [subjectHmac(mine.org)],
    ];
    const join = [digestOf(token)];
    return { mine, joiner, erase, join };
  }
  const joined = async (a: Account, joiner: string) =>
    (
      await t.rows(
        `SELECT 1 FROM app.organization_members WHERE organization_id = $1 AND user_id = $2
         UNION ALL SELECT 1 FROM app.workspace_members WHERE workspace_id = $3 AND user_id = $2`,
        [a.org, joiner, a.ws],
      )
    ).length;

  it("accepted first gives the account company and the erasure is refused", async () => {
    const s = await scene();
    const raced = await holdThenRace(
      t.rows,
      await openTx(t.pool("app"), asUser(s.joiner)),
      await openTx(t.pool("app"), seatIn(s.mine, s.mine.user)),
      (client, n) => (n === 1 ? client.query(accept, s.join) : client.query(ERASE_SELF, s.erase)),
      3000,
    );
    expect((raced.secondError as Error | undefined)?.message).toContain("sole_owner");
    expect(await marksOf(s.mine)).toEqual([]);
  });

  it("asked for after the erasure is refused and joins nobody", async () => {
    const s = await scene();
    const raced = await holdThenRace(
      t.rows,
      await openTx(t.pool("app"), seatIn(s.mine, s.mine.user)),
      await openTx(t.pool("app"), asUser(s.joiner)),
      (client, n) => (n === 1 ? client.query(ERASE_SELF, s.erase) : client.query(accept, s.join)),
      3000,
    );
    expect(raced.secondError).toMatchObject({ code: expect.stringMatching(/^SH4(09|10)$/) });
    expect(await joined(s.mine, s.joiner)).toBe(0);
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
