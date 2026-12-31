import { createHash } from "node:crypto";
import type { AuditAction } from "@shoutory/core/audit/actions";
import { seal } from "@shoutory/core/crypto";
import type { KeyProvider } from "@shoutory/core/keys";
import {
  SHORTENER_LIMITS,
  shortenerAuthHeader,
  shortenerEndpoint,
  shortenerKey,
  shortenerResponsePath,
  shortenerUrlField,
} from "@shoutory/core/links";
import type { TenantTx } from "@shoutory/db/context";
import { z } from "zod";
import { ensureSettingsSalt, sealedParams } from "../../channels/credentials.js";
import { callDefiner } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute } from "../../http/define-route.js";
import { openShortener, type ShortenerFetch, shortenerKeyAad, shortenUrl } from "../../links/shortener.js";
import type { Logger } from "../../logging/logger.js";

// The one shortener of a workspace. Reads, saves, deletes and the test call need settings.manage. The key is sealed
// here and never read back: the answers carry the settings and a generation, nothing of the key. The test call is made
// outside any transaction, and answers only a verdict.
type IpHmac = (address: string) => Buffer;

const params = z.strictObject({ workspace_id: z.uuid().transform((id) => id.toLowerCase()) });
const putBody = z.strictObject({
  endpoint: shortenerEndpoint,
  key: shortenerKey,
  url_field: shortenerUrlField.default("long_url"),
  auth_header: shortenerAuthHeader.default("authorization"),
  response_path: shortenerResponsePath.default("link"),
});
const BASE = "/api/v1/workspaces/{workspace_id}/link-shortener";
const MANAGE = { workspace: "workspace_id", permission: "settings.manage" } as const;
const MANAGE_SPLIT = { ...MANAGE, split: true } as const;
const TEST_URL = "https://example.org/";
const MAX_RETRY_SECONDS = 300;

const SUMMARY = `SELECT id, endpoint, url_field, auth_header, response_path, generation, updated_at
  FROM app.link_shortener_configs WHERE workspace_id = $1`;

async function summaryOf(tx: TenantTx, workspaceId: string) {
  const found = await tx.query(SUMMARY, [workspaceId]);
  return found.rows[0] === undefined ? { configured: false } : { configured: true, ...found.rows[0] };
}

interface Request {
  readonly workspaceId: string;
  readonly requestId: string;
  readonly address: string;
}
const audited = (tx: TenantTx, request: Request, ipHmac: IpHmac, action: AuditAction) =>
  tx.query("SELECT app.audit_insert($1, 'link_shortener', $2, $3, $4, '{}'::jsonb)", [
    action,
    request.workspaceId,
    request.requestId,
    ipHmac(request.address),
  ]);

function registerSave(app: App, keys: KeyProvider, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "put",
    path: BASE,
    policy: "step_up",
    access: MANAGE,
    params,
    body: putBody,
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      const workspaceId = scope.workspaceId;
      const salt = await ensureSettingsSalt(tx, workspaceId);
      const held = (await tx.query(SUMMARY, [workspaceId])).rows[0] as
        | { id: string; generation: number }
        | undefined;
      const id = held?.id ?? ((await tx.query("SELECT uuidv7() AS id")).rows[0]?.id as string);
      const generation = held === undefined ? 1 : held.generation + 1;
      const stored = seal(body.key, shortenerKeyAad(workspaceId, id, generation), keys, salt);
      await callDefiner(
        tx,
        "SELECT app.link_shortener_config_put($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)",
        [
          workspaceId,
          id,
          body.endpoint,
          body.url_field,
          body.auth_header,
          body.response_path,
          generation,
          ...sealedParams(stored),
        ],
      );
      const request = { workspaceId, requestId: c.get("requestId"), address: clientAddress };
      await audited(tx, request, ipHmac, "shortener.saved");
      return summaryOf(tx, workspaceId);
    },
  });
}

function registerRead(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: MANAGE,
    params,
    handler: ({ tx, scope }) => summaryOf(tx, scope.workspaceId),
  });
}

function registerDelete(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "delete",
    path: BASE,
    policy: "session",
    access: MANAGE,
    params,
    handler: async ({ c, tx, scope, clientAddress }) => {
      const { removed } = await callDefiner<{ removed: boolean }>(
        tx,
        "SELECT app.link_shortener_config_delete($1) AS removed",
        [scope.workspaceId],
      );
      if (!removed) throw new Refusal("not_found", "no shortener is configured");
      const request = {
        workspaceId: scope.workspaceId,
        requestId: c.get("requestId"),
        address: clientAddress,
      };
      await audited(tx, request, ipHmac, "shortener.deleted");
      return new Response(null, { status: 204 });
    },
  });
}

// The key is a digest, so the throttle table holds no workspace id.
async function spendToken(tx: TenantTx, workspaceId: string): Promise<void> {
  const key = createHash("sha256").update(`shortener_test\0${workspaceId}`).digest("hex");
  const taken = await tx.query<{ allowed: boolean; retry_after_seconds: number }>(
    "SELECT * FROM app.bucket_take($1, 'shortener_test', 1)",
    [key],
  );
  const row = taken.rows[0];
  if (row?.allowed !== true) {
    throw new Refusal("too_many_requests", "too many shortener tests", {
      retryAfterSeconds: Math.min(Math.max(1, row?.retry_after_seconds ?? 1), MAX_RETRY_SECONDS),
    });
  }
}

function registerTest(app: App, keys: KeyProvider, fetcher: ShortenerFetch, logger: Logger): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/test`,
    policy: "session",
    access: MANAGE_SPLIT,
    params,
    handler: async ({ scoped }) => {
      const config = await scoped(true, async (tx, scope) => {
        const opened = await openShortener(tx, keys, scope.workspaceId);
        if (opened.state === "none") throw new Refusal("not_found", "no shortener is configured");
        if (opened.state === "unusable") {
          throw new Refusal("conflict", "the saved key cannot be used", {
            details: { reason: "key_unusable" },
          });
        }
        await spendToken(tx, scope.workspaceId);
        return opened.config;
      });
      const { verdict } = await shortenUrl(config, fetcher, TEST_URL, {
        timeoutMs: SHORTENER_LIMITS.callTimeoutMs,
        logger,
      });
      return { verdict };
    },
  });
}

export function registerShortenerConfig(
  app: App,
  options: { keys: KeyProvider; shortenerFetch: ShortenerFetch; auth: { ipHmac: IpHmac }; logger: Logger },
): void {
  registerRead(app);
  registerSave(app, options.keys, options.auth.ipHmac);
  registerDelete(app, options.auth.ipHmac);
  registerTest(app, options.keys, options.shortenerFetch, options.logger);
}
