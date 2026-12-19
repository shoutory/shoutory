import { createHash } from "node:crypto";
import { IMPORT_LIMITS } from "@shoutory/core/import/columns";
import type { StorageDriver } from "@shoutory/core/storage";
import { withTenant } from "@shoutory/db/context";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import type { Logger } from "../../logging/logger.js";
import { download, type ImportFetch, streamOf, typeOf } from "../../routes/media/import.js";
import { originalKey } from "../../routes/media/shared.js";
import type { OutboxHandlers } from "../outbox-relay.js";

// The fetch step of one row of a bulk import. The row's links are read from the job, each is fetched through the egress
// client, stored as library media of the job's workspace and attached to the row. A row ends with one fixed reason or
// none: no URL, host or address class is kept in a row, a log line or an error.
export interface ImportFetchDeps {
  pool: AppPool;
  logger: Logger;
  /** Absent when this server fetches no links: a row with links then ends with its own reason. */
  getFile: ImportFetch | null;
  storage: StorageDriver;
  cap: number | null;
}

const payloadSchema = z.strictObject({
  job_id: z.guid(),
  row_no: z.number().int().min(1).max(IMPORT_LIMITS.rows),
});

// The refusals the definers give a link, by the reason a row keeps.
const DEFINER_REASONS: ReadonlySet<string> = new Set([
  "storage_full",
  "pending_uploads_full",
  "budget_exceeded",
  "too_large",
  "library_edit_required",
  "posts_edit_required",
]);

const links = (cell: string): string[] => [
  ...new Set(
    cell
      .split(";")
      .map((item) => item.trim())
      .filter((item) => item !== ""),
  ),
];

function reasonOfDefiner(error: unknown): string | undefined {
  const message = (error as { message?: unknown }).message;
  // The medium this link registered was deleted and the library holds no other of the bytes: a retry finds the same.
  if (message === "import: the medium is not pending") return "fetch_failed";
  const found = typeof message === "string" ? /^import: ([a-z_]+)$/.exec(message) : null;
  return found?.[1] !== undefined && DEFINER_REASONS.has(found[1]) ? found[1] : undefined;
}

// A medium is named after its row and type, never after the link it came from.
const EXTENSIONS: Readonly<Record<string, string>> = { jpeg: "jpg", quicktime: "mov" };
function nameOf(row: number, mime: string): string {
  const kind = (mime.split("/")[1] ?? "bin").replace(/[^a-z0-9]/g, "");
  return `import-row-${row}.${EXTENSIONS[kind] ?? (kind || "bin")}`;
}

// A job that was cancelled, deleted or has moved on while the event waited has nothing left to fetch for. Any other
// refusal (a caller or workspace the job does not belong to, a row that does not exist) is a fault and stays loud.
const jobMovedOn = (error: unknown): boolean =>
  String((error as { message?: unknown }).message) === "import: wrong_state";

type Run = <T>(
  work: (query: (text: string, values: unknown[]) => Promise<Record<string, unknown>[]>) => Promise<T>,
) => Promise<T>;

interface Link {
  ws: string;
  job: string;
  row: number;
  url: string;
  run: Run;
}

// The bytes of one link are kept once for the job: a redelivered event, or the same link in another row, finds the
// medium the first one made. An object that is already stored is never overwritten.
async function fetchLink(deps: ImportFetchDeps, link: Link, signal: AbortSignal): Promise<string | null> {
  const { ws, job, row, url, run } = link;
  if (deps.getFile === null) return "fetching_off";
  const bytes = await download(deps.getFile, url, undefined, signal);
  const mime = await typeOf(bytes);
  const sha256 = createHash("sha256").update(bytes).digest();
  const digest = createHash("sha256").update(url).digest();
  const [registered] = await run((query) =>
    query("SELECT app.import_media_register($1, $2, $3, $4, $5, $6, $7, $8) AS id", [
      ws,
      job,
      row,
      digest,
      nameOf(row, mime),
      mime,
      bytes.length,
      deps.cap,
    ]),
  );
  const id = registered?.id as string;
  const key = originalKey(ws, id);
  const stored = await deps.storage.head(key);
  if (stored === null) await deps.storage.put(key, streamOf(bytes), bytes.length);
  else if (
    stored.size !== bytes.length ||
    (stored.sha256 !== undefined && stored.sha256 !== sha256.toString("hex"))
  )
    return "fetch_failed";
  const [marked] = await run((query) =>
    query("SELECT * FROM app.import_media_mark($1, $2, $3, $4, $5, $6)", [
      ws,
      job,
      id,
      sha256,
      bytes.length,
      mime,
    ]),
  );
  await run((query) =>
    query("SELECT app.import_fetch_attach($1, $2, $3, $4, $5)", [ws, job, row, digest, marked?.live_id]),
  );
  return null;
}

async function fetchRow(deps: ImportFetchDeps, link: Omit<Link, "url">, cell: string, signal: AbortSignal) {
  const urls = links(cell);
  if (urls.length > IMPORT_LIMITS.urlsPerRow) return "too_many_media_urls";
  for (const url of urls) {
    try {
      const reason = await fetchLink(deps, { ...link, url }, signal);
      if (reason !== null) return reason;
    } catch (error) {
      if (error instanceof Refusal) return String(error.details?.reason ?? "fetch_failed");
      const reason = reasonOfDefiner(error);
      if (reason === undefined) throw error;
      return reason;
    }
  }
  return null;
}

export function importFetchHandler(deps: ImportFetchDeps): OutboxHandlers[string] {
  return async (event, signal) => {
    const { job_id: job, row_no: row } = payloadSchema.parse(event.payload);
    if (event.workspaceId === null) throw new Error("an import.fetch event names no workspace");
    const ws = event.workspaceId;
    const run: Run = (work) =>
      withTenant(deps.pool, { principalKind: "job", jobPurpose: "import_fetch", workspaceIds: [ws] }, (tx) =>
        work(async (text, values) => (await tx.query(text, values)).rows),
      );
    try {
      const [begun] = await run((query) =>
        query("SELECT app.import_fetch_begin($1, $2, $3) AS cell", [ws, job, row]),
      );
      const cell = begun?.cell;
      const reason =
        typeof cell === "string" ? await fetchRow(deps, { ws, job, row, run }, cell, signal) : null;
      await run((query) => query("SELECT app.import_fetch_finish($1, $2, $3, $4)", [ws, job, row, reason]));
      deps.logger.info({ row, reason }, "an import row was fetched");
    } catch (error) {
      if (!jobMovedOn(error)) throw error;
      deps.logger.info({ row }, "an import row was left, its job had moved on");
    }
  };
}
