import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFsDriver } from "../../../src/storage/fs-driver.js";
import {
  bearer,
  dataOf,
  errorOf,
  idem,
  type Minted,
  mintKey,
  send,
  startWorld,
  type World,
} from "../../support/public-posts-world.js";

// A key uploads a file the way the web composer does: register (a signed link, so no stored answer), the bytes, and
// complete (a stored answer).
let w: World;
let dir: string;
let writer: Minted;
const storage = () => createFsDriver(dir);
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-public-media-"));
  w = await startWorld({ storage: createFsDriver(dir) });
  writer = await mintKey(w, ["drafts:create"]);
}, 120_000);
afterAll(async () => {
  await w.fx.close();
  await rm(dir, { recursive: true, force: true });
});

const media = (rest = "") => `/api/v1/workspaces/${w.ws}/media${rest}`;
const hexOf = (text: string) => createHash("sha256").update(text).digest("hex");
const registerBody = (text: string) => ({
  file_name: "photo.png",
  mime: "image/png",
  byte_size: Buffer.byteLength(text),
  sha256: hexOf(text),
});
const register = (text: string, key = writer.key, headers: Record<string, string> = idem()) =>
  send(w, "POST", media(), { headers: { ...bearer(key), ...headers }, body: registerBody(text) });
const complete = (id: string, headers: Record<string, string>, key = writer.key) =>
  send(w, "POST", media(`/${id}/complete`), { headers: { ...bearer(key), ...headers } });
// The bytes arrive in storage as a raw-body upload would leave them.
const store = (id: string, text: string) =>
  storage().put(`ws/${w.ws}/${id}/1/original`, new Blob([text]).stream(), 1024, { ifAbsent: true });

describe("registering a file", () => {
  it("answers 201 with the id and a link under this server, and the asset is the key's", async () => {
    const answer = await register("register-1");
    const data = await dataOf(answer);
    expect([answer.status, data.duplicate, typeof data.url]).toEqual([201, false, "string"]);
    expect(data.headers).toEqual({ "content-type": "application/octet-stream" });
    const rows = await w.fx.admin((client) =>
      client.query("SELECT created_by FROM app.media_assets WHERE id = $1", [data.id]),
    );
    expect(rows.rows.map((row) => row.created_by)).toEqual([writer.id]);
  });

  it("keeps no answer: a repeat of the key answers 409 idempotency_key_consumed and registers nothing more", async () => {
    const headers = idem();
    const first = await register("register-2", writer.key, headers);
    const again = await register("register-2", writer.key, headers);
    const made = await w.fx.admin((client) =>
      client.query("SELECT count(*)::int AS n FROM app.media_assets WHERE created_by = $1", [writer.id]),
    );
    expect([first.status, again.status, (await errorOf(again))?.details?.reason]).toEqual([
      201,
      409,
      "idempotency_key_consumed",
    ]);
    expect(made.rows[0].n).toBe(2);
  });

  it("answers a large file with a part size and no link", async () => {
    const answer = await send(w, "POST", media(), {
      headers: { ...bearer(writer.key), ...idem() },
      body: { ...registerBody("large"), byte_size: 80 * 1024 * 1024, mime: "video/mp4" },
    });
    const data = await dataOf(answer);
    expect([answer.status, data.url, typeof data.part_size]).toEqual([201, undefined, "number"]);
  });
});

const put = (url: string, text: string, key = writer.key, declared = Buffer.byteLength(text)) =>
  w.fx.app.request(
    url,
    {
      method: "PUT",
      headers: {
        ...bearer(key),
        "content-type": "application/octet-stream",
        "content-length": String(declared),
      },
      body: text,
    },
    { incoming: { socket: { remoteAddress: "198.51.100.77" } } },
  );

describe("sending the bytes by raw body", () => {
  it("takes the body from a key with no Idempotency-Key, and the upload then completes", async () => {
    const registered = await dataOf(await register("raw-1"));
    const sent = await put(String(registered.url), "raw-1");
    const done = await complete(String(registered.id), idem());
    expect([sent.status, await dataOf(sent), done.status]).toEqual([200, { id: registered.id }, 200]);
  });

  it("refuses a key without drafts:create before the first byte is stored", async () => {
    const registered = await dataOf(await register("raw-2"));
    const reader = (await mintKey(w, ["posts:read"])).key;
    const refused = await put(String(registered.url), "raw-2", reader);
    const stored = await storage().head(`ws/${w.ws}/${registered.id}/1/original`);
    expect([refused.status, stored]).toEqual([403, null]);
  });

  it("refuses a body longer than the file declared and stores nothing", async () => {
    const registered = await dataOf(await register("raw-3"));
    const refused = await put(String(registered.url), "raw-3-and-much-more");
    const stored = await storage().head(`ws/${w.ws}/${registered.id}/1/original`);
    expect([refused.status, stored]).toEqual([422, null]);
  });

  it("refuses a body longer than its own content-length and stores nothing", async () => {
    const registered = await dataOf(await register("raw-4"));
    const refused = await put(String(registered.url), "raw-4-and-much-more", writer.key, 5);
    const stored = await storage().head(`ws/${w.ws}/${registered.id}/1/original`);
    expect([refused.status, stored]).toEqual([413, null]);
  });
});

describe("a file sent in parts", () => {
  const large = async () => {
    const answer = await send(w, "POST", media(), {
      headers: { ...bearer(writer.key), ...idem() },
      body: { ...registerBody("parts"), byte_size: 80 * 1024 * 1024, mime: "video/mp4" },
    });
    return String((await dataOf(answer)).id);
  };

  it("lists its held parts and gives a link for each asked part", async () => {
    const id = await large();
    const asked = await send(w, "POST", media(`/${id}/parts`), {
      headers: bearer(writer.key),
      body: { parts: [{ number: 1, sha256: hexOf("part") }] },
    });
    const held = await send(w, "GET", media(`/${id}/parts`), { headers: bearer(writer.key) });
    expect([asked.status, (await dataOf(asked)).parts, held.status, (await dataOf(held)).part_count]).toEqual(
      [
        200,
        [
          {
            number: 1,
            url: `/api/v1/workspaces/${w.ws}/media/${id}/parts/1`,
            headers: { "content-type": "application/octet-stream" },
          },
        ],
        200,
        5,
      ],
    );
  });

  it("takes a part by raw body from a key, and refuses one of the wrong length or without the scope", async () => {
    const id = await large();
    const url = `/api/v1/workspaces/${w.ws}/media/${id}/parts/1`;
    const reader = (await mintKey(w, ["posts:read"])).key;
    const [short, unscoped] = [await put(url, "short"), await put(url, "short", reader)];
    expect([short.status, (await errorOf(short))?.details?.reason, unscoped.status]).toEqual([
      422,
      "part_length",
      403,
    ]);
  });
});

describe("completing an upload", () => {
  it("answers 200 with the id, and a repeat of the key replays that answer", async () => {
    const registered = await dataOf(await register("complete-1"));
    await store(String(registered.id), "complete-1");
    const headers = idem();
    const done = await complete(String(registered.id), headers);
    const replay = await complete(String(registered.id), headers);
    expect([done.status, replay.status]).toEqual([200, 200]);
    expect(await dataOf(done)).toEqual({ id: registered.id, duplicate: false });
    expect(await dataOf(replay)).toEqual(await dataOf(done));
  });

  it("a file the workspace already has is answered as that file, once per key", async () => {
    const first = await dataOf(await register("complete-2"));
    await store(String(first.id), "complete-2");
    await complete(String(first.id), idem());
    await w.fx.admin((client) =>
      client.query("UPDATE app.media_assets SET state = 'ready' WHERE id = $1", [first.id]),
    );
    const headers = idem();
    const again = await register("complete-2", writer.key, headers);
    const repeat = await register("complete-2", writer.key, headers);
    expect([again.status, await dataOf(again)]).toEqual([201, { id: first.id, duplicate: true }]);
    expect(repeat.status).toBe(409);
  });

  it("answers 404 for a medium that does not exist", async () => {
    expect((await complete(randomUUID(), idem())).status).toBe(404);
  });
});
