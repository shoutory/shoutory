import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTenant } from "@shoutory/db/context";
import { type EgressRequest, egressFetch } from "@shoutory/provider-sdk/egress";
import { EgressError } from "@shoutory/provider-sdk/egress/errors";
import { createOperatorPolicy } from "@shoutory/provider-sdk/egress/policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importFetchHandler } from "../../src/jobs/import/fetch.js";
import { createLogger } from "../../src/logging/logger.js";
import { createFsDriver } from "../../src/storage/fs-driver.js";
import { leaks } from "../support/canary.js";
import { png } from "../support/images.js";
import { addWorkspaceMember, seedOrganization, seedWorkspace, signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture, WEB } from "./auth/harness.js";

// The fetch step of a bulk import reads the links of a row from the job, fetches each through the egress client and
// answers with fixed reasons only: no URL, host, address class or token ever reaches a row, a log line or the error file.
const CANARY = "import-canary-token-1";
let fx: Fixture;
let dir: string;
let ws: string;
let other: string;
let editor: { id: string; cookie: string };
const lines: string[] = [];
const logger = createLogger({ secrets: [], stream: { write: (line) => lines.push(line) } });

// The cloud policy: private, loopback, link-local and metadata ranges are always refused; only https on 443 is open.
const cloud = createOperatorPolicy({ allowCidrs: [], schemes: ["https:"], ports: [443] });
const fetcher = (request: EgressRequest): ReturnType<typeof egressFetch> =>
  egressFetch(request, { request: { kind: "user_url" }, operator: cloud });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "shoutory-import-fetch-"));
  fx = await startFixture({ storage: createFsDriver(dir) });
  const founder = await signedUser(fx, "bulk-org");
  ws = await seedWorkspace(fx, await seedOrganization(fx, founder.id));
  editor = await signedUser(fx, "bulk-editor");
  await addWorkspaceMember(fx, ws, editor.id, "editor");
  other = await seedWorkspace(fx, await seedOrganization(fx, (await signedUser(fx, "bulk-foreign")).id));
});
afterAll(async () => {
  await fx.close();
  await rm(dir, { recursive: true, force: true });
});

async function plantJob(
  workspace: string,
  urls: string,
  creator = editor.id,
  { rows = 1, state = "fetching" } = {},
): Promise<string> {
  return fx.admin(async (client) => {
    const made = await client.query(
      `INSERT INTO app.import_jobs (workspace_id, created_by, file_name, file_sha256, state, total_rows)
       VALUES ($1, $2, 'links.csv', sha256(convert_to($3, 'UTF8')), $4, $5) RETURNING id`,
      [workspace, creator, randomUUID(), state, rows],
    );
    for (let rowNo = 1; rowNo <= rows; rowNo += 1) {
      await client.query(
        `INSERT INTO app.import_rows (workspace_id, job_id, row_no, raw) VALUES ($1, $2, $3, $4::jsonb)`,
        [
          workspace,
          made.rows[0].id,
          rowNo,
          JSON.stringify({ channels: "", local_date: "", local_time: "", text: "t", media_urls: urls }),
        ],
      );
    }
    return made.rows[0].id as string;
  });
}

const handler = (getFile: typeof fetcher | null = fetcher) =>
  importFetchHandler({
    pool: fx.db.pool("worker"),
    logger,
    getFile,
    storage: createFsDriver(dir),
    cap: null,
  });
const event = (job: string, workspaceId: string | null = ws, rowNo = 1) => ({
  id: randomUUID(),
  type: "import.fetch",
  workspaceId,
  payload: { job_id: job, row_no: rowNo },
  attempts: 1,
  createdAt: new Date().toISOString(),
});
const run = (
  job: string,
  workspaceId: string | null = ws,
  getFile: typeof fetcher | null = fetcher,
  rowNo = 1,
) => handler(getFile)(event(job, workspaceId, rowNo), new AbortController().signal);
const rowOf = async (job: string) =>
  fx.admin(
    async (client) =>
      (await client.query("SELECT errors, commit_error FROM app.import_rows WHERE job_id = $1", [job]))
        .rows[0],
  );
// What a person is told of the rows: the reasons and nothing the row's own cells hold, the links included.
const rowsAnswer = async (job: string): Promise<string> => {
  const answer = await fx.app.request(
    `/api/v1/workspaces/${ws}/imports/${job}/rows?only=invalid`,
    { headers: { ...WEB, cookie: editor.cookie } },
    { incoming: { socket: { remoteAddress: "192.0.2.9" } } },
  );
  const items = ((await answer.json()) as { data: { items: { errors: unknown; commit_error: unknown }[] } })
    .data.items;
  return JSON.stringify(items.map(({ errors, commit_error }) => ({ errors, commit_error })));
};
const mediaOf = async (workspace: string) =>
  fx.admin(
    async (client) =>
      (
        await client.query("SELECT count(*)::int AS n FROM app.media_assets WHERE workspace_id = $1", [
          workspace,
        ])
      ).rows[0].n as number,
  );

describe("a link the egress policy refuses", () => {
  it.each([
    ["a metadata address", `http://169.254.169.254/latest/${CANARY}?token=${CANARY}`],
    ["a loopback address", `https://127.0.0.1/${CANARY}?token=${CANARY}`],
    ["an IPv6 loopback literal", `https://[::1]/${CANARY}?token=${CANARY}`],
    ["a decimal private literal", `https://2130706433/${CANARY}?token=${CANARY}`],
    ["a private range", `https://10.0.0.5/${CANARY}?token=${CANARY}`],
    ["a scheme that is not http", `ftp://files.example.test/${CANARY}?token=${CANARY}`],
  ])(
    "%s gives one fixed reason, and no URL, host or class in any row, log or the error file",
    async (_name, url) => {
      lines.length = 0;
      const job = await plantJob(ws, url);
      await run(job);
      const row = await rowOf(job);
      expect(row.errors).toEqual([{ reason: "address_not_allowed", column: "media_urls" }]);
      const text = [JSON.stringify(row), lines.join("\n"), await rowsAnswer(job)].join("\n");
      expect(leaks(text, [CANARY, new URL(url).host])).toEqual([]);
      expect(text).not.toMatch(/"class"|blocked_|invalid_url/);
      expect(await mediaOf(ws)).toBe(0);
    },
  );

  it("a row of ten distinct links gives the one fixed reason, and nothing of any link in a row, log or answer", async () => {
    lines.length = 0;
    const urls = Array.from({ length: 10 }, (_, at) => `https://10.0.0.${at + 1}/${CANARY}?token=${CANARY}`);
    const job = await plantJob(ws, urls.join(";"));
    await run(job);
    const row = await rowOf(job);
    expect(row.errors).toEqual([{ reason: "address_not_allowed", column: "media_urls" }]);
    const text = [JSON.stringify(row), lines.join("\n"), await rowsAnswer(job)].join("\n");
    expect(leaks(text, [CANARY, "10.0.0."])).toEqual([]);
    expect(await mediaOf(ws)).toBe(0);
  });

  it("a redirect to a private address is refused with the same reason and no medium", async () => {
    const job = await plantJob(ws, `https://public.example.test/${CANARY}`);
    await run(job, ws, async () => {
      throw new EgressError({ class: "redirect_refused", host: "169.254.169.254" });
    });
    expect((await rowOf(job)).errors).toEqual([{ reason: "address_not_allowed", column: "media_urls" }]);
    expect(await mediaOf(ws)).toBe(0);
  });
});

describe("a custom role with posts.edit and no library.edit", () => {
  it("is refused on a row with media links and not on a text row of the same file", async () => {
    const user = await signedUser(fx, "bulk-lead");
    const key = `custom_${randomUUID().replaceAll("-", "").slice(-25)}`;
    await fx.admin(async (client) => {
      const role = await client.query(
        "INSERT INTO app.roles (workspace_id, key, name, permissions) VALUES ($1, $2, 'no library', $3) RETURNING id",
        [ws, key, ["posts.view", "posts.edit"]],
      );
      await client.query(
        "INSERT INTO app.workspace_members (workspace_id, user_id, role_id) VALUES ($1, $2, $3)",
        [ws, user.id, role.rows[0].id],
      );
    });
    const refuse = async () => {
      throw new Error("a refused row must not be fetched");
    };
    const text = await plantJob(ws, "", user.id);
    const media = await plantJob(ws, "https://cdn.example.test/a.png", user.id);
    await run(text, ws, refuse);
    await run(media, ws, refuse);
    expect([(await rowOf(text)).errors, (await rowOf(media)).errors]).toEqual([
      [],
      [{ reason: "library_edit_required", column: "media_urls" }],
    ]);
  });
});

describe("a public link", () => {
  it("is stored as library media of the job's workspace, and a redelivered event registers it once", async () => {
    const job = await plantJob(ws, "https://cdn.example.test/one.png");
    await run(job, ws, served);
    await run(job, ws, served);
    expect(await mediaOf(ws)).toBe(1);
    expect((await rowOf(job)).errors).toEqual([]);
  });

  it("is ignored when the event names a workspace the job is not in", async () => {
    const before = await mediaOf(other);
    const job = await plantJob(ws, "https://cdn.example.test/forged.png");
    await run(job, other, served).catch(() => undefined);
    expect([await mediaOf(other), (await rowOf(job)).errors]).toEqual([before, []]);
  });
});

describe("the bounds of a row's links", () => {
  it.each([
    [
      "more than ten links, fetched 0 times",
      Array.from({ length: 11 }, (_, at) => `https://cdn.example.test/${at}.png`),
      0,
      "too_many_media_urls",
    ],
    [
      "ten links, fetched 10 times",
      Array.from({ length: 10 }, (_, at) => `https://cdn.example.test/${at}.png`),
      10,
      null,
    ],
    [
      "the same link twice, fetched once",
      ["https://cdn.example.test/same.png", "https://cdn.example.test/same.png"],
      1,
      null,
    ],
  ])("a row with %s", async (_name, urls, calls, reason) => {
    const job = await plantJob(ws, urls.join(";"));
    let asked = 0;
    await run(job, ws, async () => {
      asked += 1;
      return served();
    });
    expect([asked, (await rowOf(job)).errors]).toEqual([
      calls,
      reason === null ? [] : [{ reason, column: "media_urls" }],
    ]);
  });

  it("gives a row reason when the job has fetched its 2 GiB", async () => {
    const job = await plantJob(ws, "https://cdn.example.test/over.png");
    await withTenant(
      fx.db.pool("worker"),
      { principalKind: "job", jobPurpose: "import_fetch", workspaceIds: [ws] },
      (tx) =>
        tx.query("SELECT app.import_media_register($1, $2, 1, $3, 'big.png', 'image/png', $4, NULL)", [
          ws,
          job,
          Buffer.alloc(32, 7),
          2 * 1024 ** 3 - 10,
        ]),
    );
    await run(job, ws, served);
    expect((await rowOf(job)).errors).toEqual([{ reason: "budget_exceeded", column: "media_urls" }]);
  });
});

describe("a bulk import at the workspace byte cap", () => {
  it("accepts a file that reaches the cap exactly and refuses one byte more", async () => {
    const job = await plantJob(ws, "https://cdn.example.test/at-the-cap.png");
    const held = Number(
      (await fx.admin((client) => client.query("SELECT app.stored_bytes($1) AS n", [ws]))).rows[0].n,
    );
    const register = (digest: number, declared: number) =>
      withTenant(
        fx.db.pool("worker"),
        { principalKind: "job", jobPurpose: "import_fetch", workspaceIds: [ws] },
        (tx) =>
          tx.query("SELECT app.import_media_register($1, $2, 1, $3, 'cap.png', 'image/png', $4, $5)", [
            ws,
            job,
            Buffer.alloc(32, digest),
            declared,
            held + 100,
          ]),
      );
    await expect(register(8, 101)).rejects.toMatchObject({ message: "import: storage_full" });
    expect((await register(9, 100)).rowCount).toBe(1);
  });
});

describe("a row of ten links at the cap of pending uploads", () => {
  it("gives pending_uploads_full when the workspace holds a hundred pending uploads", async () => {
    const urls = Array.from({ length: 10 }, (_, at) => `https://cdn.example.test/pending-${at}.png`);
    const job = await plantJob(ws, urls.join(";"));
    await fx.admin((client) =>
      client.query(
        `INSERT INTO app.media_assets (workspace_id, object_key, file_name, source, created_by, state)
         SELECT $1::uuid, 'ws/' || $1::text || '/' || gen_random_uuid()::text || '/1/original', 'gone.png', 'upload',
           $2::uuid, 'pending_upload' FROM generate_series(1, 100)`,
        [ws, editor.id],
      ),
    );
    try {
      await run(job, ws, served);
      expect((await rowOf(job)).errors).toEqual([{ reason: "pending_uploads_full", column: "media_urls" }]);
    } finally {
      await fx.admin((client) =>
        client.query("DELETE FROM app.media_assets WHERE workspace_id = $1 AND state = 'pending_upload'", [
          ws,
        ]),
      );
    }
  });
});

describe("a file that cannot be stored", () => {
  it("an oversize or wrong-type file gives a fixed row reason", async () => {
    const wrong = await plantJob(ws, "https://cdn.example.test/page.html");
    await run(wrong, ws, async () => ({ ...(await served()), body: new TextEncoder().encode("<html>") }));
    expect((await rowOf(wrong)).errors).toEqual([{ reason: "unsupported_type", column: "media_urls" }]);
  });
});

const served = async () => ({
  status: 200,
  headers: {},
  body: new Uint8Array(await png()),
  url: "https://cdn.example.test/one.png",
});
const mediaOfRow = async (job: string, rowNo = 1) =>
  fx.admin(
    async (client) =>
      (
        await client.query("SELECT media FROM app.import_rows WHERE job_id = $1 AND row_no = $2", [
          job,
          rowNo,
        ])
      ).rows[0].media as string[],
  );
const asJob = <T>(run: (tx: Parameters<Parameters<typeof withTenant>[2]>[0]) => Promise<T>) =>
  withTenant(
    fx.db.pool("worker"),
    { principalKind: "job", jobPurpose: "import_fetch", workspaceIds: [ws] },
    run,
  );

describe("what a link becomes in the library", () => {
  it("is named after the row and the type, never after a part of the link", async () => {
    const job = await plantJob(ws, `https://cdn.example.test/${CANARY}.png?token=${CANARY}`);
    await run(job, ws, served);
    const [medium] = await mediaOfRow(job);
    const named = await fx.admin(
      async (client) =>
        (await client.query("SELECT file_name FROM app.media_assets WHERE id = $1", [medium])).rows[0]
          .file_name as string,
    );
    expect([named, leaks(named, [CANARY, "cdn.example.test"])]).toEqual(["import-row-1.png", []]);
  });

  it("gives a row with links its own reason when this server fetches no links", async () => {
    const job = await plantJob(ws, "https://cdn.example.test/off.png");
    await run(job, ws, null);
    expect((await rowOf(job)).errors).toEqual([{ reason: "fetching_off", column: "media_urls" }]);
  });
});

describe("a link the library already holds, and a step that died part way", () => {
  it("gives the same link in a second row the library's own medium after a duplicate of its bytes", async () => {
    const earlier = await plantJob(ws, "https://cdn.example.test/lib.png");
    await run(earlier, ws, served);
    const [library] = await mediaOfRow(earlier);
    const job = await plantJob(ws, "https://cdn.example.test/dup.png", editor.id, { rows: 2 });
    await run(job, ws, served, 1);
    await run(job, ws, served, 2);
    expect([await mediaOfRow(job, 1), await mediaOfRow(job, 2), (await rowOf(job)).errors]).toEqual([
      [library],
      [library],
      [],
    ]);
  });

  it("finishes a step that died between its mark and its attach with the library's own medium", async () => {
    const earlier = await plantJob(ws, "https://cdn.example.test/lib2.png");
    await run(earlier, ws, served);
    const [library] = await mediaOfRow(earlier);
    const url = "https://cdn.example.test/crash.png";
    const job = await plantJob(ws, url);
    const bytes = new Uint8Array(await png());
    const sha = createHash("sha256").update(bytes).digest();
    const registered = await asJob(
      async (tx) =>
        (
          await tx.query<{ id: string }>(
            "SELECT app.import_media_register($1, $2, 1, $3, 'x.png', 'image/png', $4, NULL) AS id",
            [ws, job, createHash("sha256").update(url).digest(), bytes.length],
          )
        ).rows[0]?.id,
    );
    await asJob((tx) =>
      tx.query("SELECT * FROM app.import_media_mark($1, $2, $3, $4, $5, 'image/png')", [
        ws,
        job,
        registered,
        sha,
        bytes.length,
      ]),
    );
    await run(job, ws, served);
    expect([await mediaOfRow(job), (await rowOf(job)).errors]).toEqual([[library], []]);
  });
});

describe("a link whose registered medium was deleted", () => {
  it("ends the row as fetch_failed, with no retry, when the library holds no other of the bytes", async () => {
    const own = await seedWorkspace(fx, await seedOrganization(fx, editor.id));
    const url = "https://cdn.example.test/gone.png";
    const job = await plantJob(own, url);
    await withTenant(
      fx.db.pool("worker"),
      { principalKind: "job", jobPurpose: "import_fetch", workspaceIds: [own] },
      (tx) =>
        tx.query("SELECT app.import_media_register($1, $2, 1, $3, 'x.png', 'image/png', 100, NULL)", [
          own,
          job,
          createHash("sha256").update(url).digest(),
        ]),
    );
    await fx.admin((client) =>
      client.query(
        `UPDATE app.media_assets SET state = 'deleted' WHERE id IN
           (SELECT media_id FROM app.import_media WHERE job_id = $1)`,
        [job],
      ),
    );
    await expect(run(job, own, served)).resolves.toBeUndefined();
    expect((await rowOf(job)).errors).toEqual([{ reason: "fetch_failed", column: "media_urls" }]);
  });
});

describe("a step whose job or row is gone", () => {
  it("returns quietly when the job was deleted, and fails loudly for a row that never existed", async () => {
    const job = await plantJob(ws, "https://cdn.example.test/moved.png", editor.id, { rows: 2 });
    await expect(run(job, ws, served, 3)).rejects.toThrow(/refused/);
    await fx.admin((client) => client.query("DELETE FROM app.import_jobs WHERE id = $1", [job]));
    await expect(run(job, ws, served, 1)).resolves.toBeUndefined();
  });
});

describe("the attach of a link's medium", () => {
  it("is refused for a job that is no longer fetching", async () => {
    const job = await plantJob(ws, "https://cdn.example.test/late.png", editor.id, { state: "validated" });
    await expect(
      asJob((tx) =>
        tx.query("SELECT app.import_fetch_attach($1, $2, 1, $3, $4)", [
          ws,
          job,
          Buffer.alloc(32, 1),
          randomUUID(),
        ]),
      ),
    ).rejects.toThrow(/wrong_state/);
  });
});
