import { defineConfig } from "@playwright/test";
import { APP_HOST } from "../fixtures/simulators-plan";
import { routeAppNameToLoopback } from "../support/lookup-probe";

// The spec speaks to the app over HTTP alone, so there is no browser, and it starts its own stack.
routeAppNameToLoopback(APP_HOST);

export default defineConfig({
  testDir: ".",
  workers: 1,
  forbidOnly: true,
  retries: 0,
  // One test builds this checkout's image, starts the published release and waits for the worker to send posts.
  timeout: 900_000,
  expect: { timeout: 150_000 },
  reporter: [["list"]],
});
