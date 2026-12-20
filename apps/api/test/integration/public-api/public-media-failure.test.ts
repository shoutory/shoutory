import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StorageError } from "@shoutory/core/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "../../../src/storage/fs-driver.js";
import type { S3Multipart } from "../../../src/storage/s3-driver.js";
import {
  bearer,
  errorOf,
  idem,
  type Minted,
  mintKey,
  send,
  startWorld,
  type World,
} from "../../support/public-posts-world.js";

// Storage refuses to start the multipart upload of a large file. The asset made for it is retired, and the key is held
// until its lease ends, since the register write had committed; a client retries with a new key.
let w: World;
let dir: string;
let writer: Minted;
const failing = {
  createUpload: () => Promise.reject(new StorageError("failed")),
} as unknown as S3Multipart;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-public-media-failure-"));
  w = await startWorld({ storage: createFsDriver(dir), multipart: failing });
  writer = await mintKey(w, ["drafts:create"]);
}, 120_000);
afterAll(async () => {
  await w.fx.close();
  await rm(dir, { recursive: true, force: true });
});

const register = (headers: Record<string, string>) =>
  send(w, "POST", `/api/v1/workspaces/${w.ws}/media`, {
    headers: { ...bearer(writer.key), ...headers },
    body: {
      file_name: "clip.mp4",
      mime: "video/mp4",
      byte_size: 80 * 1024 * 1024,
      sha256: createHash("sha256").update("clip").digest("hex"),
    },
  });
const assetStates = () =>
  w.fx.admin(async (client) =>
    (await client.query("SELECT state FROM app.media_assets WHERE created_by = $1", [writer.id])).rows.map(
      (row) => row.state,
    ),
  );

describe("a storage failure on the register of a large file", () => {
  it("answers a storage failure, retires the asset, and holds the key so a repeat does not register again", async () => {
    const headers = idem();
    const first = await register(headers);
    const again = await register(headers);
    expect([first.status >= 500, await assetStates()]).toEqual([true, ["deleted"]]);
    expect(again.status).toBe(409);
    expect((await errorOf(again))?.code).toBe("conflict");
  });

  it("lets a new key try again, which fails the same way and retires its own asset", async () => {
    const retry = await register(idem());
    expect([retry.status >= 500, await assetStates()]).toEqual([true, ["deleted", "deleted"]]);
  });
});
