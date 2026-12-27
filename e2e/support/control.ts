import { spawnSync } from "node:child_process";
import { simulators } from "../fixtures/simulators";
import { containerOf, stackRun } from "./stack";

interface Fault {
  readonly kind: "respond" | "hang" | "truncate";
  readonly status?: number;
  readonly afterEffect?: boolean;
  readonly retryAfter?: string;
  readonly effectDelayMs?: number;
}
type Provider = "telegram" | "discord" | "mastodon" | "bluesky";
type Operation = "commit" | "readBack" | "delete" | "edit" | "upload" | "poll";

export interface Seen {
  readonly effects: number;
  readonly stored: ReadonlyArray<{
    externalId: string;
    text: string;
    /** Mastodon: the content warning and the files the status named. */
    spoilerText?: string;
    mediaIds?: readonly string[];
    /** Bluesky: the kind of thing the post embeds. */
    embed?: string;
  }>;
  readonly requests: number;
  /** Requests a hold is keeping from the simulator now. */
  readonly held: number;
  readonly issued: readonly string[];
}

// The simulators' control listener is the only way to arm, hold or read them; its token is in the runner's facts and in
// the simulators container, never in the app's.
async function call(body: Record<string, unknown>): Promise<unknown> {
  const { controlPort, controlToken } = simulators();
  // A connection of its own: a command run synchronously between two calls blocks this process longer than the server
  // keeps an idle one, and a kept one would then be taken although the server closed it.
  const answer = await fetch(`http://127.0.0.1:${controlPort}/control`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-control-token": controlToken, connection: "close" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!answer.ok) throw new Error(`the control answered ${answer.status} to ${String(body.do)}`);
  return answer.json();
}

const arm = (provider: Provider, operation: Operation, fault: Fault) =>
  call({ do: "arm", provider, operation, fault });

export const trustWebhookSecret = (secret: string) => call({ do: "trust", secret });

/** The webhook events the sample receiver verified and handled, oldest first. */
export const receivedEvents = async () =>
  (
    (await call({ do: "events" })) as {
      events: ReadonlyArray<{ id: string; type: string; data: unknown }>;
    }
  ).events;

/** The next answer of a provider is a failure whose effect already happened (an unclear outcome for the app). */
export const armUnclearCommit = (provider: Provider) =>
  arm(provider, "commit", { kind: "respond", status: 502, afterEffect: true });

/** Holds every read of one post at the PDS until `release`; the post stays readable, only the answer waits. */
export const holdBlueskyReads = () =>
  call({
    do: "hold",
    rule: { host: "pds.example", method: "GET", path: "/xrpc/com.atproto.repo.getRecord" },
  });
export const release = () => call({ do: "hold", rule: null });

/** Lets `through` new statuses go and holds the next, so a fault armed then meets that one alone. */
export const holdStatusAfter = (through: number) =>
  call({
    do: "hold",
    rule: { host: "social.test", method: "POST", path: "/api/v1/statuses", skip: through },
  });
export const refuseStatus = () => arm("mastodon", "commit", { kind: "respond", status: 422 });

// The worker signs a day only after a full UTC day has passed, so a spec that wants today signed runs the worker's own close
// with a clock three days ahead. It runs inside the app's container, with that container's environment (the signing key
// and the database and storage settings), through the image's own Node, which has no shell.
const CLOSE_SCRIPT = `
const { closeAuditHeads } = await import("./dist/jobs/audit-head-close.js");
const { createStorageDriver } = await import("./dist/storage/driver.js");
const { parseStorageEnv } = await import("@shoutory/core/config");
const { createAppPool } = await import("@shoutory/db/pool");
const pool = createAppPool(process.env.SHOUTORY_DATABASE_URL_WORKER, () => process.stderr.write("pool error\\n"));
const storage = createStorageDriver(parseStorageEnv(process.env));
try {
  await closeAuditHeads({ pool, storage, env: process.env, now: new Date(Date.now() + 3 * 86400000) });
} finally {
  await pool.end();
  storage.close?.();
}
`;

/** Signs every audit day that has a head, today's included, the way the worker does once the day is over. */
export function closeAuditDays(): void {
  const ran = spawnSync(
    "docker",
    [
      "exec",
      "--workdir",
      "/app/apps/api",
      containerOf("shoutory"),
      "/nodejs/bin/node",
      "--input-type=module",
      "-e",
      CLOSE_SCRIPT,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (ran.status !== 0) throw new Error(`closing the audit days failed: ${ran.stderr.trim().slice(-400)}`);
}

/** Rows of a read-only query against the stack's database as its superuser, columns joined by `|`; the ledger's own tables. */
export function ledgerRows(sql: string): string[][] {
  const out = stackRun([
    "exec",
    "-T",
    "postgres",
    "psql",
    "-U",
    "postgres",
    "-d",
    "shoutory",
    "-v",
    "ON_ERROR_STOP=1",
    "-At",
    "-F",
    "|",
    "-c",
    sql,
  ]);
  return out
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split("|"));
}

export const say = (chat: { id: number; type: "channel" | "supergroup"; title: string }, text: string) =>
  call({ do: "say", chat, text });
export const seen = async (): Promise<Record<Provider, Seen>> =>
  (await call({ do: "state" })) as Record<Provider, Seen>;
