import { randomBytes, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { plantAiKey, plantEntry } from "../support/ai-seed.js";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantClient, plantOrganization } from "../support/clients-seed.js";
import { seatIn } from "../support/erasure-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// Two writers of the same AI rows at once: the second waits, then sees what the first did.
const t = approvalDb();

async function tenant(admin: Client, label: string) {
  const { org, owner } = await plantOrganization(admin);
  return { org, owner, ws: await plantClient(admin, org, label) };
}

type Write = [string, unknown[]];

/** Runs `first` as the owner and holds it, then `second`, which must wait for it. */
async function race(a: { org: string; owner: string; ws: string }, first: Write, second: Write) {
  const seat = seatIn(a, a.owner);
  const holder = await openTx(t.pool("app"), seat);
  const resealing = second[0].includes("reseal_write");
  const waiter = await openTx(t.pool(resealing ? "worker" : "app"), resealing ? null : seat);
  const writes = { 1: first, 2: second };
  return holdThenRace(t.rows, holder, waiter, (client, n) => client.query(...writes[n]));
}

const addServer = (org: string, host: string): Write => [
  "SELECT app.ai_host_add($1, $2, 'https', $3, 443, '/v1', $4, $5)",
  [org, randomUUID(), host, requestId(), IP],
];

/** The bytes and the key id of one sealing, as the writes take them after their first arguments. */
const sealedParams = (mark: Buffer) => [
  1,
  "k2",
  randomBytes(12),
  mark,
  ...[16, 12, 16, 48].map((n) => randomBytes(n)),
];

describe("two writers at once", () => {
  it("two adds at 19 servers leave 20: the second is refused", async () => {
    const a = await t.admin((admin) => tenant(admin, "race-cap"));
    for (let at = 1; at <= 19; at += 1) {
      await t.exec(seatIn(a, a.owner), ...addServer(a.org, `s${at}.example.test`));
    }
    const raced = await race(a, addServer(a.org, "s20.example.test"), addServer(a.org, "s21.example.test"));
    expect(raced.secondError).toMatchObject({ code: "53400" });
    const [live] = await t.rows(
      "SELECT count(*)::int AS n FROM app.ai_host_allowlist WHERE organization_id = $1 AND state = 'active'",
      [a.org],
    );
    expect(live).toEqual({ n: 20 });
  });

  it("a save that meets the removal of its server is refused and leaves no key", async () => {
    const { a, entry } = await t.admin(async (admin) => {
      const a = await tenant(admin, "race-save");
      return { a, entry: await plantEntry(admin, a.org, a.owner) };
    });
    const save: Write = [
      `SELECT app.ai_key_create(NULL, $1, $2, 'openai_compatible', $3, 'own', '0001', $4, $5, $6, $7, $8, $9, $10,
         $11, $12, $13)`,
      [a.ws, randomUUID(), entry, ...sealedParams(randomBytes(48)), requestId(), IP],
    ];
    const removal: Write = ["SELECT app.ai_host_remove($1, $2, $3, $4)", [a.org, entry, requestId(), IP]];
    const raced = await race(a, removal, save);
    expect(raced.secondError).toMatchObject({ code: "42501" });
    expect(await t.rows("SELECT 1 FROM app.ai_credentials WHERE host_entry_id = $1", [entry])).toEqual([]);
  });

  it("a reseal that meets a rotate is busy and the new key's bytes stay", async () => {
    const { a, key } = await t.admin(async (admin) => {
      const a = await tenant(admin, "race-reseal");
      const on = { organization: a.org, user: a.owner, scope: "workspace", workspace: a.ws } as const;
      return { a, key: await plantAiKey(admin, on) };
    });
    const [rotated, resealed] = [randomBytes(48), randomBytes(48)];
    const rotate: Write = [
      "SELECT app.ai_key_rotate(NULL, $1, $2, 2, '0002', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
      [a.ws, key, ...sealedParams(rotated), requestId(), IP],
    ];
    const [format, keyId, iv, ...bytes] = sealedParams(resealed);
    const reseal: Write = [
      "SELECT app.ai_credentials_reseal_write($1, 1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [key, bytes[0], iv, ...bytes.slice(1), keyId, format],
    ];
    expect((await race(a, rotate, reseal)).secondError).toBeUndefined();
    const [row] = await t.rows("SELECT generation, key_ciphertext FROM app.ai_credentials WHERE id = $1", [
      key,
    ]);
    expect(row).toEqual({ generation: 2, key_ciphertext: rotated });
  });
});
