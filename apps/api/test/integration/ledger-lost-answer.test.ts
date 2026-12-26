import { createAppPool } from "@shoutory/db/pool";
import { describe, expect, it } from "vitest";
import { runTurn } from "../../src/jobs/ledger/turn.js";
import { createLogger } from "../../src/logging/logger.js";
import { cuttable } from "../support/cut-link.js";
import {
  type Env,
  isCommit,
  makeEnv,
  opOf,
  plant,
  queueOf,
  READ_BACK_ONLY,
  rows,
  takeBack,
  useDispatchEnv,
  workerPool,
} from "../support/ledger-dispatch-env.js";

useDispatchEnv();

// What happens between the provider's "created" and the moment the database is reachable again.
const OUTAGES: [string, (e: Env, id: string) => Promise<void>][] = [
  ["comes back while the worker still holds the lease", async () => undefined],
  ["comes back after the lease was taken from the worker", async (e, id) => takeBack(id, e.sweepNow)],
];

async function sendThroughOutage(e: Env, id: string, meanwhile: (e: Env, id: string) => Promise<void>) {
  const lines: string[] = [];
  const logger = createLogger({ secrets: [], stream: { write: (line: string) => void lines.push(line) } });
  const link = await cuttable(String(workerPool().options.connectionString));
  const pool = createAppPool(link.url, () => undefined);
  let mend: NodeJS.Timeout | undefined;
  const send: typeof fetch = async (input, init) => {
    const answer = await fetch(input, init);
    if (isCommit(String(input), init?.method ?? "GET")) {
      link.cut();
      await meanwhile(e, id);
      mend = setTimeout(link.mend, 1500);
    }
    return answer;
  };
  try {
    await runTurn({
      pool,
      logger,
      registry: e.registry,
      adapters: e.adapters,
      fetchFor: () => send,
      credentials: e.credentials,
      queue: e.queueName,
      owner: "owner-cut",
      closing: new AbortController().signal,
      boss: queueOf(),
    });
    return lines;
  } finally {
    clearTimeout(mend);
    await pool.end();
    await link.close();
  }
}

describe("an accepted answer when the database is away (floor)", () => {
  it.each(OUTAGES)(
    "is kept and the post is published once: the database %s",
    async (_name, meanwhile) => {
      const e = await makeEnv({ manifest: READ_BACK_ONLY });
      try {
        const id = await plant(e);

        const lines = await sendThroughOutage(e, id, meanwhile);

        const remote = e.sim.stored()[0]?.externalId;
        expect(await opOf(id)).toMatchObject({ state: "published" });
        expect((await rows("SELECT external_id FROM app.operations WHERE id = $1", [id]))[0]).toEqual({
          external_id: remote,
        });
        // The operator can find the operation that was held up, and the post it made if the process stops first.
        expect(lines.some((line) => line.includes(id) && line.includes(String(remote)))).toBe(true);
        await e.tick();
        await e.turn();
        expect(e.sim.effects()).toBe(1);
      } finally {
        await e.close();
      }
    },
    60_000,
  );
});
