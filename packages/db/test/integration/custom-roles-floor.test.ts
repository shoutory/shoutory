import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { freshWorkspace, seat } from "../support/approval-seed.js";
import {
  digest,
  LEAD_CODES,
  type PlantedRole,
  plantHolder,
  plantHolderOf,
  plantInvitationFor,
  plantRole,
  plantUser,
  VIEWER_CODES,
} from "../support/custom-roles-seed.js";
import { asUser, U } from "../support/members-seed.js";

const t = approvalDb();

const CREATE = "SELECT app.role_create($1, $2, $3::text[], $4, $5) AS id";
const UPDATE = "SELECT app.role_update($1, $2, $3, $4::text[], $5, $6)";
const ARCHIVE = "SELECT app.role_archive($1, $2, $3, $4)";
const SET_ROLE = "SELECT app.member_role_set($1, $2, $3, $4, $5)";
const REMOVE = "SELECT app.member_remove($1, $2, $3, $4)";
const ACCEPT = "SELECT app.invitation_accept($1, $2, $3)";

const create = (who: string, ws: string, codes: string[]) =>
  t.exec(seat(who, ws), CREATE, [ws, "floor role", codes, requestId(), IP]);
const update = (who: string, ws: string, role: string, codes: string[]) =>
  t.exec(seat(who, ws), UPDATE, [ws, role, "floor role edited", codes, requestId(), IP]);
const assign = (who: string, ws: string, target: string, key: string) =>
  t.exec(seat(who, ws), SET_ROLE, [ws, target, key, requestId(), IP]);
const remove = (who: string, ws: string, target: string) =>
  t.exec(seat(who, ws), REMOVE, [ws, target, requestId(), IP]);

// The guard on the table raises it, so the definers and a direct write answer alike.
const NOT_VALID = { code: "22023", message: "roles: the permissions are not valid" };

describe("the code list of a custom role", () => {
  const BAD: [string, string[]][] = [
    ["an unknown code", ["posts.view", "nothing.here"]],
    ["an owner-only code (workspace.danger)", ["posts.view", "workspace.danger"]],
    ["an owner-only code (publish.override)", ["posts.view", "publish.override"]],
    ["an owner-only code (keys.auto_approve)", ["posts.view", "keys.auto_approve"]],
    ["an empty list", []],
    ["a list without posts.view", ["library.view"]],
    ["library.edit without library.view", ["posts.view", "library.edit"]],
    ["channels.manage without channels.view", ["posts.view", "channels.manage"]],
    ["inbox.act without inbox.view", ["posts.view", "inbox.act"]],
  ];

  it.each(BAD)("%s is refused through the definer", async (_title, codes) => {
    const ws = await t.admin(freshWorkspace);
    const answer = await create(U.owner, ws, codes);
    expect({ code: answer.error?.code, message: answer.error?.message }).toEqual(NOT_VALID);
    expect((await t.rows("SELECT 1 FROM app.roles WHERE workspace_id = $1", [ws])).length).toBe(0);
  });

  it.each(BAD)("%s is refused through a direct write, which fires the same guard", async (_title, codes) => {
    const ws = await t.admin(freshWorkspace);
    const key = `custom_${requestId().replaceAll("-", "").slice(-25)}`;
    const direct = t.rows(
      "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, $2, 'direct', $3)",
      [ws, key, codes],
    );
    await expect(direct).rejects.toMatchObject(NOT_VALID);
  });
});

describe("the key and the valid list of a custom role", () => {
  it("a valid list is created with a server-derived key and a later edit to a bad list is refused", async () => {
    const ws = await t.admin(freshWorkspace);
    const made = await create(U.owner, ws, [...VIEWER_CODES, "posts.edit"]);
    expect(made.error).toBeUndefined();
    const row = (await t.rows("SELECT key, permissions FROM app.roles WHERE id = $1", [made.rows[0]?.id]))[0];
    expect(row?.key).toMatch(/^custom_[0-9a-f]{1,25}$/);
    expect(row?.permissions).toEqual([...VIEWER_CODES, "posts.edit"]);
    const edited = await update(U.owner, ws, String(made.rows[0]?.id), ["posts.view", "workspace.danger"]);
    expect({ code: edited.error?.code, message: edited.error?.message }).toEqual(NOT_VALID);
  });

  it("a custom role keyed owner is refused or re-keyed, and its holder cannot take or give ownership", async () => {
    const ws = await t.admin(freshWorkspace);
    const attempted = await t
      .rows(
        "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, 'owner', 'fake owner', $2) RETURNING id, key",
        [ws, VIEWER_CODES],
      )
      .catch((error: { code?: string }) => error);
    if (attempted instanceof Error || !Array.isArray(attempted)) {
      expect((attempted as { code?: string }).code).toBe("22023");
      return;
    }
    expect(attempted[0]?.key).toMatch(/^custom_[0-9a-f]{1,25}$/);
    const holder = await t.admin((client) => plantHolder(client, ws, String(attempted[0]?.key)));
    const taken = await assign(holder.id, ws, holder.id, "owner");
    expect({ code: taken.error?.code, message: taken.error?.message }).toEqual({
      code: "SH403",
      message: "member_role_set: rank too low",
    });
    const owners = await t.rows(
      `SELECT count(*)::int AS n FROM app.workspace_members m JOIN app.roles r ON r.id = m.role_id
       WHERE m.workspace_id = $1 AND r.workspace_id IS NULL AND r.key = 'owner'`,
      [ws],
    );
    expect(owners[0]?.n).toBe(1);
  });
});

interface Scene {
  ws: string;
  lead: string;
  peer: string;
  low: string;
  leadRole: PlantedRole;
  peerRole: PlantedRole;
  lowRole: PlantedRole;
}

// A lead and an equal peer (separate roles, identical codes) and a member strictly below them.
async function scene(): Promise<Scene> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const lead = await plantHolderOf(client, ws, LEAD_CODES, "lead");
    const peer = await plantHolderOf(client, ws, LEAD_CODES, "peer");
    const low = await plantHolderOf(client, ws, VIEWER_CODES, "low");
    return {
      ws,
      lead: lead.id,
      peer: peer.id,
      low: low.id,
      leadRole: lead.role,
      peerRole: peer.role,
      lowRole: low.role,
    };
  });
}

const SUPERSET = [...LEAD_CODES, "channels.view", "channels.manage"];

type Run = (
  s: Scene,
  above: PlantedRole,
) => Promise<{ error?: { code?: string; message?: string } | undefined }>;
const rankTooLow = (name: string) => ({ code: "SH403", message: `${name}: rank too low` });
const ESCALATIONS: [string, Run, { code: string; message: string }][] = [
  [
    "assigns a role holding a code the caller lacks",
    (s, above) => assign(s.lead, s.ws, s.low, above.key),
    rankTooLow("member_role_set"),
  ],
  [
    "creates a role holding a code the caller lacks",
    (s) => create(s.lead, s.ws, SUPERSET),
    rankTooLow("role_create"),
  ],
  [
    "edits their own role to add a code",
    (s) => update(s.lead, s.ws, s.leadRole.id, [...LEAD_CODES, "library.edit"]),
    rankTooLow("role_update"),
  ],
  [
    "edits an equal peer's role",
    (s) => update(s.lead, s.ws, s.peerRole.id, LEAD_CODES),
    rankTooLow("role_update"),
  ],
  [
    "edits a role to a list that holds a code they lack",
    (s) => update(s.lead, s.ws, s.lowRole.id, SUPERSET),
    rankTooLow("role_update"),
  ],
  [
    "changes the role of an equal peer",
    (s) => assign(s.lead, s.ws, s.peer, s.lowRole.key),
    rankTooLow("member_role_set"),
  ],
  ["removes an equal peer", (s) => remove(s.lead, s.ws, s.peer), rankTooLow("member_remove")],
  [
    "changes the role of a built-in admin above them",
    (s) => assign(s.lead, s.ws, U.admin, s.lowRole.key),
    rankTooLow("member_role_set"),
  ],
  ["removes a built-in admin above them", (s) => remove(s.lead, s.ws, U.admin), rankTooLow("member_remove")],
  [
    "takes ownership from the Owner",
    (s) => assign(s.lead, s.ws, U.owner, s.lowRole.key),
    { code: "SH403", message: "member_role_set: the Owner is not changed here" },
  ],
  [
    "makes themselves Owner",
    (s) => assign(s.lead, s.ws, s.lead, "owner"),
    { code: "SH403", message: "member_role_set: only the Owner transfers ownership" },
  ],
  [
    "removes the Owner",
    (s) => remove(s.lead, s.ws, U.owner),
    { code: "SH403", message: "member_remove: the Owner is not removed here" },
  ],
];

describe("no self-escalation: a caller reaches only what their own codes already hold", () => {
  it.each(ESCALATIONS)("a custom-role caller who %s is refused", async (_title, run, expected) => {
    const s = await scene();
    const above = await t.admin((client) => plantRole(client, s.ws, SUPERSET));
    const answer = await run(s, above);
    expect({ code: answer.error?.code, message: answer.error?.message }).toEqual(expected);
  });

  it("the same caller reaches strictly below: assigns, creates and edits within their own codes", async () => {
    const s = await scene();
    const viewerOnly = await t.admin((client) => plantRole(client, s.ws, ["posts.view"]));
    expect((await assign(s.lead, s.ws, s.low, viewerOnly.key)).error).toBeUndefined();
    expect((await create(s.lead, s.ws, ["posts.view", "library.view"])).error).toBeUndefined();
    expect((await update(s.lead, s.ws, s.lowRole.id, ["posts.view"])).error).toBeUndefined();
  });

  it("a built-in role cannot be edited or archived by anyone, the Owner included", async () => {
    const ws = await t.admin(freshWorkspace);
    const editor = (
      await t.rows("SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor'")
    )[0];
    const edited = await update(U.owner, ws, String(editor?.id), ["posts.view"]);
    const archived = await t.exec(seat(U.owner, ws), ARCHIVE, [ws, editor?.id, requestId(), IP]);
    expect([edited.error?.message, archived.error?.message]).toEqual([
      "role_update: refused",
      "role_archive: refused",
    ]);
    expect([edited.error?.code, archived.error?.code]).toEqual(["42501", "42501"]);
  });
});

describe("an invitation is re-checked against its role at accept", () => {
  const accept = (who: string, token: Buffer) => t.exec(asUser(who), ACCEPT, [token, requestId(), IP]);

  async function invited() {
    const s = await scene();
    const invitee = await t.admin((client) => plantUser(client, "invitee"));
    const token = digest();
    await t.admin((client) => plantInvitationFor(client, s.ws, s.lowRole, s.lead, invitee.email, token));
    return { s, invitee, token };
  }

  it("accepts while the role is still within what the inviter holds, and joins with that role", async () => {
    const { s, invitee, token } = await invited();
    const done = await accept(invitee.id, token);
    expect(done.error).toBeUndefined();
    const held = await t.rows(
      "SELECT r.key FROM app.workspace_members m JOIN app.roles r ON r.id = m.role_id WHERE m.workspace_id = $1 AND m.user_id = $2",
      [s.ws, invitee.id],
    );
    expect(held[0]?.key).toBe(s.lowRole.key);
  });

  it("is refused once the role gained a code the inviter lacks, and no member is made", async () => {
    const { s, invitee, token } = await invited();
    const grown = await update(U.admin, s.ws, s.lowRole.id, [
      ...VIEWER_CODES,
      "channels.view",
      "channels.manage",
    ]);
    expect(grown.error).toBeUndefined();
    const done = await accept(invitee.id, token);
    expect({ code: done.error?.code, message: done.error?.message }).toEqual({
      code: "SH410",
      message: "invitation_accept: revoked",
    });
    const members = await t.rows(
      "SELECT 1 FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2",
      [s.ws, invitee.id],
    );
    expect(members.length).toBe(0);
  });
});

async function twoWorkspaces() {
  return t.admin(async (client) => {
    const a = await freshWorkspace(client);
    const b = await freshWorkspace(client);
    const foreign = await plantRole(client, b, VIEWER_CODES, "workspace b role");
    const guest = await plantUser(client, "guest");
    return { a, b, foreign, guest };
  });
}

describe("role rows never cross a workspace", () => {
  it("another workspace's role rows are invisible to a member and unchanged by a direct write", async () => {
    const { a, foreign } = await twoWorkspaces();
    const seen = await t.exec(seat(U.admin, a), "SELECT id FROM app.roles WHERE id = $1", [foreign.id]);
    expect(seen.rows).toEqual([]);
    const written = await t.exec(
      seat(U.admin, a),
      "UPDATE app.roles SET name = 'taken' WHERE id = $1 RETURNING id",
      [foreign.id],
    );
    expect(written.rows).toEqual([]);
    expect((await t.rows("SELECT name FROM app.roles WHERE id = $1", [foreign.id]))[0]?.name).toBe(
      "workspace b role",
    );
  });

  it.each([
    [
      "role_update",
      (a: string, id: string) =>
        t.exec(seat(U.owner, a), UPDATE, [a, id, "x", ["posts.view"], requestId(), IP]),
    ],
    ["role_archive", (a: string, id: string) => t.exec(seat(U.owner, a), ARCHIVE, [a, id, requestId(), IP])],
  ])(
    "%s on another workspace's role answers exactly as on an unknown role, and the row is unchanged",
    async (name, run) => {
      const { a, foreign } = await twoWorkspaces();
      const foreignAnswer = await run(a, foreign.id);
      const unknownAnswer = await run(a, crypto.randomUUID());
      const shape = (answer: { error?: { code?: string; message?: string } | undefined }) => ({
        code: answer.error?.code,
        message: answer.error?.message,
      });
      expect(shape(foreignAnswer)).toEqual({ code: "42501", message: `${name}: refused` });
      expect(shape(unknownAnswer)).toEqual(shape(foreignAnswer));
      const after = (await t.rows("SELECT name, archived_at FROM app.roles WHERE id = $1", [foreign.id]))[0];
      expect(after).toEqual({ name: "workspace b role", archived_at: null });
    },
  );
});

describe("another workspace's role on a member or an invitation", () => {
  it("assigning another workspace's role answers exactly as assigning an unknown role", async () => {
    const { a, foreign } = await twoWorkspaces();
    const foreignAnswer = await assign(U.owner, a, U.viewer, foreign.key);
    const unknownAnswer = await assign(U.owner, a, U.viewer, `custom_${"0".repeat(25)}`);
    expect({ code: foreignAnswer.error?.code, message: foreignAnswer.error?.message }).toEqual({
      code: "42501",
      message: "member_role_set: refused",
    });
    expect(unknownAnswer.error).toMatchObject({ code: "42501", message: "member_role_set: refused" });
  });

  it.each([
    [
      "a new member",
      (c: Client, a: string, f: PlantedRole, guest: string) =>
        c.query("INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)", [
          a,
          guest,
          f.id,
        ]),
    ],
    [
      "a changed member",
      (c: Client, a: string, f: PlantedRole) =>
        c.query("UPDATE app.workspace_members SET role_id = $2 WHERE workspace_id = $1 AND user_id = $3", [
          a,
          f.id,
          U.viewer,
        ]),
    ],
    [
      "an invitation",
      (c: Client, a: string, f: PlantedRole) =>
        c.query(
          `INSERT INTO app.invitations (workspace_id, email, role_id, token_hash, invited_by, expires_at)
           VALUES ($1, 'cross-workspace@example.test', $2, $3, $4, now() + interval '1 day')`,
          [a, f.id, digest(), U.admin],
        ),
    ],
  ])("the guard trigger refuses another workspace's custom role on %s", async (_title, write) => {
    const { a, foreign, guest } = await twoWorkspaces();
    const attempt = t.admin((client) => write(client, a, foreign, guest.id) as Promise<unknown>);
    await expect(attempt).rejects.toMatchObject({ code: "23514" });
  });
});
