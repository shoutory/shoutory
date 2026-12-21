import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP } from "../support/approval-db.js";
import { freshWorkspace, plantChannel, plantPost } from "../support/approval-seed.js";
import { EMPTY_SNAPSHOT, keySeat, plantKey, snapshotHash } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";

// The post and media definers admit a service principal only when it is an API key, at the tier its creator holds in the
// workspace, and refuse every other service principal. Each definer is listed with the call that reaches it.
const t = approvalDb();

type Kind = "api_key" | "oauth_client";
interface Scene {
  ws: string;
  post: string;
  version: string;
  channel: string;
  other: string;
  pending: string;
}
const DECLARED = 1000;
const scene = () =>
  t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const planted = await plantPost(client, ws, { state: "draft" });
    const channel = await plantChannel(client, ws);
    const pending = randomUUID();
    await client.query(
      `INSERT INTO app.media_assets (id, workspace_id, object_key, file_name, mime, source, created_by)
       VALUES ($1, $2, $3, 'upload.png', 'image/png', 'upload', $4)`,
      [pending, ws, `ws/${ws}/${pending}/1/original`, U.editor],
    );
    await client.query(
      `INSERT INTO app.media_uploads (workspace_id, media_id, declared_size, expires_at)
       VALUES ($1, $2, $3, clock_timestamp() + interval '1 hour')`,
      [ws, pending, DECLARED],
    );
    return {
      ws,
      post: planted.post,
      version: planted.version,
      channel,
      other: await freshWorkspace(client),
      pending,
    };
  });

// Managing a channel takes the Admin tier; every other definer here takes the Editor tier.
const CREATOR: Readonly<Record<string, { ok: string; low: string }>> = {
  channel_rename: { ok: U.admin, low: U.editor },
};
const creatorOf = (definer: string) => CREATOR[definer] ?? { ok: U.editor, low: U.viewer };

// A definer whose planted post cannot complete its work answers this refusal once the caller is let in, which is as
// much as the gate row needs to show.
const PAST_GATE: Readonly<Record<string, string>> = { post_delete: "post: not_published" };
// Reads of a workspace with nothing confirmed yet: being let in is an answer with no error and no rows.
const NO_ROWS = new Set(["first_post_confirmed", "confirming_operations"]);
// Schedule writes on a draft the planted key may not finish, so being let in is any answer but the gate's refusal.
const PAST_ANY = new Set(["post_schedule", "post_unschedule", "post_publish_now"]);
const DEFINERS: [string, (s: Scene) => [string, unknown[]]][] = [
  [
    "post_autosave",
    (s) => [
      "SELECT * FROM app.post_autosave($1, $2, $3, $4::jsonb, $5)",
      [s.ws, s.post, s.version, EMPTY_SNAPSHOT, snapshotHash(`autosave-${s.ws}`)],
    ],
  ],
  [
    "post_schedule",
    (s) => [
      "SELECT * FROM app.post_schedule($1, $2, NULL, '2099-01-05 09:00', 'UTC', '2099-01-05 09:00+00', false, $3, NULL)",
      [s.ws, s.post, s.version],
    ],
  ],
  ["post_unschedule", (s) => ["SELECT app.post_unschedule($1, $2, NULL)", [s.ws, s.post]]],
  [
    "post_publish_now",
    (s) => ["SELECT * FROM app.post_publish_now($1, $2, NULL, $3)", [s.ws, s.post, s.version]],
  ],
  ["first_post_confirmed", (s) => ["SELECT * FROM app.first_post_confirmed($1)", [s.ws]]],
  ["confirming_operations", (s) => ["SELECT * FROM app.confirming_operations($1)", [s.ws]]],
  [
    "post_delete",
    (s) => [
      "SELECT * FROM app.post_delete($1, $2, $3, NULL, $4::jsonb, 'req-key-delete', $5)",
      [s.ws, s.post, s.version, FACTS, IP],
    ],
  ],
  [
    "post_create",
    (s) => [
      "SELECT * FROM app.post_create($1, $2::jsonb, $3)",
      [s.ws, EMPTY_SNAPSHOT, snapshotHash(`create-${s.ws}`)],
    ],
  ],
  ["post_discard", (s) => ["SELECT * FROM app.post_discard($1, $2, $3)", [s.ws, s.post, s.version]]],
  ["channel_rename", (s) => ["SELECT app.channel_rename($1, $2, 'Renamed by a key')", [s.ws, s.channel]]],
  [
    "media_register",
    (s) => [
      "SELECT app.media_register($1, 'up.png', 'image/png', 'upload', NULL, NULL, NULL, $2, NULL) AS id",
      [s.ws, DECLARED],
    ],
  ],
  [
    "media_set_multipart",
    (s) => [
      "SELECT app.media_set_multipart($1, $2, 'upload-1', decode(repeat('ab', 32), 'hex'), $3) AS id",
      [s.ws, s.pending, DECLARED],
    ],
  ],
  [
    "media_mark_uploaded",
    (s) => [
      "SELECT * FROM app.media_mark_uploaded($1, $2, decode(repeat('cd', 32), 'hex'), $3, 'image/png')",
      [s.ws, s.pending, DECLARED],
    ],
  ],
  [
    "media_advance",
    (s) => [
      "SELECT app.media_advance($1, $2, 'pending_upload', 'deleted', NULL, NULL) AS done",
      [s.ws, s.pending],
    ],
  ],
];

interface Who {
  createdBy: string;
  revoked?: boolean;
  expired?: boolean;
  listed?: "own" | "other";
  kind?: Kind;
}
async function run(definer: string, who: Who) {
  const s = await scene();
  const call = DEFINERS.find(([name]) => name === definer)?.[1];
  if (!call) throw new Error(`no call for ${definer}`);
  const key = await t.admin((client) =>
    plantKey(client, {
      createdBy: who.createdBy,
      workspaces: [who.listed === "other" ? s.other : s.ws],
      ...(who.revoked ? { revoked: true } : {}),
      ...(who.expired ? { expired: true } : {}),
    }),
  );
  const [sql, params] = call(s);
  return t.exec(keySeat(key, s.ws, who.kind ?? "api_key"), sql, params);
}

describe("widened definers admit api_key at the creator's tier", () => {
  it.each(DEFINERS.map(([name]) => [name]))(
    "%s admits a key whose creator holds its tier",
    async (definer) => {
      const answer = await run(definer, { createdBy: creatorOf(definer).ok });
      const past = PAST_GATE[definer];
      if (past) return expect(answer.error?.message).toBe(past);
      if (NO_ROWS.has(definer)) return expect(answer.error).toBeUndefined();
      if (PAST_ANY.has(definer)) return expect(answer.error?.message).not.toBe("media: refused");
      expect(answer.error).toBeUndefined();
      expect(answer.rows).toHaveLength(1);
    },
  );

  it.each(
    DEFINERS.flatMap(([name]) =>
      (
        [
          ["a creator demoted below the tier", { createdBy: creatorOf(name).low }],
          ["a revoked key", { createdBy: creatorOf(name).ok, revoked: true }],
          ["an expired key", { createdBy: creatorOf(name).ok, expired: true }],
          ["a workspace outside the key's list", { createdBy: creatorOf(name).ok, listed: "other" }],
          ["another service kind", { createdBy: creatorOf(name).ok, kind: "oauth_client" }],
        ] as [string, Who][]
      )
        // A Viewer may read, so demoting a creator to Viewer takes nothing from a key on a read.
        .filter(([label]) => !(NO_ROWS.has(name) && label.startsWith("a creator demoted")))
        .map(([label, who]) => [name, label, who] as const),
    ),
  )("%s refuses %s", async (definer, _label, who) => {
    const answer = await run(definer, who);
    expect(answer.error?.code).toBe("42501");
    expect(answer.rows).toEqual([]);
  });
});

describe("the version writers under a key", () => {
  const versions = (post: string) =>
    t.rows("SELECT id, kind FROM app.post_versions WHERE post_id = $1 ORDER BY version_no", [post]);

  it("an autosave writes a new autosave version and answers its id", async () => {
    const s = await scene();
    const key = await t.admin((client) => plantKey(client, { createdBy: U.editor, workspaces: [s.ws] }));
    const before = await versions(s.post);
    const answer = await t.exec(
      keySeat(key, s.ws),
      "SELECT * FROM app.post_autosave($1, $2, $3, $4::jsonb, $5)",
      [s.ws, s.post, s.version, EMPTY_SNAPSHOT, snapshotHash(`autosave-write-${s.ws}`)],
    );
    const after = await versions(s.post);
    expect(answer.error).toBeUndefined();
    expect(answer.rows[0]).toMatchObject({ outcome: "ok" });
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)).toMatchObject({ id: answer.rows[0]?.version_id, kind: "autosave" });
  });

  it("post_restore stays closed to a key, since no public route calls it", async () => {
    const s = await scene();
    const key = await t.admin((client) => plantKey(client, { createdBy: U.admin, workspaces: [s.ws] }));
    const answer = await t.exec(keySeat(key, s.ws), "SELECT * FROM app.post_restore($1, $2, $3, $3)", [
      s.ws,
      s.post,
      s.version,
    ]);
    expect(answer.error?.code).toBe("42501");
    expect(await versions(s.post)).toHaveLength(1);
  });

  // The schedule route saves the version with its short links through post_save, so a key may call it when its
  // creator may edit (rank 3 and above) and not below.
  it.each([
    ["editor", U.editor, undefined, 2],
    ["viewer", U.viewer, "42501", 1],
  ])("post_save under a key made by a %s answers %s", async (_role, creator, code, count) => {
    const s = await scene();
    const key = await t.admin((client) => plantKey(client, { createdBy: creator, workspaces: [s.ws] }));
    const answer = await t.exec(
      keySeat(key, s.ws),
      "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)",
      [s.ws, s.post, s.version, EMPTY_SNAPSHOT, snapshotHash(`save-${creator}-${s.ws}`)],
    );
    expect([answer.error?.code, (await versions(s.post)).length]).toEqual([code, count]);
  });
});

describe("a post made under a key", () => {
  const originOf = (post: string) =>
    t.rows("SELECT origin, origin_principal, author_kind, author_id FROM app.posts WHERE id = $1", [post]);

  it("takes origin api and the key id as origin_principal, and a session post stays ui with no principal", async () => {
    const s = await scene();
    const key = await t.admin((client) => plantKey(client, { createdBy: U.editor, workspaces: [s.ws] }));
    const SQL = "SELECT post_id FROM app.post_create($1, $2::jsonb, $3)";
    const viaKey = await t.exec(keySeat(key, s.ws), SQL, [s.ws, EMPTY_SNAPSHOT, snapshotHash(`k-${s.ws}`)]);
    const viaSession = await t.exec(
      { principalKind: "user", principalId: U.editor, workspaceIds: [s.ws], writeWorkspaceId: s.ws },
      SQL,
      [s.ws, EMPTY_SNAPSHOT, snapshotHash(`u-${s.ws}`)],
    );
    expect(viaKey.error).toBeUndefined();
    expect(viaSession.error).toBeUndefined();
    expect(await originOf(viaKey.rows[0]?.post_id as string)).toEqual([
      { origin: "api", origin_principal: key, author_kind: "service", author_id: key },
    ]);
    expect(await originOf(viaSession.rows[0]?.post_id as string)).toEqual([
      { origin: "ui", origin_principal: null, author_kind: "user", author_id: U.editor },
    ]);
  });
});
