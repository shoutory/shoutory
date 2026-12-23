import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type SdkWorld, startSdkWorld } from "../support/sdk-world.js";
import { python, root, run } from "./python.js";

let sdk: SdkWorld;
beforeAll(async () => {
  sdk = await startSdkWorld();
}, 180_000);
afterAll(async () => {
  await sdk?.close();
});

describe("the Python client against a listening server", () => {
  it("creates a post, schedules it and reads its status", async () => {
    const ran = await run(python(), ["apps/api/test/sdk/flow.py"], {
      PYTHONPATH: join(root, "packages/sdk-python/src"),
      SHOUTORY_SERVER: sdk.origin,
      SHOUTORY_API_KEY: sdk.key,
      SHOUTORY_WORKSPACE: sdk.w.ws,
      SHOUTORY_CHANNEL: sdk.w.channel,
    });
    expect(ran.exit, ran.stderr).toBe(0);
    const told = JSON.parse(ran.stdout) as { post: string; outcome: string; state: string };
    expect([told.outcome, told.state]).toEqual(["scheduled", "scheduled"]);
    const kept = await sdk.w.fx.admin((a) =>
      a.query("SELECT status FROM app.posts WHERE id = $1", [told.post]),
    );
    expect(kept.rows[0]?.status).toBe("scheduled");
  }, 120_000);
});
