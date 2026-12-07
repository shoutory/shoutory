import type { StorageDriver } from "@shoutory/core/storage";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../define-route.js";
import { callDefiner } from "../definer-refusal.js";
import { requireIdempotencyKey } from "../idempotency-key.js";

export interface MeDataDeps {
  readonly storage: StorageDriver;
  readonly now: () => number;
  readonly auth: Pick<AuthService, "ipHmac" | "subjectHmac">;
}

const uuid = z.uuid().transform((id) => id.toLowerCase());
const exportParams = z.strictObject({ export_id: uuid });
const fileParams = z.strictObject({
  export_id: uuid,
  name: z.enum(["data.json", "avatar.webp"]),
});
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

function registerExportRead(app: App, deps: MeDataDeps): void {
  defineRoute(app, {
    method: "get",
    path: "/api/v1/me/exports/{export_id}",
    policy: "session",
    access: "user",
    params: exportParams,
    handler: ({ params, inUserTx }) =>
      inUserTx(async (tx) => {
        const found = await tx.query<ExportRow>(
          `SELECT id, state, reason, byte_size, object_key, created_at, expires_at
           FROM app.data_export_jobs WHERE id = $1 AND scope = 'user'`,
          [params.export_id],
        );
        if (!found.rows[0]) throw new Refusal("not_found", "no such export");
        return view(found.rows[0], new Date(deps.now()));
      }),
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
        throw new Refusal("not_found", "the export is not available", { details: { reason: "expired" } });
      }
      const file = await deps.storage.get(`${row.object_key}${params.name}`);
      if (file === null) throw new Refusal("not_found", "no such file");
      return new Response(file, {
        status: 200,
        headers: {
          "content-type": params.name.endsWith(".json") ? "application/json; charset=utf-8" : "image/webp",
          "cache-control": "no-store",
          "content-disposition": `attachment; filename="${params.name}"`,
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
        const made = await callDefiner<{ id: string }>(
          tx,
          "SELECT app.request_erasure($1, $2, $3, $4, $5, $6) AS id",
          [
            "user",
            userId,
            null,
            c.get("requestId"),
            deps.auth.ipHmac(clientAddress),
            deps.auth.subjectHmac(userId),
          ],
        );
        return { id: made.id, state: "queued" };
      });
    },
  });
}

export function registerMeData(app: App, deps: MeDataDeps): void {
  registerExport(app, deps);
  registerExportRead(app, deps);
  registerExportFile(app, deps);
  registerErasure(app, deps);
}
