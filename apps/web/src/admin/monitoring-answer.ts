import { z } from "zod";
import { causesSchema } from "./causes";

// The server answers null for a figure it could not read, which is never the same as zero.
const figure = z.number().nullable();
const at = z.string().nullable();
const requestTotals = z.object({ total: figure, failed: figure, refused: figure });

const server = z.object({
  id: z.string(),
  name: z.string().nullable(),
  role: z.string(),
  version: z.string().nullable(),
  started_at: z.string(),
  seen_at: z.string(),
  state: z.enum(["running", "vanished"]),
  figures_at: at,
  figures_old: z.boolean(),
  cpu: z.object({ used: figure, allowed: figure }),
  memory: z.object({ peak: figure, limit: figure, machine: figure }),
  storage: z.object({ free: figure, total: figure }),
  kills_day: figure,
  requests_hour: requestTotals.nullable(),
  ffmpeg: z.string().nullable(),
});
export type Server = z.infer<typeof server>;

const span = z
  .object({
    total: z.number(),
    failed: z.number(),
    refused: z.number(),
    p95: z.object({ ms: z.number(), over: z.boolean() }).nullable(),
  })
  .nullable();
export type Span = z.infer<typeof span>;

const outcomes = z.object({
  provider_id: z.string(),
  published: z.number(),
  partly_published: z.number(),
  failed: z.number(),
  missed: z.number(),
  recorded: z.number(),
  late: z.number(),
});
export type Outcomes = z.infer<typeof outcomes>;
const byReason = z.object({ provider_id: z.string(), reason: z.string().nullable(), total: z.number() });
export type ByReason = z.infer<typeof byReason>;

const waits = z.object({ waiting: z.number(), failed: z.number() }).nullable();

const database = z.object({
  name: z.string(),
  version: z.string(),
  size_bytes: figure,
  connections_used: z.number(),
  connections_own: figure,
  connections_other: figure,
  connections_about: z.boolean(),
  connections_max: z.number(),
  longest_transaction_seconds: figure,
  standbys: z.array(z.object({ caught_up: z.boolean(), delay_seconds: figure })).nullable(),
});
export type Database = z.infer<typeof database>;

const stepId = z.enum(["worker", "web", "machine", "connections", "database", "s3"]);
export type StepId = z.infer<typeof stepId>;
const reasons = ["no_room", "room_unknown", "already", "needs_balancer"] as const;
const growStep = z.object({
  step: stepId,
  stops: z.boolean(),
  now: figure,
  env: z.array(z.string()).nullable(),
  blocked: z.enum(reasons).nullable(),
});
export type GrowStep = z.infer<typeof growStep>;
const tights = [
  "connections",
  "memory",
  "storage",
  "worker_busy",
  "waiting_elsewhere",
  "jobs_late",
  "web_busy",
  "none",
  "unknown",
] as const;
const grow = z.object({
  tight: z.enum(tights),
  compose: z.boolean(),
  connections: z.object({ needed: z.number(), free: figure }),
  steps: z.array(growStep),
});
export type Grow = z.infer<typeof grow>;

export const monitoringSchema = z
  .object({
    now: z.string(),
    causes: causesSchema,
    copies: z.object({
      as_of: at,
      list: z.array(server).nullable(),
      total: z
        .object({ cpu_used: figure, memory_peak: figure, memory_limit: figure, requests_hour: requestTotals })
        .nullable(),
      versions: z.array(z.string()).nullable(),
    }),
    requests: z.object({ as_of: at, last_hour: span, last_day: span }),
    publishing: z.object({
      as_of: at,
      day: z.array(outcomes).nullable(),
      week: z.array(outcomes).nullable(),
      reasons: z.array(byReason).nullable(),
      paused: z.array(byReason).nullable(),
      api_versions: z.array(z.object({ provider_id: z.string(), expires_on: z.string().nullable() })),
    }),
    queue: z.object({
      as_of: at,
      worker: z.object({ running: z.boolean(), seen_at: at }).nullable(),
      jobs_installed: z.boolean().nullable(),
      job_lag_seconds: figure,
      outbox_lag_seconds: figure,
      jobs_waiting: figure,
      overdue_oldest_seconds: figure,
      open_states: z.array(z.object({ state: z.string(), total: z.number() })).nullable(),
      stuck: figure,
      reconcile_backlog: figure,
      reconcile_overdue: figure,
    }),
    work: z.object({
      as_of: at,
      mail_set_up: z.boolean(),
      mail: waits,
      webhooks: waits,
      media: waits,
      channels_to_reconnect: z.array(z.object({ provider_id: z.string(), total: z.number() })).nullable(),
    }),
    databases: z.object({ as_of: at, list: z.array(database).nullable() }),
    grow,
  })
  // The page counts every age from the moment the answer arrived, so it keeps growing when no new one does.
  .transform((answer) => ({ ...answer, received_at: Date.now() }));

export type Monitoring = z.infer<typeof monitoringSchema>;
