import type { Client, PoolClient } from "pg";
import type { Answer, approvalDb } from "./approval-db.js";
import { FACTS, IP, requestId } from "./approval-db.js";
import { freshWorkspace, plantChannel, plantPost, plantRequest, seat } from "./approval-seed.js";
import { U } from "./members-seed.js";
import {
  PORTAL_DECIDE,
  plantContact,
  plantGrant,
  plantPortalPolicy,
  portalCtx,
  portalDecideParams,
  portalExec,
} from "./portal-seed.js";
import { waitsOn } from "./race.js";

// A post a client approved, and the calls a hold is tested with. The approval goes through the real decide definer.

export type Db = ReturnType<typeof approvalDb>;

export interface Holder {
  contact: string;
  grant: string;
}

export interface HeldWorld {
  ws: string;
  post: string;
  version: string;
  variants: string[];
  variant: string;
  channel: string;
  request: string;
  policy: string;
  client: Holder;
  // In the same step and with the post under its grant, but has not approved.
  bystander: Holder;
}

export interface Approved {
  dueInSeconds?: number;
  // A members' step after the client's, so the request stays open once the client has approved.
  laterStep?: boolean;
  channels?: number;
}

async function addMembersStep(admin: Client, ws: string, policy: string): Promise<void> {
  const step = await admin.query(
    `INSERT INTO app.approval_policy_steps (workspace_id, policy_id, step_no, kind, min_approvals)
     VALUES ($1, $2, 2, 'members', 1) RETURNING id`,
    [ws, policy],
  );
  await admin.query(
    "INSERT INTO app.approval_step_approvers (workspace_id, step_id, user_id) VALUES ($1, $2, $3)",
    [ws, step.rows[0].id, U.approver],
  );
}

async function plantAsked(admin: Client, o: Approved): Promise<HeldWorld> {
  const ws = await freshWorkspace(admin);
  const channels: string[] = [];
  for (let i = 0; i < (o.channels ?? 1); i += 1) channels.push(await plantChannel(admin, ws));
  const channel = channels[0] as string;
  const planted = await plantPost(admin, ws, { channels, dueInSeconds: o.dueInSeconds ?? 86_400 });
  // Its writer asked for approval, so the policy covers it and its send needs the grant.
  await admin.query("UPDATE app.posts SET approval_asked_by = $2 WHERE id = $1", [planted.post, U.editor]);
  const contacts = [await plantContact(admin, ws), await plantContact(admin, ws)] as const;
  const { policy, plan } = await plantPortalPolicy(admin, ws, [...contacts]);
  if (o.laterStep) {
    await addMembersStep(admin, ws, policy);
    plan.push({ step_no: 2, kind: "members", min_approvals: 1, approvers: [U.approver] });
  }
  const request = await plantRequest(admin, ws, { planted, policy, plan });
  const holders: Holder[] = [];
  for (const contact of contacts) {
    const items = [{ post: planted.post, version: planted.version }];
    const { grant } = await plantGrant(admin, ws, contact, { items });
    holders.push({ contact, grant });
  }
  const [client, bystander] = holders as [Holder, Holder];
  const variant = planted.variants[0] as string;
  return { ws, ...planted, variant, channel, request, policy, client, bystander };
}

export async function clientApproves(t: Db, w: HeldWorld, request = w.request): Promise<void> {
  const answer = await portalExec(
    t.pool("app"),
    portalCtx(w.ws, w.client.grant),
    "review",
    PORTAL_DECIDE,
    portalDecideParams(w.ws, request, FACTS, requestId(), IP),
  );
  if (answer.error) throw new Error(`the client could not approve: ${answer.error.message}`);
}

export async function approvedByClient(t: Db, o: Approved = {}): Promise<HeldWorld> {
  const world = await t.admin((admin) => plantAsked(admin, o));
  await clientApproves(t, world);
  return world;
}

export const HOLD = "SELECT * FROM app.portal_hold($1::uuid, $2::uuid, $3::text, $4::text, $5::bytea)";

export const holdParams = (w: HeldWorld, note: string | null = "please wait") => [
  w.ws,
  w.request,
  note,
  requestId(),
  IP,
];

export const hold = (t: Db, w: HeldWorld, note: string | null = "please wait"): Promise<Answer> =>
  portalExec(t.pool("app"), portalCtx(w.ws, w.client.grant), "review", HOLD, holdParams(w, note));

// What a hold answered for each channel's variant.
export const answersOf = (answer: Answer): Record<string, unknown> =>
  Object.fromEntries(answer.rows.map((row) => [row.variant_id, row.answer]));

// What a call that should have been refused said, so a call that went through reads as that in the failure.
export const said = (answer: Answer): string => answer.error?.message ?? "the call went through";

export const RELEASE = "SELECT app.post_release($1::uuid, $2::uuid)";

export const release = (t: Db, w: HeldWorld, ctx = seat(U.editor, w.ws)): Promise<Answer> =>
  t.exec(ctx, RELEASE, [w.ws, w.post]);

export async function markOf(t: Db, variant: string) {
  const [row] = await t.rows(
    `SELECT v.schedule_state AS state, to_jsonb(v) ->> 'held_at' AS held_at,
       to_jsonb(v) ->> 'held_by_contact' AS held_by
     FROM app.post_variants AS v WHERE v.id = $1`,
    [variant],
  );
  return row as { state: string; held_at: string | null; held_by: string | null };
}

// Marks a variant held by hand, for the tests of what a held post refuses.
export async function markHeld(admin: Client, variant: string, contact: string): Promise<void> {
  await admin.query(
    "UPDATE app.post_variants SET held_at = clock_timestamp(), held_by_contact = $2 WHERE id = $1",
    [variant, contact],
  );
}

// Writes past the triggers, to set a state no definer of the test's reach can set.
export async function force(t: Db, sql: string, params: unknown[]): Promise<void> {
  await t.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(sql, params);
    await client.query("COMMIT");
  });
}

export const operationsOf = (t: Db, variant: string) =>
  t.rows(
    "SELECT id, state, approval_grant_id FROM app.operations WHERE variant_id = $1 ORDER BY created_at, id",
    [variant],
  );

export const statesOf = async (t: Db, variant: string) =>
  (await operationsOf(t, variant)).map((op) => op.state as string);

export interface Behind {
  error: string | undefined;
  waited: boolean;
}

// Runs a statement behind the open transaction of another writer, commits that writer once the database names it as
// what blocks the statement, and answers how the statement ended and whether it ever waited.
export async function queuedBehind(
  t: Db,
  holder: PoolClient,
  waiter: PoolClient,
  sql: string,
  params: unknown[],
  seen: (rows: Record<string, unknown>[]) => void = () => undefined,
): Promise<Behind> {
  const pidOf = async (client: PoolClient) =>
    (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
  const holderPid = await pidOf(holder);
  const waiterPid = await pidOf(waiter);
  const pending = waiter.query(sql, params).then(
    (answer) => {
      seen(answer.rows);
      return undefined;
    },
    (error: Error) => error.message,
  );
  const blocked = waitsOn(t.rows, waiterPid, holderPid).then(
    () => true,
    () => false,
  );
  const waited = await Promise.race([pending.then(() => false), blocked]);
  await holder.query("COMMIT");
  const error = await pending;
  await waiter.query(error === undefined ? "COMMIT" : "ROLLBACK");
  return { error, waited };
}

export async function closeAll(...clients: PoolClient[]): Promise<void> {
  for (const client of clients) {
    await client.query("ROLLBACK");
    client.release();
  }
}
