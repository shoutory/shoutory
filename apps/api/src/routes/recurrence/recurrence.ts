import type { AuditAction } from "@shoutory/core/audit/actions";
import { instantText } from "@shoutory/core/queue";
import { recurrenceCreateInput, recurrenceUpdateInput, startsOnInRange } from "@shoutory/core/time/rrule";
import type { TenantTx } from "@shoutory/db/context";
import { builtInManifests } from "@shoutory/provider-registry";
import type { Manifest as ProviderManifest } from "@shoutory/provider-sdk/manifest";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { z } from "zod";
import { definerRefusal } from "../../errors/definer-refusal.js";
import { Refusal } from "../../errors/refusal.js";
import { type App, defineRoute, EDIT } from "../../http/define-route.js";
import { requireIdempotencyKey } from "../../http/idempotency-key.js";
import { expectedNumber } from "../../posts/preconditions.js";
import { requireNoVariables } from "../../posts/resolve.js";

/** The dispatch margin in seconds of each provider the registry lists; one that is not listed has none. */
type Margins = Readonly<Record<string, number>>;
const longest = (ids: readonly string[], margins: Margins): number =>
  Math.max(0, ...ids.map((id) => (Object.hasOwn(margins, id) ? (margins[id] ?? 0) : 0)));

// A recurrence rule turns a draft into one scheduled post per occurrence. Reads need posts.view and every write posts.edit;
// the definers write and check the caller again. A pause and an edit remove only the occurrences nothing has touched, and
// the list says how many that is, so the screen can say it first. Each write audits after the definer, so the audit lock
// comes last.
const uuid = z.uuid().transform((id) => id.toLowerCase());
const workspaceParams = z.strictObject({ workspace_id: uuid });
const ruleParams = z.strictObject({ workspace_id: uuid, rule_id: uuid });
const BASE = "/api/v1/workspaces/{workspace_id}/recurrence-rules";
const VIEW = { workspace: "workspace_id", permission: "posts.view" } as const;
const noBody = z.strictObject({});
const MAX_RULES = 50;

const RULES = `SELECT r.id, r.name, r.template_post_id, r.rule, to_char(r.local_time, 'HH24:MI') AS local_time, r.tz,
    to_char(r.starts_on, 'YYYY-MM-DD') AS starts_on, r.active, r.pause_reason, r.version,
    to_char(r.last_expanded_local, 'YYYY-MM-DD"T"HH24:MI') AS last_expanded_local,
    coalesce((SELECT array_agg(DISTINCT c.provider_id) FROM app.post_variants AS v
      JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = r.workspace_id AND v.post_id = r.template_post_id), '{}') AS provider_ids
  FROM app.recurrence_rules AS r WHERE r.workspace_id = $1 AND ($2::uuid IS NULL OR r.id = $2::uuid)
  ORDER BY r.created_at, r.id LIMIT ${MAX_RULES}`;

// The occurrences an edit or a pause would remove: counted with the test the definer uses, read without locks.
const REPLACEABLE = `SELECT x.rule_id, count(*)::int AS n
  FROM unnest($2::uuid[], $3::int[]) AS x (rule_id, margin_seconds)
  JOIN app.posts AS p ON p.workspace_id = $1 AND p.recurrence_rule_id = x.rule_id
  WHERE app.recurrence_plain(p.workspace_id, p.id, clock_timestamp() + make_interval(secs => x.margin_seconds))
  GROUP BY x.rule_id`;

interface RuleRow {
  id: string;
  template_post_id: string;
  provider_ids: string[];
}

async function readRules(tx: TenantTx, workspaceId: string, ruleId: string | null, margins: Margins) {
  const found = await tx.query<RuleRow>(RULES, [workspaceId, ruleId]);
  const seconds = found.rows.map((row) => longest(row.provider_ids, margins));
  const counted = await tx.query<{ rule_id: string; n: number }>(REPLACEABLE, [
    workspaceId,
    found.rows.map((row) => row.id),
    seconds,
  ]);
  const counts = new Map(counted.rows.map((row) => [row.rule_id, row.n]));
  return found.rows.map(({ provider_ids: _providers, ...row }) => ({
    ...row,
    replaceable_count: counts.get(row.id) ?? 0,
  }));
}

async function readRule(tx: TenantTx, workspaceId: string, ruleId: string, margins: Margins) {
  const [row] = await readRules(tx, workspaceId, ruleId, margins);
  if (row === undefined) throw new Refusal("not_found", "rule row not visible");
  return row;
}

const audited = (
  tx: TenantTx,
  action: AuditAction,
  id: string,
  c: { requestId: string; ip: Buffer },
  meta = {},
) =>
  tx.query("SELECT app.audit_insert($1, 'recurrence_rule', $2, $3, $4, $5::jsonb)", [
    action,
    id,
    c.requestId,
    c.ip,
    JSON.stringify(meta),
  ]);

const refused = (error: unknown): never => {
  throw definerRefusal(error) ?? error;
};

// The longest dispatch margin of the template's providers: an occurrence that close to now is never created.
async function marginOf(tx: TenantTx, workspaceId: string, template: string, margins: Margins) {
  const found = await tx.query<{ provider_id: string }>(
    `SELECT DISTINCT c.provider_id FROM app.post_variants AS v
       JOIN app.channels AS c ON c.workspace_id = v.workspace_id AND c.id = v.channel_id
      WHERE v.workspace_id = $1 AND v.post_id = $2`,
    [workspaceId, template],
  );
  return longest(
    found.rows.map((row) => row.provider_id),
    margins,
  );
}

interface Saved {
  rule_id: string;
  replaced: number;
}
async function saved(tx: TenantTx, args: unknown[]): Promise<Saved> {
  const done = await tx
    .query<Saved>("SELECT * FROM app.recurrence_save($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10)", args)
    .catch(refused);
  return done.rows[0] as Saved;
}

function checkStart(startsOn: string, now: () => Date): void {
  if (!startsOnInRange(startsOn, instantText(now()).slice(0, 10))) {
    throw new Refusal("validation_failed", "starts_on is more than a year from today", {
      details: { reason: "starts_on_out_of_range" },
    });
  }
}

function registerCreate(app: App, deps: Deps): void {
  const { margins, ipHmac, now } = deps;
  defineRoute(app, {
    method: "post",
    path: BASE,
    policy: "session",
    access: EDIT,
    params: workspaceParams,
    body: recurrenceCreateInput,
    status: 201,
    idempotent: "store",
    handler: async ({ c, tx, scope, body, clientAddress }) => {
      checkStart(body.starts_on, now);
      await requireNoVariables(tx, scope.workspaceId, body.template_post_id, "current");
      const margin = await marginOf(tx, scope.workspaceId, body.template_post_id, margins);
      const done = await saved(tx, [
        scope.workspaceId,
        null,
        body.template_post_id,
        body.name,
        body.rule,
        body.local_time,
        body.tz,
        body.starts_on,
        null,
        margin,
      ]);
      await audited(tx, "recurrence.created", done.rule_id, {
        requestId: c.get("requestId"),
        ip: ipHmac(clientAddress),
      });
      return readRule(tx, scope.workspaceId, done.rule_id, margins);
    },
  });
}

function registerUpdate(app: App, deps: Deps): void {
  const { margins, ipHmac, now } = deps;
  defineRoute(app, {
    method: "put",
    path: `${BASE}/{rule_id}`,
    policy: "session",
    access: EDIT,
    params: ruleParams,
    body: recurrenceUpdateInput,
    handler: async ({ c, tx, scope, params, body, clientAddress }) => {
      // A rule that has run for a year still saves with the start it has; only a start the member moves is checked.
      const stored = await tx.query<{ starts_on: string }>(
        "SELECT to_char(starts_on, 'YYYY-MM-DD') AS starts_on FROM app.recurrence_rules WHERE workspace_id = $1 AND id = $2",
        [scope.workspaceId, params.rule_id],
      );
      if (stored.rows[0]?.starts_on !== body.starts_on) checkStart(body.starts_on, now);
      await requireNoVariables(tx, scope.workspaceId, body.template_post_id, "current");
      const margin = await marginOf(tx, scope.workspaceId, body.template_post_id, margins);
      const done = await saved(tx, [
        scope.workspaceId,
        params.rule_id,
        body.template_post_id,
        body.name,
        body.rule,
        body.local_time,
        body.tz,
        body.starts_on,
        body.version,
        margin,
      ]);
      await audited(
        tx,
        "recurrence.updated",
        done.rule_id,
        { requestId: c.get("requestId"), ip: ipHmac(clientAddress) },
        {
          replaced: done.replaced,
        },
      );
      return { ...(await readRule(tx, scope.workspaceId, done.rule_id, margins)), replaced: done.replaced };
    },
  });
}

function registerPause(app: App, deps: Deps): void {
  const { margins, ipHmac } = deps;
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{rule_id}/pause`,
    policy: "session",
    access: EDIT,
    params: ruleParams,
    body: noBody,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      requireIdempotencyKey(c);
      const rule = await readRule(tx, scope.workspaceId, params.rule_id, margins);
      const margin = await marginOf(tx, scope.workspaceId, rule.template_post_id, margins);
      const done = await tx
        .query<{ removed: number }>("SELECT app.recurrence_pause($1, $2, $3) AS removed", [
          scope.workspaceId,
          params.rule_id,
          margin,
        ])
        .catch(refused);
      const removed = done.rows[0]?.removed ?? 0;
      await audited(
        tx,
        "recurrence.paused",
        params.rule_id,
        { requestId: c.get("requestId"), ip: ipHmac(clientAddress) },
        {
          removed,
        },
      );
      return { ...(await readRule(tx, scope.workspaceId, params.rule_id, margins)), removed };
    },
  });
  defineRoute(app, {
    method: "post",
    path: `${BASE}/{rule_id}/resume`,
    policy: "session",
    access: EDIT,
    params: ruleParams,
    body: noBody,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      requireIdempotencyKey(c);
      await tx
        .query("SELECT app.recurrence_resume($1, $2)", [scope.workspaceId, params.rule_id])
        .catch(refused);
      await audited(tx, "recurrence.resumed", params.rule_id, {
        requestId: c.get("requestId"),
        ip: ipHmac(clientAddress),
      });
      return readRule(tx, scope.workspaceId, params.rule_id, margins);
    },
  });
}

function registerDelete(app: App, deps: Deps): void {
  const { margins, ipHmac } = deps;
  defineRoute(app, {
    method: "delete",
    path: `${BASE}/{rule_id}`,
    policy: "session",
    access: EDIT,
    params: ruleParams,
    handler: async ({ c, tx, scope, params, clientAddress }) => {
      const version = expectedNumber(c);
      const rule = await readRule(tx, scope.workspaceId, params.rule_id, margins);
      const margin = await marginOf(tx, scope.workspaceId, rule.template_post_id, margins);
      const done = await tx
        .query<{ name: string; removed: number; kept: number }>(
          "SELECT * FROM app.recurrence_delete($1, $2, $3, $4)",
          [scope.workspaceId, params.rule_id, version, margin],
        )
        .catch(refused);
      const row = done.rows[0];
      await audited(
        tx,
        "recurrence.deleted",
        params.rule_id,
        { requestId: c.get("requestId"), ip: ipHmac(clientAddress) },
        { name: row?.name, removed: row?.removed, kept: row?.kept },
      );
      return new Response(null, { status: 204 });
    },
  });
}

function registerList(app: App, margins: Margins): void {
  defineRoute(app, {
    method: "get",
    path: BASE,
    policy: "session",
    access: VIEW,
    params: workspaceParams,
    handler: async ({ c, tx, scope }) =>
      c.json({ data: await readRules(tx, scope.workspaceId, null, margins) }),
  });
}

interface Deps {
  readonly margins: Margins;
  readonly ipHmac: (address: string) => Buffer;
  readonly now: () => Date;
}

// The margins the worker reads: every manifest of the registry, whether or not an adapter is loaded for it, and the
// manifests of the providers this app was given.
export function registerRecurrence(
  app: App,
  providers: Readonly<Record<string, { readonly manifest: ProviderManifest }>>,
  options: { now?: () => number; auth: { ipHmac: (address: string) => Buffer } },
): void {
  const margins = Object.fromEntries(
    [
      ...createRegistry(builtInManifests).manifests,
      ...Object.values(providers).map((provider) => provider.manifest),
    ].map((manifest) => [manifest.id, manifest.dispatchMarginSeconds]),
  );
  const deps = { margins, ipHmac: options.auth.ipHmac, now: () => new Date(options.now?.() ?? Date.now()) };
  registerCreate(app, deps);
  registerUpdate(app, deps);
  registerPause(app, deps);
  registerDelete(app, deps);
  registerList(app, margins);
}
