import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type SdkWorld, startSdkWorld } from "../../support/sdk-world.js";

const root = fileURLToPath(new URL("../../../../..", import.meta.url));

let sdk: SdkWorld;
beforeAll(async () => {
  // Compiled, so that the run is of the source as it is now.
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-b", "packages/sdk-node"], {
    cwd: root,
  });
  sdk = await startSdkWorld();
}, 180_000);
afterAll(async () => {
  await sdk?.close();
});

// Without blocking the event loop: the server the program calls runs in this process.
function flow(): Promise<{ exit: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "apps/api/test/support/sdk-node-flow.mjs")], {
      env: {
        ...process.env,
        SHOUTORY_SERVER: sdk.origin,
        SHOUTORY_API_KEY: sdk.key,
        SHOUTORY_WORKSPACE: sdk.w.ws,
        SHOUTORY_CHANNEL: sdk.w.channel,
      },
    });
    const out = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => {
      out.stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      out.stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (exit) => resolve({ exit, ...out }));
  });
}

describe("the Node client against a listening server", () => {
  it("creates a post, schedules it and reads its status", async () => {
    const ran = await flow();
    expect(ran.exit, ran.stderr).toBe(0);
    const told = JSON.parse(ran.stdout) as { post: string; outcome: string; state: string };
    expect([told.outcome, told.state]).toEqual(["scheduled", "scheduled"]);
    const kept = await sdk.w.fx.admin((a) =>
      a.query("SELECT status FROM app.posts WHERE id = $1", [told.post]),
    );
    expect(kept.rows[0]?.status).toBe("scheduled");
  }, 120_000);
});
