import { cloneTemplate, readTestEnv, type TestDatabase, withAdminClient } from "@shoutory/db/testing";
import { createRegistry } from "@shoutory/provider-sdk/registry";
import { createFixtureAdapter } from "@shoutory/testkit/fixture-provider/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import type { PgBoss } from "pg-boss";
import { createLedgerTick } from "../../src/jobs/ledger/tick.js";
import { createLogger } from "../../src/logging/logger.js";
import { ledgerCredentials } from "./ledger-credentials.js";
import { seedBacklog, seedWorkspace } from "./ledger-seed.js";

type Admin<T> = Parameters<typeof withAdminClient<T>>[2];

// A database of its own: a running loop takes every due post it finds, so it must find only what its row planted.
export async function openBacklog(template: string) {
  const env = readTestEnv();
  const db: TestDatabase = await cloneTemplate(env, template);
  const inOwn = <T>(run: Admin<T>) => withAdminClient(env, db.name, run);
  /** A new workspace with `count` due posts, due after the ones already waiting. */
  const beside = async (count: number): Promise<string> => {
    const home = await inOwn((a) => seedWorkspace(a));
    if (count > 0) await inOwn((a) => seedBacklog(a, db.pool("worker"), home, count));
    return home;
  };
  return {
    inOwn,
    beside,
    drop: () => db.drop(),
    admitted: async (workspace: string): Promise<number> => {
      const sql = "SELECT count(*)::int AS n FROM app.operations WHERE workspace_id = $1";
      return (await inOwn((a) => a.query(sql, [workspace]))).rows[0].n;
    },
    /** A new workspace with `count` due posts, the only ones waiting in this database. */
    plant: async (count: number): Promise<string> => {
      await inOwn((a) =>
        a.query("UPDATE app.post_variants SET schedule_state = 'draft' WHERE schedule_state = 'scheduled'"),
      );
      return beside(count);
    },
    /** Puts every post of the workspace under an approval policy it has no grant for. */
    cover: async (workspace: string): Promise<void> => {
      await inOwn(async (a) => {
        await a.query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1)", [workspace]);
        await a.query("UPDATE app.posts SET approval_asked_by = author_id WHERE workspace_id = $1", [
          workspace,
        ]);
      });
    },
    /**
     * A tick whose loop would wait ten minutes, far longer than any row. Each tick wakes the publish queue once;
     * an admission wakes it inside its transaction, which `db` tells apart.
     */
    looping: (simulatorUrl: string, onAdmission: () => void = () => undefined) => {
      const sent = { ticks: 0 };
      const queue = {
        send: async (_name: string, _data: object, options?: { db?: unknown }) => {
          if (options?.db === undefined) sent.ticks += 1;
          else onAdmission();
          return "job";
        },
      } as unknown as PgBoss;
      const tick = createLedgerTick({
        pool: db.pool("worker"),
        boss: queue,
        registry: createRegistry([fixtureManifest]),
        // A logger of its own: rows beside these read the lines of theirs.
        logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
        adapters: { [fixtureManifest.id]: createFixtureAdapter({ baseUrl: simulatorUrl }) },
        credentials: ledgerCredentials(db.pool("worker")),
        intervalMs: 600_000,
      });
      return { tick, sent };
    },
  };
}

export type Backlog = Awaited<ReturnType<typeof openBacklog>>;
