import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { coverWorkspace, uncoverWorkspace } from "../support/approval-seed.js";
import { plantHolderOf } from "../support/custom-roles-seed.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// The security floor of the bulk import: a job has no user principal, so every definer a worker step calls reads the
// creator from the job row and checks the creator's codes again. These tests name the definers the slice adds.
const env = readTestEnv();

let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const rows = (sql: string, params: unknown[] = []) =>
  admin(async (client) => (await client.query(sql, params)).rows);

const seat = (user: string, workspace: string): TenantCtx => ({
  ...asUser(user),
  organizationId: OA,
  workspaceIds: [workspace],
  writeWorkspaceId: workspace,
});
const EDITOR = seat(U.editor, WA);
const worker = (purpose: "import_fetch" | "import_commit", workspace: string): TenantCtx => ({
  principalKind: "job",
  principalId: randomUUID(),
  jobPurpose: purpose as TenantCtx["jobPurpose"],
  workspaceIds: [workspace],
});

interface Answer {
  rows: Record<string, unknown>[];
  error: { code?: string; message?: string } | undefined;
}
async function exec(ctx: TenantCtx, sql: string, params: unknown[] = [], pool = "app"): Promise<Answer> {
  const client = await openTx(db.pool(pool as "app"), ctx);
  try {
    const answer = (await client.query(sql, params)).rows;
    await client.query("COMMIT");
    return { rows: answer, error: undefined };
  } catch (error) {
    return { rows: [], error: error as Answer["error"] };
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const digest = (label: string) => createHash("sha256").update(label).digest();
const STAGE = "SELECT app.import_stage($1, $2, $3, $4::jsonb) AS job";
const REGISTER = "SELECT app.import_media_register($1, $2, $3, $4, $5, $6, $7, $8) AS id";
const COMMIT = "SELECT * FROM app.commit_import($1, $2, $3::jsonb)";
const EDIT = "SELECT app.import_row_edit($1, $2, $3, $4, $5::jsonb)";

let channel = "";
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  channel = randomUUID();
  await rows(
    `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1::uuid, $2, 'import-bulk', 'profile', $1::text, $1::text, 'connected')`,
    [channel, WA],
  );
});
afterAll(() => db.drop());

const rawRows = (count: number) =>
  JSON.stringify(
    Array.from({ length: count }, (_, at) => ({
      row_no: at + 1,
      raw: { channels: channel, local_date: "2031-01-01", local_time: "09:00", text: `row ${at + 1}` },
    })),
  );
// At most ten jobs are open at once, so each stage first removes the jobs older than the latest three.
async function stage(label: string, count: number, ctx: TenantCtx = EDITOR): Promise<string> {
  await rows(
    `DELETE FROM app.import_jobs WHERE workspace_id = $1 AND id NOT IN (
       SELECT id FROM app.import_jobs WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 3)`,
    [WA],
  );
  const made = await exec(ctx, STAGE, [WA, `${label}.csv`, digest(label), rawRows(count)]);
  if (made.error) throw made.error;
  return made.rows[0]?.job as string;
}
const setState = (job: string, state: string) =>
  admin((client) => client.query("UPDATE app.import_jobs SET state = $2 WHERE id = $1", [job, state]));

function item(rowNo: number, label: string, extra: Record<string, unknown> = {}) {
  return {
    row_no: rowNo,
    snapshot: {
      draft: {
        variants: [
          {
            channel_id: channel,
            locale: null,
            post_type: "text",
            text: `row ${rowNo}`,
            parts: [],
            settings: {},
            media: [],
          },
        ],
      },
      label: `${label}-${rowNo}`,
    },
    snapshot_hash: digest(`${label}-${rowNo}`).toString("hex"),
    variants: [
      {
        channel_id: channel,
        due_at: "2031-01-01T09:00:00Z",
        local_due: "2031-01-01T09:00",
        due_tz: "UTC",
        fold: null,
      },
    ],
    media_ids: [],
    label_ids: [],
    campaign_id: null,
    ...extra,
  };
}
const commitAsWorker = (job: string, items: unknown[]) =>
  exec(worker("import_commit", WA), COMMIT, [WA, job, JSON.stringify(items)], "worker");

const args = (job: string, rowNo: number, url: string, size = 1000) => [
  WA,
  job,
  rowNo,
  digest(url),
  "from-link.png",
  "image/png",
  size,
  null,
];

describe("the media register a worker step calls", () => {
  it("registers a fetched medium for the job's creator in the job's workspace", async () => {
    const job = await stage("register-own", 1);
    const made = await exec(
      worker("import_fetch", WA),
      REGISTER,
      args(job, 1, "https://example.test/a.png"),
      "worker",
    );
    expect(made.error).toBeUndefined();
    const [asset] = await rows(
      "SELECT workspace_id, created_by, source FROM app.media_assets WHERE id = $1",
      [made.rows[0]?.id],
    );
    expect(asset).toEqual({ workspace_id: WA, created_by: U.editor, source: "url_import" });
  });

  it("makes nothing for a forged workspace: a job the named workspace does not hold, or a context that does not hold it", async () => {
    const job = await stage("register-forged", 1);
    const before = (await rows("SELECT count(*)::int AS n FROM app.media_assets"))[0]?.n;
    const named = await exec(
      worker("import_fetch", WB),
      REGISTER,
      [WB, job, 1, digest("x"), "x.png", "image/png", 10, null],
      "worker",
    );
    const held = await exec(
      worker("import_fetch", WB),
      REGISTER,
      args(job, 1, "https://example.test/b.png"),
      "worker",
    );
    expect([named.error?.code, held.error?.code]).toEqual(["SH409", "42501"]);
    expect((await rows("SELECT count(*)::int AS n FROM app.media_assets"))[0]?.n).toBe(before);
  });

  it("refuses the same call from the app role of a member, who has no job purpose", async () => {
    const job = await stage("register-member", 1);
    const refused = await exec(EDITOR, REGISTER, args(job, 1, "https://example.test/c.png"));
    expect(refused.error?.code).toBe("42501");
  });
});

describe("the media register of a redelivered event", () => {
  it("registers one medium for a redelivered event and one for the same link in two rows", async () => {
    const job = await stage("register-twice", 2);
    const url = "https://example.test/same.png";
    const first = await exec(worker("import_fetch", WA), REGISTER, args(job, 1, url), "worker");
    const again = await exec(worker("import_fetch", WA), REGISTER, args(job, 1, url), "worker");
    const other = await exec(worker("import_fetch", WA), REGISTER, args(job, 2, url), "worker");
    expect([first.error, again.error, other.error]).toEqual([undefined, undefined, undefined]);
    expect(new Set([first.rows[0]?.id, again.rows[0]?.id, other.rows[0]?.id]).size).toBe(1);
    expect(
      (await rows("SELECT count(*)::int AS n FROM app.media_assets WHERE id = $1", [first.rows[0]?.id]))[0]
        ?.n,
    ).toBe(1);
  });

  it("refuses a creator who lost library.edit, and one who lost posts.edit, with a reason", async () => {
    const lead = await admin((client) =>
      plantHolderOf(client, WA, ["posts.view", "posts.edit", "library.view", "library.edit"], "lost"),
    );
    const job = await stage("register-lost", 1, seat(lead.id, WA));
    await rows("UPDATE app.roles SET permissions = $2 WHERE id = $1", [
      lead.role.id,
      ["posts.view", "posts.edit", "library.view"],
    ]);
    const noLibrary = await exec(
      worker("import_fetch", WA),
      REGISTER,
      args(job, 1, "https://example.test/d.png"),
      "worker",
    );
    expect([noLibrary.error?.code, noLibrary.error?.message]).toEqual([
      "SH422",
      "import: library_edit_required",
    ]);
    await rows("UPDATE app.roles SET permissions = $2 WHERE id = $1", [
      lead.role.id,
      ["posts.view", "library.view", "library.edit"],
    ]);
    const noEdit = await exec(
      worker("import_fetch", WA),
      REGISTER,
      args(job, 1, "https://example.test/e.png"),
      "worker",
    );
    expect([noEdit.error?.code, noEdit.error?.message]).toEqual(["SH422", "import: posts_edit_required"]);
  });
});

describe("the commit a worker step runs", () => {
  it("makes the post of the job's creator and marks a media row of a creator without library.edit", async () => {
    const lead = await admin((client) =>
      plantHolderOf(client, WA, ["posts.view", "posts.edit", "library.view"], "no-lib"),
    );
    const job = await stage("commit-codes", 2, seat(lead.id, WA));
    await setState(job, "committing");
    const medium = randomUUID();
    await rows(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, source, created_by, state, sha256)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'm.png', 'upload', $3::uuid, 'ready',
         sha256(convert_to($1::text, 'UTF8')))`,
      [medium, WA, U.editor],
    );
    const answer = await commitAsWorker(job, [item(1, "codes"), item(2, "codes", { media_ids: [medium] })]);
    expect(answer.error).toBeUndefined();
    const made = await rows(
      `SELECT r.row_no, r.commit_error, p.author_id FROM app.import_rows r
       LEFT JOIN app.posts p ON p.workspace_id = r.workspace_id AND p.id = r.post_id WHERE r.job_id = $1 ORDER BY r.row_no`,
      [job],
    );
    expect(made).toEqual([
      { row_no: 1, commit_error: null, author_id: lead.id },
      { row_no: 2, commit_error: "library_edit_required", author_id: null },
    ]);
  });

  it("marks every row of a creator who lost posts.edit", async () => {
    const lead = await admin((client) => plantHolderOf(client, WA, ["posts.view", "posts.edit"], "no-edit"));
    const job = await stage("commit-no-edit", 1, seat(lead.id, WA));
    await setState(job, "committing");
    await rows("UPDATE app.roles SET permissions = $2 WHERE id = $1", [lead.role.id, ["posts.view"]]);
    expect((await commitAsWorker(job, [item(1, "noedit")])).error).toBeUndefined();
    const [row] = await rows("SELECT post_id, commit_error FROM app.import_rows WHERE job_id = $1", [job]);
    expect(row).toEqual({ post_id: null, commit_error: "posts_edit_required" });
  });
});

const postsOf = async (job: string) =>
  (
    await rows("SELECT count(*)::int AS n FROM app.import_rows WHERE job_id = $1 AND post_id IS NOT NULL", [
      job,
    ])
  )[0]?.n;

describe("a commit that dies and a commit that is delivered twice", () => {
  it("leaves no post and no post_id when the batch fails after post_create, and a retry makes one post per row", async () => {
    const job = await stage("commit-crash", 2);
    await setState(job, "committing");
    const crashed = await commitAsWorker(job, [
      item(1, "crash"),
      { ...item(2, "crash"), error: "made_up_reason" },
    ]);
    expect(crashed.error?.code).toBe("22023");
    expect(await postsOf(job)).toBe(0);
    expect(
      (
        await rows(
          "SELECT count(*)::int AS n FROM app.posts WHERE origin = 'csv' AND id IN (SELECT post_id FROM app.import_rows WHERE job_id = $1)",
          [job],
        )
      )[0]?.n,
    ).toBe(0);
    expect((await commitAsWorker(job, [item(1, "crash"), item(2, "crash")])).error).toBeUndefined();
    expect(await postsOf(job)).toBe(2);
    expect(
      (
        await rows(
          "SELECT count(*)::int AS n FROM app.posts WHERE origin = 'csv' AND author_id = $1 AND id IN (SELECT post_id FROM app.import_rows WHERE job_id = $2)",
          [U.editor, job],
        )
      )[0]?.n,
    ).toBe(2);
  });

  it("changes nothing when a commit event is redelivered to a done job", async () => {
    const job = await stage("commit-done", 1);
    await setState(job, "committing");
    expect((await commitAsWorker(job, [item(1, "done")])).error).toBeUndefined();
    const before = await rows("SELECT state, imported_rows, failed_rows FROM app.import_jobs WHERE id = $1", [
      job,
    ]);
    const again = await commitAsWorker(job, [item(1, "done-again")]);
    expect(again.error).toBeUndefined();
    expect(again.rows[0]).toMatchObject({ job_state: "done", imported: 1 });
    expect(
      await rows("SELECT state, imported_rows, failed_rows FROM app.import_jobs WHERE id = $1", [job]),
    ).toEqual(before);
    expect(await postsOf(job)).toBe(1);
    expect((await rows("SELECT count(*)::int AS n FROM app.posts WHERE origin = 'csv'"))[0]?.n).toBe(
      (await rows("SELECT count(*)::int AS n FROM app.import_rows WHERE post_id IS NOT NULL"))[0]?.n,
    );
  });
});

describe("the commit a worker step retries", () => {
  it("finishes the remaining rows on a retry and makes one post for each", async () => {
    const job = await stage("commit-resume", 3);
    await setState(job, "committing");
    expect((await commitAsWorker(job, [item(1, "resume")])).error).toBeUndefined();
    const retry = await commitAsWorker(job, [item(1, "resume"), item(2, "resume"), item(3, "resume")]);
    expect(retry.rows[0]).toMatchObject({ job_state: "done", imported: 3, failed: 0 });
    expect(
      (
        await rows(
          "SELECT count(*)::int AS n FROM app.import_rows WHERE job_id = $1 AND post_id IS NOT NULL",
          [job],
        )
      )[0]?.n,
    ).toBe(3);
    expect((await commitAsWorker(job, [item(1, "resume")])).rows[0]).toMatchObject({
      job_state: "done",
      imported: 3,
    });
  });

  it("goes back to validated when the sweep finds a committing job with no live event, keeping its posts", async () => {
    const job = await stage("commit-sweep", 2);
    await setState(job, "committing");
    await commitAsWorker(job, [item(1, "sweep")]);
    await rows("UPDATE app.import_jobs SET updated_at = now() - interval '1 hour' WHERE id = $1", [job]);
    await db.pool("worker").query("SELECT app.import_sweep()");
    const [after] = await rows("SELECT state, imported_rows FROM app.import_jobs WHERE id = $1", [job]);
    expect(after).toEqual({ state: "validated", imported_rows: 1 });
  });
});

const T = (day: number) => new Date(Date.UTC(2031, 0, day, 9)).toISOString();
async function plantQueue(): Promise<string> {
  const [queue] = await rows(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'bulk-queue', 'UTC') RETURNING id",
    [WA],
  );
  await rows("INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ($1, $2, $3)", [
    WA,
    queue?.id,
    channel,
  ]);
  return queue?.id as string;
}
const claim = (queue: string, candidates: string[]) => ({ claim: { queue_id: queue, candidates } });
const slotsOf = (jobs: string[]) =>
  rows(
    `SELECT p.queue_slot_at, (SELECT count(*)::int FROM app.queue_slot_claims c WHERE c.post_id = p.id) AS claims
     FROM app.import_rows r JOIN app.posts p ON p.workspace_id = r.workspace_id AND p.id = r.post_id
     WHERE r.job_id = ANY ($1::uuid[]) ORDER BY p.queue_slot_at`,
    [jobs],
  );

describe("two imports on one queue", () => {
  it("never claim one slot, and each claim sets queue_slot_at", async () => {
    const queue = await plantQueue();
    const candidates = [T(10), T(11)];
    const [a, b] = [await stage("race-a", 1), await stage("race-b", 1)];
    await setState(a, "committing");
    await setState(b, "committing");
    const outcome = await holdThenRace(
      rows,
      await openTx(db.pool("worker"), worker("import_commit", WA)),
      await openTx(db.pool("worker"), worker("import_commit", WA)),
      (client, n) =>
        client.query(COMMIT, [
          WA,
          n === 1 ? a : b,
          JSON.stringify([item(1, `race-${n}`, claim(queue, candidates))]),
        ]),
    );
    expect(outcome.secondError).toBeUndefined();
    const slots = await slotsOf([a, b]);
    expect(slots.map((slot) => new Date(slot.queue_slot_at as string).toISOString())).toEqual(candidates);
    expect(slots.map((slot) => slot.claims)).toEqual([1, 1]);
  });
});

describe("a bulk claim", () => {
  it("claims past 100 candidates and 60 days, and submits the post to the covering policy after the claim", async () => {
    const queue = await plantQueue();
    const day = (n: number) => new Date(Date.UTC(2031, 0, 1 + n, 9)).toISOString();
    const candidates = Array.from({ length: 400 }, (_, n) => day(n));
    await rows(
      `WITH made AS (
         INSERT INTO app.posts (workspace_id, author_kind, author_id, origin)
         SELECT $1, 'user', $2, 'csv' FROM generate_series(1, 150) RETURNING id),
       numbered AS (SELECT id, row_number() OVER (ORDER BY id) AS n FROM made)
       INSERT INTO app.queue_slot_claims (workspace_id, queue_id, slot_at, post_id)
       SELECT $1, $3, ($4::timestamptz[])[n], id FROM numbered`,
      [WA, U.editor, queue, candidates.slice(0, 150)],
    );
    await admin((client) => coverWorkspace(client, WA, U.editor));
    try {
      const job = await stage("far-slot", 1);
      await setState(job, "committing");
      expect((await commitAsWorker(job, [item(1, "far", claim(queue, candidates))])).error).toBeUndefined();
      const [made] = await rows(
        `SELECT p.queue_slot_at, p.status FROM app.import_rows r JOIN app.posts p ON p.id = r.post_id WHERE r.job_id = $1`,
        [job],
      );
      expect([new Date(made?.queue_slot_at as string).toISOString(), made?.status]).toEqual([
        candidates[150],
        "in_review",
      ]);
    } finally {
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });
});

describe("the row edit", () => {
  let job = "";
  beforeAll(async () => {
    job = await stage("edit", 1);
    await setState(job, "validated");
  });
  const patch = (version: number, body: unknown, ctx: TenantCtx = EDITOR) =>
    exec(ctx, EDIT, [WA, job, 1, version, JSON.stringify(body)]);

  it("is refused without the matching version, on a job not validated, for another workspace's media and for a viewer", async () => {
    const [row] = await rows("SELECT version FROM app.import_rows WHERE job_id = $1 AND row_no = 1", [job]);
    const version = row?.version as number;
    const foreign = randomUUID();
    await rows(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, source, created_by, state, sha256)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'f.png', 'upload', $3::uuid, 'ready',
         sha256(convert_to($1::text, 'UTF8')))`,
      [foreign, WB, U.bOwner],
    );
    const stale = await patch(version + 1, { local_time: "10:00" });
    const alien = await patch(version, { media_ids: [foreign] });
    const viewer = await patch(version, { local_time: "10:00" }, seat(U.viewer, WA));
    await setState(job, "done");
    const finished = await patch(version, { local_time: "10:00" });
    await setState(job, "validated");
    expect([stale.error?.code, alien.error?.code, viewer.error?.code, finished.error?.code]).toEqual([
      "SH409",
      "SH422",
      "42501",
      "SH409",
    ]);
    expect((await rows("SELECT version FROM app.import_rows WHERE job_id = $1", [job]))[0]?.version).toBe(
      version,
    );
  });
});

describe("what the new tables and definers keep", () => {
  it("refuses a stored reason that is not on the closed list, in both columns", async () => {
    const job = await stage("reasons", 1);
    await expect(
      admin((client) =>
        client.query("UPDATE app.import_rows SET commit_error = 'made_up_reason' WHERE job_id = $1", [job]),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      admin((client) =>
        client.query(
          `UPDATE app.import_rows SET errors = '[{"reason":"made_up_reason","column":"text"}]' WHERE job_id = $1`,
          [job],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await admin((client) =>
      client.query(
        `UPDATE app.import_rows SET errors = '[{"reason":"settings_undeclared","column":"setting.title"}]' WHERE job_id = $1`,
        [job],
      ),
    );
  });
});

const GIB = 1024 ** 3;
const register = (job: string, label: string, size: number) =>
  exec(
    worker("import_fetch", WA),
    REGISTER,
    [WA, job, 1, digest(label), `${label}.png`, "image/png", size, null],
    "worker",
  );

describe("the bounds of the fetch step", () => {
  it("refuses a link that would take a job past 2 GiB, and a smaller one after it still fits", async () => {
    const job = await stage("budget", 1);
    const answers = [
      await register(job, "budget-a", Math.floor(1.5 * GIB)),
      await register(job, "budget-b", Math.floor(1.5 * GIB)),
      await register(job, "budget-c", Math.floor(0.4 * GIB)),
    ];
    expect(answers.map((answer) => answer.error?.message ?? "registered")).toEqual([
      "registered",
      "import: budget_exceeded",
      "registered",
    ]);
  });

  it("refuses a link when the workspace already holds 100 pending uploads", async () => {
    const job = await stage("pending", 1);
    const [held] = await rows(
      "SELECT count(*)::int AS n FROM app.media_assets WHERE workspace_id = $1 AND state = 'pending_upload'",
      [WA],
    );
    for (let at = 0; at < 100 - (held?.n as number); at += 1) {
      const made = await register(job, `pending-${at}`, 1);
      if (made.error) throw made.error;
    }
    expect((await register(job, "pending-over", 1)).error?.message).toBe("import: pending_uploads_full");
  });

  it("turns the rows still waiting into a reason when the two hours end, and queues the validate step once", async () => {
    const job = await stage("deadline", 2);
    await rows(
      "UPDATE app.import_jobs SET state = 'fetching', fetch_until = now() - interval '1 minute' WHERE id = $1",
      [job],
    );
    await rows("UPDATE app.import_rows SET fetched = (row_no = 1) WHERE job_id = $1", [job]);
    await db.pool("worker").query("SELECT app.import_sweep()");
    await db.pool("worker").query("SELECT app.import_sweep()");
    const marked = await rows(
      "SELECT row_no, errors FROM app.import_rows WHERE job_id = $1 ORDER BY row_no",
      [job],
    );
    const [queued] = await rows(
      "SELECT count(*)::int AS n FROM app.outbox WHERE type = 'import.validate' AND payload ->> 'job_id' = $1",
      [job],
    );
    expect([marked.map((row) => row.errors), queued?.n]).toEqual([
      [[], [{ reason: "media_fetch_failed", column: "media_urls" }]],
      1,
    ]);
  });
});

describe("who may call the import definers", () => {
  it("the definers are not executable by PUBLIC, and by the app role only where a member calls them", async () => {
    const names = [
      "import_media_register(uuid, uuid, integer, bytea, text, text, bigint, bigint)",
      "import_row_edit(uuid, uuid, integer, integer, jsonb)",
      "import_sweep()",
    ];
    const found = await rows(
      `SELECT n, has_function_privilege('public', 'app.' || n, 'EXECUTE') AS pub FROM unnest($1::text[]) AS n`,
      [names],
    );
    expect(found.map((row) => row.pub)).toEqual([false, false, false]);
  });

  it("the app role can run the definers a member's request calls and none of the worker's", async () => {
    const [{ held }] = await rows(
      `SELECT array_agg(n ORDER BY n) AS held FROM unnest($1::text[]) AS n
        WHERE has_function_privilege('shoutory_app', 'app.' || n, 'EXECUTE')`,
      [
        [
          "import_validate_request(uuid, uuid)",
          "import_commit_request(uuid, uuid, text)",
          "import_row_edit(uuid, uuid, integer, integer, jsonb)",
          "import_cancel(uuid, uuid)",
          "import_rows_set(uuid, uuid, jsonb)",
          "commit_import(uuid, uuid, jsonb)",
          "import_sweep()",
          "import_fetch_begin(uuid, uuid, integer)",
        ],
      ],
    );
    expect(held).toEqual([
      "import_cancel(uuid, uuid)",
      "import_commit_request(uuid, uuid, text)",
      "import_row_edit(uuid, uuid, integer, integer, jsonb)",
      "import_validate_request(uuid, uuid)",
    ]);
  });
});
