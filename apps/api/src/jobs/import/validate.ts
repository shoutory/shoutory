import { type Cells, IMPORT_LIMITS } from "@shoutory/core/import/columns";
import { type TenantTx, withTenant } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { Logger } from "../../logging/logger.js";
import { checkCells, type Issue, rawCells } from "../../routes/imports/check.js";
import { zoneOf } from "../../routes/operations/operations.js";
import type { Providers } from "../../routes/posts/resolve.js";
import type { OutboxHandlers } from "../outbox-relay.js";
import {
  assignSlots,
  channelsOf,
  effectiveCells,
  hasWrittenTime,
  judgedAs,
  type Need,
  type SlotColumns,
  slotColumns,
} from "./slots.js";

// The validate step of a bulk import runs once the last link of the job was fetched. It waits for the fetched media to
// leave processing, checks every row against the workspace and proposes a slot to each row that has no time of its own.
export interface ImportValidateDeps {
  pool: AppPool;
  logger: Logger;
  providers: Providers;
  now: () => Date;
  /** How long the step waits for media that is still processing, and how often it looks. */
  waitMs?: number;
  pollMs?: number;
}

const payloadSchema = z.strictObject({ job_id: z.guid() });
const WAIT_MS = 20 * 60_000;
const POLL_MS = 2_000;
const PROCESSING = ["uploaded", "scanning", "processing"];

export interface StoredRow {
  row_no: number;
  raw: unknown;
  media: string[];
  errors: Issue[];
  post_id: string | null;
  commit_error: string | null;
  slot_queue: string | null;
  slot_at: Date | null;
  slot_reason: string | null;
}

export const inJob = <T>(
  pool: AppPool,
  workspaceId: string,
  purpose: "import_fetch" | "import_commit",
  run: (tx: TenantTx) => Promise<T>,
): Promise<T> =>
  withTenant(pool, { principalKind: "job", jobPurpose: purpose, workspaceIds: [workspaceId] }, run);

export const readRows = async (tx: TenantTx, workspaceId: string, jobId: string): Promise<StoredRow[]> =>
  (
    await tx.query<StoredRow>("SELECT * FROM app.import_rows_read($1, $2, 0, $3)", [
      workspaceId,
      jobId,
      IMPORT_LIMITS.rows,
    ])
  ).rows;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

async function waitForMedia(
  deps: ImportValidateDeps,
  workspaceId: string,
  ids: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  const end = deps.now().getTime() + (deps.waitMs ?? WAIT_MS);
  while (ids.length > 0 && !signal.aborted && deps.now().getTime() < end) {
    const waiting = await inJob(deps.pool, workspaceId, "import_fetch", (tx) =>
      tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM app.media_assets WHERE workspace_id = $1 AND id = ANY ($2::uuid[]) AND state = ANY ($3)",
        [workspaceId, ids, PROCESSING],
      ),
    );
    if (waiting.rows[0]?.n === 0) return;
    await sleep(deps.pollMs ?? POLL_MS, signal);
  }
}

interface Verdict extends SlotColumns {
  row_no: number;
  errors: Issue[];
}

async function verdictsOf(tx: TenantTx, deps: ImportValidateDeps, workspaceId: string, rows: StoredRow[]) {
  const workspaceZone = await zoneOf(tx, workspaceId);
  const open = rows.filter((row) => row.errors.length === 0);
  const cells = open.map((row) => effectiveCells(rawCells.parse(row.raw) as Cells, row.media));
  const needs: Need[] = open.flatMap((row, at) =>
    hasWrittenTime(cells[at] as Cells)
      ? []
      : [{ rowNo: row.row_no, channels: channelsOf(cells[at] as Cells) }],
  );
  const slots = await assignSlots(tx, workspaceId, needs, deps.now());
  const proposals = open.map((row) => slots.get(row.row_no));
  const judged = open.map((_, at) => judgedAs(cells[at] as Cells, proposals[at], workspaceZone));
  const checked = await checkCells(
    tx,
    workspaceId,
    judged.map((one) => one.cells),
    judged.map((one) => one.time),
    { providers: deps.providers, now: deps.now, workspaceZone },
  );
  const byRow = new Map(
    open.map((row, at): [number, Verdict] => [
      row.row_no,
      { row_no: row.row_no, errors: checked[at]?.issues ?? [], ...slotColumns(proposals[at]) },
    ]),
  );
  return rows.map(
    (row) => byRow.get(row.row_no) ?? { row_no: row.row_no, errors: row.errors, ...slotColumns(undefined) },
  );
}

export function importValidateHandler(deps: ImportValidateDeps): OutboxHandlers[string] {
  return async (event, signal) => {
    const { job_id: jobId } = payloadSchema.parse(event.payload);
    if (event.workspaceId === null) throw new Error("an import.validate event names no workspace");
    const ws = event.workspaceId;
    const read = await inJob(deps.pool, ws, "import_fetch", async (tx) => ({
      job: (await tx.query<{ state: string }>("SELECT * FROM app.import_job_read($1, $2)", [ws, jobId]))
        .rows[0],
      rows: await readRows(tx, ws, jobId),
    }));
    if (read.job?.state !== "fetching") return;
    await waitForMedia(deps, ws, [...new Set(read.rows.flatMap((row) => row.media))], signal);
    await inJob(deps.pool, ws, "import_fetch", async (tx) => {
      const verdicts = await verdictsOf(tx, deps, ws, await readRows(tx, ws, jobId));
      await tx.query("SELECT app.import_rows_set($1, $2, $3::jsonb)", [ws, jobId, JSON.stringify(verdicts)]);
    });
    deps.logger.info({ rows: read.rows.length }, "an import was validated");
  };
}
