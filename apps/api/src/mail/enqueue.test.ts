import { open, SealedSecret, type StoredSecret } from "@shoutory/core/crypto";
import { EnvKeyProvider } from "@shoutory/core/keys";
import type { AppPool } from "@shoutory/db/pool";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { emailLinkAad, enqueueMail } from "./enqueue.js";

const deps = {
  keys: new EnvKeyProvider({
    SHOUTORY_ACTIVE_KEY_ID: "k1",
    SHOUTORY_KEK_K1: Buffer.alloc(32, 1).toString("base64"),
  }),
  pepper: new SealedSecret("enqueue-unit-pepper-0123456789abcdef"),
};
const valid = {
  workspaceId: null,
  recipient: "unit-1@example.test",
  template: "verify_email",
  locale: "en",
  vars: {},
  link: "https://app.example.test/auth/verify#token=unit-1",
} as const;

// A refusal must happen before the database is touched, so any use fails.
function countingPool(): { pool: AppPool; calls: () => number } {
  let seen = 0;
  const pool = {
    query: () => {
      seen += 1;
      throw new Error("pool used");
    },
  } as unknown as AppPool;
  return { pool, calls: () => seen };
}

describe("enqueueMail refuses before it touches the database", () => {
  it.each([
    ["an unknown template", { template: "welcome" }],
    ["a var the template does not declare", { vars: { token: "x" } }],
    ["a recipient that is not an address", { recipient: "not-an-address" }],
    ["a link over the bound", { link: `https://app.example.test/${"a".repeat(3000)}` }],
    ["a field that is not part of a mail", { sendNow: true }],
  ])("%s", async (_name, change) => {
    const { pool, calls } = countingPool();
    await expect(enqueueMail(pool, { ...valid, ...change } as never, deps)).rejects.toBeInstanceOf(ZodError);
    expect(calls()).toBe(0);
  });

  it("a valid mail does reach the pool, so the counter above can fail", async () => {
    const { pool, calls } = countingPool();
    await expect(enqueueMail(pool, valid, deps)).rejects.toThrow("pool used");
    expect(calls()).toBe(1);
  });
});

describe("enqueueMail ids", () => {
  it("an upper-case workspace is stored lower-case and the link opens under that AAD", async () => {
    const id = "0194a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
    const workspace = "11111111-AAAA-7111-8111-111111111111";
    const writes: unknown[][] = [];
    const db = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("uuidv7")) return { rows: [{ id }] };
        writes.push(params);
        return { rows: [] };
      },
    };
    await enqueueMail(db, { ...valid, workspaceId: workspace }, deps);
    const sent = (writes[0] ?? []) as (string | Buffer)[];
    expect(sent.slice(0, 2)).toEqual([id, workspace.toLowerCase()]);
    const stored: StoredSecret = {
      ciphertext: sent[6] as Buffer,
      iv: sent[7] as Buffer,
      tag: sent[8] as Buffer,
      wrapIv: sent[9] as Buffer,
      wrapTag: sent[10] as Buffer,
      wrappedDek: sent[11] as Buffer,
      keyId: sent[12] as string,
      formatVersion: sent[13] as unknown as number,
    };
    const aad = emailLinkAad(id, workspace.toLowerCase(), 0);
    expect(open(stored, aad, deps.keys).expose()).toBe(valid.link);
  });
});
