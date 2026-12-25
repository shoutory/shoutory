import { POOL_MAX_CONNECTIONS, WORKER_POOL_MAX } from "@shoutory/db/pool";
import { BOSS_POOL_MAX } from "../jobs/boss.js";
import { LISTENER_CONNECTIONS } from "../realtime/listener.js";
import { p95 } from "../telemetry/requests.js";

export type StepId = "worker" | "web" | "machine" | "connections" | "database" | "s3";
export type Reason = "no_room" | "room_unknown" | "already" | "needs_balancer";
export type Tight =
  | "connections"
  | "memory"
  | "storage"
  | "worker_busy"
  | "waiting_elsewhere"
  | "jobs_late"
  | "web_busy"
  | "none"
  | "unknown";

export interface Minute {
  readonly minute: string;
  /** The share of the copy's processors it used; null where that is not known. */
  readonly cpu: number | null;
  readonly bands: readonly number[];
}

export interface GrowFigures {
  /** The copies that run now; null where they could not be read. */
  readonly copies: ReadonlyArray<{ readonly role: string; readonly quarter: readonly Minute[] }> | null;
  readonly database: {
    readonly max: number;
    readonly own: number | null;
    readonly other: number | null;
  } | null;
  /** The causes there are now; null where they could not be worked out. */
  readonly causes: readonly string[] | null;
  /** The causes that could not be checked: not known to be absent. */
  readonly unavailable: readonly string[];
  /** Whether the shipped compose file runs this server: only there is a line to copy true. */
  readonly compose: boolean;
  readonly storage: { readonly driver: "fs" | "s3" };
}

interface Step {
  readonly step: StepId;
  /** Whether the service stops while the step is taken. */
  readonly stops: boolean;
  /** How many there are now, of copies or of usable connections; null where that is not a count. */
  readonly now: number | null;
  /** The lines for `docker/.env`; null where there is none to give. */
  readonly env: readonly string[] | null;
  readonly blocked: Reason | null;
}

export interface Grow {
  readonly tight: Tight;
  readonly compose: boolean;
  /** What a worker needs, and what is free for one; null where that cannot be worked out. */
  readonly connections: { readonly needed: number; readonly free: number | null };
  readonly steps: readonly Step[];
}

// The most connections one copy of each role holds: its fixed pools added together.
const API_CEILING = 2 * POOL_MAX_CONNECTIONS + LISTENER_CONNECTIONS;
const WORKER_CEILING = WORKER_POOL_MAX + POOL_MAX_CONNECTIONS + BOSS_POOL_MAX;
const CEILINGS: Readonly<Record<string, number>> = {
  api: API_CEILING,
  worker: WORKER_CEILING,
  all: API_CEILING + WORKER_CEILING,
};

const WINDOW_MINUTES = 10;
const BUSY_SHARE = 0.8;
const SLOW_MS = 1_000;
const MORE_CONNECTIONS = 100;

// Every running copy counts for all it may open. Our sessions beyond that belong to a copy that is gone and still holds
// them, or to a command someone runs.
function freeConnections({ copies, database }: GrowFigures): number | null {
  if (copies === null || database === null || database.own === null || database.other === null) return null;
  const held = copies.reduce((sum, { role }) => sum + (CEILINGS[role] ?? 0), 0);
  return database.max - held - Math.max(0, database.own - held) - database.other;
}

const minutesOf = (figures: GrowFigures, roles: readonly string[]): Minute[] =>
  (figures.copies ?? []).filter(({ role }) => roles.includes(role)).flatMap(({ quarter }) => quarter);

const enough = (minutes: readonly Minute[]) =>
  new Set(minutes.map(({ minute }) => minute)).size >= WINDOW_MINUTES;

// The average over the last quarter of an hour, or no claim where too few minutes say.
function cpuShare(figures: GrowFigures, roles: readonly string[]): number | null {
  const known = minutesOf(figures, roles).filter(({ cpu }) => cpu !== null);
  if (!enough(known)) return null;
  return known.reduce((sum, { cpu }) => sum + (cpu ?? 0), 0) / known.length;
}

function slow(figures: GrowFigures): boolean {
  const minutes = minutesOf(figures, ["api", "all"]);
  if (!enough(minutes)) return false;
  const bands = minutes.reduce<number[]>(
    (sum, minute) => minute.bands.map((count, at) => count + (sum[at] ?? 0)),
    [],
  );
  return (p95(bands) ?? 0) > SLOW_MS;
}

function lateJobs(figures: GrowFigures): Tight {
  const share = cpuShare(figures, ["worker", "all"]);
  if (share === null) return "jobs_late";
  return share > BUSY_SHARE ? "worker_busy" : "waiting_elsewhere";
}

// The causes a tight spot rests on.
const RESTED_ON = ["connections_high", "memory_high", "storage_low", "job_lag"];

// The first that matches: what stops everything comes before what only makes it slower.
function tightSpot(figures: GrowFigures): Tight {
  const named = (cause: string) => figures.causes?.includes(cause) ?? false;
  if (named("connections_high")) return "connections";
  if (named("memory_high")) return "memory";
  if (named("storage_low")) return "storage";
  if (named("job_lag")) return lateJobs(figures);
  const busy = (cpuShare(figures, ["api", "all"]) ?? 0) > BUSY_SHARE;
  if (busy && slow(figures)) return "web_busy";
  // All is well only where all of it was looked at.
  const blind = figures.causes === null || RESTED_ON.some((cause) => figures.unavailable.includes(cause));
  return blind ? "unknown" : "none";
}

const copiesOf = ({ copies }: GrowFigures, roles: readonly string[]): number | null =>
  copies === null ? null : copies.filter(({ role }) => roles.includes(role)).length;

// A line is given only where it is true and safe to run.
function step(
  figures: GrowFigures,
  given: Pick<Step, "step" | "stops" | "now" | "blocked"> & { env?: readonly string[] },
): Step {
  const { env = null, ...rest } = given;
  return { ...rest, env: figures.compose && rest.blocked === null ? env : null };
}

function workerStep(figures: GrowFigures, free: number | null): Step {
  const now = copiesOf(figures, ["worker"]);
  const blocked = free === null || now === null ? "room_unknown" : free < WORKER_CEILING ? "no_room" : null;
  // The count takes in the workers of every machine, while the setting counts one machine's: a number to copy holds
  // only where no worker runs.
  const env = now === 0 ? ["SHOUTORY_WORKERS=1"] : undefined;
  return step(figures, { step: "worker", stops: false, now, blocked, ...(env && { env }) });
}

function connectionsStep(figures: GrowFigures): Step {
  const now = figures.database?.max ?? null;
  // The next round number above what there is, with a hundred more.
  const next = Math.ceil((now ?? 0) / MORE_CONNECTIONS) * MORE_CONNECTIONS + MORE_CONNECTIONS;
  const blocked = now === null ? "room_unknown" : null;
  const env = [`SHOUTORY_MAX_CONNECTIONS=${next}`];
  return step(figures, { step: "connections", stops: true, now, blocked, env });
}

// No lines: the records a restore needs move with the files, and only the guide says in which order.
function bucketStep(figures: GrowFigures): Step {
  const blocked = figures.storage.driver === "s3" ? "already" : null;
  return step(figures, { step: "s3", stops: true, now: null, blocked });
}

/** What is tight, and every step that makes room, with what holds it back. It runs nothing. */
export function growOf(figures: GrowFigures): Grow {
  const free = freeConnections(figures);
  const web = copiesOf(figures, ["api", "all"]);
  return {
    tight: tightSpot(figures),
    compose: figures.compose,
    connections: { needed: WORKER_CEILING, free },
    steps: [
      workerStep(figures, free),
      step(figures, { step: "web", stops: false, now: web, blocked: "needs_balancer" }),
      step(figures, { step: "machine", stops: true, now: null, blocked: null }),
      connectionsStep(figures),
      step(figures, { step: "database", stops: true, now: null, blocked: null }),
      bucketStep(figures),
    ],
  };
}
