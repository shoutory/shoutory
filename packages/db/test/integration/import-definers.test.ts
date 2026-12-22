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
import {
  coverWorkspace,
  markNeedsApproval,
  plantPolicy,
  uncoverWorkspace,
} from "../support/approval-seed.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// A bulk import is four definers over two tables: who may call them, which states each accepts, that two commits of one
// job make each post once, that a row that fails at commit marks only itself, and what the tables keep.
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
const VIEWER = seat(U.viewer, WA);
const OUTSIDER = seat(U.bOwner, WB);
const PORTAL: TenantCtx = { principalKind: "portal", portalGrantId: randomUUID(), workspaceIds: [WA] };
const JOB: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "maintenance" };
const SERVICE: TenantCtx = {
  principalKind: "service",
  serviceKind: "api_key",
  principalId: randomUUID(),
  workspaceIds: [WA],
  writeWorkspaceId: WA,
};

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
const mustRun = async (ctx: TenantCtx, sql: string, params: unknown[] = []) => {
  const answer = await exec(ctx, sql, params);
  if (answer.error) throw answer.error;
  return answer.rows;
};

const STAGE = "SELECT app.import_stage($1, $2, $3, $4::jsonb) AS job";
const VALIDATE = "SELECT app.import_rows_set($1, $2, $3::jsonb) AS valid";
const COMMIT = "SELECT * FROM app.commit_import($1, $2, $3::jsonb)";
const CANCEL = "SELECT app.import_cancel($1, $2)";

let channel = "";
let medium = "";
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  channel = randomUUID();
  medium = randomUUID();
  await rows(
    `INSERT INTO app.channels (id, workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
     VALUES ($1::uuid, $2, 'import-floor', 'profile', $1::text, $1::text, 'connected')`,
    [channel, WA],
  );
  await rows(
    `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, source, created_by, state, sha256)
     VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'import.png', 'upload',
       $3::uuid, 'ready', sha256(convert_to($1::text, 'UTF8')))`,
    [medium, WA, U.editor],
  );
});
afterAll(() => db.drop());

const digest = (label: string) => createHash("sha256").update(label).digest();
const rawRows = (count: number) =>
  JSON.stringify(
    Array.from({ length: count }, (_, at) => ({
      row_no: at + 1,
      raw: { channels: channel, local_date: "2031-01-01", local_time: "09:00", text: `row ${at + 1}` },
    })),
  );

async function stage(label: string, count: number, ctx = EDITOR): Promise<string> {
  const [staged] = await mustRun(ctx, STAGE, [WA, `${label}.csv`, digest(label), rawRows(count)]);
  return staged?.job as string;
}
// Validation is a worker step: the job's fetch purpose, never a member.
const VALIDATOR: TenantCtx = {
  principalKind: "job",
  principalId: randomUUID(),
  jobPurpose: "import_fetch" as TenantCtx["jobPurpose"],
  workspaceIds: [WA],
};
const validateAll = async (job: string, count: number) => {
  const answer = await exec(
    VALIDATOR,
    VALIDATE,
    [WA, job, JSON.stringify(Array.from({ length: count }, (_, at) => ({ row_no: at + 1, errors: [] })))],
    "worker",
  );
  if (answer.error) throw answer.error;
  return answer.rows;
};

interface CommitOver {
  media?: string[];
  labels?: string[];
  campaign?: string | null;
}
function commitRow(rowNo: number, label: string, over: CommitOver = {}) {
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
            media: (over.media ?? []).map((id) => ({ media_id: id, alt_text: null, crop: null })),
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
    media_ids: over.media ?? [],
    label_ids: over.labels ?? [],
    campaign_id: over.campaign ?? null,
  };
}
// The commit is a worker step: the job has no user principal and its state is `committing` when the step runs.
const COMMITTER: TenantCtx = {
  principalKind: "job",
  principalId: randomUUID(),
  jobPurpose: "import_commit" as TenantCtx["jobPurpose"],
  workspaceIds: [WA],
};
const readyToCommit = async (job: string, count: number) => {
  await validateAll(job, count);
  await rows("UPDATE app.import_jobs SET state = 'committing' WHERE id = $1", [job]);
};
const commitRows = (job: string, items: (ReturnType<typeof commitRow> & { error?: string })[]) =>
  exec(COMMITTER, COMMIT, [WA, job, JSON.stringify(items)], "worker");

const stateOf = async (job: string) =>
  (await rows("SELECT state FROM app.import_jobs WHERE id = $1", [job]))[0]?.state;
const importedPosts = async (job: string) =>
  (
    await rows(
      `SELECT r.row_no, r.post_id, r.commit_error, p.origin FROM app.import_rows r
       LEFT JOIN app.posts p ON p.workspace_id = r.workspace_id AND p.id = r.post_id
       WHERE r.job_id = $1 ORDER BY r.row_no`,
      [job],
    )
  ).map((row) => ({
    rowNo: row.row_no as number,
    posted: row.post_id !== null,
    error: row.commit_error as string | null,
    origin: row.origin as string | null,
  }));

describe("who may call the import definers", () => {
  let target = "";
  beforeAll(async () => {
    target = await stage("floor", 2);
    await validateAll(target, 2);
  });

  const CALLS: [string, () => [string, unknown[]]][] = [
    ["import_stage", () => [STAGE, [WA, "floor-x.csv", digest("floor-x"), rawRows(1)]]],
    ["import_rows_set", () => [VALIDATE, [WA, target, JSON.stringify([{ row_no: 1, errors: [] }])]]],
    ["commit_import", () => [COMMIT, [WA, target, JSON.stringify([commitRow(1, "floor")])]]],
    ["import_cancel", () => [CANCEL, [WA, target]]],
  ];
  const REFUSED: [string, TenantCtx, string][] = [
    ["a viewer", VIEWER, "app"],
    ["an editor of another workspace", OUTSIDER, "app"],
    ["a portal contact", PORTAL, "app"],
    ["a service principal", SERVICE, "app"],
    ["the worker role", JOB, "worker"],
    ["an editor of the workspace on the worker role", EDITOR, "worker"],
  ];
  it.each(
    CALLS.flatMap(([name, build]) =>
      REFUSED.map(([who, ctx, pool]) => [name, who, ctx, pool, build] as const),
    ),
  )("%s refuses %s and changes nothing", async (_name, _who, ctx, pool, build) => {
    const [sql, params] = build();
    expect((await exec(ctx, sql, params, pool)).error?.code).toBe("42501");
    expect(await stateOf(target)).toBe("validated");
    expect(
      (await rows("SELECT count(*)::int AS n FROM app.import_jobs WHERE workspace_id = $1", [WA]))[0]?.n,
    ).toBe(1);
    expect((await rows("SELECT count(*)::int AS n FROM app.posts WHERE origin = 'csv'"))[0]?.n).toBe(0);
  });
});

describe("two commits of one job", () => {
  it("make each row's post once, and the second answers after the first with the same result", async () => {
    const job = await stage("race", 2);
    await readyToCommit(job, 2);
    const items = JSON.stringify([commitRow(1, "race"), commitRow(2, "race")]);
    const first = await openTx(db.pool("worker"), COMMITTER);
    const second = await openTx(db.pool("worker"), COMMITTER);
    const outcome = await holdThenRace(rows, first, second, (client) =>
      client.query(COMMIT, [WA, job, items]),
    );
    expect(outcome.secondError).toBeUndefined();
    expect(await importedPosts(job)).toEqual([
      { rowNo: 1, posted: true, error: null, origin: "csv" },
      { rowNo: 2, posted: true, error: null, origin: "csv" },
    ]);
    expect(
      (
        await rows(
          "SELECT count(*)::int AS n FROM app.posts WHERE workspace_id = $1 AND origin = 'csv' AND id IN (SELECT post_id FROM app.import_rows WHERE job_id = $2)",
          [WA, job],
        )
      )[0]?.n,
    ).toBe(2);
    expect(await stateOf(job)).toBe("done");
    const queued = await rows(
      `SELECT count(*)::int AS n FROM app.posts p
       WHERE p.id IN (SELECT post_id FROM app.import_rows WHERE job_id = $1)
         AND (p.queue_id IS NOT NULL OR EXISTS (SELECT 1 FROM app.queue_slot_claims c WHERE c.post_id = p.id))`,
      [job],
    );
    expect(queued[0]?.n).toBe(0);
  });
});

describe("a row that fails at commit", () => {
  it("marks only itself when its label, campaign or medium went away after validation", async () => {
    const [label] = await rows(
      "INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, 'gone-label', 'blue') RETURNING id",
      [WA],
    );
    const [campaign] = await rows(
      "INSERT INTO app.campaigns (workspace_id, name, colour) VALUES ($1, 'gone-campaign', 'green') RETURNING id",
      [WA],
    );
    const gone = randomUUID();
    await rows(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, source, created_by, state, sha256)
       VALUES ($1::uuid, $2::uuid, 'ws/' || $2::text || '/' || $1::text || '/1/original', 'gone.png', 'upload',
         $3::uuid, 'ready', sha256(convert_to($1::text, 'UTF8')))`,
      [gone, WA, U.editor],
    );
    const job = await stage("partial", 4);
    await readyToCommit(job, 4);
    await rows("DELETE FROM app.labels WHERE id = $1", [label?.id]);
    await rows("UPDATE app.campaigns SET archived_at = now() WHERE id = $1", [campaign?.id]);
    await rows("UPDATE app.media_assets SET state = 'deleted' WHERE id = $1", [gone]);
    const answer = await commitRows(job, [
      commitRow(1, "partial"),
      commitRow(2, "partial", { labels: [label?.id as string] }),
      commitRow(3, "partial", { campaign: campaign?.id as string }),
      commitRow(4, "partial", { media: [gone] }),
    ]);
    expect(answer.error).toBeUndefined();
    expect(await importedPosts(job)).toEqual([
      { rowNo: 1, posted: true, error: null, origin: "csv" },
      { rowNo: 2, posted: false, error: "unknown_label", origin: null },
      { rowNo: 3, posted: false, error: "campaign_archived", origin: null },
      { rowNo: 4, posted: false, error: "media_unavailable", origin: null },
    ]);
    const orphans = await rows(
      `SELECT count(*)::int AS n FROM app.posts p
       WHERE p.origin = 'csv' AND NOT EXISTS (SELECT 1 FROM app.import_rows r WHERE r.post_id = p.id)`,
    );
    expect(orphans[0]?.n).toBe(0);
    expect(await stateOf(job)).toBe("done");
  });

  it("marks a row the caller found invalid just now without making a post, and refuses an odd reason", async () => {
    const job = await stage("caller-found", 2);
    await readyToCommit(job, 2);
    const answer = await commitRows(job, [
      commitRow(1, "caller-found"),
      { ...commitRow(2, "caller-found"), error: "channel_not_connected" },
    ]);
    expect(answer.rows[0]).toMatchObject({ job_state: "done", imported: 1, failed: 1 });
    expect(await importedPosts(job)).toEqual([
      { rowNo: 1, posted: true, error: null, origin: "csv" },
      { rowNo: 2, posted: false, error: "channel_not_connected", origin: null },
    ]);
    const odd = await stage("caller-odd", 1);
    await readyToCommit(odd, 1);
    for (const reason of ["Not A Reason!", "made_up_reason"]) {
      const refused = await commitRows(odd, [{ ...commitRow(1, "caller-odd"), error: reason }]);
      expect(refused.error?.code).toBe("22023");
    }
    expect(await stateOf(odd)).toBe("committing");
  });
});

describe("what the import tables keep", () => {
  it("the post origin accepts csv and recurrence, refuses another value, and the check is validated", async () => {
    const insert = (origin: string) =>
      rows(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, origin) VALUES ($1, 'user', $2, $3)",
        [WA, U.editor, origin],
      );
    await insert("csv");
    await insert("recurrence");
    await expect(insert("elsewhere")).rejects.toMatchObject({ code: "23514" });
    const [check] = await rows("SELECT convalidated FROM pg_constraint WHERE conname = 'posts_origin_check'");
    expect(check?.convalidated).toBe(true);
  });

  it("an import row keeps its place and loses only its post when the post is deleted", async () => {
    const job = await stage("orphan", 1);
    const [post] = await rows(
      "INSERT INTO app.posts (workspace_id, author_kind, author_id, origin) VALUES ($1, 'user', $2, 'csv') RETURNING id",
      [WA, U.editor],
    );
    await rows("UPDATE app.import_rows SET post_id = $2 WHERE job_id = $1", [job, post?.id]);
    await rows("DELETE FROM app.posts WHERE id = $1", [post?.id]);
    const [row] = await rows("SELECT workspace_id, post_id FROM app.import_rows WHERE job_id = $1", [job]);
    expect(row).toEqual({ workspace_id: WA, post_id: null });
  });

  it("purge_expired removes a job 30 days after its last update with its rows, and keeps a younger one", async () => {
    const plant = async (name: string, age: string) => {
      const [made] = await rows(
        `INSERT INTO app.import_jobs (workspace_id, created_by, file_name, file_sha256, updated_at)
         VALUES ($1, $2, $3, $4, now() - $5::interval) RETURNING id`,
        [WA, U.editor, name, digest(name), age],
      );
      await rows("INSERT INTO app.import_rows (workspace_id, job_id, row_no, raw) VALUES ($1, $2, 1, '{}')", [
        WA,
        made?.id,
      ]);
      return made?.id as string;
    };
    const old = await plant("retained-old.csv", "31 days");
    const young = await plant("retained-young.csv", "29 days");
    const purged = (await db.pool("worker").query("SELECT removed FROM app.purge_expired('app.import_jobs')"))
      .rows;
    expect(Number(purged[0]?.removed)).toBeGreaterThanOrEqual(1);
    const left = await rows("SELECT id FROM app.import_jobs WHERE file_name LIKE 'retained-%'");
    expect(left.map((row) => row.id)).toEqual([young]);
    expect(
      (await rows("SELECT count(*)::int AS n FROM app.import_rows WHERE job_id = $1", [old]))[0]?.n,
    ).toBe(0);
    expect(
      (await rows("SELECT count(*)::int AS n FROM app.import_rows WHERE job_id = $1", [young]))[0]?.n,
    ).toBe(1);
  });
});

describe("an import when the only approver is the importer", () => {
  it("marks the row no_eligible_approver, creates no post and goes on", async () => {
    await admin(async (client) => {
      await plantPolicy(client, WA, {
        steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.editor] }],
      });
      await markNeedsApproval(client, WA, U.editor);
    });
    try {
      const job = await stage("no-approver", 1);
      await readyToCommit(job, 1);
      const done = await commitRows(job, [commitRow(1, "no-approver")]);
      expect(done.error).toBeUndefined();
      expect(await importedPosts(job)).toEqual([
        { rowNo: 1, posted: false, error: "no_eligible_approver", origin: null },
      ]);
    } finally {
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });
});

describe("an import under a covering policy", () => {
  it("opens a request for the post of each row and leaves its target waiting for approval", async () => {
    await admin((client) => coverWorkspace(client, WA, U.editor));
    try {
      const job = await stage("covered", 1);
      await readyToCommit(job, 1);
      const done = await commitRows(job, [commitRow(1, "covered")]);
      expect(done.error).toBeUndefined();
      const [made] = await importedPosts(job);
      const [post] = await rows(
        `SELECT p.status, v.schedule_state,
           (SELECT count(*)::int FROM app.approval_requests r WHERE r.post_id = p.id AND r.state = 'open') AS open
         FROM app.posts p JOIN app.import_rows r ON r.post_id = p.id
         JOIN app.post_variants v ON v.post_id = p.id WHERE r.job_id = $1`,
        [job],
      );
      expect([made?.origin, post]).toEqual([
        "csv",
        { status: "in_review", schedule_state: "needs_approval", open: 1 },
      ]);
    } finally {
      await admin((client) => uncoverWorkspace(client, WA));
    }
  });
});
