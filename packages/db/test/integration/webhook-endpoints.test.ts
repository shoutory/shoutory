import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, seat } from "../support/approval-seed.js";
import { jobAs } from "../support/erasure-seed.js";
import { U } from "../support/members-seed.js";

// The floor of the webhook tables: the closed event list, the one definer that opens a sealed secret, and the
// isolation of endpoints and their sequences between workspaces.
const t = approvalDb();

const SEALED = {
  secret_format_version: 1,
  secret_key_id: "k1",
  secret_iv: Buffer.alloc(12, 1),
  secret_ciphertext: Buffer.alloc(32, 2),
  secret_auth_tag: Buffer.alloc(16, 3),
  secret_wrap_iv: Buffer.alloc(12, 4),
  secret_wrap_tag: Buffer.alloc(16, 5),
  secret_wrapped_dek: Buffer.alloc(48, 6),
};

async function endpoint(ws: string, events = ["operation.published"]): Promise<string> {
  const id = randomUUID();
  await t.admin((client) =>
    client.query(
      `INSERT INTO app.webhook_endpoints (id, workspace_id, url, event_types, status, version, generation,
         secret_format_version, secret_key_id, secret_iv, secret_ciphertext, secret_auth_tag, secret_wrap_iv,
         secret_wrap_tag, secret_wrapped_dek)
       VALUES ($1, $2, 'https://hooks.example.test/in', $3::text[], 'active', 1, 1, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [id, ws, events, ...Object.values(SEALED)],
    ),
  );
  return id;
}

const OPEN = "SELECT * FROM app.webhook_endpoint_open($1, $2)";

describe("the closed event list", () => {
  it.each([
    ["a wildcard", ["*"]],
    ["an empty list", []],
    ["a name that is not in the catalogue", ["operation.published", "made.up"]],
    ["a name that is computed and never written", ["queue.day_empty"]],
  ])("the database refuses %s on insert", async (_name, events) => {
    const ws = await t.admin(freshWorkspace);
    await expect(endpoint(ws, events)).rejects.toMatchObject({
      code: expect.stringMatching(/^(23514|23000|P0001)$/),
    });
  });

  it("the guard fires on UPDATE too, so a stored list cannot be widened later", async () => {
    const ws = await t.admin(freshWorkspace);
    const id = await endpoint(ws);
    await expect(
      t.admin((client) =>
        client.query("UPDATE app.webhook_endpoints SET event_types = '{*}' WHERE id = $1", [id]),
      ),
    ).rejects.toBeDefined();
    expect(
      (await t.rows("SELECT event_types FROM app.webhook_endpoints WHERE id = $1", [id]))[0]?.event_types,
    ).toEqual(["operation.published"]);
  });

  it.each([
    ["insert", "INSERT INTO app.webhook_event_types (code, version, description) VALUES ('made.up', 1, 'x')"],
    ["update", "UPDATE app.webhook_event_types SET version = 2"],
    ["delete", "DELETE FROM app.webhook_event_types"],
  ])("a runtime role cannot %s the catalogue table", async (_name, sql) => {
    const ws = await t.admin(freshWorkspace);
    for (const pool of ["app", "worker"] as const) {
      const answer = await t.exec(seat(U.owner, ws), sql, [], pool);
      expect(answer.error?.code, pool).toBe("42501");
    }
  });
});

describe("the sealed-secret open definer", () => {
  it("answers the sealed columns of an endpoint to the app role of its own workspace's Owner", async () => {
    const ws = await t.admin(freshWorkspace);
    const id = await endpoint(ws);
    const answer = await t.exec(seat(U.owner, ws), OPEN, [ws, id]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows).toHaveLength(1);
  });

  it("answers them to the workspace's own job in the worker, and to no job of another workspace", async () => {
    const [ws, other] = [await t.admin(freshWorkspace), await t.admin(freshWorkspace)];
    const id = await endpoint(ws);
    const job = (workspace: string) => ({ ...jobAs("webhook_delivery"), workspaceIds: [workspace] });
    const own = await t.exec(job(ws), OPEN, [ws, id], "worker");
    expect([own.error, own.rows.length]).toEqual([undefined, 1]);
    const foreign = await t.exec(job(other), OPEN, [ws, id], "worker");
    expect([foreign.rows.length, foreign.error?.code]).toEqual([0, "42501"]);
  });

  it("refuses an endpoint named under another workspace and answers no sealed column", async () => {
    const [ws, other] = [await t.admin(freshWorkspace), await t.admin(freshWorkspace)];
    const id = await endpoint(ws);
    const asOther = await t.exec(seat(U.owner, other), OPEN, [other, id]);
    expect(asOther.rows).toEqual([]);
    const crossed = await t.exec(seat(U.owner, other), OPEN, [ws, id]);
    expect([crossed.rows.length, crossed.error?.code]).toEqual([0, "42501"]);
  });

  it.each([
    ["an Editor", U.editor],
    ["an Approver", U.approver],
    ["a Viewer", U.viewer],
  ])("refuses %s, who lack developers.manage", async (_name, user) => {
    const ws = await t.admin(freshWorkspace);
    const id = await endpoint(ws);
    const answer = await t.exec(seat(user, ws), OPEN, [ws, id]);
    expect([answer.rows.length, answer.error?.code]).toEqual([0, "42501"]);
  });

  it("is not executable by the readonly or the auth role", async () => {
    const ws = await t.admin(freshWorkspace);
    const id = await endpoint(ws);
    const granted = await t.rows(
      `SELECT r.rolname FROM pg_roles r
        WHERE has_function_privilege(r.rolname, 'app.webhook_endpoint_open(uuid, uuid)', 'EXECUTE')
          AND r.rolname LIKE 'shoutory\\_%' AND r.rolname NOT IN ('shoutory_owner', 'shoutory_definer')`,
    );
    expect(granted.map((row) => row.rolname).sort()).toEqual(["shoutory_app", "shoutory_worker"]);
    expect(id).toBeDefined();
  });
});

describe("a write that names no version or generation", () => {
  const changed = { code: "SH409", message: "webhook_endpoint: version_changed" };
  it.each([
    [
      "a change",
      "SELECT app.save_webhook_endpoint($1, $2, NULL, NULL, '{post.created}', false, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'r', NULL)",
      changed,
    ],
    ["turning it on again", "SELECT app.reenable_webhook_endpoint($1, $2, NULL, 'r', NULL)", changed],
    ["a delete", "SELECT app.webhook_endpoint_delete($1, $2, NULL, 'r', NULL)", changed],
    [
      "a reseal",
      "SELECT app.webhook_endpoints_reseal_write($2, NULL, '', '', '', '', '', '', 'k2', 1) AS outcome WHERE $1::uuid IS NOT NULL",
      { outcome: "busy" },
      "worker",
    ],
  ])("%s is refused and writes nothing", async (_name, sql, refusal, pool?: string) => {
    const ws = await t.admin(freshWorkspace);
    const id = await endpoint(ws);
    await t.admin((client) =>
      client.query("UPDATE app.webhook_endpoints SET status = 'disabled_by_user' WHERE id = $1", [id]),
    );
    const caller = pool === "worker" ? jobAs("secrets_reseal") : seat(U.owner, ws);
    const answer = await t.exec(caller, sql, [ws, id], pool === "worker" ? "worker" : "app");
    expect(answer.error ?? answer.rows[0]).toMatchObject(refusal);
    expect(await t.rows("SELECT version, status FROM app.webhook_endpoints WHERE id = $1", [id])).toEqual([
      { version: 1, status: "disabled_by_user" },
    ]);
  });
});

describe("tenant isolation of endpoints and sequences", () => {
  it("a member of one workspace sees no endpoint and no sequence of another", async () => {
    const [ws, other] = [await t.admin(freshWorkspace), await t.admin(freshWorkspace)];
    const id = await endpoint(ws);
    await t.admin((client) =>
      client.query(
        "INSERT INTO app.webhook_endpoint_sequences (workspace_id, endpoint_id, next_seq) VALUES ($1, $2, 1)",
        [ws, id],
      ),
    );
    for (const table of ["webhook_endpoints", "webhook_endpoint_sequences"]) {
      const own = await t.exec(seat(U.owner, ws), `SELECT count(*)::int AS n FROM app.${table}`);
      const foreign = await t.exec(seat(U.owner, other), `SELECT count(*)::int AS n FROM app.${table}`);
      expect([table, own.rows[0]?.n, foreign.rows[0]?.n]).toEqual([table, 1, 0]);
    }
  });

  it("a write under another workspace's context changes nothing and the sequence cannot be moved by a runtime role", async () => {
    const [ws, other] = [await t.admin(freshWorkspace), await t.admin(freshWorkspace)];
    const id = await endpoint(ws);
    const moved = await t.exec(
      seat(U.owner, other),
      "UPDATE app.webhook_endpoints SET url = 'https://evil.example.test/' WHERE id = $1 RETURNING id",
      [id],
    );
    expect(moved.rows).toEqual([]);
    const sequence = await t.exec(
      seat(U.owner, ws),
      "UPDATE app.webhook_endpoint_sequences SET next_seq = next_seq + 1 WHERE endpoint_id = $1",
      [id],
    );
    expect(sequence.error?.code).toBe("42501");
    expect((await t.rows("SELECT url FROM app.webhook_endpoints WHERE id = $1", [id]))[0]?.url).toBe(
      "https://hooks.example.test/in",
    );
  });
});
