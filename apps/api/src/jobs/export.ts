import { randomUUID } from "node:crypto";
import { type StorageDriver, StorageError } from "@shoutory/core/storage";
import { withTenant } from "@shoutory/db/context";
import { withSystem } from "@shoutory/db/context/system";
import type { AppPool } from "@shoutory/db/pool";
import { z } from "zod";
import type { Logger } from "../logging/logger.js";
import { deletePrefix } from "../storage/prefix.js";
import { sweepAccessEntries } from "./access-ledger.js";
import type { OutboxHandlers } from "./outbox-relay.js";

const EXPORT = {
  /** The byte cap of one export, all of its files together. */
  maxBytes: 4 * 1024 ** 3,
  leaseSeconds: 600,
  batch: 500,
} as const;

export interface ExportDeps {
  readonly pool: AppPool;
  readonly storage: StorageDriver;
  readonly now: Date;
  /** The caller passes the one constant; a test passes a small one. */
  readonly maxBytes?: number;
  readonly logger?: Logger;
}

interface Claimed {
  readonly scope: "workspace" | "user";
  readonly workspace_id: string | null;
  readonly user_id: string | null;
  /** The number of this claim: a job that holds an older one has lost it. */
  readonly generation: number;
}

class ClaimLost extends Error {
  constructor() {
    super("the export was claimed by another job");
  }
}

interface Page {
  readonly row_key: string;
  readonly data: unknown;
}

/** Where one export's files live: the folder is the export row's object key. */
const exportFolder = (claimed: Claimed, exportId: string): string =>
  claimed.scope === "workspace"
    ? `exports/${claimed.workspace_id}/${exportId}/`
    : `exports/users/${claimed.user_id}/${exportId}/`;

const encoder = new TextEncoder();
const asStream = (text: string) => new Blob([text]).stream() as ReadableStream<Uint8Array>;

// One batch per pull, each in its own short transaction, so nothing waits on the store while a transaction is open and
// no table is held whole in memory. The text is JSON Lines: one row to a line, UTF-8, no byte order mark.
function tableStream(
  deps: ExportDeps,
  ids: { exportId: string; workspaceId: string },
  table: string,
  onRow?: (data: unknown) => void,
) {
  let after: string | null = null;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const page = await withSystem(deps.pool, "workspace_export", (tx) =>
        tx.query<Page>("SELECT row_key, data FROM app.workspace_export_page($1, $2, $3, $4, $5)", [
          ids.exportId,
          ids.workspaceId,
          table,
          after,
          EXPORT.batch,
        ]),
      );
      const last = page.rows[page.rows.length - 1];
      if (!last) return controller.close();
      after = last.row_key;
      for (const row of page.rows) onRow?.(row.data);
      controller.enqueue(encoder.encode(page.rows.map((row) => `${JSON.stringify(row.data)}\n`).join("")));
    },
  });
}

interface MediaEntry {
  readonly asset_id: string;
  readonly object_key: string;
  readonly file_name: string;
  readonly byte_size: number;
  readonly path: string;
}

const mediaRow = z.object({
  id: z.uuid(),
  object_key: z.string().min(1),
  file_name: z.string(),
  byte_size: z.coerce.number().nullable(),
  deleted_at: z.unknown(),
  object_removed_at: z.unknown(),
});

// A medium whose file is still stored is listed with the route that serves it to the person who may read this export.
function mediaEntry(data: unknown, ids: { exportId: string; workspaceId: string }): MediaEntry | undefined {
  const row = mediaRow.safeParse(data);
  if (!row.success || row.data.deleted_at != null || row.data.object_removed_at != null) return undefined;
  const { id, object_key, file_name, byte_size } = row.data;
  return {
    asset_id: id,
    object_key,
    file_name,
    byte_size: byte_size ?? 0,
    path: `/api/v1/workspaces/${ids.workspaceId}/data-exports/${ids.exportId}/assets/${id}`,
  };
}

// The picture of a channel is small and is copied into the export, as a person's own is: a manifest entry would point at
// an object the customer cannot read. Answers the names of the copies.
async function copyPictures(
  deps: ExportDeps,
  workspaceId: string,
  channels: readonly string[],
  into: { folder: string; total: { bytes: number }; keepClaim: () => Promise<void> },
): Promise<string[]> {
  const names: string[] = [];
  for (const channelId of channels) {
    const ctx = { principalKind: "job", principalId: randomUUID(), workspaceIds: [workspaceId] } as const;
    const held = await withTenant(deps.pool, ctx, (tx) =>
      tx.query<{ picture_key: string | null }>("SELECT picture_key FROM app.channel_picture_read($1, $2)", [
        workspaceId,
        channelId,
      ]),
    );
    const key = held.rows[0]?.picture_key;
    const picture = key ? await deps.storage.get(key) : null;
    if (picture === null) continue;
    const name = `channel-${channelId}.webp`;
    await into.keepClaim();
    await putCounted(deps, `${into.folder}${name}`, picture, into.total);
    names.push(name);
  }
  return names;
}

const channelRow = z.object({ id: z.uuid() });

async function putCounted(
  deps: ExportDeps,
  key: string,
  body: ReadableStream<Uint8Array>,
  total: { bytes: number },
): Promise<void> {
  const room = (deps.maxBytes ?? EXPORT.maxBytes) - total.bytes;
  await deps.storage.put(key, body, Math.max(room, 0));
  total.bytes += (await deps.storage.head(key))?.size ?? 0;
}

async function writeWorkspace(
  deps: ExportDeps,
  ids: { exportId: string; workspaceId: string },
  folder: string,
  keepClaim: () => Promise<void>,
) {
  const tables = await withSystem(deps.pool, "workspace_export", (tx) =>
    tx.query<{ table_name: string }>("SELECT table_name FROM app.workspace_export_tables()"),
  );
  const total = { bytes: 0 };
  const files: { table: string; key: string }[] = [];
  const media: MediaEntry[] = [];
  const channels: string[] = [];
  // What a table's rows name besides themselves: the files of the media and the pictures of the channels.
  const collect: Record<string, (data: unknown) => void> = {
    media_assets: (data) => {
      const entry = mediaEntry(data, ids);
      if (entry) media.push(entry);
    },
    channels: (data) => {
      const row = channelRow.safeParse(data);
      if (row.success) channels.push(row.data.id);
    },
  };
  for (const { table_name: table } of tables.rows) {
    const key = `${folder}${table}.jsonl`;
    await keepClaim();
    await putCounted(deps, key, tableStream(deps, ids, table, collect[table]), total);
    files.push({ table, key });
  }
  const pictures = await copyPictures(deps, ids.workspaceId, channels, { folder, total, keepClaim });
  const manifest = JSON.stringify(
    { format: "jsonl", exported_at: deps.now.toISOString(), files, media, pictures },
    null,
    2,
  );
  await keepClaim();
  await putCounted(deps, `${folder}manifest.json`, asStream(manifest), total);
  return total.bytes;
}

async function writeUser(deps: ExportDeps, exportId: string, userId: string, folder: string) {
  const read = await withSystem(deps.pool, "workspace_export", (tx) =>
    tx.query<{ data: unknown }>("SELECT app.user_export_read($1) AS data", [exportId]),
  );
  const total = { bytes: 0 };
  await putCounted(deps, `${folder}data.json`, asStream(JSON.stringify(read.rows[0]?.data, null, 2)), total);
  const avatar = await deps.storage.get(`users/${userId}/avatar.webp`);
  if (avatar !== null) await putCounted(deps, `${folder}avatar.webp`, avatar, total);
  return total.bytes;
}

// False when another job holds the claim now: nothing was changed, and what the job wrote is that job's to deal with.
async function end(
  deps: ExportDeps,
  claim: { exportId: string; generation: number },
  outcome: { ready: boolean; reason: string | null; bytes: number; key: string | null },
): Promise<boolean> {
  const ended = await withSystem(deps.pool, "workspace_export", (tx) =>
    tx.query<{ held: boolean }>("SELECT app.workspace_export_end($1, $2, $3, $4, $5, $6, $7) AS held", [
      claim.exportId,
      claim.generation,
      outcome.ready,
      outcome.reason,
      outcome.bytes,
      outcome.key,
      deps.now,
    ]),
  );
  return ended.rows[0]?.held === true;
}

async function extendClaim(deps: ExportDeps, claim: { exportId: string; generation: number }): Promise<void> {
  const extended = await withSystem(deps.pool, "workspace_export", (tx) =>
    tx.query<{ held: boolean }>("SELECT app.workspace_export_extend($1, $2, $3, $4) AS held", [
      claim.exportId,
      claim.generation,
      new Date(),
      EXPORT.leaseSeconds,
    ]),
  );
  if (extended.rows[0]?.held !== true) throw new ClaimLost();
}

/** Builds one export. The job names the export only; who may read it is decided again by the claim. */
export async function runExport(deps: ExportDeps, ids: { exportId: string; workspaceId: string | null }) {
  const claimed = await withSystem(deps.pool, "workspace_export", (tx) =>
    tx.query<Claimed>(
      "SELECT scope, workspace_id, user_id, generation FROM app.workspace_export_claim($1, $2, $3, $4)",
      [ids.exportId, ids.workspaceId, deps.now, EXPORT.leaseSeconds],
    ),
  );
  const found = claimed.rows[0];
  if (found === undefined) return;
  const claim = { exportId: ids.exportId, generation: found.generation };
  const folder = exportFolder(found, ids.exportId);
  try {
    const bytes =
      found.scope === "workspace"
        ? await writeWorkspace(
            deps,
            { exportId: ids.exportId, workspaceId: found.workspace_id as string },
            folder,
            () => extendClaim(deps, claim),
          )
        : await writeUser(deps, ids.exportId, found.user_id as string, folder);
    await end(deps, claim, { ready: true, reason: null, bytes, key: folder });
  } catch (error) {
    if (error instanceof ClaimLost) return;
    const tooLarge = error instanceof StorageError && error.kind === "too_large";
    const reason = tooLarge ? "too_large" : "failed";
    // Only the job that still holds the claim ends the export and removes the partial files. The row keeps the folder
    // key, so files that could not be removed now are removed by the sweep.
    if (await end(deps, claim, { ready: false, reason, bytes: 0, key: folder })) {
      await removePartialFiles(deps, folder);
    }
    if (!tooLarge) throw error;
  }
}

// A store that fails here must not hide why the export failed: the failure is logged, and the sweep tries again.
async function removePartialFiles(deps: ExportDeps, folder: string): Promise<void> {
  try {
    if ((await deletePrefix(deps.storage, folder)).complete) return;
    deps.logger?.warn({ folder }, "the partial files of a failed export remain for the sweep");
  } catch (error) {
    deps.logger?.error({ err: error, folder }, "the partial files of a failed export could not be removed");
  }
}

const payloadSchema = z.object({ export_id: z.uuid() });

/** The relay's handler for a requested export: the event carries the export id and, for a workspace, its workspace. */
export function exportHandler(deps: Omit<ExportDeps, "now" | "maxBytes">): OutboxHandlers[string] {
  return async (event) => {
    const { export_id: exportId } = payloadSchema.parse(event.payload);
    await runExport({ ...deps, now: new Date() }, { exportId, workspaceId: event.workspaceId });
  };
}

/** The daily sweep: the expired exports, and the access entries past the time they are kept. */
export async function runExportSweep(
  deps: Omit<ExportDeps, "maxBytes"> & { readonly ledger: StorageDriver },
): Promise<void> {
  try {
    await sweepExports(deps);
  } finally {
    await sweepAccessEntries(deps.ledger, deps.now);
  }
}

/** Deletes the files of each expired export, and only then its row, so a store that is down is retried next time. */
export async function sweepExports(deps: Omit<ExportDeps, "maxBytes">): Promise<number> {
  const due = await withSystem(deps.pool, "workspace_export", (tx) =>
    tx.query<{ id: string; object_key: string | null }>(
      "SELECT id, object_key FROM app.workspace_exports_expired($1, 200)",
      [deps.now],
    ),
  );
  let removed = 0;
  for (const row of due.rows) {
    if (row.object_key !== null && !(await deletePrefix(deps.storage, row.object_key)).complete) continue;
    await withSystem(deps.pool, "workspace_export", (tx) =>
      tx.query("SELECT app.workspace_export_remove($1)", [row.id]),
    );
    removed += 1;
  }
  return removed;
}
