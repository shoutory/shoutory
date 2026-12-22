import { APPROVAL_ORIGINS } from "@shoutory/core/approval/policy";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, OA, seedMembers, U, WA } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// What the approval policy tables hold and refuse, below the definers: one active policy per workspace and the origin
// set a policy may name, and what saving a policy does and refuses.
const env = readTestEnv();

let db: TestDatabase;
const rows = (sql: string, params: unknown[] = []) =>
  withAdminClient(env, db.name, async (client) => (await client.query(sql, params)).rows);

const OWNER: TenantCtx = {
  ...asUser(U.owner),
  organizationId: OA,
  workspaceIds: [WA],
  writeWorkspaceId: WA,
};
interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
async function exec(sql: string, params: unknown[] = []): Promise<Answer> {
  const client = await openTx(db.pool("app"), OWNER);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return { rows: answer, error: undefined };
  } catch (error) {
    return { rows: [], error: error as Answer["error"] };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
const SAVE = "SELECT * FROM app.save_approval_policy($1, $2, $3, $4, $5::jsonb)";
const members = (approvers: string[], min = 1) => ({ kind: "members", min_approvals: min, approvers });
const save = (steps: unknown[], version: number | null = null, origins: string[] | null = null) =>
  exec(SAVE, [WA, version, true, origins, JSON.stringify(steps)]);
const stepRows = () =>
  rows(
    `SELECT s.step_no, s.kind, s.role_key, s.min_approvals,
            coalesce(array_agg(a.user_id::text ORDER BY a.user_id::text) FILTER (WHERE a.user_id IS NOT NULL), '{}') AS approvers
     FROM app.approval_policy_steps s LEFT JOIN app.approval_step_approvers a ON a.step_id = s.id
     GROUP BY s.step_no, s.kind, s.role_key, s.min_approvals ORDER BY s.step_no`,
  );
const sorted = (...ids: string[]) => [...ids].sort();

afterEach(async () => {
  await rows("DELETE FROM app.approval_step_approvers");
  await rows("DELETE FROM app.approval_policy_steps");
  await rows("DELETE FROM app.approval_policies");
  await rows("UPDATE app.workspace_members SET status = 'active'");
});

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await withAdminClient(env, db.name, (client) => seedMembers(client));
});
afterAll(() => db.drop());

const quoted = (definition: string): string[] =>
  [...definition.matchAll(/'([a-z]+)'/g)].map((match) => match[1] ?? "").sort();

describe("the approval policy tables", () => {
  it("covered_origins CHECK set equals the posts_origin_check origins", async () => {
    const [found] = await rows(
      `SELECT (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'posts_origin_check') AS posts,
              (SELECT pg_get_constraintdef(oid) FROM pg_constraint
               WHERE conrelid = 'app.approval_policies'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%evergreen%') AS policy`,
    );
    expect(quoted(found?.policy)).toEqual(quoted(found?.posts));
  });

  it("a policy saved with all eight origins is kept, and one covering cli alone covers a command line post", async () => {
    const all = ["ui", "csv", "rss", "recurrence", "evergreen", "api", "mcp", "cli"];
    expect((await save([members([U.approver])], null, all)).error).toBeUndefined();
    await rows("UPDATE app.approval_policies SET covered_origins = ARRAY['cli']");
    const [made] = await rows(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin) VALUES ($1, 'user', $2, 'draft', 'cli') RETURNING id",
      [WA, U.editor],
    );
    await rows("UPDATE app.workspace_members SET needs_approval = true WHERE user_id = $1", [U.editor]);
    const covers = await exec("SELECT app.approval_covers($1, $2) AS covered", [WA, made?.id]);
    expect(covers.rows).toEqual([{ covered: true }]);
  });

  it("the origin list of save_approval_policy, the covered_origins CHECK and APPROVAL_ORIGINS agree and name api; a policy may cover api alone and a null list covers it", async () => {
    const [found] = await rows(
      `SELECT (SELECT pg_get_functiondef('app.save_approval_policy(uuid, integer, boolean, text[], jsonb)'::regprocedure)) AS body,
              (SELECT pg_get_constraintdef(oid) FROM pg_constraint
               WHERE conrelid = 'app.approval_policies'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%evergreen%') AS policy`,
    );
    const listed = /<@ ARRAY\[([^\]]*)\]/.exec(found?.body as string)?.[1] ?? "";
    expect(quoted(listed)).toEqual([...APPROVAL_ORIGINS].sort());
    expect(quoted(found?.policy)).toEqual([...APPROVAL_ORIGINS].sort());
    expect(APPROVAL_ORIGINS).toContain("api");
    expect((await save([members([U.approver])], null, ["api"])).error).toBeUndefined();
    expect(await rows("SELECT covered_origins FROM app.approval_policies")).toEqual([
      { covered_origins: ["api"] },
    ]);
    await rows("UPDATE app.approval_policies SET covered_origins = NULL");
    const [made] = await rows(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin) VALUES ($1, 'user', $2, 'draft', 'api') RETURNING id",
      [WA, U.editor],
    );
    await rows("UPDATE app.workspace_members SET needs_approval = true WHERE user_id = $1", [U.editor]);
    const covers = await exec("SELECT app.approval_covers($1, $2) AS covered", [WA, made?.id]);
    expect(covers.rows).toEqual([{ covered: true }]);
  });

  it("a second active policy is refused by the unique index; an inactive one is not", async () => {
    await rows("INSERT INTO app.approval_policies (workspace_id) VALUES ($1)", [WA]);
    await expect(
      rows("INSERT INTO app.approval_policies (workspace_id) VALUES ($1)", [WA]),
    ).rejects.toMatchObject({
      code: "23505",
    });
    await rows("UPDATE app.approval_policies SET active = false WHERE workspace_id = $1", [WA]);
    await rows("INSERT INTO app.approval_policies (workspace_id) VALUES ($1)", [WA]);
    expect(await rows("SELECT count(*)::int AS n FROM app.approval_policies WHERE active")).toEqual([
      { n: 1 },
    ]);
  });
});

describe("saving a policy", () => {
  const MANY = (n: number) => Array.from({ length: n }, () => members([U.approver]));

  it.each([
    ["a portal step that names no contacts", [{ kind: "portal", min_approvals: 1 }], "22023"],
    ["an unknown role key", [{ kind: "role", min_approvals: 1, role_key: "viewer" }], "22023"],
    ["an unknown step kind", [{ kind: "anyone", min_approvals: 1 }], "22023"],
    ["a role step needing 26 approvals", [{ kind: "role", min_approvals: 26, role_key: "admin" }], "22023"],
    [
      "a role step needing more than an integer holds",
      [{ kind: "role", min_approvals: 99999999999, role_key: "admin" }],
      "22023",
    ],
    ["a member of another workspace", [members([U.bOwner])], "22023"],
    ["a user who is no member", [members([U.outsider])], "22023"],
    ["a viewer", [members([U.viewer])], "22023"],
    ["min approvals above the member count", [members([U.approver], 2)], "22023"],
    ["min approvals below 1", [members([U.approver], 0)], "22023"],
    ["no steps", [], "22023"],
    ["6 steps", MANY(6), "SH429"],
    ["26 approvers in one step", [members(Array.from({ length: 26 }, () => U.approver))], "SH429"],
  ])("refuses %s and writes nothing", async (_title, steps, code) => {
    const answer = await save(steps as unknown[]);
    expect(answer.error?.code).toBe(code);
    expect(await rows("SELECT 1 FROM app.approval_policies")).toEqual([]);
  });

  it("refuses a suspended member and an empty origin set", async () => {
    await rows("UPDATE app.workspace_members SET status = 'suspended' WHERE user_id = $1", [U.approver]);
    expect((await save([members([U.approver])])).error?.code).toBe("22023");
    await rows("UPDATE app.workspace_members SET status = 'active'");
    expect((await save([members([U.approver])], null, [])).error?.code).toBe("22023");
    expect((await save([members([U.approver])], null, ["kanban"])).error?.code).toBe("22023");
    expect(await rows("SELECT 1 FROM app.approval_policies")).toEqual([]);
  });
});

describe("what a saved policy keeps", () => {
  it("keeps an approver who can no longer approve, and refuses a new one who cannot", async () => {
    await save([members([U.approver])]);
    await rows("UPDATE app.workspace_members SET status = 'suspended' WHERE user_id = $1", [U.approver]);
    const kept = await save(
      [members([U.approver]), { kind: "role", min_approvals: 1, role_key: "admin" }],
      1,
    );
    expect(kept.error).toBeUndefined();
    expect(await stepRows()).toMatchObject([{ approvers: [U.approver] }, { step_no: 2 }]);
    expect((await save([members([U.approver, U.viewer])], 2)).error?.code).toBe("22023");
  });

  it("stores a member set, a role step and a repeated origin once", async () => {
    const answer = await save(
      [members([U.approver, U.approver, U.editor], 2), { kind: "role", min_approvals: 1, role_key: "admin" }],
      null,
      ["csv", "ui", "ui"],
    );
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ version: 1 });
    expect(await stepRows()).toEqual([
      {
        step_no: 1,
        kind: "members",
        role_key: null,
        min_approvals: 2,
        approvers: sorted(U.approver, U.editor),
      },
      { step_no: 2, kind: "role", role_key: "admin", min_approvals: 1, approvers: [] },
    ]);
    expect(await rows("SELECT covered_origins FROM app.approval_policies")).toEqual([
      { covered_origins: ["csv", "ui"] },
    ]);
  });

  it("edits the steps in place and bumps the version", async () => {
    await save([members([U.approver]), members([U.editor])]);
    const before = await rows("SELECT id FROM app.approval_policy_steps WHERE step_no = 1");
    const edited = await save([members([U.editor, U.approver])], 1);
    expect(edited.rows[0]).toMatchObject({ version: 2 });
    expect(await rows("SELECT id FROM app.approval_policy_steps WHERE step_no = 1")).toEqual(before);
    expect(await stepRows()).toEqual([
      {
        step_no: 1,
        kind: "members",
        role_key: null,
        min_approvals: 1,
        approvers: sorted(U.approver, U.editor),
      },
    ]);
  });
});

describe("saving against a version", () => {
  it("a stale version is refused with SH409 and changes nothing", async () => {
    await save([members([U.approver])]);
    const stale = await save([members([U.editor])], 5);
    expect(stale.error).toMatchObject({ code: "SH409", message: "approval_policy: version_changed" });
    expect(await stepRows()).toEqual([
      { step_no: 1, kind: "members", role_key: null, min_approvals: 1, approvers: [U.approver] },
    ]);
  });

  it("a first save while a policy is active is refused with SH409", async () => {
    await save([members([U.approver])]);
    expect((await save([members([U.editor])])).error).toMatchObject({ code: "SH409" });
  });

  it("two racing first saves leave one policy: the second answers SH409, never a raw 23505", async () => {
    const first = await openTx(db.pool("app"), OWNER);
    const second = await openTx(db.pool("app"), OWNER);
    const asRows = (sql: string, params?: unknown[]) => rows(sql, params);
    const outcome = await holdThenRace(asRows, first, second, (client) =>
      client.query(SAVE, [WA, null, true, null, JSON.stringify([members([U.approver])])]),
    );
    expect(outcome.secondError).toMatchObject({ code: "SH409" });
    expect(await rows("SELECT count(*)::int AS n FROM app.approval_policies")).toEqual([{ n: 1 }]);
  });
});

const DEACTIVATE = "SELECT * FROM app.deactivate_approval_policy($1, $2, $3)";
const REQUIRED = "SELECT app.workspace_approval_required($1) AS required";

// Posts that wait for approval: one with two waiting variants, one more, one deleted, one scheduled.
async function plantWaitingPosts(): Promise<void> {
  const channels: string[] = [];
  for (const name of ["approval-c1", "approval-c2"]) {
    const [channel] = await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'approval-floor', 'profile', $2, $2, 'connected') RETURNING id`,
      [WA, name],
    );
    channels.push(channel?.id as string);
  }
  const posts: [string | null, string, string[]][] = [
    [null, "needs_approval", channels],
    [null, "needs_approval", [channels[0] as string]],
    ["now()", "needs_approval", [channels[0] as string]],
    [null, "scheduled", [channels[0] as string]],
  ];
  for (const [deleted, state, onChannels] of posts) {
    const [post] = await rows(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, deleted_at)
       VALUES ($1, 'user', $2, ${deleted ?? "NULL"}) RETURNING id`,
      [WA, U.editor],
    );
    for (const channel of onChannels) {
      await rows(
        "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state) VALUES ($1, $2, $3, $4)",
        [WA, post?.id, channel, state],
      );
    }
  }
}

describe("turning the policy off", () => {
  afterEach(async () => {
    await rows("DELETE FROM app.post_variants");
    await rows("DELETE FROM app.posts");
    await rows("DELETE FROM app.channels");
  });

  it("without confirm it returns the waiting count and changes nothing; with confirm the row stays inactive and the next save creates a new row", async () => {
    await save([members([U.approver])]);
    await plantWaitingPosts();
    const asked = await exec(DEACTIVATE, [WA, 1, false]);
    expect(asked.rows[0]).toMatchObject({ waiting: 2, deactivated: false, version: 1 });
    expect(await rows("SELECT active, version FROM app.approval_policies")).toEqual([
      { active: true, version: 1 },
    ]);

    const confirmed = await exec(DEACTIVATE, [WA, 1, true]);
    expect(confirmed.rows[0]).toMatchObject({ waiting: 2, deactivated: true, version: 2 });
    expect(await rows("SELECT active FROM app.approval_policies")).toEqual([{ active: false }]);

    expect((await save([members([U.editor])])).rows[0]).toMatchObject({ version: 3 });
    expect((await save([members([U.editor])], 1)).error).toMatchObject({ code: "SH409" });
    expect(await rows("SELECT active FROM app.approval_policies ORDER BY active")).toEqual([
      { active: false },
      { active: true },
    ]);
  });

  it("a stale version, and a policy that is already off, are refused with SH409", async () => {
    await save([members([U.approver])]);
    expect((await exec(DEACTIVATE, [WA, 9, true])).error).toMatchObject({ code: "SH409" });
    expect((await exec(DEACTIVATE, [WA, 1, true])).error).toBeUndefined();
    expect((await exec(DEACTIVATE, [WA, 2, true])).error).toMatchObject({ code: "SH409" });
  });

  it("workspace_approval_required is true with an active policy, false after deactivation, and workspaces has no such column", async () => {
    expect((await exec(REQUIRED, [WA])).rows).toEqual([{ required: false }]);
    await save([members([U.approver])]);
    expect((await exec(REQUIRED, [WA])).rows).toEqual([{ required: true }]);
    await exec(DEACTIVATE, [WA, 1, true]);
    expect((await exec(REQUIRED, [WA])).rows).toEqual([{ required: false }]);
    expect(
      await rows(
        "SELECT 1 FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'workspaces' AND column_name LIKE '%approval%'",
      ),
    ).toEqual([]);
  });
});
