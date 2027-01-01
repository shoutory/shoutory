import type { Cells } from "@shoutory/core/import/columns";
import { instantText } from "@shoutory/core/queue";
import type { TenantTx } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { nameSlotOffsets } from "../../context/named-offsets.js";
import { zoneOf } from "../../context/workspace-time.js";
import { type Checked, checkCells, failureOf, rawCells } from "../../import/check.js";
import type { Logger } from "../../logging/logger.js";
import type { Providers } from "../../posts/resolve.js";
import type { OutboxHandlers } from "../outbox-relay.js";
import {
  assignSlots,
  candidatesFor,
  channelsOf,
  effectiveCells,
  hasWrittenTime,
  type Need,
  type Outcome,
  withProposedTime,
} from "./slots.js";
import { inJob, readRows, type StoredRow } from "./validate.js";

// The commit step of a bulk import makes the posts of the rows that are still valid, fifty at a time, each batch in its
// own transaction. A row whose post exists is skipped by the database, so a redelivered event or a resumed job makes
// every post once.
export interface ImportCommitDeps {
  pool: AppPool;
  logger: Logger;
  providers: Providers;
  now: () => Date;
}

const payloadSchema = z.strictObject({ job_id: z.guid() });
const BATCH = 50;
// 500 rows are ten batches; the bound stops a job whose rows never leave the pending list.
const MAX_BATCHES = 12;
const SECOND_MS = 1000;

const pending = (row: StoredRow): boolean =>
  row.errors.length === 0 && row.post_id === null && row.commit_error === null;

interface Plan {
  row: StoredRow;
  cells: Cells;
  claim: { queue_id: string; candidates: string[] } | null;
  failure: string | null;
}

// A row with a time of its own is judged as written; one without takes the slot proposed at validation, or a new one.
async function planOf(
  tx: TenantTx,
  ws: string,
  deps: ImportCommitDeps,
  rows: StoredRow[],
  mode: string,
  zone: string,
) {
  const now = deps.now();
  const cells = rows.map((row) => effectiveCells(rawCells.parse(row.raw) as Cells, row.media));
  const needs: Need[] = rows.flatMap((row, at) =>
    mode === "schedule" && !hasWrittenTime(cells[at] as Cells) && row.slot_queue === null
      ? [{ rowNo: row.row_no, channels: channelsOf(cells[at] as Cells) }]
      : [],
  );
  const fresh = await assignSlots(tx, ws, needs, now);
  const plans: Plan[] = [];
  for (const [at, row] of rows.entries()) {
    const own = cells[at] as Cells;
    const needsSlot = mode === "schedule" && !hasWrittenTime(own);
    const given = needsSlot ? proposalOf(row, fresh) : undefined;
    plans.push(needsSlot ? await slotPlan(tx, ws, { row, own, given }, { now, zone }) : plainPlan(row, own));
  }
  return plans;
}

const plainPlan = (row: StoredRow, own: Cells): Plan => ({ row, cells: own, claim: null, failure: null });

const proposalOf = (row: StoredRow, fresh: Map<number, Outcome>): Outcome | undefined =>
  row.slot_queue !== null && row.slot_at !== null
    ? { queueId: row.slot_queue, at: instantText(row.slot_at) }
    : fresh.get(row.row_no);

async function slotPlan(
  tx: TenantTx,
  ws: string,
  one: { row: StoredRow; own: Cells; given: Outcome | undefined },
  when: { now: Date; zone: string },
): Promise<Plan> {
  const { row, own, given } = one;
  if (given === undefined || "reason" in given)
    return { ...plainPlan(row, own), failure: given?.reason ?? "set_a_schedule_or_write_the_date" };
  const from = new Date(new Date(given.at).getTime() - SECOND_MS);
  const candidates = await candidatesFor(tx, ws, given.queueId, { now: when.now, from });
  return {
    row,
    cells: withProposedTime(own, candidates[0] ?? given.at, when.zone),
    claim: candidates.length === 0 ? null : { queue_id: given.queueId, candidates },
    failure: candidates.length === 0 ? "no_free_slot" : null,
  };
}

const itemOf = (plan: Plan, checked: Checked | undefined) => {
  if (plan.failure !== null) return { row_no: plan.row.row_no, error: plan.failure };
  if (checked?.item)
    return { row_no: plan.row.row_no, ...checked.item, ...(plan.claim ? { claim: plan.claim } : {}) };
  return { row_no: plan.row.row_no, error: failureOf(checked?.issues ?? []) };
};

// The slots a batch may take, by queue.
function claimedSlots(plans: readonly Plan[]): Map<string, string[]> {
  const slots = new Map<string, string[]>();
  for (const { claim } of plans) {
    if (claim) slots.set(claim.queue_id, [...(slots.get(claim.queue_id) ?? []), ...claim.candidates]);
  }
  return slots;
}

async function commitBatch(deps: ImportCommitDeps, ws: string, jobId: string): Promise<string> {
  return inJob(deps.pool, ws, "import_commit", async (tx) => {
    const job = (
      await tx.query<{ state: string; mode: string | null }>("SELECT * FROM app.import_job_read($1, $2)", [
        ws,
        jobId,
      ])
    ).rows[0];
    if (job?.state !== "committing") return job?.state ?? "gone";
    const rows = (await readRows(tx, ws, jobId)).filter(pending).slice(0, BATCH);
    const zone = await zoneOf(tx, ws);
    const mode = job.mode ?? "schedule";
    const plans = await planOf(tx, ws, deps, rows, mode, zone);
    const judged = plans.filter((plan) => plan.failure === null);
    const checked = await checkCells(
      tx,
      ws,
      judged.map((plan) => plan.cells),
      judged.map(() => (mode === "schedule" ? "check" : "skip")),
      { providers: deps.providers, now: deps.now, workspaceZone: zone },
    );
    const items = plans.map((plan) => itemOf(plan, checked[judged.indexOf(plan)]));
    await nameSlotOffsets(tx, ws, claimedSlots(plans));
    const made = await tx.query<{ job_state: string }>("SELECT * FROM app.commit_import($1, $2, $3::jsonb)", [
      ws,
      jobId,
      JSON.stringify(items),
    ]);
    return made.rows[0]?.job_state ?? "gone";
  });
}

export function importCommitHandler(deps: ImportCommitDeps): OutboxHandlers[string] {
  return async (event, signal) => {
    const { job_id: jobId } = payloadSchema.parse(event.payload);
    if (event.workspaceId === null) throw new Error("an import.commit event names no workspace");
    for (let batch = 0; batch < MAX_BATCHES && !signal.aborted; batch += 1) {
      if ((await commitBatch(deps, event.workspaceId, jobId)) !== "committing") break;
    }
    deps.logger.info({ job: jobId }, "an import commit step ended");
  };
}
