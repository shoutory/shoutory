import pg from "pg";
import { traceUnlistenedErrors } from "../../src/testing/pg-error-trace.js";

// Runs before every integration test file: a pg client or pool that emits an error nobody listens for is reported with the
// stack of where it was made.
traceUnlistenedErrors([
  [pg.Client, "connectionParameters"],
  [pg.Pool, "options"],
]);
