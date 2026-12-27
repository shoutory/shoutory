import { randomBytes } from "node:crypto";
import { EVENT_CATALOG, SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { webhookTestEnvelope } from "@shoutory/core/events/payloads";
import type { KeyProvider } from "@shoutory/core/keys";
import type { TenantTx } from "@shoutory/db/context";
import type { Context } from "hono";
import { z } from "zod";
import type { AuthService } from "../../auth/auth.js";
import { sealedParams } from "../../channels/credentials.js";
import { callDefiner, definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, type AppEnv, defineRoute } from "../../http/define-route.js";
import { signedPageQuery } from "../../http/input.js";
import { expectedNumber } from "../../posts/preconditions.js";
import { PageResult } from "../../public/v1/envelope.js";
import { checkWebhookAddress, type WebhookEgress } from "../../webhooks/address.js";
import {
  newWebhookSecret,
  type OpenedEndpoint,
  openEndpoint,
  sealWebhookSecret,
  webhookSecretAad,
} from "../../webhooks/secret.js";
import { sendWebhook } from "../../webhooks/send.js";
import { secretsAt, signatureHeader } from "../../webhooks/sign.js";
import { spendSend } from "./spend.js";

// The webhook endpoints of a workspace. Every route needs developers.manage and the scope Manage webhooks. A secret
// is sealed here and shown once, in the answer of the call that made it. A rotation and a change of address need a
// recent step-up from a session; a key acts with its scope alone. The test event is sent outside any transaction and
// answers its outcome, never the text of the receiver's answer beyond a short excerpt.
type IpHmac = (address: string) => Buffer;

export const BASE = "/api/v1/workspaces/{workspace_id}/webhook-endpoints";
export const ACCESS = { workspace: "workspace_id", permission: "developers.manage" } as const;
export const ACCESS_SPLIT = { ...ACCESS, split: true } as const;
export const SCOPE = { policy: "either", scope: "webhooks:manage", publicApi: true } as const;

export const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
export const endpointParams = z.strictObject({ workspace_id: uuid, id: uuid });

const eventList = z
  .array(z.enum(SUBSCRIBABLE_EVENTS as [string, ...string[]]))
  .min(1)
  .max(SUBSCRIBABLE_EVENTS.length)
  .transform((names) => [...new Set(names)]);
const createBody = z.strictObject({ url: z.string().min(1).max(2048), event_types: eventList });
const changeBody = z
  .strictObject({
    url: z.string().min(1).max(2048).optional(),
    event_types: eventList.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0);

const endpointOutput = z.object({
  id: z.string(),
  url: z.string(),
  event_types: z.array(z.string()),
  status: z.enum(["active", "disabled_failures", "disabled_by_user"]),
  consecutive_failures: z.number().int(),
  version: z.number().int(),
  overlap_until: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  last_response: z
    .object({ class: z.string(), status: z.number().int().nullable(), at: z.string() })
    .nullable(),
});
const withSecret = endpointOutput.partial().extend({
  id: z.string(),
  version: z.number().int(),
  secret: z.string().optional(),
  notes: z.array(z.string()).optional(),
  overlap_until: z.string().nullable().optional(),
});
const eventTypeOutput = z.object({ name: z.string(), version: z.number().int(), group: z.string() });
const outcomeOutput = z.object({
  outcome: z.object({
    class: z.string(),
    status: z.number().int().optional(),
    location_host: z.string().optional(),
    excerpt: z.string(),
  }),
});

// An overlap that has ended is not answered: the old secret no longer works.
const COLUMNS = `id, url, event_types, status, consecutive_failures, version, generation,
  CASE WHEN overlap_until > now() THEN overlap_until END AS overlap_until, created_at,
  updated_at, (SELECT json_build_object('class', d.class, 'status', d.response_code, 'at', d.attempted_at)
    FROM app.webhook_deliveries AS d WHERE d.workspace_id = webhook_endpoints.workspace_id
      AND d.endpoint_id = webhook_endpoints.id AND d.class IS NOT NULL
    ORDER BY d.attempted_at DESC, d.id DESC LIMIT 1) AS last_response`;
interface Held {
  id: string;
  url: string;
  event_types: string[];
  status: "active" | "disabled_failures" | "disabled_by_user";
  consecutive_failures: number;
  version: number;
  generation: number;
  overlap_until: Date | null;
  created_at: Date;
  updated_at: Date;
  last_response: { class: string; status: number | null; at: string } | null;
}

// The address is shown without its query or fragment, where a receiver's token usually sits.
const shownAddress = (url: string): string => {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
};
const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());
const shape = (row: Held) => ({
  id: row.id,
  url: shownAddress(row.url),
  event_types: row.event_types,
  status: row.status,
  consecutive_failures: row.consecutive_failures,
  version: row.version,
  overlap_until: iso(row.overlap_until),
  created_at: row.created_at.toISOString(),
  updated_at: row.updated_at.toISOString(),
  last_response: row.last_response && {
    ...row.last_response,
    at: new Date(row.last_response.at).toISOString(),
  },
});

export async function held(tx: TenantTx, workspaceId: string, id: string): Promise<Held> {
  const found = await tx.query<Held>(
    `SELECT ${COLUMNS} FROM app.webhook_endpoints WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, id],
  );
  const row = found.rows[0];
  if (row === undefined) throw new Refusal("not_found", "no such endpoint");
  return row;
}

const addressNotAllowed = () =>
  new Refusal("validation_failed", "This address is not allowed", {
    details: { reason: "address_not_allowed" },
  });

function expectedVersion(c: Context<AppEnv>, row: Held): number {
  const expected = expectedNumber(c);
  if (expected !== row.version) {
    throw new Refusal("precondition_failed", "the endpoint has moved on", {
      details: { current_version: row.version },
      etag: `"${row.version}"`,
    });
  }
  return expected;
}

// The row moved on between the read above and the write: the same answer as a stale `If-Match`.
function asStale(error: unknown): never {
  if (error instanceof Refusal && error.details?.reason === "version_changed") {
    throw new Refusal("precondition_failed", "the endpoint has moved on", { cause: error });
  }
  throw error;
}

interface Deps {
  readonly keys: KeyProvider;
  readonly auth: AuthService;
  readonly egress: WebhookEgress;
}

async function saltOf(tx: TenantTx, workspaceId: string): Promise<Buffer> {
  const found = await callDefiner<{ salt: Buffer }>(tx, "SELECT app.webhook_salt_ensure($1, $2) AS salt", [
    workspaceId,
    randomBytes(32),
  ]);
  return found.salt;
}

async function sealedSecret(deps: Deps, tx: TenantTx, workspaceId: string, id: string, generation: number) {
  const secret = newWebhookSecret();
  const salt = await saltOf(tx, workspaceId);
  const stored = sealWebhookSecret(secret, webhookSecretAad(workspaceId, id, generation), deps.keys, salt);
  return { secret, params: sealedParams(stored) };
}

// A grant of a connected app never manages webhooks, whatever scope it holds: only a session and a key do.
export function notAGrant(c: Context<AppEnv>): void {
  if (c.get("apiKey")?.kind === "oauth_client") {
    throw new Refusal("forbidden", "a connected app cannot manage webhooks");
  }
}

const needsStepUp = (deps: Deps, c: Context<AppEnv>) =>
  c.get("apiKey") ? Promise.resolve() : deps.auth.requireStepUp(c.get("session"));

function registerReads(app: App): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    ...SCOPE,
    page: true,
    output: endpointOutput,
    access: ACCESS,
    params: workspaceParams,
    query: signedPageQuery,
    handler: async ({ c, tx, scope, query, position }) => {
      notAGrant(c);
      const found = await tx.query<Held>(
        `SELECT ${COLUMNS} FROM app.webhook_endpoints WHERE workspace_id = $1 AND ($2::uuid IS NULL OR id > $2::uuid)
         ORDER BY id LIMIT $3`,
        [scope.workspaceId, position?.id ?? null, query.limit],
      );
      return new PageResult(found.rows.map(shape), query.limit, (row) => ({
        createdAt: "",
        id: String(row.id),
      }));
    },
  });
  defineRoute(app, {
    method: "get",
    path: `${BASE}/{id}`,
    ...SCOPE,
    output: endpointOutput,
    access: ACCESS,
    params: endpointParams,
    handler: async ({ c, tx, scope, params }) => {
      notAGrant(c);
      return shape(await held(tx, scope.workspaceId, params.id));
    },
  });
  defineRoute(app, {
    method: "get",
    path: "/api/v1/workspaces/{workspace_id}/webhook-event-types",
    ...SCOPE,
    page: true,
    output: eventTypeOutput,
    access: ACCESS,
    params: workspaceParams,
    query: signedPageQuery,
    handler: ({ c, query, position }) => {
      notAGrant(c);
      const from = Number(position?.createdAt ?? 0);
      const rows = SUBSCRIBABLE.slice(from, from + query.limit).map((entry) => ({
        name: entry.name,
        version: entry.version,
        group: entry.group,
      }));
      return new PageResult(rows, query.limit, () => ({ createdAt: String(from + query.limit), id: NO_ID }));
    },
  });
}

// The events are a fixed list in its own order with no row ids, so a cursor carries the place reached in it.
const SUBSCRIBABLE = EVENT_CATALOG.filter((entry) => entry.subscribable);
const NO_ID = "00000000-0000-0000-0000-000000000000";

function registerCreate(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: BASE,
    ...SCOPE,
    idempotent: "no_answer",
    status: 201,
    output: withSecret,
    access: ACCESS_SPLIT,
    params: workspaceParams,
    body: createBody,
    handler: async ({ c, scoped, body, clientAddress }) => {
      notAGrant(c);
      // The name is resolved before the transaction opens, so a slow resolver holds no connection.
      const checked = await checkWebhookAddress(body.url, deps.egress);
      if (!checked.ok) throw addressNotAllowed();
      return scoped(
        true,
        async (tx, scope) => {
          const id = (await tx.query("SELECT uuidv7() AS id")).rows[0]?.id as string;
          const sealed = await sealedSecret(deps, tx, scope.workspaceId, id, 1);
          const created = await callDefiner<{ version: number }>(
            tx,
            "SELECT app.webhook_endpoint_create($1, $2, $3, $4::text[], $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) AS version",
            [
              scope.workspaceId,
              id,
              checked.url,
              body.event_types,
              ...sealed.params,
              c.get("requestId"),
              ipHmac(clientAddress),
            ],
          );
          return {
            id,
            url: shownAddress(checked.url),
            event_types: body.event_types,
            status: "active" as const,
            version: Number(created.version),
            secret: sealed.secret,
            notes: checked.resolved ? [] : ["could_not_be_resolved_yet"],
          };
        },
        { answer: true },
      );
    },
  });
}

type ChangeBody = z.infer<typeof changeBody>;
const NO_SECRET = [null, null, null, null, null, null, null, null];

// The address the body names, checked. It is resolved outside a transaction, so a slow resolver holds no connection.
async function checkedAddress(deps: Deps, body: ChangeBody) {
  if (body.url === undefined) return undefined;
  const checked = await checkWebhookAddress(body.url, deps.egress);
  if (!checked.ok) throw addressNotAllowed();
  return checked;
}

async function changeEndpoint(
  deps: Deps,
  input: {
    c: Context<AppEnv>;
    tx: TenantTx;
    workspaceId: string;
    row: Held;
    body: ChangeBody;
    checked: Awaited<ReturnType<typeof checkedAddress>>;
    request: readonly [string, Buffer];
  },
) {
  const { c, tx, workspaceId, row, body, checked, request } = input;
  const expected = expectedVersion(c, row);
  // An address that differs gets a secret of its own. The form that answers show names the saved address: a caller
  // that sends it back has not asked to drop its query.
  const moved = checked && ![row.url, shownAddress(row.url)].includes(checked.url) ? checked : undefined;
  if (moved) await needsStepUp(deps, c);
  const sealed = moved && (await sealedSecret(deps, tx, workspaceId, row.id, row.generation + 1));
  const generation = sealed ? row.generation + 1 : null;
  const saved = await callDefiner<{ version: number }>(
    tx,
    "SELECT app.save_webhook_endpoint($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) AS version",
    [
      workspaceId,
      row.id,
      expected,
      moved ? moved.url : null,
      body.event_types ?? null,
      body.enabled === false,
      generation,
      ...(sealed ? sealed.params : NO_SECRET),
      ...request,
    ],
  ).catch(asStale);
  if (body.enabled === true && row.status !== "active") {
    await callDefiner(tx, "SELECT app.reenable_webhook_endpoint($1, $2, $3, $4, $5)", [
      workspaceId,
      row.id,
      Number(saved.version),
      ...request,
    ]);
  }
  return {
    ...shape(await held(tx, workspaceId, row.id)),
    ...(sealed ? { secret: sealed.secret } : {}),
    ...(moved && !moved.resolved ? { notes: ["could_not_be_resolved_yet"] } : {}),
  };
}

function registerChange(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "patch",
    path: `${BASE}/{id}`,
    ...SCOPE,
    idempotent: "no_answer",
    ifMatch: true,
    output: withSecret,
    access: ACCESS_SPLIT,
    params: endpointParams,
    body: changeBody,
    handler: async ({ c, scoped, params, body, clientAddress }) => {
      notAGrant(c);
      // A missing endpoint or a stale version is answered before any name is resolved.
      await scoped(false, async (tx, scope) =>
        expectedVersion(c, await held(tx, scope.workspaceId, params.id)),
      );
      const checked = await checkedAddress(deps, body);
      return scoped(
        true,
        async (tx, scope) =>
          changeEndpoint(deps, {
            c,
            tx,
            workspaceId: scope.workspaceId,
            row: await held(tx, scope.workspaceId, params.id),
            body,
            checked,
            request: [c.get("requestId"), ipHmac(clientAddress)],
          }),
        { answer: true },
      );
    },
  });
}

function registerDelete(app: App, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{id}`,
    ...SCOPE,
    idempotent: "store",
    ifMatch: true,
    access: ACCESS,
    params: endpointParams,
    output: z.object({ id: z.string() }),
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      notAGrant(c);
      const row = await held(tx, scope.workspaceId, params.id);
      await callDefiner(tx, "SELECT app.webhook_endpoint_delete($1, $2, $3, $4, $5)", [
        scope.workspaceId,
        row.id,
        expectedVersion(c, row),
        c.get("requestId"),
        ipHmac(clientAddress),
      ]).catch(asStale);
      return { id: row.id };
    },
  });
}

function registerRotate(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{id}/rotate-secret`,
    ...SCOPE,
    idempotent: "no_answer",
    output: withSecret,
    access: ACCESS,
    params: endpointParams,
    body: z.strictObject({}),
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      notAGrant(c);
      const row = await held(tx, scope.workspaceId, params.id);
      await needsStepUp(deps, c);
      const sealed = await sealedSecret(deps, tx, scope.workspaceId, row.id, row.generation + 1);
      await callDefiner(
        tx,
        "SELECT app.rotate_webhook_secret($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
        [
          scope.workspaceId,
          row.id,
          row.generation + 1,
          ...sealed.params,
          c.get("requestId"),
          ipHmac(clientAddress),
        ],
      );
      return { ...shape(await held(tx, scope.workspaceId, row.id)), secret: sealed.secret };
    },
  });
}

// Signed at the moment it is sent, so the receiver's time window holds.
function sendTestEvent(
  egress: WebhookEgress,
  endpoint: Extract<OpenedEndpoint, { state: "ready" }>,
  workspaceId: string,
  endpointId: string,
) {
  const now = Date.now();
  const body = JSON.stringify(
    webhookTestEnvelope({ id: crypto.randomUUID(), workspaceId, endpointId, createdAt: new Date(now) }),
  );
  const secrets = secretsAt(endpoint, now);
  return sendWebhook(egress.fetch, {
    url: endpoint.url,
    body,
    headers: {
      "content-type": "application/json",
      "shoutory-signature": signatureHeader({ body, timestamp: Math.floor(now / 1000), secrets }),
    },
  });
}

function registerTest(app: App, deps: Deps, ipHmac: IpHmac): void {
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{id}/test`,
    ...SCOPE,
    effect: false,
    output: outcomeOutput,
    access: ACCESS_SPLIT,
    params: endpointParams,
    body: z.strictObject({}),
    handler: async ({ c, scoped, params, clientAddress }) => {
      notAGrant(c);
      const opened = await scoped(true, async (tx, scope) => {
        const endpoint = await openEndpoint(tx, deps.keys, scope.workspaceId, params.id, Date.now()).catch(
          (error) => {
            throw definerRefusal(error) ?? error;
          },
        );
        if (endpoint.state === "none") throw new Refusal("not_found", "no such endpoint");
        if (endpoint.state === "unusable") {
          throw new Refusal("conflict", "the saved secret cannot be used", {
            details: { reason: "key_unusable" },
          });
        }
        await spendSend(tx, scope.workspaceId, params.id);
        return { endpoint, workspaceId: scope.workspaceId };
      });
      const attempt = await sendTestEvent(deps.egress, opened.endpoint, opened.workspaceId, params.id);
      await scoped(true, async (tx, scope) => {
        await callDefiner(tx, "SELECT app.webhook_endpoint_tested($1, $2, $3, $4, $5, $6)", [
          scope.workspaceId,
          params.id,
          attempt.class,
          attempt.status ?? null,
          c.get("requestId"),
          ipHmac(clientAddress),
        ]);
      });
      return {
        outcome: {
          class: attempt.class,
          ...(attempt.status === undefined ? {} : { status: attempt.status }),
          ...(attempt.locationHost === undefined ? {} : { location_host: attempt.locationHost }),
          excerpt: attempt.excerpt,
        },
      };
    },
  });
}

export function registerWebhookEndpoints(app: App, deps: Deps & { ipHmac: IpHmac }): void {
  registerReads(app);
  registerCreate(app, deps, deps.ipHmac);
  registerChange(app, deps, deps.ipHmac);
  registerDelete(app, deps.ipHmac);
  registerRotate(app, deps, deps.ipHmac);
  registerTest(app, deps, deps.ipHmac);
}
