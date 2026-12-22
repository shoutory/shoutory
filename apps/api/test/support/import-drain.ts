import type { StorageDriver } from "@shoutory/core/storage";
import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";
import { importCommitHandler } from "../../src/jobs/import/commit.js";
import { importFetchHandler } from "../../src/jobs/import/fetch.js";
import { importValidateHandler } from "../../src/jobs/import/validate.js";
import { createLogger } from "../../src/logging/logger.js";
import type { Providers } from "../../src/routes/posts/resolve.js";
import type { Fixture } from "../integration/auth/harness.js";

// The worker's outbox relay is not running in a route test, so the steps of a bulk import run here, one event at a time,
// the way the relay would hand them over: each event of the job is delivered once and marked dispatched.
const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
const TYPES = ["import.fetch", "import.validate", "import.commit"];
const MAX_ROUNDS = 40;

interface Event {
  id: string;
  created_at: string;
  type: string;
  workspace_id: string;
  payload: unknown;
}

export interface Steps {
  providers: Providers;
  storage?: StorageDriver;
  getFile?: (request: EgressRequest) => Promise<EgressResponse>;
  now?: () => Date;
}

const nothing = async (): Promise<EgressResponse> => {
  throw new Error("this test fetches no link");
};
const unused = new Proxy({} as StorageDriver, {
  get: () => {
    throw new Error("this test stores no file");
  },
});

async function waiting(fx: Fixture, job: string): Promise<Event[]> {
  return fx.admin(
    async (client) =>
      (
        await client.query<Event>(
          `SELECT id, created_at::text AS created_at, type, workspace_id, payload FROM app.outbox
           WHERE type = ANY ($1) AND payload ->> 'job_id' = $2 AND dispatched_at IS NULL AND dead_at IS NULL
           ORDER BY created_at, id`,
          [TYPES, job],
        )
      ).rows,
  );
}

const done = (fx: Fixture, event: Event) =>
  fx.admin((client) =>
    client.query(
      "UPDATE app.outbox SET dispatched_at = now() WHERE id = $1 AND created_at = $2::timestamptz",
      [event.id, event.created_at],
    ),
  );

export async function drainImport(fx: Fixture, steps: Steps, job: string): Promise<void> {
  const pool = fx.db.pool("worker");
  const now = steps.now ?? (() => new Date());
  const handlers = {
    "import.fetch": importFetchHandler({
      pool,
      logger,
      getFile: steps.getFile ?? nothing,
      storage: steps.storage ?? unused,
      cap: null,
    }),
    "import.validate": importValidateHandler({ pool, logger, providers: steps.providers, now, pollMs: 20 }),
    "import.commit": importCommitHandler({ pool, logger, providers: steps.providers, now }),
  };
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const events = await waiting(fx, job);
    if (events.length === 0) return;
    for (const event of events) {
      const handler = handlers[event.type as keyof typeof handlers];
      await handler(
        {
          id: event.id,
          type: event.type,
          workspaceId: event.workspace_id,
          payload: event.payload,
          attempts: 1,
          createdAt: new Date().toISOString(),
        },
        new AbortController().signal,
      );
      await done(fx, event);
    }
  }
  throw new Error(`the events of ${job} did not end in ${MAX_ROUNDS} rounds`);
}
