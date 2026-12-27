import { createHash } from "node:crypto";
import type { AuditAction } from "@shoutory/core/audit/actions";
import { templateCsv } from "@shoutory/core/export/csv";
import { type Cells, COLUMNS, IMPORT_LIMITS, REQUIRED_COLUMNS } from "@shoutory/core/import/columns";
import { type FileRefusal, parseImportFile } from "@shoutory/core/import/csv";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import { zoneOf } from "../../context/workspace-time.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { attachmentNamed } from "../../http/content-disposition.js";
import { type App, type AppEnv, defineRoute, type Scoped } from "../../http/define-route.js";
import { checkCells, type Issue, rawCells } from "../../import/check.js";
import {
  assignSlots,
  channelsOf,
  effectiveCells,
  hasWrittenTime,
  judgedAs,
  slotColumns,
} from "../../jobs/import/slots.js";
import { nameOf } from "../../names.js";
import { expectedNumber } from "../../posts/preconditions.js";
import type { Providers } from "../../posts/resolve.js";
import { inFlightLimit } from "../in-flight.js";

// A bulk import of posts from a CSV file. The upload keeps the parsed rows and the file's hash; validation and commit run
// as worker steps that the requests below start, so no request runs a row check for the whole file. Reads need
// posts.view and every write posts.edit.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const jobParams = z.strictObject({ workspace_id: uuid, import_id: uuid });
const rowParams = z.strictObject({
  workspace_id: uuid,
  import_id: uuid,
  row_no: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(IMPORT_LIMITS.rows)),
});
const BASE = "/api/v1/workspaces/{workspace_id}/imports";
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;
const EDIT = { workspace: "workspace_id", permission: "posts.edit" } as const;
const EDIT_SPLIT = { ...EDIT, split: true } as const;
type IpHmac = (address: string) => Buffer;
export interface ImportOptions {
  now?: () => number;
  auth: { ipHmac: IpHmac };
}

const uploadQuery = z.strictObject({ file_name: nameOf(200) });
const rowsQuery = z.strictObject({
  only: z.enum(["invalid"]).optional(),
  cursor: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .default(50),
});
const commitBody = z.strictObject({ mode: z.enum(["schedule", "drafts"]) });
const editBody = z.strictObject({ cells: z.record(z.string().max(60), z.string().max(16384)) });

// An import holds its whole file (at most 2 MiB) in memory for its run: two at a time, and a third is told to retry.
const takeSlot = inFlightLimit(2, "too many imports are running");

async function jobOf(tx: TenantTx, workspaceId: string, jobId: string) {
  const found = await tx.query<{
    state: string;
    mode: string | null;
    file_name: string;
    total_rows: number;
    valid_rows: number;
    invalid_rows: number;
    imported_rows: number;
    failed_rows: number;
    fetched_rows: number;
    schedulable_rows: number;
    waiting_rows: number;
    fetch_until: Date | null;
  }>(
    `SELECT j.state, j.mode, j.file_name, j.total_rows, j.valid_rows, j.invalid_rows, j.imported_rows, j.failed_rows,
       j.fetch_until,
       (SELECT count(*)::int FROM app.import_rows AS r
         WHERE r.workspace_id = j.workspace_id AND r.job_id = j.id AND EXISTS (SELECT 1 FROM app.post_variants AS v
           WHERE v.workspace_id = r.workspace_id AND v.post_id = r.post_id
             AND v.schedule_state = 'needs_approval')) AS waiting_rows,
       (SELECT count(*)::int FROM app.import_rows AS r
         WHERE r.workspace_id = j.workspace_id AND r.job_id = j.id AND r.errors = '[]'::jsonb
           AND r.slot_reason IS NULL) AS schedulable_rows,
       (SELECT count(*)::int FROM app.import_rows AS r
         WHERE r.workspace_id = j.workspace_id AND r.job_id = j.id AND r.fetched) AS fetched_rows
     FROM app.import_jobs AS j WHERE j.workspace_id = $1 AND j.id = $2`,
    [workspaceId, jobId],
  );
  if (found.rows[0] === undefined) throw new Refusal("not_found", "import job row not visible");
  return found.rows[0];
}

const audit = (
  tx: TenantTx,
  request: { c: Context<AppEnv>; ipHmac: IpHmac; address: string },
  [action, id, counts]: readonly [AuditAction, string, Record<string, number>],
) =>
  tx.query("SELECT app.audit_insert($1, 'import', $2, $3, $4, $5::jsonb)", [
    action,
    id,
    request.c.get("requestId"),
    request.ipHmac(request.address),
    JSON.stringify(counts),
  ]);

const refusedFile = (found: FileRefusal): Refusal =>
  new Refusal("unprocessable_content", `import file refused: ${found.reason}`, {
    details: {
      reason: found.reason,
      ...("columns" in found ? { columns: found.columns } : {}),
      expected: COLUMNS,
      required: REQUIRED_COLUMNS,
    },
  });

// The body is read once and cut at the length it declares, because a body can say less than it sends.
async function readBody(c: Context<AppEnv>): Promise<Buffer> {
  const declared = Number(c.req.header("content-length"));
  const body = c.req.raw.body;
  if (body === null) throw new Refusal("validation_failed", "the body is empty");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    total += part.value.length;
    if (total > declared) {
      await reader.cancel();
      throw new Refusal("payload_too_large", "the body is longer than it declares");
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

interface Upload {
  c: Context<AppEnv>;
  scoped: Scoped;
  ipHmac: IpHmac;
  address: string;
  name: string;
}

async function stage({ c, scoped, ipHmac, address, name }: Upload) {
  const bytes = await readBody(c);
  const hash = createHash("sha256").update(bytes).digest();
  const parsed = parseImportFile(bytes);
  if (!parsed.ok) throw refusedFile(parsed);
  const earlier = await scoped(false, async (tx, scope) =>
    tx.query<{ id: string }>("SELECT id FROM app.import_jobs WHERE workspace_id = $1 AND file_sha256 = $2", [
      scope.workspaceId,
      hash,
    ]),
  );
  if (earlier.rows[0]) {
    throw new Refusal("conflict", "this file was already uploaded", {
      details: { reason: "duplicate_file", job_id: earlier.rows[0].id },
    });
  }
  const rows = parsed.rows.map((row) => ({ row_no: row.rowNo, raw: row.cells }));
  return scoped(true, async (tx, scope) => {
    const made = await callDefiner<{ job: string }>(
      tx,
      "SELECT app.import_stage($1, $2, $3, $4::jsonb) AS job",
      [scope.workspaceId, name, hash, JSON.stringify(rows)],
    );
    await audit(tx, { c, ipHmac, address }, ["import.staged", made.job, { rows: rows.length }]);
    return { id: made.job, state: "staged", file_name: name, total: rows.length };
  });
}

function registerUpload(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "put",
    path: BASE,
    policy: "session",
    access: EDIT_SPLIT,
    params: workspaceParams,
    query: uploadQuery,
    rawBody: { maxBytes: IMPORT_LIMITS.bytes },
    status: 201,
    handler: async ({ c, scoped, query, clientAddress }) => {
      // The first scoped call is the authorization: nothing is read for a caller who may not import.
      await scoped(true, async () => undefined);
      const release = takeSlot();
      try {
        return await stage({ c, scoped, ipHmac, address: clientAddress, name: query.file_name });
      } finally {
        release();
      }
    },
  });
}

const csvAnswer = (c: Context<AppEnv>, text: string, filename: string): Response =>
  c.body(text, 200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": attachmentNamed(filename),
    "x-content-type-options": "nosniff",
  });

// The example row of the template names a real channel for a caller who may see the channel list. Ids are time-ordered,
// so the first is the oldest.
async function firstConnectedChannel(tx: TenantTx, workspaceId: string): Promise<string | undefined> {
  const found = await tx.query<{ id: string }>(
    "SELECT id FROM app.channels WHERE workspace_id = $1 AND connection_state = 'connected' ORDER BY id LIMIT 1",
    [workspaceId],
  );
  return found.rows[0]?.id;
}

function registerTemplate(app: App): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/template.csv`,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    handler: async ({ c, tx, scope }) => {
      const channelId = scope.permissions.has("channels.view")
        ? await firstConnectedChannel(tx, scope.workspaceId)
        : undefined;
      c.header("cache-control", "private, no-store");
      return csvAnswer(c, templateCsv(channelId), "shoutory-posts-template.csv");
    },
  });
}

// A row repeats an earlier one of its file when both name the same channels, in whatever order, and the same time and
// text. The whole file is read for it, which the import's cap bounds.
const ROWS = `WITH keyed AS (
    SELECT k.row_no, min(k.row_no) OVER (PARTITION BY k.channels, k.said) AS first
    FROM (SELECT x.row_no,
        (SELECT array_agg(DISTINCT lower(btrim(c.id)) ORDER BY lower(btrim(c.id)))
          FROM unnest(string_to_array(x.raw ->> 'channels', ';')) AS c (id) WHERE btrim(c.id) <> '') AS channels,
        jsonb_build_array(btrim(x.raw ->> 'local_date'), btrim(x.raw ->> 'local_time'),
          btrim(x.raw ->> 'time_zone'), btrim(x.raw ->> 'fold'), x.raw ->> 'text') AS said
      FROM app.import_rows AS x WHERE x.workspace_id = $1 AND x.job_id = $2) AS k)
  SELECT r.row_no, r.raw, r.errors, (r.errors = '[]'::jsonb AND r.commit_error IS NULL) AS valid,
    r.post_id, r.commit_error, r.version, r.media, r.slot_queue, r.slot_at, r.slot_reason,
    nullif(keyed.first, r.row_no) AS repeats_row
  FROM app.import_rows AS r
  JOIN keyed ON keyed.row_no = r.row_no
  WHERE r.workspace_id = $1 AND r.job_id = $2 AND r.row_no > $3
    AND (NOT $4::boolean OR r.errors <> '[]'::jsonb OR r.commit_error IS NOT NULL)
  ORDER BY r.row_no LIMIT $5`;

function registerRows(app: App): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{import_id}`,
    policy: "session",
    access: VIEW,
    params: jobParams,
    handler: async ({ tx, scope, params }) => {
      const job = await jobOf(tx, scope.workspaceId, params.import_id);
      return {
        id: params.import_id,
        state: job.state,
        mode: job.mode,
        file_name: job.file_name,
        total: job.total_rows,
        valid: job.valid_rows,
        schedulable: job.schedulable_rows,
        invalid: job.invalid_rows,
        imported: job.imported_rows,
        // Of the posts made to be scheduled: those that wait for an approval are not scheduled yet.
        scheduled: job.mode === "schedule" ? job.imported_rows - job.waiting_rows : 0,
        waiting: job.waiting_rows,
        failed: job.failed_rows,
        fetched: job.fetched_rows,
        fetch_until: job.fetch_until,
      };
    },
  });
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{import_id}/rows`,
    policy: "session",
    access: VIEW,
    params: jobParams,
    query: rowsQuery,
    handler: async ({ tx, scope, params, query }) => {
      await jobOf(tx, scope.workspaceId, params.import_id);
      const found = await tx.query<{ row_no: number }>(ROWS, [
        scope.workspaceId,
        params.import_id,
        query.cursor ?? 0,
        query.only === "invalid",
        query.limit,
      ]);
      const last = found.rows[found.rows.length - 1];
      return {
        items: found.rows,
        next_cursor: found.rows.length === query.limit && last ? last.row_no : null,
      };
    },
  });
}

interface Deps {
  providers: Providers;
  now: () => Date;
  ipHmac: IpHmac;
}

// The request only moves the job on; the worker fetches the links, checks the rows and proposes the slots.
function registerValidate(app: App, { ipHmac }: Deps): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{import_id}/validate`,
    policy: "session",
    access: EDIT,
    params: jobParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      const job = await jobOf(tx, scope.workspaceId, params.import_id);
      const made = await callDefiner<{ state: string }>(
        tx,
        "SELECT app.import_validate_request($1, $2) AS state",
        [scope.workspaceId, params.import_id],
      );
      await audit(tx, { c, ipHmac, address: clientAddress }, [
        "import.validated",
        params.import_id,
        { total: job.total_rows },
      ]);
      return { id: params.import_id, state: made.state, total: job.total_rows };
    },
  });
}

function registerCommit(app: App, { ipHmac }: Deps): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{import_id}/commit`,
    policy: "session",
    access: EDIT_SPLIT,
    params: jobParams,
    body: commitBody,
    idempotent: "store",
    handler: ({ c, scoped, params, body, clientAddress }) =>
      scoped(
        true,
        async (tx, scope) => {
          const made = await callDefiner<{ job_state: string; job_mode: string }>(
            tx,
            "SELECT * FROM app.import_commit_request($1, $2, $3)",
            [scope.workspaceId, params.import_id, body.mode],
          );
          await audit(tx, { c, ipHmac, address: clientAddress }, ["import.committed", params.import_id, {}]);
          return { id: params.import_id, state: made.job_state, mode: made.job_mode };
        },
        { answer: true },
      ),
  });
}

interface StoredRow {
  raw: unknown;
  media: string[];
  version: number;
}

// A link that was never fetched cannot be a medium, so a row that still names links and has no medium stays invalid
// until the cell is cleared or a medium is chosen.
const unfetched = (cells: Cells, media: readonly string[]): Issue[] =>
  cells.media_urls.trim() !== "" && media.length === 0
    ? [{ reason: "fetch_failed", column: "media_urls" }]
    : [];

// The media cell goes to the definer as a list, which is the form that checks each medium against the workspace.
const patched = (cells: Record<string, string>): Record<string, string | string[]> =>
  cells.media_ids === undefined
    ? cells
    : {
        ...cells,
        media_ids: cells.media_ids
          .split(";")
          .map((id) => id.trim().toLowerCase())
          .filter((id) => id !== ""),
      };

// The slots the other rows of the file keep and have not yet made a post of.
async function heldByOthers(tx: TenantTx, workspaceId: string, jobId: string, rowNo: number) {
  const held = await tx.query<{ queue_id: string; at: Date }>(
    `SELECT slot_queue AS queue_id, slot_at AS at FROM app.import_rows
      WHERE workspace_id = $1 AND job_id = $2 AND row_no <> $3 AND slot_queue IS NOT NULL AND post_id IS NULL`,
    [workspaceId, jobId, rowNo],
  );
  return held.rows.map((slot) => ({ queueId: slot.queue_id, at: slot.at.toISOString() }));
}

// The slot a row with no written time would take now, against the slots the file's other rows already hold, and the row
// checked as it would be made: with that slot's time, or as a draft when it has none.
async function judgeRow(
  tx: TenantTx,
  workspaceId: string,
  row: { jobId: string; rowNo: number; cells: Cells },
  deps: Pick<Deps, "providers" | "now">,
) {
  const workspaceZone = await zoneOf(tx, workspaceId);
  const outcome = hasWrittenTime(row.cells)
    ? undefined
    : (
        await assignSlots(
          tx,
          workspaceId,
          [{ rowNo: row.rowNo, channels: channelsOf(row.cells) }],
          deps.now(),
          await heldByOthers(tx, workspaceId, row.jobId, row.rowNo),
        )
      ).get(row.rowNo);
  const judged = judgedAs(row.cells, outcome, workspaceZone);
  const [checked] = await checkCells(tx, workspaceId, [judged.cells], [judged.time], {
    providers: deps.providers,
    now: deps.now,
    workspaceZone,
  });
  return { outcome, issues: checked?.issues ?? [] };
}

// The review edit: the row is checked again against the workspace and the answer stored with the new version, so a
// stale edit is refused by the database and a row never keeps errors that no longer hold.
function registerRowEdit(app: App, { providers, now }: Deps): void {
  defineRoute(app, {
    method: "patch",
    path: `${BASE}/{import_id}/rows/{row_no}`,
    policy: "session",
    access: EDIT,
    params: rowParams,
    body: editBody,
    handler: async ({ c, tx, scope, params, body }) => {
      const expected = expectedNumber(c);
      const found = await tx.query<StoredRow>(
        "SELECT raw, media, version FROM app.import_rows WHERE workspace_id = $1 AND job_id = $2 AND row_no = $3",
        [scope.workspaceId, params.import_id, params.row_no],
      );
      const stored = found.rows[0];
      if (stored === undefined) throw new Refusal("not_found", "import row not visible");
      const merged = rawCells.parse({ ...(stored.raw as object), ...body.cells }) as Cells;
      const cells = effectiveCells(merged, stored.media);
      const judged = await judgeRow(
        tx,
        scope.workspaceId,
        { jobId: params.import_id, rowNo: params.row_no, cells },
        { providers, now },
      );
      const errors = [...judged.issues, ...unfetched(merged, stored.media)];
      const slot = slotColumns(judged.outcome);
      const made = await callDefiner<{ version: number }>(
        tx,
        "SELECT app.import_row_edit($1, $2, $3, $4, $5::jsonb) AS version",
        [
          scope.workspaceId,
          params.import_id,
          params.row_no,
          expected,
          JSON.stringify({ ...patched(body.cells), errors, slot }),
        ],
      );
      return {
        row_no: params.row_no,
        version: made.version,
        errors,
        valid: errors.length === 0,
        slot_at: slot.slot_at,
        slot_reason: slot.slot_reason,
      };
    },
  });
}

function registerCancel(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{import_id}`,
    policy: "session",
    access: EDIT,
    params: jobParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      await jobOf(tx, scope.workspaceId, params.import_id);
      const made = await callDefiner<{ kept: number }>(tx, "SELECT app.import_cancel($1, $2) AS kept", [
        scope.workspaceId,
        params.import_id,
      ]);
      await audit(tx, { c, ipHmac, address: clientAddress }, ["import.cancelled", params.import_id, {}]);
      return { id: params.import_id, state: "cancelled", kept_media: made.kept };
    },
  });
}

export function registerImports(app: App, providers: Providers, options: ImportOptions): void {
  const now = () => new Date(options.now?.() ?? Date.now());
  const deps = { providers, now, ipHmac: options.auth.ipHmac };
  registerUpload(app, deps.ipHmac);
  registerTemplate(app);
  registerRows(app);
  registerValidate(app, deps);
  registerCommit(app, deps);
  registerRowEdit(app, deps);
  registerCancel(app, deps.ipHmac);
}
