import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantUser } from "../support/clients-seed.js";
import {
  plantOperationOf,
  plantScene,
  type Scene,
  SQL,
  seatIn,
  subjectHmac,
} from "../support/erasure-seed.js";
import { plantChannel, planting, plantSpace, plantTarget } from "../support/outcome-seed.js";

const t = approvalDb();

const LIST_USERS = "SELECT * FROM app.instance_user_list($1, $2)";
const SUSPEND = "SELECT app.instance_user_suspend($1, $2, $3, $4)";
const LIST_WORKSPACES = "SELECT * FROM app.instance_workspace_list($1, $2)";
const RESTORE = "SELECT app.instance_workspace_restore($1, $2, $3, $4)";

let s: Scene;
let operator: string;
let stranger: string;
beforeAll(async () => {
  s = await t.admin((client) => plantScene(client, "instance"));
  operator = await t.admin(async (client) => {
    const user = await plantUser(client, "instance-operator");
    await client.query("INSERT INTO app.instance_admins (user_id, granted_by) VALUES ($1, $2)", [
      user,
      randomUUID(),
    ]);
    return user;
  });
  stranger = await t.admin((client) => plantUser(client, "instance-stranger"));
});

const asUser = (id: string) => ({ principalKind: "user" as const, principalId: id });
const suspendedAt = async (user: string) =>
  (await t.rows('SELECT suspended_at FROM auth."user" WHERE id = $1', [user]))[0]?.suspended_at;

describe("users carry a suspension and a last sign-in", () => {
  it.each(["suspended_at", "last_sign_in_at"])(
    "auth.user has a nullable timestamptz column %s",
    async (column) => {
      const found = await t.rows(
        `SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_schema = 'auth' AND table_name = 'user' AND column_name = $1`,
        [column],
      );
      expect(found).toEqual([{ data_type: "timestamp with time zone", is_nullable: "YES" }]);
    },
  );
});

describe("Z-01 and Z-02 are for an instance admin only", () => {
  it.each([
    ["the user list", LIST_USERS, [null, 50]],
    ["suspending a user", SUSPEND, [randomUUID(), true, "req-1", IP]],
    ["the workspace list", LIST_WORKSPACES, [null, 50]],
    ["restoring a workspace", RESTORE, [randomUUID(), new Date(), "req-1", IP]],
  ])("%s refuses a stranger, a workspace Owner and a job", async (_name, sql, params) => {
    const asStranger = await t.exec(asUser(stranger), sql, params);
    const asOwner = await t.exec(seatIn(s, s.owner), sql, params);
    const asJob = await t.exec(
      { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" },
      sql,
      params,
      "worker",
    );
    expect([asStranger.error?.code, asOwner.error?.code, asJob.error?.code]).toEqual([
      "42501",
      "42501",
      "42501",
    ]);
  });
});

describe("Z-01 and Z-02 answer an instance admin what they must see", () => {
  it("the user list answers the operator a row for each user, with the state and last sign-in", async () => {
    await t.admin((client) =>
      client.query('UPDATE auth."user" SET last_sign_in_at = now() WHERE id = $1', [s.editor]),
    );
    const answer = await t.exec(asUser(operator), LIST_USERS, [null, 500]);
    expect(answer.error).toBeUndefined();
    const row = answer.rows.find((found) => found.id === s.editor);
    expect(row).toMatchObject({ suspended_at: null });
    expect(row?.last_sign_in_at).toBeInstanceOf(Date);
    expect(Object.keys(row ?? {})).not.toEqual(expect.arrayContaining(["password", "token"]));
  });

  it("the workspace list answers the operator the workspace with its organization, size and deletion state", async () => {
    const answer = await t.exec(asUser(operator), LIST_WORKSPACES, [null, 500]);
    expect(answer.error).toBeUndefined();
    const row = answer.rows.find((found) => found.workspace_id === s.ws);
    expect(row).toMatchObject({ organization_id: s.org, deletion_requested_at: null });
    expect(Number(row?.member_count)).toBeGreaterThanOrEqual(4);
  });

  it("restores a workspace in its grace for the operator and refuses one that is not being deleted", async () => {
    const live = await t.exec(asUser(operator), RESTORE, [s.ws, new Date(), requestId(), IP]);
    expect(live.error).toBeDefined();
    await t.exec(seatIn(s, s.owner), SQL.requestDeletion, [
      s.ws,
      s.name,
      new Date(),
      requestId(),
      IP,
      subjectHmac(s.ws),
    ]);
    const listed = await t.exec(asUser(operator), LIST_WORKSPACES, [null, 500]);
    expect(listed.rows.find((found) => found.workspace_id === s.ws)?.deletion_requested_at).toBeInstanceOf(
      Date,
    );
    const restored = await t.exec(asUser(operator), RESTORE, [s.ws, new Date(), requestId(), IP]);
    expect(restored.error).toBeUndefined();
    expect(
      (await t.rows("SELECT deletion_requested_at FROM app.workspaces WHERE id = $1", [s.ws]))[0]
        ?.deletion_requested_at,
    ).toBeNull();
  });
});

const DAY = 86_400_000;

describe("Z-02 gives each workspace its size", () => {
  it("counts its working channels, its bytes and what it published in thirty days, and when last", async () => {
    const days = (count: number) => new Date(Date.now() - count * DAY);
    let ws = "";
    await t.admin((client) =>
      planting(client, async () => {
        const space = await plantSpace(client, "sized");
        ws = space.workspace;
        for (const [name, connection] of [
          ["again", "needs_reconnect"],
          ["gone", "disconnected"],
          ["unconfirmed", "pending_confirmation"],
        ] as const)
          await plantChannel(client, ws, name, { connection });
        await plantTarget(client, space, { operations: [{ settled: days(40), due: days(40) }] });
      }),
    );
    const sized = async () => {
      const answer = await t.exec(asUser(operator), LIST_WORKSPACES, [null, 500]);
      return answer.rows.find((found) => found.workspace_id === ws);
    };
    const old = await sized();
    expect([old?.channels, old?.stored_bytes, old?.published_30d]).toEqual(["2", "0", "0"]);
    const last = old?.last_published_at as Date;
    expect(Date.now() - last.getTime()).toBeGreaterThan(39 * DAY);
  });

  it("reads the sizes of the page it answers, and of no other workspace", async () => {
    await t.admin((client) =>
      client.query(
        `INSERT INTO app.workspaces (organization_id, name, slug)
         SELECT $1, 'page-' || n, 'page-' || n FROM generate_series(1, 101) AS n`,
        [s.org],
      ),
    );
    const read = await t.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL track_functions = 'all'");
      await client.query(
        "SELECT set_config('app.principal_kind', 'user', true), set_config('app.principal_id', $1, true)",
        [operator],
      );
      const listed = await client.query(LIST_WORKSPACES, [null, 100]);
      const calls = await client.query(
        `SELECT funcname, calls::int FROM pg_stat_xact_user_functions
         WHERE funcname IN ('stored_bytes', 'target_outcomes') ORDER BY funcname`,
      );
      await client.query("ROLLBACK");
      return { rows: listed.rowCount, calls: calls.rows };
    });
    expect(read).toEqual({
      rows: 100,
      calls: [
        { funcname: "stored_bytes", calls: 100 },
        { funcname: "target_outcomes", calls: 100 },
      ],
    });
  });
});

describe("Z-02 counts what went out in thirty days", () => {
  it("counts as published only what went out whole", async () => {
    let ws = "";
    await t.admin((client) =>
      planting(client, async () => {
        const space = await plantSpace(client, "outcomes");
        ws = space.workspace;
        await plantTarget(client, space);
        const thread = [{}, { part: 1, state: "failed" }];
        await plantTarget(client, space, { operations: thread });
        const attested = [{ resolutions: [{ kind: "attest_published", at: new Date() }] }];
        await plantTarget(client, space, { operations: attested });
      }),
    );
    const answer = await t.exec(asUser(operator), LIST_WORKSPACES, [null, 500]);
    expect(answer.rows.find((found) => found.workspace_id === ws)?.published_30d).toBe("1");
  });
});

describe("Z-02 says which workspace past its grace is held by operations", () => {
  const heldOf = async (ws: string) => {
    const listed = await t.exec(asUser(operator), LIST_WORKSPACES, [null, 500]);
    return listed.rows.find((row) => row.workspace_id === ws)?.held_by_operations;
  };
  const pastGrace = (ws: string) =>
    t.admin((client) =>
      client.query(
        "UPDATE app.workspaces SET deletion_requested_at = now() - interval '31 days', archived_at = now() - interval '31 days' WHERE id = $1",
        [ws],
      ),
    );

  it("is true only for a workspace past its grace that has an operation that may have had an effect", async () => {
    const held = await t.admin((client) => plantScene(client, "held-ops"));
    const idle = await t.admin((client) => plantScene(client, "held-idle"));
    const early = await t.admin((client) => plantScene(client, "held-early"));
    await t.admin((client) => plantOperationOf(client, held, { state: "processing", effect: "possible" }));
    await t.admin((client) => plantOperationOf(client, idle, { state: "pending", effect: "none" }));
    await t.admin((client) => plantOperationOf(client, early, { state: "processing", effect: "possible" }));
    await pastGrace(held.ws);
    await pastGrace(idle.ws);
    await t.admin((client) =>
      client.query(
        "UPDATE app.workspaces SET deletion_requested_at = now(), archived_at = now() WHERE id = $1",
        [early.ws],
      ),
    );
    expect([
      await heldOf(held.ws),
      await heldOf(idle.ws),
      await heldOf(early.ws),
      await heldOf(s.ws),
    ]).toEqual([true, false, false, false]);
  });
});

describe("suspending a user revokes their sessions", () => {
  it("sets the suspension, deletes every session of the user and no other user's, and clears on reinstating", async () => {
    const target = await t.admin((client) => plantUser(client, "to-suspend"));
    await t.admin(async (client) => {
      for (const user of [target, s.editor]) {
        await client.query(
          `INSERT INTO auth.session (id, expires_at, token, created_at, updated_at, user_id)
           VALUES ($1, now() + interval '1 day', $2, now(), now(), $3)`,
          [randomUUID(), `session-of-${user}`, user],
        );
      }
    });
    const countOf = async (user: string) =>
      Number((await t.rows("SELECT count(*) AS n FROM auth.session WHERE user_id = $1", [user]))[0]?.n);
    expect(await countOf(target)).toBe(1);

    const suspended = await t.exec(asUser(operator), SUSPEND, [target, true, requestId(), IP]);
    expect(suspended.error).toBeUndefined();
    expect(await suspendedAt(target)).toBeInstanceOf(Date);
    expect(await countOf(target)).toBe(0);
    expect(await countOf(s.editor)).toBeGreaterThanOrEqual(1);

    const reinstated = await t.exec(asUser(operator), SUSPEND, [target, false, requestId(), IP]);
    expect(reinstated.error).toBeUndefined();
    expect(await suspendedAt(target)).toBeNull();
  });

  it("is audited on the instance chain with the operator, and an operator cannot suspend themselves", async () => {
    const target = await t.admin((client) => plantUser(client, "to-suspend-audited"));
    await t.exec(asUser(operator), SUSPEND, [target, true, requestId(), IP]);
    const logged = await t.rows(
      "SELECT actor_ref FROM app.audit_logs WHERE workspace_id IS NULL AND action = 'user.suspended' AND resource_id = $1",
      [target],
    );
    expect(logged).toEqual([{ actor_ref: operator }]);
    const self = await t.exec(asUser(operator), SUSPEND, [operator, true, requestId(), IP]);
    expect(self.error).toBeDefined();
    expect(await suspendedAt(operator)).toBeNull();
  });

  it("the app role cannot write the suspension or the last sign-in column directly", async () => {
    const target = await t.admin((client) => plantUser(client, "no-direct-write"));
    expect(await suspendedAt(target)).toBeNull();
    for (const column of ["suspended_at", "last_sign_in_at"]) {
      const answer = await t.exec(asUser(target), `UPDATE auth."user" SET ${column} = now() WHERE id = $1`, [
        target,
      ]);
      expect(answer.error?.code, column).toBe("42501");
    }
  });
});
