import { createHash } from "node:crypto";
import type { AuditAction } from "@shoutory/core/audit/actions";
import { errorsCsv, templateCsv } from "@shoutory/core/export/csv";
import {
  type Cells,
  COLUMNS,
  type FileRefusal,
  IMPORT_LIMITS,
  parseImportFile,
  REQUIRED_COLUMNS,
} from "@shoutory/core/import/csv";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import { nameOf } from "../../names.js";
import { type App, type AppEnv, defineRoute, type Scoped } from "../define-route.js";
import { callDefiner } from "../definer-refusal.js";
import { requireIdempotencyKey } from "../idempotency-key.js";
import { inFlightLimit } from "../in-flight.js";
import { zoneOf } from "../operations/operations.js";
import type { Providers } from "../posts/resolve.js";
import { checkRow, type Issue, loadContext, ROW_REASONS } from "./check.js";

// A bulk import of posts from a CSV file. The upload keeps the parsed rows and the file's hash, validation runs inside the
// request against the workspace, and nothing is a post until a commit. Reads need posts.view and every write posts.edit.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const jobParams = z.strictObject({ workspace_id: uuid, import_id: uuid });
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
const rawCells = z.strictObject(Object.fromEntries(COLUMNS.map((name) => [name, z.string()])));

// An import holds its whole file (at most 2 MiB) in memory for its run: two at a time, and a third is told to retry.
const takeSlot = inFlightLimit(2, "too many imports are running");

async function jobOf(tx: TenantTx, workspaceId: string, jobId: string) {
  const found = await tx.query<{
    state: string;
    file_name: string;
    total_rows: number;
    valid_rows: number;
    invalid_rows: number;
    imported_rows: number;
    failed_rows: number;
  }>(
    `SELECT state, file_name, total_rows, valid_rows, invalid_rows, imported_rows, failed_rows
     FROM app.import_jobs WHERE workspace_id = $1 AND id = $2`,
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
    "content-disposition": `attachment; filename="${filename}"`,
    "x-content-type-options": "nosniff",
  });

const ROWS = `SELECT r.row_no, r.raw, r.errors, (r.errors = '[]'::jsonb AND r.commit_error IS NULL) AS valid,
    r.post_id, r.commit_error
  FROM app.import_rows AS r
  WHERE r.workspace_id = $1 AND r.job_id = $2 AND r.row_no > $3
    AND (NOT $4::boolean OR r.errors <> '[]'::jsonb OR r.commit_error IS NOT NULL)
  ORDER BY r.row_no LIMIT $5`;

function registerRows(app: App): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/template.csv`,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    handler: ({ c }) => csvAnswer(c, templateCsv(), "shoutory-posts-template.csv"),
  });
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
        file_name: job.file_name,
        total: job.total_rows,
        valid: job.valid_rows,
        invalid: job.invalid_rows,
        imported: job.imported_rows,
        failed: job.failed_rows,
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

function registerErrorsFile(app: App): void {
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{import_id}/errors.csv`,
    policy: "session",
    access: VIEW,
    params: jobParams,
    handler: async ({ c, tx, scope, params }) => {
      await jobOf(tx, scope.workspaceId, params.import_id);
      const found = await tx.query<{ raw: unknown; errors: Issue[]; commit_error: string | null }>(
        `SELECT raw, errors, commit_error FROM app.import_rows
         WHERE workspace_id = $1 AND job_id = $2 AND (errors <> '[]'::jsonb OR commit_error IS NOT NULL)
         ORDER BY row_no`,
        [scope.workspaceId, params.import_id],
      );
      const failed = found.rows.map((row) => ({
        cells: rawCells.parse(row.raw) as Cells,
        reasons: row.commit_error === null ? row.errors.map((issue) => issue.reason) : [row.commit_error],
      }));
      return csvAnswer(c, errorsCsv(failed), "shoutory-import-errors.csv");
    },
  });
}

interface Deps {
  providers: Providers;
  now: () => Date;
  ipHmac: IpHmac;
}

function registerValidate(app: App, { providers, now, ipHmac }: Deps): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{import_id}/validate`,
    policy: "session",
    access: EDIT,
    params: jobParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      const job = await jobOf(tx, scope.workspaceId, params.import_id);
      const stored = await tx.query<{ row_no: number; raw: unknown }>(
        "SELECT row_no, raw FROM app.import_rows WHERE workspace_id = $1 AND job_id = $2 ORDER BY row_no",
        [scope.workspaceId, params.import_id],
      );
      const cells = stored.rows.map((row) => rawCells.parse(row.raw) as Cells);
      const workspaceZone = await zoneOf(tx, scope.workspaceId);
      const context = await loadContext(tx, scope.workspaceId, cells, workspaceZone);
      const results = [];
      for (const [at, row] of stored.rows.entries()) {
        const cell = cells[at] as Cells;
        const checked = await checkRow(tx, scope.workspaceId, cell, context, {
          providers,
          now,
          workspaceZone,
        });
        results.push({ row_no: row.row_no, errors: checked.issues });
      }
      const set = await callDefiner<{ valid: number }>(
        tx,
        "SELECT app.import_rows_set($1, $2, $3::jsonb) AS valid",
        [scope.workspaceId, params.import_id, JSON.stringify(results)],
      );
      const counts = { total: job.total_rows, valid: set.valid, invalid: job.total_rows - set.valid };
      await audit(tx, { c, ipHmac, address: clientAddress }, ["import.validated", params.import_id, counts]);
      return { id: params.import_id, state: "validated", ...counts };
    },
  });
}

const BATCH = 50;
const PENDING = `SELECT row_no, raw FROM app.import_rows
  WHERE workspace_id = $1 AND job_id = $2 AND errors = '[]'::jsonb AND post_id IS NULL AND commit_error IS NULL
  ORDER BY row_no LIMIT $3`;

interface Result {
  state: string;
  imported: number;
  failed: number;
}

// A reason the definer does not know is stored as the general one.
const failureOf = (issues: readonly Issue[]): string => {
  const reason = issues[0]?.reason ?? "";
  return ROW_REASONS.has(reason) ? reason : "not_importable";
};

// One batch in one transaction: every pending row is read again against what the workspace holds now, so a channel, label,
// campaign or medium that went away since validation marks its row and the others go on.
async function commitBatch(tx: TenantTx, workspaceId: string, jobId: string, deps: Deps): Promise<Result> {
  const job = await jobOf(tx, workspaceId, jobId);
  const pending =
    job.state === "staged"
      ? []
      : (await tx.query<{ row_no: number; raw: unknown }>(PENDING, [workspaceId, jobId, BATCH])).rows;
  const cells = pending.map((row) => rawCells.parse(row.raw) as Cells);
  const workspaceZone = await zoneOf(tx, workspaceId);
  const context = await loadContext(tx, workspaceId, cells, workspaceZone);
  const items = [];
  for (const [at, row] of pending.entries()) {
    const checked = await checkRow(tx, workspaceId, cells[at] as Cells, context, {
      providers: deps.providers,
      now: deps.now,
      workspaceZone,
    });
    items.push(
      checked.item
        ? { row_no: row.row_no, ...checked.item }
        : { row_no: row.row_no, error: failureOf(checked.issues) },
    );
  }
  const made = await callDefiner<{ job_state: string; imported: number; failed: number }>(
    tx,
    "SELECT * FROM app.commit_import($1, $2, $3::jsonb)",
    [workspaceId, jobId, JSON.stringify(items)],
  );
  return { state: made.job_state, imported: made.imported, failed: made.failed };
}

function registerCommit(app: App, deps: Deps): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{import_id}/commit`,
    policy: "session",
    access: EDIT_SPLIT,
    params: jobParams,
    handler: async ({ c, scoped, params, clientAddress }) => {
      requireIdempotencyKey(c);
      const job = await scoped(true, (tx, scope) => jobOf(tx, scope.workspaceId, params.import_id));
      if (job.state === "done") {
        return { id: params.import_id, state: "done", imported: job.imported_rows, failed: job.failed_rows };
      }
      // A job holds at most 200 rows, so five batches end it; the last answer is the job's own.
      let last: Result = { state: job.state, imported: 0, failed: 0 };
      for (let batch = 0; batch <= IMPORT_LIMITS.rows / BATCH && last.state !== "done"; batch++) {
        last = await scoped(true, (tx, scope) => commitBatch(tx, scope.workspaceId, params.import_id, deps));
      }
      await scoped(true, (tx) =>
        audit(tx, { c, ipHmac: deps.ipHmac, address: clientAddress }, [
          "import.committed",
          params.import_id,
          { imported: last.imported, failed: last.failed },
        ]),
      );
      return { id: params.import_id, ...last };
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
      await callDefiner(tx, "SELECT app.import_cancel($1, $2)", [scope.workspaceId, params.import_id]);
      await audit(tx, { c, ipHmac, address: clientAddress }, ["import.cancelled", params.import_id, {}]);
      return new Response(null, { status: 204 });
    },
  });
}

export function registerImports(app: App, providers: Providers, options: ImportOptions): void {
  const now = () => new Date(options.now?.() ?? Date.now());
  const deps = { providers, now, ipHmac: options.auth.ipHmac };
  registerUpload(app, deps.ipHmac);
  registerRows(app);
  registerErrorsFile(app);
  registerValidate(app, deps);
  registerCommit(app, deps);
  registerCancel(app, deps.ipHmac);
}
