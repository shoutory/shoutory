import { randomUUID } from "node:crypto";
import { inJob, sqlOf } from "../../src/jobs/ledger/held.js";
import type { Fixture } from "../integration/auth/harness.js";

export interface UnknownSend {
  readonly workspace: string;
  /** A publish that needs a person because nobody knows whether it went out. */
  readonly op: string;
}

// The call that may have reached the network: without it a late proof has no send to speak for.
const mayHaveLeft = (fx: Fixture, o: UnknownSend) =>
  fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, started_at,
         effect_started_at, finished_at, effect)
       VALUES ($1, $2, 1, 'commit', 1, now() - interval '2 minutes', now() - interval '2 minutes',
         now() - interval '1 minute', 'possible')`,
      [o.workspace, o.op],
    );
    await client.query("COMMIT");
  });

/** A worker holds the operation, makes its commit call and is told no. */
export async function refuseSend(fx: Fixture, workspace: string, op: string): Promise<void> {
  await fx.admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `UPDATE app.operations SET state = 'claimed', last_actor = 'W', fencing_token = 1, lease_owner = 'worker-a',
         lease_expires_at = now() + interval '1 minute', heartbeat_at = now() WHERE id = $1`,
      [op],
    );
    await client.query("COMMIT");
  });
  const answers = await inJob(fx.db.pool("worker"), workspace, async (tx) => {
    const started = await sqlOf(tx)(
      "SELECT outcome, attempt_id FROM app.operation_attempt_start($1, $2, 1, 'worker-a', 'commit')",
      [workspace, op],
    );
    const attempt = (started.rows[0] as { attempt_id: string }).attempt_id;
    await sqlOf(tx)("SELECT * FROM app.operation_attempt_finish($1, $2, 1, $3::jsonb)", [
      workspace,
      attempt,
      JSON.stringify({ effect: "none", http_status: 400 }),
    ]);
    const moved = await sqlOf(tx)(
      "SELECT outcome FROM app.operation_transition($1, $2, 1, 'dispatching', 'failed', 'W', '{}'::jsonb)",
      [workspace, op],
    );
    return moved.rows[0] as { outcome: string };
  });
  if (answers.outcome !== "moved") throw new Error(`the send was not refused: ${answers.outcome}`);
}

/**
 * A person sends an unknown publish again, and before the new send leaves, proof arrives that the first one went
 * through. The ledger then stops the new send and publishes the old one. With `refused`, the network refuses the new
 * send before the proof arrives, and it ends by itself. Answers the new send.
 */
export async function sendAgainThenProve(
  fx: Fixture,
  cookie: string,
  o: UnknownSend,
  refused = false,
): Promise<string> {
  await mayHaveLeft(fx, o);
  const resolved = await fx.request(
    `/api/v1/workspaces/${o.workspace}/operations/${o.op}/resolutions/confirmed`,
    { method: "POST", headers: { cookie }, body: { kind: "supersede", ack_text: "send it again" } },
  );
  const answer = (await resolved.json()) as { data?: { new_operation_id?: string } };
  const stopped = answer.data?.new_operation_id;
  if (!stopped) throw new Error(`the send was not made again: ${resolved.status}`);
  if (refused) await refuseSend(fx, o.workspace, stopped);
  const proof = JSON.stringify({ source: "fixture", external_id: `late-${randomUUID()}` });
  await inJob(fx.db.pool("worker"), o.workspace, (tx) =>
    sqlOf(tx)(
      "SELECT * FROM app.record_evidence($1::uuid, $2::uuid, 'accepted', 'receipt', 'post', $3::jsonb)",
      [o.workspace, o.op, proof],
    ),
  );
  return stopped;
}
