import { HOUSEKEEPING_QUEUES } from "../jobs/registry.js";
import { type FigureDeps, figure, readNow } from "./monitoring-figure.js";
import { rows } from "./status.js";

async function one<R>({ pool }: FigureDeps, sql: string, values: unknown[] = []): Promise<R> {
  const [row] = await rows<R>(pool, sql, values);
  if (row === undefined) throw new Error("a read of one row answered none");
  return row;
}

async function workerBeat({ pool }: FigureDeps) {
  const workers = await rows<{ stale: boolean; seen_at: Date }>(
    pool,
    "SELECT stale, seen_at FROM app.worker_status()",
  );
  const newest = Math.max(...workers.map((worker) => worker.seen_at.getTime()));
  return {
    running: workers.some((worker) => !worker.stale),
    seen_at: workers.length > 0 ? new Date(newest).toISOString() : null,
  };
}

// The worker and the jobs it runs. Upkeep that may wait is in neither the lag nor the count.
async function jobFigures(deps: FigureDeps) {
  const worker = await figure(deps, "worker", () => workerBeat(deps));
  const lag = await figure(deps, "job_lag", () =>
    one<{ installed: boolean; lag_seconds: number | null }>(
      deps,
      "SELECT installed, lag_seconds FROM app.job_lag($1)",
      [HOUSEKEEPING_QUEUES],
    ),
  );
  const outbox = await figure(deps, "outbox_lag", () =>
    one<{ value: number }>(deps, "SELECT app.outbox_lag() AS value"),
  );
  const waiting = await figure(deps, "jobs_waiting", () =>
    one<{ value: string | null }>(deps, "SELECT app.jobs_waiting($1) AS value", [HOUSEKEEPING_QUEUES]),
  );
  return {
    reads: [worker, lag, outbox, waiting],
    figures: {
      worker: worker ?? null,
      jobs_installed: lag?.installed ?? null,
      job_lag_seconds: lag?.lag_seconds ?? null,
      outbox_lag_seconds: outbox?.value ?? null,
      jobs_waiting: waiting?.value == null ? null : Number(waiting.value),
    },
  };
}

// The publishing still under way, as the ledger holds it.
async function ledgerFigures(deps: FigureDeps) {
  const overdue = await figure(deps, "overdue_oldest", () =>
    one<{ value: number | null }>(deps, "SELECT app.overdue_oldest($1) AS value", [deps.now]),
  );
  const states = await figure(deps, "open_states", () =>
    rows<{ state: string; total: string }>(deps.pool, "SELECT state, total FROM app.ledger_state_counts()"),
  );
  const held = await figure(deps, "stuck", () =>
    one<{ stuck: string; reconcile_backlog: string; reconcile_overdue: string }>(
      deps,
      "SELECT stuck, reconcile_backlog, reconcile_overdue FROM app.stuck_figures($1)",
      [deps.now],
    ),
  );
  return {
    reads: [overdue, states, held],
    figures: {
      // The read answers null when nothing waits, which is an age of nothing and not a figure that is missing.
      overdue_oldest_seconds: overdue ? (overdue.value ?? 0) : null,
      open_states: states?.map(({ state, total }) => ({ state, total: Number(total) })) ?? null,
      stuck: held ? Number(held.stuck) : null,
      reconcile_backlog: held ? Number(held.reconcile_backlog) : null,
      reconcile_overdue: held ? Number(held.reconcile_overdue) : null,
    },
  };
}

export async function queueBlock(deps: FigureDeps) {
  const jobs = await jobFigures(deps);
  const ledger = await ledgerFigures(deps);
  return { ...readNow(deps.now, ...jobs.reads, ...ledger.reads), ...jobs.figures, ...ledger.figures };
}
