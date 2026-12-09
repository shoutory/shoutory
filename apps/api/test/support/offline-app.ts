import { EnvKeyProvider } from "@shoutory/core/keys";
import { createAppPool } from "@shoutory/db/pool";
import { type AppOptions, createApp } from "../../src/app.js";
import { createLogger } from "../../src/logging/logger.js";
import { testAuth } from "./auth.js";

/** The whole app with a pool that is never asked for a connection, for tests that read what it registers. */
export function offlineApp(extra: Partial<AppOptions> = {}) {
  const logger = createLogger({ secrets: [], stream: { write: () => undefined } });
  const pool = createAppPool("postgres://shoutory_app:app-test-secret-1@127.0.0.1:1/none", () => undefined);
  const ring = new EnvKeyProvider({
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
  });
  const publicOrigin = "https://app.example.test";
  return createApp({
    publicOrigin,
    trustedProxies: [],
    pool,
    keys: ring,
    logger,
    auth: testAuth(pool, ring, logger, publicOrigin),
    ...extra,
  });
}
