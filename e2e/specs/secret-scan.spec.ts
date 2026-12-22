import { expect, test } from "@playwright/test";
import { scanStack } from "../support/canary";
import { runSecrets } from "../support/publishing";
import { stackRun } from "../support/stack";

// Runs at the end of a shard. The publish journey's own scan stays, but the specs that run after it need this one.
test("no secret of this shard's specs is in a database column or a log, in any of its encodings", async () => {
  const secrets = await runSecrets();
  expect(
    Object.keys(secrets).filter((name) => name.startsWith("mastodon")),
    "a Mastodon token was issued",
  ).not.toEqual([]);
  expect(scanStack(secrets, stackRun)).toEqual({ database: [], logs: [] });
});
