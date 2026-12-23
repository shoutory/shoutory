import type { ProviderAdapter } from "@shoutory/provider-sdk/adapter";
import { fixtureManifest } from "@shoutory/testkit/fixture-provider/manifest";
import { describe, expect, it } from "vitest";
import {
  admin,
  makeEnv,
  marked,
  opOf,
  plant,
  READ_BACK_ONLY,
  rows,
  useDispatchEnv,
} from "../support/ledger-dispatch-env.js";

useDispatchEnv();

const waitOf = async (id: string) =>
  Number(
    (
      await rows(
        "SELECT extract(epoch FROM next_check_at - clock_timestamp())::float8 AS wait FROM app.operations WHERE id = $1",
        [id],
      )
    )[0]?.wait,
  );

// The row has been claimed this often already; the ledger guard lets a token rise only one claim at a time.
const claimedSoFar = (id: string, token: number) =>
  admin(async (client) => {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("UPDATE app.operations SET fencing_token = $2 WHERE id = $1", [id, token]);
    await client.query("COMMIT");
  });

// An outcome that cannot be read is asked about after 1, 5, 15 and 60 minutes, then every 6 hours. Each claim of the
// row raises its token, so the reads since the send are what the token gained since the committing or polling call.
// [the read, the operation, the token the row holds before this read, the token of a later poll, seconds until the next]
type Wait = [string, "publish" | "edit" | "delete", number, number | undefined, number];
const WAITS: Wait[] = [
  ["the first read of a post", "publish", 1, undefined, 60],
  ["the third read of a post", "publish", 3, undefined, 900],
  ["the third read of an edit", "edit", 3, undefined, 900],
  ["the third read of a delete", "delete", 3, undefined, 900],
  ["the third read after a processing check", "publish", 7, 5, 900],
];

describe("how long an unreadable outcome waits for its next read", () => {
  it.each(WAITS)("%s", async (_name, kind, token, polledAt, seconds) => {
    // A delete that may be sent again is sent again, never read; this one may not.
    const retrySafety = { ...fixtureManifest.retrySafety, delete: "never" };
    const e = await makeEnv(kind === "delete" ? { manifest: { retrySafety } } : {});
    // The fixture network reads no post's source, and without that an edit goes to a person at once.
    const base = e.adapters[e.providerId] as ProviderAdapter;
    e.adapters[e.providerId] = { ...base, readSource: base.readBack.bind(base) };
    try {
      const id = await plant(e, {
        state: "unknown_external_state",
        effect: "possible",
        reconcile: true,
        ...(kind === "publish" ? {} : { action: { kind, externalId: "post-77" } }),
      });
      await marked(id, "post-77");
      if (polledAt !== undefined)
        await rows(
          `INSERT INTO app.operation_attempts (workspace_id, operation_id, attempt_no, step, fencing_token, effect)
           SELECT workspace_id, id, 2, 'poll', $2, 'none' FROM app.operations WHERE id = $1`,
          [id, polledAt],
        );
      await claimedSoFar(id, token);
      e.sim.arm("readBack", { kind: "respond", status: 500 });

      await e.tick();

      expect((await opOf(id)).state).toBe("unknown_external_state");
      expect(Math.round((await waitOf(id)) / 60)).toBe(seconds / 60);
    } finally {
      await e.close();
    }
  });

  it("waits the same after a pass with no id to read, which asks the provider nothing", async () => {
    let asked = 0;
    const e = await makeEnv({
      manifest: { ...READ_BACK_ONLY, readBackMode: "B" },
      before: async () => {
        asked += 1;
      },
    });
    try {
      const id = await plant(e, { state: "unknown_external_state", effect: "possible", reconcile: true });
      await marked(id);
      await claimedSoFar(id, 3);

      await e.tick();

      expect(Math.round((await waitOf(id)) / 60)).toBe(15);
      expect(asked).toBe(0);
    } finally {
      await e.close();
    }
  });
});

// Rows that are read again every minute would fill every pass, and a row behind them would never be read.
describe("rows that cannot be read", () => {
  it("do not keep a readable one from being read once they have been asked a few times", async () => {
    const e = await makeEnv();
    try {
      const unreadable: string[] = [];
      for (let n = 0; n < 10; n++) {
        const id = await plant(e, { state: "unknown_external_state", effect: "possible", reconcile: true });
        await marked(id, `gone-${n}`);
        await claimedSoFar(id, 3);
        e.sim.arm("readBack", { kind: "respond", status: 500 });
        unreadable.push(id);
      }
      // Two passes of five read all ten; then a little over a minute goes by.
      await e.tick();
      await e.tick();
      await rows(
        "UPDATE app.operations SET next_check_at = next_check_at - interval '61 seconds' WHERE id = ANY ($1::uuid[])",
        [unreadable],
      );
      const made = await fetch(`${e.sim.url}/v1/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello dispatch" }),
      });
      const readable = await plant(e, {
        state: "unknown_external_state",
        effect: "possible",
        reconcile: true,
      });
      await marked(readable, ((await made.json()) as { id: string }).id, 120);
      await rows("UPDATE app.operations SET next_check_at = now() WHERE id = $1", [readable]);

      await e.tick();

      expect((await opOf(readable)).state).toBe("published");
    } finally {
      await e.close();
    }
  }, 60_000);
});
