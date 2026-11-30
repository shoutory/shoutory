import { createAppPool } from "@shoutory/db/pool";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { createEventHub, type EventHub } from "../../src/realtime/hub.js";
import { seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The one reader of a process: rows that never match (a type of outbox row the calendar does not follow) are read once and
// not again, because a page that comes back short moves the cursor to the visibility horizon it was read at.
let fx: Fixture;
let hub: EventHub;
let pool: ReturnType<typeof createAppPool>;
let ws: string;
const cursors: string[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Pool = ReturnType<typeof createAppPool>;
const bound = (target: object, key: string | symbol) => {
  const value = Reflect.get(target, key);
  return typeof value === "function" ? value.bind(target) : value;
};

// The pool as the reader sees it, noting the cursor of each read of the outbox.
const watched = (real: Pool): Pool =>
  new Proxy(real, {
    get(target, key) {
      if (key !== "connect") return bound(target, key);
      return async () =>
        new Proxy(await target.connect(), {
          get(client, name) {
            if (name !== "query") return bound(client, name);
            return (text: unknown, params?: unknown[]) => {
              if (typeof text === "string" && text.includes("calendar_events_since"))
                cursors.push(String(params?.[0]));
              return (Reflect.get(client, name) as (...args: unknown[]) => unknown).call(
                client,
                text,
                params,
              );
            };
          },
        });
    },
  });

const unmatched = (count: number) =>
  fx.admin(async (client) =>
    BigInt(
      (
        await client.query(
          `INSERT INTO app.outbox (workspace_id, type, payload)
           SELECT $1, 'media.uploaded', '{}'::jsonb FROM generate_series(1, $2::int) RETURNING xid::text`,
          [ws, count],
        )
      ).rows[0].xid,
    ),
  );

beforeAll(async () => {
  fx = await startFixture();
  ws = await seedWorkspace(fx, await seedOrganization(fx, (await signedUser(fx, "reader-org")).id));
  pool = createAppPool(fx.db.url("app"), () => undefined);
  const quiet = createLogger({ secrets: [], stream: { write: () => undefined } });
  hub = createEventHub({
    pool: watched(pool),
    listenUrl: fx.db.url("app"),
    logger: quiet,
    now: Date.now,
    safetyReadMs: 3_600_000,
  });
  await sleep(1_000);
});
afterAll(async () => {
  await hub.close();
  await pool.end();
  await fx.close();
});

describe("the cursor of the reader", () => {
  it("moves past rows that never match once a short page has been read, so they are not read again", async () => {
    const written = await unmatched(3);
    await sleep(700);
    await unmatched(1);
    await sleep(700);
    expect(cursors.length).toBeGreaterThanOrEqual(3);
    expect(BigInt(cursors.at(-1) as string)).toBeGreaterThanOrEqual(written);
  });
});
