import type { StorageDriver } from "@shoutory/core/storage";
import type { Manifest } from "@shoutory/provider-sdk/manifest";
import { snapshotOf } from "@shoutory/provider-sdk/snapshot";
import { z } from "zod";
import { p95, SLOWEST_BOUND_MS } from "../telemetry/requests.js";
import { copiesBlock } from "./monitoring-copies.js";
import { figure, readNow, stamp } from "./monitoring-figure.js";
import { type GrowDeps, growBlock } from "./monitoring-grow.js";
import { queueBlock } from "./monitoring-queue.js";
import { type CauseReport, rows, statusReport } from "./status.js";

export interface MonitoringDeps extends GrowDeps {
  readonly ledger?: StorageDriver | undefined;
  readonly providers: Readonly<Record<string, { readonly manifest: Manifest }>>;
  /** Without a mail server nothing is ever sent, so "waiting" would promise what cannot happen. */
  readonly mailSetUp: boolean;
}

// Each shape is also the list of what may be answered: a field it does not name is dropped.
const count = z.number();
const span = z
  .object({ total: count, failed: count, refused: count, bands: z.array(count).nullable() })
  .nullable();
const requestFigures = z.object({ last_hour: span, last_day: span });
const outcomes = z.object({
  provider_id: z.string(),
  published: count,
  partly_published: count,
  failed: count,
  missed: count,
  recorded: count,
  late: count,
});
const byReason = z.object({ provider_id: z.string(), reason: z.string().nullable(), total: count });
const publishFigures = z.object({
  day: z.array(outcomes),
  week: z.array(outcomes),
  reasons: z.array(byReason),
  paused: z.array(byReason),
});
const waits = z.object({ waiting: count, failed: count });
const workFigures = z.object({
  mail: waits,
  webhooks: waits,
  media: waits,
  channels_to_reconnect: z.array(z.object({ provider_id: z.string(), total: count })),
});
const standbyRows = z.array(z.object({ delay_seconds: count.nullable(), streaming: z.boolean() })).nullable();

interface CausesBlock {
  readonly as_of: string | null;
  readonly age_seconds: number | null;
  readonly list: CauseReport["causes"] | null;
  readonly unavailable: CauseReport["unavailable"];
}

// The causes and when they were worked out; the list is null where they could not be read at all.
export async function causesBlock(deps: MonitoringDeps): Promise<CausesBlock> {
  const manifests = Object.values(deps.providers).map(({ manifest }) => manifest);
  const report = await figure(deps, "causes", () => statusReport({ ...deps, manifests }));
  return {
    ...stamp(deps.now, report?.evaluated_at),
    list: report?.causes ?? null,
    unavailable: report?.unavailable ?? [],
  };
}

// A span no copy reported in is null. The time is the band 95 in 100 stayed within, or said to be over the last one.
function spanOf(read: z.infer<typeof span>) {
  if (read === null) return null;
  const { bands, ...totals } = read;
  const bound = bands === null ? null : p95(bands);
  return {
    ...totals,
    p95: bound === null ? null : { ms: Math.min(bound, SLOWEST_BOUND_MS), over: bound > SLOWEST_BOUND_MS },
  };
}

async function jsonFigure<S extends z.ZodType>(deps: MonitoringDeps, shape: S, sql: string) {
  const [row] = await rows<{ read: unknown }>(deps.pool, sql, [deps.now]);
  return shape.parse(row?.read);
}

async function requestsBlock(deps: MonitoringDeps) {
  const read = await figure(deps, "requests", () =>
    jsonFigure(deps, requestFigures, "SELECT app.request_figures($1) AS read"),
  );
  return {
    ...readNow(deps.now, read),
    last_hour: read ? spanOf(read.last_hour) : null,
    last_day: read ? spanOf(read.last_day) : null,
  };
}

// The earlier of the day the whole network retires and the day the API version in use does; null when none is named.
export function expiryOf(manifest: Manifest, now: Date): string | null {
  const version = snapshotOf(manifest, now).sunsetAt?.toISOString().slice(0, 10);
  return [manifest.sunset, version].filter((day) => day !== undefined).sort()[0] ?? null;
}

async function publishingBlock(deps: MonitoringDeps) {
  const read = await figure(deps, "publishing", () =>
    jsonFigure(deps, publishFigures, "SELECT app.publish_figures($1) AS read"),
  );
  return {
    ...readNow(deps.now, read),
    day: read?.day ?? null,
    week: read?.week ?? null,
    reasons: read?.reasons ?? null,
    paused: read?.paused ?? null,
    api_versions: Object.values(deps.providers)
      .map(({ manifest }) => ({ provider_id: manifest.id, expires_on: expiryOf(manifest, deps.now) }))
      .sort((a, b) => a.provider_id.localeCompare(b.provider_id)),
  };
}

async function workBlock(deps: MonitoringDeps) {
  const read = await figure(deps, "work", () =>
    jsonFigure(deps, workFigures, "SELECT app.work_figures($1) AS read"),
  );
  return {
    ...readNow(deps.now, read),
    mail_set_up: deps.mailSetUp,
    mail: read?.mail ?? null,
    webhooks: read?.webhooks ?? null,
    media: read?.media ?? null,
    channels_to_reconnect: read?.channels_to_reconnect ?? null,
  };
}

// No lag to measure on a standby that streams is one that has caught up, never a figure that is missing.
const standbysOf = (read: z.infer<typeof standbyRows>) =>
  read?.map(({ delay_seconds, streaming }) => ({
    caught_up: streaming && delay_seconds === null,
    delay_seconds,
  })) ?? null;

interface DatabaseRow {
  readonly name: string;
  readonly version: string;
  readonly size_bytes: string | null;
  readonly connections_used: string;
  readonly connections_own: string | null;
  readonly connections_other: string | null;
  readonly connections_about: boolean;
  readonly connections_max: number;
  readonly longest_transaction_seconds: number | null;
  readonly standbys: unknown;
}

async function listDatabases({ pool }: MonitoringDeps) {
  const found = await rows<DatabaseRow>(
    pool,
    `SELECT name, version, size_bytes, connections_used, connections_own, connections_other, connections_about,
       connections_max, longest_transaction_seconds, standbys FROM app.database_figures()`,
  );
  const numberOf = (read: string | null) => (read === null ? null : Number(read));
  return found.map((row) => ({
    name: row.name,
    version: row.version,
    size_bytes: numberOf(row.size_bytes),
    connections_used: Number(row.connections_used),
    connections_own: numberOf(row.connections_own),
    connections_other: numberOf(row.connections_other),
    connections_about: row.connections_about,
    connections_max: row.connections_max,
    longest_transaction_seconds: row.longest_transaction_seconds,
    standbys: standbysOf(standbyRows.parse(row.standbys)),
  }));
}

async function databasesBlock(deps: MonitoringDeps) {
  const list = await figure(deps, "databases", () => listDatabases(deps));
  return { ...readNow(deps.now, list), list: list ?? null };
}

/** Everything the page shows: totals and network ids, never a workspace, a channel, a post or a person. */
export async function monitoringPage(deps: MonitoringDeps) {
  const causes = await causesBlock(deps);
  const databases = await databasesBlock(deps);
  return {
    now: deps.now.toISOString(),
    causes,
    copies: await copiesBlock(deps),
    requests: await requestsBlock(deps),
    publishing: await publishingBlock(deps),
    queue: await queueBlock(deps),
    work: await workBlock(deps),
    databases,
    grow: await growBlock(deps, causes, databases.list?.[0]),
  };
}
