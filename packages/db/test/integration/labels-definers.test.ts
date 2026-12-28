import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";
import { asUser, OA, seedMembers, U, WA, WB } from "../support/members-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

// Labels and campaigns are post attributes written only through six definers: who may call them, what a foreign id does,
// the caps and names, what archiving a campaign leaves alone, and that a label delete and an attach never deadlock.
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

const LABEL_SAVE = "SELECT * FROM app.label_save($1, $2, $3, $4, $5)";
const CAMPAIGN_SAVE = "SELECT * FROM app.campaign_save($1, $2, $3, $4, $5)";
const CAMPAIGN_ARCHIVE = "SELECT app.campaign_archive($1, $2) AS version";
const LABEL_DELETE = "SELECT app.label_delete($1, $2) AS posts";
const SET_LABELS = "SELECT app.post_labels_set($1, $2, $3::uuid[])";
const SET_CAMPAIGN = "SELECT app.post_campaign_set($1, $2, $3)";

let channel = "";
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin((client) => seedMembers(client));
  channel = (
    await rows(
      `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
       VALUES ($1, 'label-floor', 'profile', $2, $2, 'connected') RETURNING id`,
      [WA, randomUUID()],
    )
  )[0]?.id as string;
});
afterAll(() => db.drop());
// A workspace holds at most 100 labels and 100 campaigns, and a post at most 10 labels.
afterEach(async () => {
  await rows("UPDATE app.posts SET campaign_id = NULL WHERE campaign_id IS NOT NULL");
  await rows("DELETE FROM app.post_labels");
  await rows("DELETE FROM app.labels");
  await rows("DELETE FROM app.campaigns");
});

async function plantPost(workspace = WA, over: { deleted?: boolean; status?: string } = {}): Promise<string> {
  const [post] = await rows(
    `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, deleted_at)
     VALUES ($1, 'user', $2, $3, CASE WHEN $4 THEN now() END) RETURNING id`,
    [workspace, U.editor, over.status ?? "draft", over.deleted ?? false],
  );
  return post?.id as string;
}
async function plantLabel(workspace = WA, name = `label-${randomUUID()}`): Promise<string> {
  const [label] = await rows(
    "INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, $2, 'blue') RETURNING id",
    [workspace, name],
  );
  return label?.id as string;
}
async function plantCampaign(workspace = WA, archived = false): Promise<string> {
  const [campaign] = await rows(
    `INSERT INTO app.campaigns (workspace_id, name, colour, archived_at)
     VALUES ($1, $2, 'green', CASE WHEN $3 THEN now() END) RETURNING id`,
    [workspace, `campaign-${randomUUID()}`, archived],
  );
  return campaign?.id as string;
}
const labelsOf = async (post: string) =>
  (await rows("SELECT label_id FROM app.post_labels WHERE post_id = $1 ORDER BY label_id", [post])).map(
    (row) => row.label_id as string,
  );
const campaignOf = async (post: string) =>
  (await rows("SELECT campaign_id FROM app.posts WHERE id = $1", [post]))[0]?.campaign_id as string | null;

describe("who may call the label and campaign definers", () => {
  interface Fixture {
    label: string;
    campaign: string;
    post: string;
  }
  const CALLS: [string, (f: Fixture) => [string, unknown[]]][] = [
    ["label_save", () => [LABEL_SAVE, [WA, null, "Promo", "red", null]]],
    ["label_delete", (f) => [LABEL_DELETE, [WA, f.label]]],
    ["campaign_save", () => [CAMPAIGN_SAVE, [WA, null, "Launch", "teal", null]]],
    ["campaign_archive", (f) => [CAMPAIGN_ARCHIVE, [WA, f.campaign]]],
    ["post_labels_set", (f) => [SET_LABELS, [WA, f.post, [f.label]]]],
    ["post_campaign_set", (f) => [SET_CAMPAIGN, [WA, f.post, f.campaign]]],
  ];
  const REFUSED: [string, TenantCtx, string][] = [
    ["a viewer", VIEWER, "app"],
    ["an editor of another workspace", OUTSIDER, "app"],
    ["a portal contact", PORTAL, "app"],
    ["the worker role", JOB, "worker"],
  ];
  it.each(
    CALLS.flatMap(([name, build]) =>
      REFUSED.map(([who, ctx, pool]) => [name, who, ctx, pool, build] as const),
    ),
  )("%s refuses %s and changes nothing", async (_name, _who, ctx, pool, build) => {
    const fixture = { label: await plantLabel(), campaign: await plantCampaign(), post: await plantPost() };
    const [sql, params] = build(fixture);
    expect((await exec(ctx, sql, params, pool)).error?.code).toBe("42501");
    expect((await rows("SELECT count(*)::int AS n FROM app.labels"))[0]?.n).toBe(1);
    expect((await rows("SELECT archived_at FROM app.campaigns"))[0]?.archived_at).toBeNull();
    expect(await labelsOf(fixture.post)).toEqual([]);
    expect(await campaignOf(fixture.post)).toBeNull();
  });

  it("the app role writes none of the tables and no campaign column of a post directly", async () => {
    const attempts = [
      "INSERT INTO app.labels (workspace_id, name, colour) VALUES ($1, 'direct', 'red')",
      "INSERT INTO app.campaigns (workspace_id, name, colour) VALUES ($1, 'direct', 'red')",
      "INSERT INTO app.post_labels (workspace_id, post_id, label_id) VALUES ($1, gen_random_uuid(), gen_random_uuid())",
      "UPDATE app.posts SET campaign_id = NULL WHERE workspace_id = $1",
    ];
    for (const sql of attempts) expect((await exec(EDITOR, sql, [WA])).error?.code).toBe("42501");
  });
});

describe("the posts.campaign_id column", () => {
  it.each([
    ["shoutory_app", false],
    ["shoutory_worker", false],
    ["shoutory_auth", false],
    ["shoutory_readonly", false],
    ["shoutory_definer", true],
  ])("%s holds UPDATE on it: %s", async (role, held) => {
    const found = await rows(
      "SELECT has_column_privilege($1, 'app.posts', 'campaign_id', 'UPDATE') AS held",
      [role],
    );
    expect(found[0]?.held).toBe(held);
  });
});

describe("what the label definers do for the person they serve", () => {
  it("an editor makes a label, renames it at its version and is refused a stale one", async () => {
    const made = await exec(EDITOR, LABEL_SAVE, [WA, null, "Promo", "red", null]);
    expect(made.error).toBeUndefined();
    const label = made.rows[0]?.label_id as string;
    expect(made.rows[0]?.version).toBe(1);
    const renamed = await exec(EDITOR, LABEL_SAVE, [WA, label, "Promotion", "orange", 1]);
    expect(renamed.rows[0]?.version).toBe(2);
    const stale = await exec(EDITOR, LABEL_SAVE, [WA, label, "Again", "orange", 1]);
    expect([stale.error?.code, stale.error?.message]).toEqual(["SH409", "label: version_changed"]);
  });

  it("a campaign is made, renamed at its version and archived, and the archive moves its version", async () => {
    const made = await exec(EDITOR, CAMPAIGN_SAVE, [WA, null, "Launch", "teal", null]);
    const campaign = made.rows[0]?.campaign_id as string;
    expect((await exec(EDITOR, CAMPAIGN_SAVE, [WA, campaign, "Launch 2", "teal", 1])).rows[0]?.version).toBe(
      2,
    );
    expect((await exec(EDITOR, CAMPAIGN_SAVE, [WA, campaign, "Late", "teal", 1])).error?.message).toBe(
      "campaign: version_changed",
    );
    expect((await exec(EDITOR, CAMPAIGN_ARCHIVE, [WA, campaign])).rows[0]?.version).toBe(3);
    expect((await rows("SELECT archived_at FROM app.campaigns"))[0]?.archived_at).toBeInstanceOf(Date);
  });
});

describe("names, colours and caps", () => {
  const BAD: [string, string, unknown[]][] = [
    ["a label name of 61 characters", LABEL_SAVE, [WA, null, "n".repeat(61), "red", null]],
    ["an empty label name", LABEL_SAVE, [WA, null, "  ", "red", null]],
    ["a label colour outside the key set", LABEL_SAVE, [WA, null, "Promo", "#ff0000", null]],
    ["a campaign name of 81 characters", CAMPAIGN_SAVE, [WA, null, "n".repeat(81), "red", null]],
    ["an empty campaign name", CAMPAIGN_SAVE, [WA, null, "", "red", null]],
    ["a campaign colour outside the key set", CAMPAIGN_SAVE, [WA, null, "Launch", "yellow", null]],
  ];
  it.each(BAD)("%s is refused with 22023 and writes nothing", async (_what, sql, params) => {
    expect((await exec(EDITOR, sql, params)).error?.code).toBe("22023");
    expect(
      (await rows("SELECT (SELECT count(*) FROM app.labels) + (SELECT count(*) FROM app.campaigns) AS n"))[0]
        ?.n,
    ).toBe("0");
  });

  it.each([
    ["a label", LABEL_SAVE, "label: label_exists", "labels"],
    ["a campaign", CAMPAIGN_SAVE, "campaign: campaign_exists", "campaigns"],
  ])("%s with the name of another, whatever the case, is SH409", async (_what, sql, message, table) => {
    await rows(`INSERT INTO app.${table} (workspace_id, name, colour) VALUES ($1, 'Promo', 'red')`, [WA]);
    const same = await exec(EDITOR, sql, [WA, null, "pROMO", "blue", null]);
    expect([same.error?.code, same.error?.message]).toEqual(["SH409", message]);
    const other = (
      await rows(
        `INSERT INTO app.${table} (workspace_id, name, colour) VALUES ($1, 'Other', 'red') RETURNING id`,
        [WA],
      )
    )[0]?.id;
    expect((await exec(EDITOR, sql, [WA, other, "PROMO", "red", 1])).error?.message).toBe(message);
    expect((await exec(OUTSIDER, sql, [WB, null, "Promo", "red", null])).error).toBeUndefined();
  });

  it.each([
    ["labels", LABEL_SAVE, "label: label_cap"],
    ["campaigns", CAMPAIGN_SAVE, "campaign: campaign_cap"],
  ])("the 101st of %s is refused with 53400, archived campaigns counted", async (table, sql, message) => {
    await rows(
      `INSERT INTO app.${table} (workspace_id, name, colour) SELECT $1, 'filler ' || n, 'red' FROM generate_series(1, 100) AS n`,
      [WA],
    );
    if (table === "campaigns") await rows("UPDATE app.campaigns SET archived_at = now()");
    const over = await exec(EDITOR, sql, [WA, null, "One too many", "red", null]);
    expect([over.error?.code, over.error?.message]).toEqual(["53400", message]);
  });
});

describe("the label cap of a post", () => {
  it("the 11th label of a post is refused with 53400 and the first ten stay", async () => {
    const post = await plantPost();
    const ids = [] as string[];
    for (let at = 0; at < 11; at++) ids.push(await plantLabel());
    expect((await exec(EDITOR, SET_LABELS, [WA, post, ids.slice(0, 10)])).error).toBeUndefined();
    const over = await exec(EDITOR, SET_LABELS, [WA, post, ids]);
    expect([over.error?.code, over.error?.message]).toEqual(["53400", "label: post_label_cap"]);
    expect(await labelsOf(post)).toHaveLength(10);
  });
});

describe("a label or campaign of another workspace cannot be attached", () => {
  it("the definers refuse a foreign label and a foreign campaign as not found and write nothing", async () => {
    const post = await plantPost();
    const [foreignLabel, foreignCampaign] = [await plantLabel(WB), await plantCampaign(WB)];
    expect((await exec(EDITOR, SET_LABELS, [WA, post, [foreignLabel]])).error?.code).toBe("42501");
    expect((await exec(EDITOR, SET_CAMPAIGN, [WA, post, foreignCampaign])).error?.code).toBe("42501");
    expect((await exec(EDITOR, LABEL_DELETE, [WA, foreignLabel])).error?.code).toBe("42501");
    expect((await exec(EDITOR, CAMPAIGN_ARCHIVE, [WA, foreignCampaign])).error?.code).toBe("42501");
    expect([await labelsOf(post), await campaignOf(post)]).toEqual([[], null]);
  });

  it("the composite keys refuse a direct write that names another workspace's label or campaign", async () => {
    const post = await plantPost();
    const [foreignLabel, foreignCampaign] = [await plantLabel(WB), await plantCampaign(WB)];
    const join = await admin((client) =>
      client
        .query("INSERT INTO app.post_labels (workspace_id, post_id, label_id) VALUES ($1, $2, $3)", [
          WA,
          post,
          foreignLabel,
        ])
        .then(
          () => undefined,
          (error: { code?: string }) => error.code,
        ),
    );
    const pointer = await admin((client) =>
      client.query("UPDATE app.posts SET campaign_id = $2 WHERE id = $1", [post, foreignCampaign]).then(
        () => undefined,
        (error: { code?: string }) => error.code,
      ),
    );
    expect([join, pointer]).toEqual(["23503", "23503"]);
  });
});

describe("attaching to a post and a campaign", () => {
  it("a soft-deleted post is refused as not found on both setters", async () => {
    const post = await plantPost(WA, { deleted: true });
    const [label, campaign] = [await plantLabel(), await plantCampaign()];
    expect((await exec(EDITOR, SET_LABELS, [WA, post, [label]])).error?.code).toBe("42501");
    expect((await exec(EDITOR, SET_CAMPAIGN, [WA, post, campaign])).error?.code).toBe("42501");
  });

  it("an archived campaign cannot be attached (SH422), the one a post already has is kept as a no-op, and detach always works", async () => {
    const [post, other] = [await plantPost(), await plantPost()];
    const campaign = await plantCampaign();
    expect((await exec(EDITOR, SET_CAMPAIGN, [WA, post, campaign])).error).toBeUndefined();
    await exec(EDITOR, CAMPAIGN_ARCHIVE, [WA, campaign]);
    const refused = await exec(EDITOR, SET_CAMPAIGN, [WA, other, campaign]);
    expect([refused.error?.code, refused.error?.message]).toEqual(["SH422", "campaign: campaign_archived"]);
    expect(await campaignOf(other)).toBeNull();
    expect((await exec(EDITOR, SET_CAMPAIGN, [WA, post, campaign])).error).toBeUndefined();
    expect(await campaignOf(post)).toBe(campaign);
    expect((await exec(EDITOR, SET_CAMPAIGN, [WA, post, null])).error).toBeUndefined();
    expect(await campaignOf(post)).toBeNull();
  });

  it("post_labels_set is a diff: a kept label keeps its join row, a removed one goes and an added one comes", async () => {
    const post = await plantPost();
    const [a, b, c] = [await plantLabel(), await plantLabel(), await plantLabel()];
    await exec(EDITOR, SET_LABELS, [WA, post, [a, b]]);
    const kept = (await rows("SELECT xmin::text AS x FROM app.post_labels WHERE label_id = $1", [a]))[0]?.x;
    expect((await exec(EDITOR, SET_LABELS, [WA, post, [a, c]])).error).toBeUndefined();
    expect(await labelsOf(post)).toEqual([a, c].sort());
    expect((await rows("SELECT xmin::text AS x FROM app.post_labels WHERE label_id = $1", [a]))[0]?.x).toBe(
      kept,
    );
  });
});

const ADD_LABELS = "SELECT app.post_labels_set($1, $2, $3::uuid[], true)";

describe("adding labels to a post without removing any", () => {
  it("keeps what two adds at once each brought, and an empty add removes nothing", async () => {
    const post = await plantPost();
    const [a, b] = [await plantLabel(), await plantLabel()];
    const first = await openTx(db.pool("app"), EDITOR);
    const second = await openTx(db.pool("app"), EDITOR);
    const outcome = await holdThenRace(
      rows,
      first,
      second,
      (client, n) => client.query(ADD_LABELS, [WA, post, [n === 1 ? a : b]]),
      3_000,
    );
    expect(outcome.secondError).toBeUndefined();
    expect((await exec(EDITOR, ADD_LABELS, [WA, post, []])).error).toBeUndefined();
    expect(await labelsOf(post)).toEqual([a, b].sort());
  });

  it("counts the labels already there towards the cap of ten", async () => {
    const post = await plantPost();
    const ids = [] as string[];
    for (let at = 0; at < 11; at++) ids.push(await plantLabel());
    await exec(EDITOR, SET_LABELS, [WA, post, ids.slice(0, 10)]);
    const over = await exec(EDITOR, ADD_LABELS, [WA, post, ids.slice(10)]);
    expect([over.error?.code, over.error?.message]).toEqual(["53400", "label: post_label_cap"]);
    expect(await labelsOf(post)).toHaveLength(10);
  });
});

describe("an attach that meets an archive in flight", () => {
  it("waits for the archive and is then refused as archived, never filed under an archived campaign", async () => {
    const [post, campaign] = [await plantPost(), await plantCampaign()];
    const first = await openTx(db.pool("app"), EDITOR);
    const second = await openTx(db.pool("app"), EDITOR);
    const outcome = await holdThenRace(
      rows,
      first,
      second,
      (client, n) =>
        n === 1
          ? client.query(CAMPAIGN_ARCHIVE, [WA, campaign])
          : client.query(SET_CAMPAIGN, [WA, post, campaign]),
      3_000,
    );
    const refused = outcome.secondError as { code?: string; message?: string } | undefined;
    expect([refused?.code, refused?.message]).toEqual(["SH422", "campaign: campaign_archived"]);
    expect(await campaignOf(post)).toBeNull();
  });
});

describe("archiving a campaign leaves its posts alone", () => {
  const FACTS = {
    "label-floor": { margin_seconds: 300, lease_seconds: { publish: 60, edit: 60, delete: 60 } },
  };
  const LEDGER: TenantCtx = { principalKind: "job", principalId: randomUUID(), jobPurpose: "ledger" };

  it("a scheduled post stays scheduled and admission still admits it", async () => {
    const campaign = await plantCampaign();
    const post = await plantPost(WA, { status: "scheduled" });
    await rows("UPDATE app.posts SET campaign_id = $2 WHERE id = $1", [post, campaign]);
    const [variant] = await rows(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, due_at)
       VALUES ($1, $2, $3, 'scheduled', now() + interval '100 seconds') RETURNING id`,
      [WA, post, channel],
    );
    expect((await exec(EDITOR, CAMPAIGN_ARCHIVE, [WA, campaign])).error).toBeUndefined();
    expect((await rows("SELECT status FROM app.posts WHERE id = $1", [post]))[0]?.status).toBe("scheduled");
    const client = await openTx(db.pool("worker"), LEDGER);
    try {
      await client.query("SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [JSON.stringify(FACTS)]);
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    const operations = await rows("SELECT state FROM app.operations WHERE variant_id = $1", [variant?.id]);
    expect(operations.map((row) => row.state)).toEqual(["pending"]);
    expect(await campaignOf(post)).toBe(campaign);
  });
});

describe("deleting a label", () => {
  it("removes it from every post and answers how many posts it was on", async () => {
    const [one, two, label] = [await plantPost(), await plantPost(), await plantLabel()];
    await exec(EDITOR, SET_LABELS, [WA, one, [label]]);
    await exec(EDITOR, SET_LABELS, [WA, two, [label]]);
    const done = await exec(EDITOR, LABEL_DELETE, [WA, label]);
    expect(done.rows[0]?.posts).toBe(2);
    expect((await rows("SELECT count(*)::int AS n FROM app.labels"))[0]?.n).toBe(0);
    expect(await labelsOf(one)).toEqual([]);
  });

  it("a delete waits for an attach in flight and leaves no orphan and no deadlock", async () => {
    const [post, label] = [await plantPost(), await plantLabel()];
    const first = await openTx(db.pool("app"), EDITOR);
    const second = await openTx(db.pool("app"), EDITOR);
    const outcome = await holdThenRace(rows, first, second, (client, n) =>
      n === 1 ? client.query(SET_LABELS, [WA, post, [label]]) : client.query(LABEL_DELETE, [WA, label]),
    );
    expect(outcome.secondError).toBeUndefined();
    expect((await rows("SELECT count(*)::int AS n FROM app.labels"))[0]?.n).toBe(0);
    expect(await labelsOf(post)).toEqual([]);
  });

  it("an attach that meets a delete in flight is refused as not found, never a deadlock", async () => {
    const [post, label] = [await plantPost(), await plantLabel()];
    const first = await openTx(db.pool("app"), EDITOR);
    const second = await openTx(db.pool("app"), EDITOR);
    const outcome = await holdThenRace(rows, first, second, (client, n) =>
      n === 1 ? client.query(LABEL_DELETE, [WA, label]) : client.query(SET_LABELS, [WA, post, [label]]),
    );
    expect((outcome.secondError as { code?: string } | undefined)?.code).toBe("42501");
    expect(await labelsOf(post)).toEqual([]);
  });
});

describe("a recurrence replace over a labelled post", () => {
  it("a recurrence replace that hard-deletes a labelled post succeeds", async () => {
    const template = await plantPost();
    await rows("INSERT INTO app.post_variants (workspace_id, post_id, channel_id) VALUES ($1, $2, $3)", [
      WA,
      template,
      channel,
    ]);
    const [rule] = await rows(
      `INSERT INTO app.recurrence_rules (workspace_id, template_post_id, name, rule, local_time, tz, starts_on, created_by)
       VALUES ($1, $2, 'Daily', 'FREQ=DAILY', '09:00', 'UTC', current_date, $3) RETURNING id`,
      [WA, template, U.editor],
    );
    const [post] = await rows(
      `INSERT INTO app.posts (workspace_id, author_kind, author_id, status, origin, recurrence_rule_id, occurrence_local)
       VALUES ($1, 'user', $2, 'scheduled', 'recurrence', $3, current_date + 3 + time '09:00') RETURNING id`,
      [WA, U.editor, rule?.id],
    );
    const [version] = await rows(
      `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
       VALUES ($1, $2, 1, 'scheduled', '{"draft":{"variants":[]}}', decode(repeat('ab', 32), 'hex'), $3) RETURNING id`,
      [WA, post?.id, U.editor],
    );
    await rows("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [post?.id, version?.id]);
    const [variant] = await rows(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, frozen_version_id, due_at, local_due, due_tz)
       VALUES ($1, $2, $3, 'scheduled', $4, (current_date + 3 + time '09:00') AT TIME ZONE 'UTC',
         current_date + 3 + time '09:00', 'UTC') RETURNING id`,
      [WA, post?.id, channel, version?.id],
    );
    await rows("UPDATE app.post_variants SET updated_at = created_at WHERE id = $1", [variant?.id]);
    const label = await plantLabel();
    await rows("INSERT INTO app.post_labels (workspace_id, post_id, label_id) VALUES ($1, $2, $3)", [
      WA,
      post?.id,
      label,
    ]);
    const paused = await exec(EDITOR, "SELECT app.recurrence_pause($1, $2, 300) AS removed", [WA, rule?.id]);
    expect([paused.error, paused.rows[0]?.removed]).toEqual([undefined, 1]);
    expect((await rows("SELECT count(*)::int AS n FROM app.post_labels"))[0]?.n).toBe(0);
    await rows("DELETE FROM app.recurrence_rules");
  });
});
