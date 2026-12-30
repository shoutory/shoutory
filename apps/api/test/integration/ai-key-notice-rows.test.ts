import { aiKeyAad } from "@shoutory/core/ai/key-aad";
import { seal } from "@shoutory/core/crypto";
import { withTenant } from "@shoutory/db/context";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sealedParams } from "../../src/channels/credentials.js";
import { ask, workspaceAi } from "../support/ai-world.js";
import {
  type Desk,
  freshDesk,
  KEY,
  run,
  startWritingWorld,
  type WritingWorld,
} from "../support/ai-writing-world.js";
import { keys } from "./auth/harness.js";

// What is remembered about a refused key, and what ends it.
let w: WritingWorld;
beforeAll(async () => {
  w = await startWritingWorld();
}, 120_000);
beforeEach(() => w.provider.reset());
afterAll(() => w.fx.close());

const told = (desk: Desk) =>
  w.fx.admin(async (client) => {
    const rows = await client.query(
      "SELECT credential_id, generation FROM app.ai_key_notices WHERE workspace_id = $1",
      [desk.ws],
    );
    const sent = await client.query(
      "SELECT payload FROM app.outbox WHERE workspace_id = $1 AND type = 'ai.key_failing'",
      [desk.ws],
    );
    return { rows: rows.rows, events: sent.rows.map((row) => row.payload) };
  });

async function refused(desk: Desk): Promise<void> {
  w.provider.reply.status = 401;
  expect((await run(w, desk)).ok).toBe(false);
}

const raise = (desk: Desk, generation: number) =>
  withTenant(
    w.fx.db.pool("app"),
    {
      organizationId: w.org,
      workspaceIds: [desk.ws],
      writeWorkspaceId: desk.ws,
      principalKind: "user",
      principalId: desk.editor.id,
    },
    (tx) => tx.query("SELECT app.ai_key_failing($1, $2, $3)", [desk.ws, desk.key, generation]),
  );

const replace = async (desk: Desk) => {
  const replaced = await ask(w, w.owner, "PUT", `${workspaceAi(desk.ws)}/keys/${desk.key}`, {
    key: "ai-key-canary-0072",
  });
  expect(replaced.status).toBe(204);
};

/** The same key sealed again, as the change of a master key does it. */
const reseal = async (desk: Desk) => {
  const held = await w.fx.admin(async (client) => {
    const found = await client.query(
      `SELECT c.generation, s.salt FROM app.ai_credentials AS c
         JOIN app.workspace_key_salts AS s ON s.workspace_id = c.workspace_id WHERE c.id = $1`,
      [desk.key],
    );
    return found.rows[0] as { generation: number; salt: Buffer };
  });
  const aad = aiKeyAad(desk.ws, desk.key, held.generation + 1);
  const sealed = sealedParams(seal(KEY, aad, keys, held.salt));
  // The definer takes the key id before the format version, unlike `sealedParams`.
  const [version, keyId, iv, ciphertext, tag, wrapIv, wrapTag, dek] = sealed;
  const written = await w.fx.db
    .pool("worker")
    .query("SELECT app.ai_credentials_reseal_write($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS done", [
      desk.key,
      held.generation,
      ciphertext,
      iv,
      tag,
      wrapIv,
      wrapTag,
      dek,
      keyId,
      version,
    ]);
  expect(written.rows).toEqual([{ done: "resealed" }]);
};

const nothingTold = { rows: [], events: [] };

describe("only the key's present generation is told", () => {
  it("says nothing, and no error, of a call that left with a key replaced since", async () => {
    const desk = await freshDesk(w);
    await replace(desk);
    await raise(desk, 1);
    expect(await told(desk)).toEqual(nothingTold);
  });

  it("refuses a generation the key never had", async () => {
    const desk = await freshDesk(w);
    await expect(raise(desk, 2)).rejects.toMatchObject({ code: "42501" });
    expect(await told(desk)).toEqual(nothingTold);
  });

  it("does not tell again a key that was told and then sealed again", async () => {
    const desk = await freshDesk(w);
    await refused(desk);
    await reseal(desk);
    await refused(desk);
    const after = await told(desk);
    expect(after.rows).toEqual([{ credential_id: desk.key, generation: 2 }]);
    expect(after.events).toHaveLength(1);
  });

  it("tells once a key that was sealed again before it was ever refused", async () => {
    const desk = await freshDesk(w);
    await reseal(desk);
    await refused(desk);
    const after = await told(desk);
    expect(after.rows).toEqual([{ credential_id: desk.key, generation: 2 }]);
    expect(after.events).toHaveLength(1);
  });
});

describe("what is remembered about a refused key", () => {
  it("names the key and the generation that was refused, and the event carries only the key's id", async () => {
    const desk = await freshDesk(w);
    await refused(desk);
    expect(await told(desk)).toEqual({
      rows: [{ credential_id: desk.key, generation: 1 }],
      events: [{ credential_id: desk.key }],
    });
  });

  it("writes nothing for a generation older than the one told", async () => {
    const desk = await freshDesk(w);
    const replaced = await ask(w, w.owner, "PUT", `${workspaceAi(desk.ws)}/keys/${desk.key}`, {
      key: "ai-key-canary-0072",
    });
    expect(replaced.status).toBe(204);
    await refused(desk);
    await raise(desk, 1);
    const after = await told(desk);
    expect(after.rows).toEqual([{ credential_id: desk.key, generation: 2 }]);
    expect(after.events).toHaveLength(1);
  });

  it("goes when the key is removed", async () => {
    const desk = await freshDesk(w);
    await refused(desk);
    const removed = await ask(w, w.owner, "DELETE", `${workspaceAi(desk.ws)}/keys/${desk.key}`);
    expect(removed.status).toBe(204);
    expect((await told(desk)).rows).toEqual([]);
  });
});
