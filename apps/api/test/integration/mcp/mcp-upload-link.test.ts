import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scope } from "@shoutory/core/authz/scopes";
import { SealedSecret } from "@shoutory/core/crypto";
import { pepperDigest } from "@shoutory/core/crypto/digest";
import { MAX_UPLOAD_BYTES } from "@shoutory/core/media";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ipSubject } from "../../../src/auth/throttle.js";
import { createFsDriver } from "../../../src/storage/fs-driver.js";
import { png } from "../../support/images.js";
import { call, keyFor, type McpWorld, startMcpWorld, tokenFor } from "../../support/mcp-world.js";
import { PEPPER } from "../auth/harness.js";

let w: McpWorld;
let dir: string;
let writer: string;
let stored = 0;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-mcp-upload-"));
  const fs = createFsDriver(dir);
  // The same driver, counting the objects it was asked to write.
  const counting = Object.create(fs) as typeof fs;
  counting.put = (...args: Parameters<typeof fs.put>) => {
    stored += 1;
    return fs.put(...args);
  };
  w = await startMcpWorld({ storage: counting });
  writer = (await keyFor(w, ["drafts:create"])).key;
}, 120_000);
afterAll(async () => {
  await w.fx.close();
  await rm(dir, { recursive: true, force: true });
});

const NOT_FOUND = { status: 404, code: "not_found" };
interface Link {
  media_id: string;
  upload_url: string;
  expires_at: string;
  method: string;
}
async function link(size: number, type = "image/png", auth = writer, workspace = w.ws): Promise<Link> {
  const answer = await call(w, auth, "create_upload_link", {
    workspace_id: workspace,
    filename: "photo.png",
    content_type: type,
    size_bytes: size,
  });
  expect(
    answer.data,
    `create_upload_link answered ${answer.status} ${answer.body.slice(0, 120)}`,
  ).toBeDefined();
  return answer.data as unknown as Link;
}
const put = (url: string, body: Buffer | string, type = "image/png", peer = "198.51.100.200") =>
  Promise.resolve(
    w.fx.app.request(
      url,
      {
        method: "PUT",
        headers: { "content-type": type, "content-length": String(Buffer.byteLength(body)) },
        body,
      },
      { incoming: { socket: { remoteAddress: peer } } },
    ),
  );
const asset = async (id: string) =>
  (
    await w.fx.admin((c) =>
      c.query("SELECT state, byte_size, encode(sha256, 'hex') AS sha FROM app.media_assets WHERE id = $1", [
        id,
      ]),
    )
  ).rows[0] as { state: string; byte_size: number | null; sha: string | null } | undefined;
const outcome = async (answer: Response) => ({
  status: answer.status,
  code: ((await answer.clone().json()) as { error?: { code?: string } }).error?.code,
});

describe("create_upload_link for a HEIC photo", () => {
  it.each([
    ["photo.png", "image/heic"],
    ["photo.HEIC", "image/jpeg"],
  ])("refuses %s of type %s and says what to send", async (filename, content_type) => {
    const answer = await call(w, writer, "create_upload_link", {
      workspace_id: w.ws,
      filename,
      content_type,
      size_bytes: 10,
    });
    expect(answer.data).toBeUndefined();
    expect(answer.body).toContain("HEIC");
    expect(answer.body).toContain("JPEG");
  });
});

describe("create_upload_link for a file that is no picture or video", () => {
  it.each(["application/pdf", "application/octet-stream"])(
    "refuses the type %s and says what to send",
    async (content_type) => {
      const answer = await call(w, writer, "create_upload_link", {
        workspace_id: w.ws,
        filename: "file.bin",
        content_type,
        size_bytes: 10,
      });
      expect(answer.data).toBeUndefined();
      expect([answer.error?.code, answer.error?.next_step]).toEqual([
        "unprocessable",
        expect.stringMatching(/image\/png/),
      ]);
    },
  );
});

describe("create_upload_link", () => {
  it("answers {media_id, upload_url, expires_at, method} with a PUT link of 15 minutes under this server", async () => {
    const made = await link(10);
    expect(Object.keys(made).sort()).toEqual(["expires_at", "media_id", "method", "upload_url"]);
    expect(made.method).toBe("PUT");
    expect(made.upload_url).toMatch(/^https:\/\/app\.example\.test\/api\/v1\/uploads\/[A-Za-z0-9_-]{32,}$/);
    const minutes = (Date.parse(made.expires_at) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15.1);
  });

  it("refuses a declared size over the media limit with too_large and the CLI as the next step", async () => {
    const answer = await call(w, writer, "create_upload_link", {
      workspace_id: w.ws,
      filename: "big.mp4",
      content_type: "video/mp4",
      size_bytes: MAX_UPLOAD_BYTES + 1,
    });
    expect([answer.error?.code, answer.error?.next_step]).toEqual([
      "too_large",
      expect.stringMatching(/cli/i),
    ]);
  });
});

describe("the link, with no credential", () => {
  it("registers the file with the server-computed digest and answers the finished item", async () => {
    const bytes = await png();
    const made = await link(bytes.length);
    const sent = await put(made.upload_url, bytes);
    const row = await asset(made.media_id);
    expect(sent.status).toBe(200);
    expect(row?.sha).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(Number(row?.byte_size)).toBe(bytes.length);
    expect(row?.state).not.toBe("pending_upload");
  });

  it("uploads with a same-origin Origin header, as a page of this server sends it", async () => {
    const bytes = await png();
    const made = await link(bytes.length);
    const sent = await Promise.resolve(
      w.fx.app.request(
        made.upload_url,
        {
          method: "PUT",
          headers: {
            "content-type": "image/png",
            "content-length": String(bytes.length),
            origin: "https://app.example.test",
            "sec-fetch-site": "same-origin",
          },
          body: bytes,
        },
        { incoming: { socket: { remoteAddress: "198.51.100.204" } } },
      ),
    );
    expect(sent.status).toBe(200);
  });

  it("works for a link made with an OAuth token", async () => {
    const token = await tokenFor(w, w.owner, [w.ws], ["drafts:create"]);
    const bytes = await png();
    const made = await link(bytes.length, "image/png", token);
    expect((await put(made.upload_url, bytes)).status).toBe(200);
  });
});

describe("a link that no longer opens", () => {
  it("answers 404 for the link of an upload that was removed, and stores nothing", async () => {
    const bytes = await png();
    const made = await link(bytes.length);
    const removed = await w.fx.request(`/api/v1/workspaces/${w.ws}/media/${made.media_id}`, {
      method: "DELETE",
      headers: { cookie: w.admin.cookie },
    });
    expect(removed.status).toBe(204);
    const before = stored;
    expect([await outcome(await put(made.upload_url, bytes)), stored - before]).toEqual([NOT_FOUND, 0]);
  });

  it("answers a second PUT, an unknown token and a lapsed one with the same 404, and writes nothing", async () => {
    const bytes = await png();
    const used = await link(bytes.length);
    await put(used.upload_url, bytes);
    const lapsed = await link(bytes.length);
    await w.fx.admin((c) =>
      c.query("UPDATE app.media_upload_links SET expires_at = clock_timestamp() - interval '1 minute'"),
    );
    const fresh = await link(bytes.length);
    const answers = [
      await put(used.upload_url, bytes),
      await put(`${fresh.upload_url.slice(0, -4)}AAAA`, bytes),
      await put(lapsed.upload_url, bytes),
    ];
    const seen = await Promise.all(answers.map(outcome));
    expect(seen).toEqual([NOT_FOUND, NOT_FOUND, NOT_FOUND]);
    expect((await asset(lapsed.media_id))?.sha).toBeNull();
  });

  it("answers the same 404 for a link whose caller lost access, and for a link of another workspace's caller", async () => {
    const bytes = await png();
    const key = await keyFor(w, ["drafts:create"], { creator: w.admin });
    const made = await link(bytes.length, "image/png", key.key);
    await w.fx.admin((c) =>
      c.query(
        "UPDATE app.workspace_members SET status = 'suspended' WHERE workspace_id = $1 AND user_id = $2",
        [w.ws, w.admin.id],
      ),
    );
    const refused = await put(made.upload_url, bytes);
    const foreign = await call(w, writer, "create_upload_link", {
      workspace_id: w.other,
      filename: "x.png",
      content_type: "image/png",
      size_bytes: 10,
    });
    expect([await outcome(refused), foreign.error?.code]).toEqual([NOT_FOUND, "not_found"]);
    expect((await asset(made.media_id))?.sha).toBeNull();
  });
});

describe("a link follows the live scopes of who made it", () => {
  const WRITES: Scope[] = ["drafts:create", "posts:read"];
  const made = async (holder: "grant" | "key", scopes: Scope[]) => {
    if (holder === "grant") {
      const token = await tokenFor(w, w.owner, [w.ws], scopes);
      const narrow = "UPDATE app.oauth_workspace_grants SET scopes = $1 WHERE user_id = $2";
      return { auth: token, narrow, id: w.owner.id };
    }
    const key = await keyFor(w, scopes);
    return { auth: key.key, narrow: "UPDATE app.api_keys SET scopes = $1 WHERE id = $2", id: key.id };
  };

  it.each<["grant" | "key", string, Scope[] | undefined, number]>([
    ["grant", "is unchanged", undefined, 200],
    ["key", "is unchanged", undefined, 200],
    ["grant", "lost drafts:create", ["posts:read"], 404],
    ["key", "lost drafts:create", ["posts:read"], 404],
    ["grant", "now implies drafts:create through posts:create", ["posts:create"], 200],
  ])("a link of a %s that %s: held after %j, answers %i", async (holder, _what, after, status) => {
    const bytes = await png();
    const { auth, narrow, id } = await made(holder, WRITES);
    const opened = await link(bytes.length, "image/png", auth);
    if (after) await w.fx.admin((c) => c.query(narrow, [after, id]));
    const before = stored;
    const answer = await put(opened.upload_url, bytes);
    expect([answer.status, stored > before]).toEqual([status, status === 200]);
  });
});

describe("the bytes of the link", () => {
  it("cuts a body over the declared size and refuses it, leaving the item unfinished", async () => {
    const bytes = await png();
    const made = await link(bytes.length);
    const sent = await put(made.upload_url, Buffer.concat([bytes, Buffer.alloc(64)]));
    expect(sent.status).toBe(413);
    expect((await asset(made.media_id))?.sha).toBeNull();
  });

  it("refuses a body shorter than the file the link was made for and stores nothing; a new link takes the whole file", async () => {
    const bytes = await png();
    const made = await link(bytes.length);
    const before = stored;
    const sent = await put(made.upload_url, bytes.subarray(0, bytes.length - 10));
    expect([await outcome(sent), stored - before]).toEqual([
      { status: 422, code: "unprocessable_content" },
      0,
    ]);
    expect((await asset(made.media_id))?.sha).toBeNull();
    const again = await link(bytes.length);
    expect((await put(again.upload_url, bytes)).status).toBe(200);
  });
});

describe("a refusal after the link is taken", () => {
  it.each([
    ["longer than the link was made for", 413, (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(64)])],
    ["shorter than the link was made for", 422, (bytes: Buffer) => bytes.subarray(0, bytes.length - 10)],
    ["of another type", 415, (bytes: Buffer) => Buffer.alloc(bytes.length, "a")],
  ])(
    "a body %s answers %i, saying the link is spent and to ask for a new one",
    async (_what, status, sent) => {
      const bytes = await png();
      const made = await link(bytes.length);
      const answer = await put(made.upload_url, sent(bytes));
      const body = (await answer.json()) as { error: { details?: Record<string, unknown> } };
      expect([answer.status, body.error.details]).toEqual([
        status,
        expect.objectContaining({ link: "spent", next_step: expect.stringMatching(/new upload link/) }),
      ]);
      expect((await put(made.upload_url, bytes)).status).toBe(404);
    },
  );
});

describe("the type of the bytes of the link", () => {
  it("refuses bytes that are not the declared type, and a link spent on them is spent", async () => {
    const bytes = Buffer.from("this is plain text, not a picture at all");
    const made = await link(bytes.length);
    const sent = await put(made.upload_url, bytes);
    const retry = await put(made.upload_url, await png());
    expect(sent.status).toBe(415);
    expect((await asset(made.media_id))?.sha).toBeNull();
    expect(retry.status).toBe(404);
  });

  it("looks at the first bytes before it stores anything, so a wrong type is never written", async () => {
    const bytes = Buffer.from("this is plain text, not a picture at all");
    const made = await link(bytes.length);
    const before = stored;
    const sent = await put(made.upload_url, bytes);
    expect([sent.status, stored - before]).toEqual([415, 0]);
  });
});

describe("a sender that stops sending", () => {
  it.each([
    ["ends the stream", () => undefined],
    ["never settles", () => new Promise<void>(() => undefined)],
  ])(
    "is given up on, its body is cancelled and nothing is kept, when the cancel %s",
    async (_how, ending) => {
      const bytes = await png();
      const made = await link(bytes.length + 100);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let stalled: () => void = () => undefined;
        const reached = new Promise<void>((resolve) => {
          stalled = resolve;
        });
        let cancelled = false;
        const kept = stored;
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(new Uint8Array(bytes)),
          pull: () => {
            stalled();
            return new Promise<void>(() => undefined);
          },
          cancel: () => {
            cancelled = true;
            return ending();
          },
        });
        const sending = Promise.resolve(
          w.fx.app.request(
            made.upload_url,
            {
              method: "PUT",
              headers: { "content-type": "image/png", "content-length": String(bytes.length + 100) },
              body,
              duplex: "half",
            } as RequestInit,
            { incoming: { socket: { remoteAddress: "198.51.100.203" } } },
          ),
        );
        await reached;
        await vi.advanceTimersByTimeAsync(60_000);
        const answer = await sending;
        expect([answer.status, (await asset(made.media_id))?.sha, cancelled, stored - kept]).toEqual([
          400,
          null,
          true,
          0,
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("the unauthenticated route", () => {
  it("is never consumed by a GET or a HEAD", async () => {
    const bytes = await png();
    const made = await link(bytes.length);
    const read = await Promise.resolve(
      w.fx.app.request(
        made.upload_url,
        { method: "GET" },
        { incoming: { socket: { remoteAddress: "198.51.100.201" } } },
      ),
    );
    const head = await Promise.resolve(
      w.fx.app.request(
        made.upload_url,
        { method: "HEAD" },
        { incoming: { socket: { remoteAddress: "198.51.100.201" } } },
      ),
    );
    const page = `/uploads/${made.upload_url.split("/").pop()}`;
    expect([read.status, read.headers.get("location")]).toEqual([303, page]);
    expect([head.status, head.headers.get("location")]).toEqual([303, page]);
    expect((await put(made.upload_url, bytes)).status).toBe(200);
  });

  it("spends the ip bucket of the sender, with no cookie, no CSRF header and no credential needed", async () => {
    const bytes = await png();
    const made = await link(bytes.length);
    const peer = "198.51.100.202";
    await w.fx.admin((c) =>
      c.query(
        `INSERT INTO app.rate_buckets (scope, key, tokens, refilled_at) VALUES ('ip', $1, 0, clock_timestamp() + interval '1 hour')
         ON CONFLICT ON CONSTRAINT rate_buckets_pkey DO UPDATE SET tokens = 0, refilled_at = EXCLUDED.refilled_at`,
        [pepperDigest(new SealedSecret(PEPPER), "ip", ipSubject(peer))],
      ),
    );
    const limited = await put(made.upload_url, bytes, "image/png", peer);
    expect(limited.status).toBe(429);
  });
});

describe("what the link leaves behind", () => {
  it("never writes the link token to a log, and the access log names the route template", async () => {
    const bytes = await png();
    const made = await link(bytes.length);
    await put(made.upload_url, bytes);
    const token = made.upload_url.split("/").pop() as string;
    const rows = await w.fx.admin((c) =>
      c.query(
        `SELECT row_to_json(l)::text AS line FROM app.api_request_log AS l
         UNION ALL SELECT row_to_json(i)::text FROM app.api_request_log_instance AS i`,
      ),
    );
    const text = w.fx.logged.join("\n") + rows.rows.map((row) => row.line).join("\n");
    expect(text).not.toContain(token);
    expect(text).toContain("/api/v1/uploads/{token}");
  });

  it("keeps only the HMAC of the token", async () => {
    const made = await link(10);
    const token = made.upload_url.split("/").pop() as string;
    const stored = await w.fx.admin((c) =>
      c.query("SELECT row_to_json(l)::text AS line FROM app.media_upload_links AS l"),
    );
    expect(stored.rows.length).toBeGreaterThan(0);
    expect(stored.rows.map((row) => row.line).join("\n")).not.toContain(token);
  });
});
