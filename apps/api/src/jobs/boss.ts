import { SESSION_OPTIONS } from "@shoutory/db/pool";
import { PgBoss } from "pg-boss";

export const BOSS_POOL_MAX = 4;
const CONNECT_TIMEOUT_MS = 5_000;

// The worker role holds DML only: the schema and queues are installed by `shoutory migrate`, so this client never
// migrates, creates the schema, writes queue statistics or reindexes. An `error` event with no listener ends the process.
export function createBoss(connectionString: string, onError: (error: Error) => void): PgBoss {
  const boss = new PgBoss({
    connectionString,
    application_name: "shoutory-worker",
    max: BOSS_POOL_MAX,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    options: SESSION_OPTIONS,
    migrate: false,
    createSchema: false,
    persistQueueStats: false,
    reindex: false,
  });
  boss.on("error", onError);
  return boss;
}
