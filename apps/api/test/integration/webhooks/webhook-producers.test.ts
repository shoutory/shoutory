import { randomUUID } from "node:crypto";
import { EVENT_CATALOG, SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { withTenant } from "@shoutory/db/context";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dataOf,
  idem,
  plantOperation,
  plantPost,
  postsPath,
  send,
  type World,
} from "../../support/public-posts-world.js";
import { versionRead } from "../../support/version-read.js";
import { makeEndpoint, startWebhookWorld, type workerOf } from "../../support/webhook-world.js";

// Every event an endpoint can list, written by the code that writes it in the product and handed to the fan-out as
// written: the stored data must say which post, channel, operation or request it is about.
let w: World;
let worker: ReturnType<typeof workerOf>;

beforeAll(async () => {
  ({ w, worker } = await startWebhookWorld());
  await makeEndpoint(w, { events: [...SUBSCRIBABLE_EVENTS] });
}, 120_000);
afterAll(() => w.fx.close());

type Names = Record<string, string>;
const sql = (text: string, params: unknown[] = []) => w.fx.admin((a) => a.query(text, params));
const asOwner = (text: string, params: unknown[]) =>
  withTenant(
    w.fx.db.pool("app"),
    { principalKind: "user", principalId: w.owner.id, workspaceIds: [w.ws] },
    (tx) => tx.query(text, params),
  );
// The dispatcher's context: a ledger job of the one workspace it is working on.
const asLedger = (text: string, params: unknown[] = []) =>
  withTenant(
    w.fx.db.pool("worker"),
    { principalKind: "job", jobPurpose: "ledger", workspaceIds: [w.ws] },
    (tx) => tx.query(text, params),
  );

async function postMovedTo(status?: string): Promise<Names> {
  const { post } = await plantPost(w, "draft");
  if (status !== undefined) await sql("UPDATE app.posts SET status = $2 WHERE id = $1", [post, status]);
  return { post_id: post };
}

async function channelIn(state: string): Promise<string> {
  const id = randomUUID();
  await sql(
    `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name,
       connection_state)
     VALUES ($1::uuid, $2, 'fixture_oauth', 'profile', $1::text, 'producer channel', $3)`,
    [id, w.ws, state],
  );
  return id;
}

async function channelChanged(state: string, definer: string): Promise<Names> {
  const id = await channelIn(state);
  await asOwner(`SELECT app.${definer}`, [w.ws, id]);
  return { channel_id: id };
}

// An operation in a given state, on a post of its own, with what the move under test reads.
async function operationIn(state: string, change = "effect = 'none'") {
  const p = await plantPost(w, "draft");
  const id = await plantOperation(w, p, w.channel, state);
  await w.fx.admin(async (a) => {
    await a.query("BEGIN");
    await a.query("SET LOCAL session_replication_role = replica");
    await a.query(`UPDATE app.operations SET ${change} WHERE id = $1`, [id]);
    await a.query("COMMIT");
  });
  return {
    id,
    names: { operation_id: id, post_id: p.post, variant_id: p.variant, channel_id: w.channel },
  };
}

async function moved(from: string, to: string, actor: string, kind = "publish"): Promise<Names> {
  const operation = await operationIn(from, `effect = 'none', kind = '${kind}'`);
  const proof: Readonly<Record<string, object>> = {
    publish: { kind: "accepted", outcome_kind: "post" },
    edit: { kind: "edit_applied" },
    delete: { kind: "removed" },
  };
  const evidence =
    to === "published" ? { evidence: { ...proof[kind], level: "receipt", refs: { source: "test" } } } : {};
  await asLedger("SELECT * FROM app.operation_transition($1, $2, 1, $3, $4, $5, $6::jsonb)", [
    w.ws,
    operation.id,
    from,
    to,
    actor,
    JSON.stringify(evidence),
  ]);
  return operation.names;
}

async function resolved(kind: string): Promise<Names> {
  const operation = await operationIn("needs_human");
  const args = kind === "supersede" ? { ack_text: "checked by hand" } : {};
  await asOwner("SELECT * FROM app.resolve_operation($1, $2, $3, $4::jsonb)", [
    w.ws,
    operation.id,
    kind,
    JSON.stringify(args),
  ]);
  return operation.names;
}

async function cancelled(): Promise<Names> {
  const operation = await operationIn("pending");
  await asOwner("SELECT app.operation_cancel($1, $2)", [w.ws, operation.id]);
  return operation.names;
}

async function missed(): Promise<Names> {
  const operation = await operationIn(
    "pending",
    "effect = 'none', lateness_deadline = now() - interval '1 hour'",
  );
  await asLedger("SELECT app.sweep_due_moves($1::jsonb)", [
    JSON.stringify({ fixture_oauth: { max_attempts: 3 } }),
  ]);
  return operation.names;
}

// The Editor asks for the Owner's approval of a post under a policy of the workspace.
async function requested(): Promise<Names> {
  await w.fx.admin(async (a) => {
    const active = await a.query("SELECT 1 FROM app.approval_policies WHERE workspace_id = $1 AND active", [
      w.ws,
    ]);
    if (active.rowCount !== 0) return;
    const policy = await a.query(
      "INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id",
      [w.ws],
    );
    const step = await a.query(
      `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
       VALUES ($1, $2, 1, 'members', 1) RETURNING id`,
      [w.ws, policy.rows[0].id],
    );
    await a.query(
      "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
      [w.ws, step.rows[0].id, w.owner.id],
    );
  });
  const { post } = await plantPost(w, "draft");
  const path = postsPath(w.ws, `/${post}/schedule`);
  const asked = await send(w, "POST", path, {
    headers: { cookie: w.editor.cookie, ...idem(), ...(await versionRead(w.fx, path)) },
    body: { local_due: "2099-01-05T09:00", due_tz: "UTC", require_approval: true },
  });
  expect(asked.status).toBeLessThan(300);
  const request = (await sql("SELECT id FROM app.approval_requests WHERE post_id = $1", [post])).rows[0];
  return { request_id: request.id as string, post_id: post };
}

async function decided(): Promise<Names> {
  const names = await requested();
  const answer = await send(
    w,
    "POST",
    `/api/v1/workspaces/${w.ws}/approval-requests/${names.request_id}/decide`,
    {
      headers: { cookie: w.owner.cookie, ...idem() },
      body: { decision: "approve" },
    },
  );
  await dataOf(answer);
  expect(answer.status).toBe(200);
  return names;
}

const PRODUCERS: Readonly<Record<string, () => Promise<Names>>> = {
  "operation.published": () => moved("dispatching", "published", "W"),
  "operation.failed": () => moved("dispatching", "failed", "W"),
  "operation.cancelled": cancelled,
  "operation.missed": missed,
  "operation.superseded_after_unknown_outcome": () => resolved("supersede"),
  "operation.needs_human": () => moved("reconciling", "needs_human", "R"),
  "operation.unknown_external_state": () => moved("dispatching", "unknown_external_state", "W"),
  "operation.unverified": () => resolved("dismiss"),
  "approval.requested": requested,
  "approval.decided": decided,
  "post.created": () => postMovedTo(),
  "post.scheduled": () => postMovedTo("scheduled"),
  "post.partially_published": () => postMovedTo("partially_published"),
  "post.edit_published": () => moved("dispatching", "published", "W", "edit"),
  "post.edit_failed": () => moved("dispatching", "failed", "W", "edit"),
  "post.deleted": () => moved("dispatching", "published", "W", "delete"),
  "post.delete_failed": () => moved("dispatching", "failed", "W", "delete"),
  "channel.connected": () =>
    channelChanged("pending_confirmation", "confirm_linked_channel($1, $2, 'r', NULL)"),
  "channel.updated": () => channelChanged("connected", "channel_rename($1, $2, 'renamed')"),
  "channel.disconnected": () => channelChanged("connected", "channel_disconnect($1, $2, 'r', NULL)"),
  "channel.needs_reconnect": () => channelChanged("disabled", "channel_enable($1, $2, 'r', NULL)"),
};

describe("the data of an event written by the product", () => {
  it.each(SUBSCRIBABLE_EVENTS)("names its subject: %s", async (type) => {
    const produce = PRODUCERS[type];
    if (produce === undefined) throw new Error(`no producer for ${type}`);
    const names = await produce();
    const about = Object.values(names)[0];
    const written = (
      await sql(
        `SELECT id, type, payload FROM app.outbox
           WHERE workspace_id = $1 AND type = $2 AND strpos(payload::text, $3) > 0 ORDER BY id DESC LIMIT 1`,
        [w.ws, type, about],
      )
    ).rows[0];
    expect(written).toBeDefined();
    await worker.emit(w.ws, type, written.payload, written.id);
    const row = (await worker.deliveries()).find((delivery) => delivery.event_id === written.id);
    expect(row?.data).toMatchObject(names);
    const fields = EVENT_CATALOG.find((entry) => entry.name === type)?.fields ?? [];
    for (const field of Object.keys(row?.data ?? {})) expect(fields).toContain(field);
  });
});
