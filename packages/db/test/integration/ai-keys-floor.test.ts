import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantAiKey, plantEntry, plantGrant, SEALED_COLUMNS } from "../support/ai-seed.js";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantClient, plantMember, plantOrganization, plantUser } from "../support/clients-seed.js";
import { plantRole } from "../support/custom-roles-seed.js";
import { GRACE_DAYS, jobAs, later, SQL, seatIn, subjectHmac, untilPurged } from "../support/erasure-seed.js";

// What the database itself holds about AI keys, whatever a route does.
const t = approvalDb();

interface Tenant {
  org: string;
  owner: string;
  ws: string;
}

async function tenant(admin: Client, label: string): Promise<Tenant> {
  const { org, owner } = await plantOrganization(admin);
  return { org, owner, ws: await plantClient(admin, org, label) };
}

type Reference = (admin: Client, a: Tenant, b: Tenant) => Promise<unknown>;

const CROSSING: [string, Reference][] = [
  [
    "a grant of one organization's key to another's workspace, filed under the key's organization",
    async (admin, a, b) => {
      const key = await plantAiKey(admin, { scope: "org", organization: a.org, user: a.owner });
      await plantGrant(admin, { organization: a.org, key, workspace: b.ws, user: a.owner });
    },
  ],
  [
    "the same grant filed under the workspace's organization",
    async (admin, a, b) => {
      const key = await plantAiKey(admin, { scope: "org", organization: a.org, user: a.owner });
      await plantGrant(admin, { organization: b.org, key, workspace: b.ws, user: a.owner });
    },
  ],
  [
    "a workspace key on another organization's workspace",
    (admin, a, b) =>
      plantAiKey(admin, { scope: "workspace", organization: a.org, workspace: b.ws, user: a.owner }),
  ],
  [
    "a workspace key on another organization's entry",
    async (admin, a, b) => {
      const entry = await plantEntry(admin, b.org, b.owner);
      await plantAiKey(admin, {
        scope: "workspace",
        organization: a.org,
        workspace: a.ws,
        user: a.owner,
        kind: "openai_compatible",
        entry,
      });
    },
  ],
  [
    "an organization key on another organization's entry",
    async (admin, a, b) => {
      const entry = await plantEntry(admin, b.org, b.owner);
      await plantAiKey(admin, {
        scope: "org",
        organization: a.org,
        user: a.owner,
        kind: "openai_compatible",
        entry,
      });
    },
  ],
];

describe("the AI tables stay inside one organization", () => {
  it.each(CROSSING)(
    "no grant, key or entry reference crosses an organization: each case refused by the database: %s",
    async (_name, reference) => {
      await t.admin(async (admin) => {
        const [a, b] = [await tenant(admin, "cross-a"), await tenant(admin, "cross-b")];
        await expect(reference(admin, a, b)).rejects.toMatchObject({ code: "23503" });
      });
    },
  );
});

describe("what the app role can read of a key", () => {
  it("the app role can select no sealed column; a member lists no organization key", async () => {
    const seen = await t.admin(async (admin) => {
      const a = await tenant(admin, "read-a");
      const member = await plantUser(admin, "plain-member");
      await plantMember(admin, a.ws, member, "editor");
      await admin.query(
        "INSERT INTO app.organization_members (organization_id, user_id, org_role) VALUES ($1, $2, 'member')",
        [a.org, member],
      );
      await plantAiKey(admin, { scope: "org", organization: a.org, user: a.owner });
      await plantAiKey(admin, { scope: "workspace", organization: a.org, workspace: a.ws, user: a.owner });
      return { a, member };
    });
    const asMember = seatIn(seen.a, seen.member);
    for (const column of SEALED_COLUMNS) {
      const answer = await t.exec(asMember, `SELECT ${column} FROM app.ai_credentials`);
      expect(answer.error?.code, column).toBe("42501");
    }
    const listed = await t.exec(asMember, "SELECT id FROM app.ai_credentials WHERE scope = 'org'");
    expect([listed.error, listed.rows]).toEqual([undefined, []]);
  });
});

describe("what a workspace can read of an organization key's links", () => {
  it("no road gives it the key's id: not the links' rows, not its export", async () => {
    const { a, administrator } = await t.admin(async (admin) => {
      const seats = await staffed(admin, "links");
      const { org, owner, ws } = seats.a;
      const key = await plantAiKey(admin, { scope: "org", organization: org, user: owner });
      await plantGrant(admin, { organization: org, key, workspace: ws, user: owner });
      return seats;
    });
    const read = await t.exec(
      seatIn(a, administrator),
      "SELECT credential_id FROM app.ai_credential_workspaces",
    );
    expect([read.error, read.rows]).toEqual([undefined, []]);
    const listed = await t.rows(
      "SELECT exported FROM app.tenant_data_catalog WHERE table_name = 'ai_credential_workspaces'",
    );
    expect(listed).toEqual([{ exported: false }]);
  });
});

/** A workspace with an administrator and an editor, and a person who belongs to the workspace beside it only. */
async function staffed(admin: Client, label: string) {
  const a = await tenant(admin, label);
  const beside = await plantClient(admin, a.org, `${label}-beside`);
  const [administrator, editor, outsider] = [
    await plantUser(admin, "ai-admin"),
    await plantUser(admin, "ai-editor"),
    await plantUser(admin, "ai-outsider"),
  ];
  await plantMember(admin, a.ws, administrator, "admin");
  await plantMember(admin, a.ws, editor, "editor");
  await plantMember(admin, beside, outsider, "admin");
  return { a, administrator, editor, outsider };
}

const BLANK = [...SEALED_COLUMNS, "key_format_version", "key_key_id"];

describe("sealed bytes are handed out only for a use that is allowed", () => {
  it("the definer for use refuses a person outside the workspace, an organization key not granted, a grant taken away and a revoked key", async () => {
    const { a, editor, outsider, own, shared } = await t.admin(async (admin) => {
      const seats = await staffed(admin, "use");
      const { org, owner, ws } = seats.a;
      const own = await plantAiKey(admin, {
        scope: "workspace",
        organization: org,
        workspace: ws,
        user: owner,
      });
      const shared = await plantAiKey(admin, { scope: "org", organization: org, user: owner, kind: "groq" });
      return { ...seats, own, shared };
    });
    const use = (who: string, kind: string) =>
      t.exec(seatIn(a, who), "SELECT id FROM app.ai_key_for_use($1, $2, NULL)", [a.ws, kind]);
    const ids = async (kind: string) => {
      const answer = await use(editor, kind);
      expect(answer.error).toBeUndefined();
      return answer.rows.map((row) => row.id);
    };

    expect(await ids("openai")).toEqual([own]);
    expect((await use(outsider, "openai")).error?.code).toBe("42501");
    expect(await ids("groq")).toEqual([]);
    await t.admin((admin) =>
      plantGrant(admin, { organization: a.org, key: shared, workspace: a.ws, user: a.owner }),
    );
    expect(await ids("groq")).toEqual([shared]);
    await t.rows("DELETE FROM app.ai_credential_workspaces WHERE credential_id = $1", [shared]);
    expect(await ids("groq")).toEqual([]);
    await t.rows(
      `UPDATE app.ai_credentials SET revoked_at = now(), ${BLANK.map((column) => `${column} = NULL`).join(", ")}
       WHERE id = $1`,
      [own],
    );
    expect(await ids("openai")).toEqual([]);
  });
});

describe("who opens a key for use", () => {
  it("for use it takes the right to write posts: settings alone reach a saved key by its test only", async () => {
    const { a, person, key } = await t.admin(async (admin) => {
      const seats = await staffed(admin, "use-settings");
      const { org, owner, ws } = seats.a;
      const person = await plantUser(admin, "ai-settings-only");
      const role = await plantRole(admin, ws, ["posts.view", "settings.manage"]);
      await admin.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
        [ws, person, role.id],
      );
      const on = { scope: "workspace", organization: org, workspace: ws, user: owner } as const;
      const key = await plantAiKey(admin, on);
      await admin.query("INSERT INTO app.workspace_key_salts (workspace_id, salt) VALUES ($1, $2)", [
        ws,
        randomBytes(32),
      ]);
      return { ...seats, person, key };
    });
    const use = await t.exec(seatIn(a, person), "SELECT id FROM app.ai_key_for_use($1, 'openai', NULL)", [
      a.ws,
    ]);
    expect(use.error?.code).toBe("42501");
    const tested = await t.exec(seatIn(a, person), "SELECT id FROM app.ai_key_sealed(NULL, $1, $2)", [
      a.ws,
      key,
    ]);
    expect(tested.rows).toEqual([{ id: key }]);
  });
});

describe("a revoked key", () => {
  it("revoke leaves no sealed bytes; reseal and the key-id count skip the row", async () => {
    const { a, administrator, gone, live } = await t.admin(async (admin) => {
      const seats = await staffed(admin, "revoke");
      const on = {
        scope: "workspace",
        organization: seats.a.org,
        workspace: seats.a.ws,
        user: seats.a.owner,
      } as const;
      const gone = await plantAiKey(admin, on);
      const live = await plantAiKey(admin, { ...on, kind: "groq" });
      await admin.query("UPDATE app.ai_credentials SET key_key_id = 'k-revoked' WHERE id = $1", [gone]);
      return { ...seats, gone, live };
    });
    const revoked = await t.exec(seatIn(a, administrator), "SELECT app.ai_key_revoke($1, $2, $3, $4, $5)", [
      a.org,
      a.ws,
      gone,
      requestId(),
      IP,
    ]);
    expect(revoked.error).toBeUndefined();
    const [row] = await t.rows("SELECT * FROM app.ai_credentials WHERE id = $1", [gone]);
    expect(row?.revoked_at).not.toBeNull();
    for (const column of BLANK) expect(row?.[column], column).toBeNull();
    const batch = await t.exec(
      null,
      "SELECT id FROM app.ai_credentials_reseal_batch(500, 'k-active', NULL)",
      [],
      "worker",
    );
    const listed = batch.rows.map((one) => one.id);
    expect(listed).toContain(live);
    expect(listed).not.toContain(gone);
    const counted = await t.exec(null, "SELECT key_id FROM app.sealed_key_ids()", [], "worker");
    const keyIds = counted.rows.map((one) => one.key_id);
    expect(keyIds).toContain("k1");
    expect(keyIds).not.toContain("k-revoked");
  });
});

describe("one live key of an owner, a provider and a server", () => {
  it.each(["openai", "openai_compatible"])(
    "a second live key is refused and accepted after a revoke, labels repeating: %s",
    async (kind) => {
      await t.admin(async (admin) => {
        const a = await tenant(admin, `one-live-${kind.replace("_", "-")}`);
        const entry = kind === "openai_compatible" ? await plantEntry(admin, a.org, a.owner) : undefined;
        const held = { organization: a.org, user: a.owner, kind, ...(entry ? { entry } : {}) };
        for (const owner of [{ scope: "org" }, { scope: "workspace", workspace: a.ws }] as const) {
          const first = await plantAiKey(admin, { ...held, ...owner });
          await expect(plantAiKey(admin, { ...held, ...owner })).rejects.toMatchObject({ code: "23505" });
          await admin.query(
            `UPDATE app.ai_credentials SET revoked_at = now(), key_format_version = NULL, key_key_id = NULL,
               ${SEALED_COLUMNS.map((column) => `${column} = NULL`).join(", ")} WHERE id = $1`,
            [first],
          );
          await plantAiKey(admin, { ...held, ...owner });
        }
      });
    },
  );

  it.each([
    ["", "23514"],
    ["x".repeat(65), "23514"],
    ["x", undefined],
    ["x".repeat(64), undefined],
  ])("a label is 1 to 64 characters: %j", async (label, code) => {
    await t.admin(async (admin) => {
      const a = await tenant(admin, `label-${label.length}`);
      const key = await plantAiKey(admin, { scope: "org", organization: a.org, user: a.owner });
      const renamed = admin.query("UPDATE app.ai_credentials SET label = $2 WHERE id = $1", [key, label]);
      if (code) await expect(renamed).rejects.toMatchObject({ code });
      else expect((await renamed).rowCount).toBe(1);
    });
  });
});

const erase = async (org: string, owner: string, ws?: string) => {
  const [row] = await t.rows("SELECT name FROM app.organizations WHERE id = $1", [org]);
  const seat = ws
    ? seatIn({ org, ws }, owner)
    : { principalKind: "user" as const, principalId: owner, organizationId: org };
  const asked = await t.exec(seat, SQL.requestOrgDeletion, [
    org,
    row?.name,
    new Date(),
    requestId(),
    IP,
    subjectHmac(org),
  ]);
  expect(asked.error).toBeUndefined();
  const purged = await untilPurged(() =>
    t.exec(jobAs("purge"), SQL.purgeOrg, [org, later(GRACE_DAYS + 1)], "worker"),
  );
  expect(purged.error).toBeUndefined();
};

const leftOf = async (org: string) =>
  (
    await t.rows(
      `SELECT (SELECT count(*) FROM app.organizations WHERE id = $1)::int AS organizations,
         (SELECT count(*) FROM app.ai_credentials WHERE organization_id = $1)::int AS keys,
         (SELECT count(*) FROM app.ai_credential_workspaces WHERE organization_id = $1)::int AS grants,
         (SELECT count(*) FROM app.ai_host_allowlist WHERE organization_id = $1)::int AS entries`,
      [org],
    )
  )[0];
const NOTHING = { organizations: 0, keys: 0, grants: 0, entries: 0 };

describe("an erased organization leaves no key behind", () => {
  it("an organization is erased with its keys: one holding a key on an entry, and one holding a fixed-vendor organization key with no entry and no workspace", async () => {
    const { withEntry, bare } = await t.admin(async (admin) => {
      const withEntry = await tenant(admin, "erase-entry");
      const entry = await plantEntry(admin, withEntry.org, withEntry.owner);
      const on = { organization: withEntry.org, user: withEntry.owner, kind: "openai_compatible", entry };
      await plantAiKey(admin, { ...on, scope: "workspace", workspace: withEntry.ws });
      const shared = await plantAiKey(admin, { ...on, scope: "org" });
      await plantGrant(admin, {
        organization: withEntry.org,
        key: shared,
        workspace: withEntry.ws,
        user: withEntry.owner,
      });
      const bare = await plantOrganization(admin);
      await plantAiKey(admin, { scope: "org", organization: bare.org, user: bare.owner });
      return { withEntry, bare };
    });
    await erase(withEntry.org, withEntry.owner, withEntry.ws);
    await erase(bare.org, bare.owner);
    expect(await leftOf(withEntry.org)).toEqual(NOTHING);
    expect(await leftOf(bare.org)).toEqual(NOTHING);
  });
});
