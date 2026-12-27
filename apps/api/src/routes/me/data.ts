import type { StorageDriver } from "@shoutory/core/storage";
import type { TenantTx } from "@shoutory/db/context";
import { withAdvisoryLock } from "@shoutory/db/locks";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { attachmentNamed } from "../../http/content-disposition.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";

export interface MeDataDeps {
  readonly storage: StorageDriver;
  readonly now: () => number;
  readonly auth: Pick<AuthService, "ipHmac" | "subjectHmac">;
}

const uuid = z.uuid().transform((id) => id.toLowerCase());
const exportParams = z.strictObject({ export_id: uuid });
const FILES = ["data.json", "avatar.webp"] as const;
const fileParams = z.strictObject({ export_id: uuid, name: z.enum(FILES) });
// The person says they mean it; the step-up has already proved who they are.
const erasureBody = z.strictObject({ confirm: z.literal(true) });

interface ExportRow {
  readonly id: string;
  readonly state: string;
  readonly reason: string | null;
  readonly byte_size: string | null;
  readonly object_key: string | null;
  readonly created_at: Date;
  readonly expires_at: Date;
}

const view = (row: ExportRow, now: Date) => ({
  id: row.id,
  state: row.state === "ready" && row.expires_at <= now ? "expired" : row.state,
  reason: row.reason,
  byte_size: row.byte_size === null ? null : Number(row.byte_size),
  created_at: row.created_at,
  expires_at: row.expires_at,
});

// The store is asked, not the account: the picture may have been set or removed since the export was built.
async function heldFiles(storage: StorageDriver, row: ExportRow, now: Date): Promise<string[]> {
  if (row.state !== "ready" || row.object_key === null || row.expires_at <= now) return [];
  const held = await Promise.all(FILES.map((name) => storage.head(`${row.object_key}${name}`)));
  return FILES.filter((_name, at) => held[at] !== null);
}

async function withFiles(deps: MeDataDeps, row: ExportRow) {
  const now = new Date(deps.now());
  return { ...view(row, now), files: await heldFiles(deps.storage, row, now) };
}

function registerExport(app: App, deps: MeDataDeps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/me/exports",
    policy: "step_up",
    access: "user",
    cookieOnly: true,
    status: 201,
    handler: ({ c, clientAddress, inUserTx }) => {
      requireIdempotencyKey(c);
      return inUserTx(async (tx) => {
        const made = await callDefiner<{ id: string }>(
          tx,
          "SELECT app.request_user_export($1, $2, $3) AS id",
          [new Date(deps.now()), c.get("requestId"), deps.auth.ipHmac(clientAddress)],
        );
        return { id: made.id, state: "queued" };
      });
    },
  });
}

// The newest one, so that a screen loaded again finds the export it asked for. Row security leaves the caller's own.
function registerNewestExport(app: App, deps: MeDataDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/me/exports",
    policy: "session",
    access: "user",
    handler: async ({ inUserTx }) => {
      const newest = await inUserTx(async (tx) => {
        const found = await tx.query<ExportRow>(
          `SELECT id, state, reason, byte_size, object_key, created_at, expires_at
           FROM app.data_export_jobs WHERE scope = 'user' ORDER BY created_at DESC, id DESC LIMIT 1`,
        );
        return found.rows[0];
      });
      return newest ? withFiles(deps, newest) : null;
    },
  });
}

function registerExportRead(app: App, deps: MeDataDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/me/exports/{export_id}",
    policy: "session",
    access: "user",
    params: exportParams,
    handler: async ({ params, inUserTx }) => {
      const row = await inUserTx(async (tx) => {
        const found = await tx.query<ExportRow>(
          `SELECT id, state, reason, byte_size, object_key, created_at, expires_at
           FROM app.data_export_jobs WHERE id = $1 AND scope = 'user'`,
          [params.export_id],
        );
        return found.rows[0];
      });
      if (!row) throw new Refusal("not_found", "no such export");
      return withFiles(deps, row);
    },
  });
}

function registerExportFile(app: App, deps: MeDataDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/me/exports/{export_id}/files/{name}",
    policy: "session",
    access: "user",
    params: fileParams,
    handler: async ({ params, inUserTx }) => {
      const row = await inUserTx(async (tx) => {
        const found = await tx.query<ExportRow>(
          `SELECT id, state, reason, byte_size, object_key, created_at, expires_at
           FROM app.data_export_jobs WHERE id = $1 AND scope = 'user'`,
          [params.export_id],
        );
        return found.rows[0];
      });
      if (!row) throw new Refusal("not_found", "no such export");
      if (row.state !== "ready" || row.object_key === null || row.expires_at <= new Date(deps.now())) {
        throw new Refusal("not_found", "the export is not available", {
          details: { reason: "export_expired" },
        });
      }
      const file = await deps.storage.get(`${row.object_key}${params.name}`);
      if (file === null) throw new Refusal("not_found", "no such file");
      return new Response(file, {
        status: 200,
        headers: {
          "content-type": params.name.endsWith(".json") ? "application/json; charset=utf-8" : "image/webp",
          "cache-control": "no-store",
          "content-disposition": attachmentNamed(params.name),
        },
      });
    },
  });
}

function registerErasure(app: App, deps: MeDataDeps): void {
  defineRoute(app, {
    method: "post",
    path: "/api/v1/me/erasure",
    policy: "step_up",
    access: "user",
    cookieOnly: true,
    body: erasureBody,
    status: 201,
    handler: ({ c, clientAddress, inUserTx }) => {
      requireIdempotencyKey(c);
      return inUserTx(async (tx) => {
        const userId = c.get("session").userId;
        // The person's own organizations are erased with them, each under its own digest.
        const request = async () => {
          const { ids } = await callDefiner<{ ids: string[] }>(
            tx,
            "SELECT app.personal_organizations($1) AS ids",
            [userId],
          );
          return callDefiner<{ id: string }>(
            tx,
            "SELECT app.request_erasure($1, $2, $3, $4, $5, $6, $7::uuid[], $8::bytea[]) AS id",
            [
              "user",
              userId,
              null,
              c.get("requestId"),
              deps.auth.ipHmac(clientAddress),
              deps.auth.subjectHmac(userId),
              ids,
              ids.map((id) => deps.auth.subjectHmac(id)),
            ],
          );
        };
        const made = await oneAdminAtATime(tx, request);
        return { id: made.id, state: "queued" };
      });
    },
  });
}

// Admins who ask to be erased take turns, so two cannot each count the other and leave the instance with neither.
async function oneAdminAtATime<T>(tx: TenantTx, request: () => Promise<T>): Promise<T> {
  const found = await tx.query("SELECT app.instance_admin_check() AS admin");
  const admin = (found.rows[0] as { admin?: boolean } | undefined)?.admin === true;
  return admin ? withAdvisoryLock(tx, "instance_admins", request, "all") : request();
}

export function registerMeData(app: App, deps: MeDataDeps): void {
  registerExport(app, deps);
  registerNewestExport(app, deps);
  registerExportRead(app, deps);
  registerExportFile(app, deps);
  registerErasure(app, deps);
}
