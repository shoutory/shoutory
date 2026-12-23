import { randomBytes } from "node:crypto";
import type { Client, PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { plantAgent } from "../support/agent-seed.js";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantGrant,
  plantPolicy,
  plantPost,
  plantRequest,
  plantVersion,
  seat,
} from "../support/approval-seed.js";
import { keySeat } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";
import { publishTarget } from "../support/published-seed.js";
import { holdThenRace, openTx, waitsForLock } from "../support/race.js";

// An edit request waits; every writer of a new version either ends it or is refused, so no later approval puts old text
// back on the network.
const t = approvalDb();

const EDIT = "SELECT * FROM app.post_edit($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8)";
const SAVE = "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)";
const AUTOSAVE = "SELECT * FROM app.post_autosave($1, $2, $3, $4::jsonb, $5)";
const RESTORE = "SELECT * FROM app.post_restore($1, $2, $3, $4)";
const APPLY = "SELECT * FROM app.apply_suggestion($1, $2, $3, $4::jsonb, $5)";
const PUBLISH = "SELECT * FROM app.post_publish_now($1, $2, $3::uuid[], $4, false)";
const DELETE = "SELECT * FROM app.post_delete($1, $2, $3, NULL::uuid[], $4::jsonb, $5, $6)";
const APPROVE = "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)";
const CHANGED = "SELECT * FROM app.post_changed_targets($1, $2, $3, $4::jsonb)";

interface Live {
  ws: string;
  post: string;
  version: string;
  variant: string;
  channel: string;
}

interface Draft {
  channel_id: string;
  post_type: "text";
  text: string;
}

const element = (channel: string, text: string): Draft => ({ channel_id: channel, post_type: "text", text });

const snapshot = (variants: Draft[]) =>
  JSON.stringify({
    version: 1,
    draft: { variants },
    resolved: { variants: [] },
    media: {},
    manifestDigest: {},
  });

// A published post an unmarked person wrote, under a policy where the editor is marked.
async function plantLive(client: Client): Promise<Live> {
  const ws = await freshWorkspace(client);
  await plantPolicy(client, ws, {});
  await markNeedsApproval(client, ws, U.editor);
  const planted = await plantPost(client, ws, { state: "scheduled", author: U.admin });
  const live = {
    ws,
    post: planted.post,
    version: planted.version,
    variant: planted.variants[0] as string,
    channel: planted.channels[0] as string,
  };
  await publishTarget(client, { ...live, parts: 1 });
  return live;
}
const live = () => t.admin(plantLive);

// Admins are never marked, so the second marked person is a member made an editor.
async function plantSecondEditor(client: Client, ws: string) {
  await client.query(
    `UPDATE app.workspace_members SET role_id = (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'editor')
      WHERE workspace_id = $1 AND user_id = $2`,
    [ws, U.approver],
  );
  await markNeedsApproval(client, ws, U.approver);
}

const editArgs = (p: Live, variants: Draft[]) => [
  p.ws,
  p.post,
  p.version,
  snapshot(variants),
  randomBytes(32),
  FACTS,
  requestId(),
  IP,
];
const edit = (p: Live, ctx: TenantCtx, text: string) =>
  t.exec(ctx, EDIT, editArgs(p, [element(p.channel, text)]));
const approve = (ws: string, request: unknown) =>
  t.exec(seat(U.approver, ws), APPROVE, [ws, request, FACTS, requestId(), IP]);
const requestState = async (id: unknown) =>
  (await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [id]))[0]?.state;
const textOf = async (variant: string) =>
  (await t.rows("SELECT text FROM app.post_variants WHERE id = $1", [variant]))[0]?.text;
const currentOf = async (post: string) =>
  (await t.rows("SELECT current_version_id AS id FROM app.posts WHERE id = $1", [post]))[0]?.id;

describe("a waiting edit and a later change of a published post", () => {
  it("S waiting edit, then another's direct edit: request withdrawn, approving it refused, live text is the newer", async () => {
    const p = await live();
    const asked = (await edit(p, seat(U.editor, p.ws), "asked text")).rows[0];
    expect(asked?.outcome).toBe("needs_approval");
    const direct = await edit(p, seat(U.admin, p.ws), "newer text");
    expect([direct.error, direct.rows[0]?.outcome]).toEqual([undefined, "ok"]);
    const late = await approve(p.ws, asked?.approval_request_id);
    expect({
      request: await requestState(asked?.approval_request_id),
      approvalRefused: late.error !== undefined,
      text: await textOf(p.variant),
    }).toEqual({ request: "withdrawn", approvalRefused: true, text: "newer text" });
  });

  it("S another writer's waiting edit: request_already_open; the asker's own replaces", async () => {
    const p = await live();
    await t.admin((client) => plantSecondEditor(client, p.ws));
    const first = (await edit(p, seat(U.editor, p.ws), "first text")).rows[0];
    const other = await edit(p, seat(U.approver, p.ws), "another's text");
    expect([other.error?.code, other.error?.message]).toEqual(["SH409", "approval: request_already_open"]);
    expect(await requestState(first?.approval_request_id)).toBe("open");
    const again = (await edit(p, seat(U.editor, p.ws), "second text")).rows[0];
    expect([
      await requestState(first?.approval_request_id),
      await requestState(again?.approval_request_id),
    ]).toEqual(["withdrawn", "open"]);
    const told = await t.rows(
      "SELECT payload ->> 'actor_id' AS actor FROM app.outbox WHERE type = 'approval.withdrawn' AND payload ->> 'request_id' = $1",
      [first?.approval_request_id],
    );
    expect(told).toEqual([{ actor: U.editor }]);
  });

  it("S approval after a direct delete is refused, nothing sent", async () => {
    const p = await live();
    const asked = (await edit(p, seat(U.editor, p.ws), "asked text")).rows[0];
    const removed = await t.exec(seat(U.admin, p.ws), DELETE, [
      p.ws,
      p.post,
      p.version,
      FACTS,
      requestId(),
      IP,
    ]);
    expect([removed.error, removed.rows[0]?.outcome]).toEqual([undefined, "ok"]);
    const late = await approve(p.ws, asked?.approval_request_id);
    expect(late.error?.message).toBe("post: post_in_flight");
    const sent = await t.rows("SELECT id FROM app.operations WHERE variant_id = $1 AND kind = 'edit'", [
      p.variant,
    ]);
    expect([sent, await textOf(p.variant)]).toEqual([[], ""]);
  });
});

interface Waiting extends Live {
  sibling: string;
  siblingChannel: string;
  request: string;
  current: string;
  comment: string;
}

const LIVE_TEXT = "live text";
const SIBLING_TEXT = "sibling text";
const stored = (p: { channel: string; siblingChannel: string }, sibling = SIBLING_TEXT) => [
  element(p.channel, LIVE_TEXT),
  element(p.siblingChannel, sibling),
];

async function plantSuggestion(client: Client, p: Omit<Waiting, "comment">) {
  const anchor = {
    variant: { channel_id: p.siblingChannel, locale: null },
    start: 0,
    end: 7,
    quote: "sibling",
  };
  return (
    await client.query(
      `INSERT INTO app.content_comments (workspace_id, post_id, version_id, anchor, author_kind, author_id, body,
         suggestion) VALUES ($1, $2, $3, $4::jsonb, 'member', $5, 'a word', '{"replacement":"Sibling"}') RETURNING id`,
      [p.ws, p.post, p.current, JSON.stringify(anchor), U.editor],
    )
  ).rows[0].id as string;
}

// A published target with a draft sibling, the current version holding both, and an open edit request of `asker`.
async function waiting(asker: (client: Client, ws: string) => Promise<string>): Promise<Waiting> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const plan = await plantPolicy(client, ws, {});
    await markNeedsApproval(client, ws, U.editor);
    const channels = [await plantChannel(client, ws), await plantChannel(client, ws)];
    const planted = await plantPost(client, ws, { state: "draft", author: U.admin, channels });
    const [variant, sibling] = planted.variants as [string, string];
    const [channel, siblingChannel] = channels as [string, string];
    await client.query("UPDATE app.post_variants SET text = $2 WHERE id = $1", [variant, LIVE_TEXT]);
    await client.query("UPDATE app.post_variants SET text = $2 WHERE id = $1", [sibling, SIBLING_TEXT]);
    const current = (
      await client.query(
        `INSERT INTO app.post_versions (workspace_id, post_id, version_no, kind, snapshot, snapshot_hash, created_by)
           VALUES ($1, $2, 2, 'save', $3::jsonb, $4, $5) RETURNING id`,
        [ws, planted.post, snapshot(stored({ channel, siblingChannel })), randomBytes(32), U.admin],
      )
    ).rows[0].id as string;
    await client.query("UPDATE app.posts SET current_version_id = $2 WHERE id = $1", [planted.post, current]);
    const at = { ws, post: planted.post, version: planted.version, variant, channel };
    await publishTarget(client, { ...at, parts: 1 });
    const wanted = await plantVersion(client, ws, planted.post, 3, U.editor);
    const request = await plantRequest(client, ws, {
      planted: { post: planted.post, version: wanted, variants: [variant], channels: [channel] },
      ...plan,
      kind: "edit",
      requestedBy: await asker(client, ws),
    });
    const made = { ...at, current, sibling, siblingChannel, request };
    return { ...made, comment: await plantSuggestion(client, made) };
  });
}

type Writer = "save" | "autosave" | "restore" | "comment apply" | "shortening publish";
const WRITERS: Writer[] = ["save", "autosave", "restore", "comment apply", "shortening publish"];

async function write(client: PoolClient, writer: Writer, p: Waiting): Promise<void> {
  const changed = snapshot(stored(p, "a changed sibling text"));
  const full = [p.ws, p.post, p.current, changed, randomBytes(32)];
  if (writer === "restore") await client.query(RESTORE, [p.ws, p.post, p.current, p.current]);
  else if (writer === "autosave") await client.query(AUTOSAVE, full);
  else if (writer === "comment apply")
    await client.query(APPLY, [p.ws, p.comment, p.current, changed, randomBytes(32)]);
  else {
    const saved = await client.query(SAVE, full);
    if (writer === "shortening publish")
      await client.query(PUBLISH, [p.ws, p.post, [p.sibling], saved.rows[0].version_id]);
  }
}

// The writer's own transaction, as the route runs it: committed whole or not at all.
async function written(ctx: TenantCtx, writer: Writer, p: Waiting): Promise<string | undefined> {
  const client = await openTx(t.pool("app"), ctx);
  try {
    await write(client, writer, p);
    await client.query("COMMIT");
    return undefined;
  } catch (error) {
    return (error as Error).message;
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe("S save while an edit waits, by writer", () => {
  it.each(WRITERS)("S the asker's %s withdraws the request", async (writer) => {
    const p = await waiting(async () => U.editor);
    expect(await written(seat(U.editor, p.ws), writer, p)).toBeUndefined();
    expect(await requestState(p.request)).toBe("withdrawn");
  });

  it.each(WRITERS)("S another person's %s is refused, request and draft unchanged", async (writer) => {
    const p = await waiting(async () => U.editor);
    expect(await written(seat(U.admin, p.ws), writer, p)).toBe("approval: request_already_open");
    expect([await requestState(p.request), await currentOf(p.post)]).toEqual(["open", p.current]);
  });
});

interface Pair {
  by: "person" | "their agent";
  saver: "person" | "their agent" | "second person's key" | "second person's supervised agent";
  withdraws: boolean;
}
const PAIRS: Pair[] = [
  { by: "person", saver: "their agent", withdraws: true },
  { by: "their agent", saver: "person", withdraws: true },
  { by: "their agent", saver: "their agent", withdraws: true },
  { by: "person", saver: "second person's key", withdraws: false },
  { by: "their agent", saver: "second person's key", withdraws: false },
  { by: "their agent", saver: "second person's supervised agent", withdraws: false },
];

async function agentOf(client: Client, ws: string, createdBy: string, mode: "bounded" | "supervised") {
  return (await plantAgent(client, { ws, createdBy, scopes: ["posts:create"], policy: { mode } })).key;
}

describe("S the asker is the person and their agent, and nobody else", () => {
  it.each(PAIRS)("S asked by $by, saved by $saver: withdraws is $withdraws", async (row) => {
    let own = "";
    const p = await waiting(async (client, ws) => {
      own = await agentOf(client, ws, U.editor, "bounded");
      return row.by === "person" ? U.editor : own;
    });
    const second = row.saver.startsWith("second")
      ? await t.admin((client) =>
          agentOf(client, p.ws, U.admin, row.saver.includes("supervised") ? "supervised" : "bounded"),
        )
      : undefined;
    const ctx = row.saver === "person" ? seat(U.editor, p.ws) : keySeat(second ?? own, p.ws);
    const refusal = await written(ctx, "save", p);
    expect([refusal, await requestState(p.request)]).toEqual(
      row.withdraws ? [undefined, "withdrawn"] : ["approval: request_already_open", "open"],
    );
  });
});

describe("S a save and the approval of the waiting edit at the same moment", () => {
  it.each(["approval first", "save first"] as const)(
    "S %s: no deadlock, and the live text is never older than the last accepted write",
    async (order) => {
      const p = await live();
      const asked = (await edit(p, seat(U.editor, p.ws), "asked text")).rows[0];
      const approver = await openTx(t.pool("app"), seat(U.approver, p.ws));
      const saver = await openTx(t.pool("app"), seat(U.editor, p.ws));
      let outcome: unknown;
      const approval = (client: PoolClient) =>
        client.query(APPROVE, [p.ws, asked?.approval_request_id, FACTS, requestId(), IP]);
      const save = async (client: PoolClient) => {
        const made = await client.query(SAVE, [
          p.ws,
          p.post,
          p.version,
          snapshot([element(p.channel, "")]),
          randomBytes(32),
        ]);
        outcome = made.rows[0].outcome;
      };
      const [first, second] = order === "approval first" ? [approval, save] : [save, approval];
      const clients = order === "approval first" ? [approver, saver] : [saver, approver];
      const { secondError } = await holdThenRace(
        t.rows,
        clients[0] as PoolClient,
        clients[1] as PoolClient,
        (client, n) => (n === 1 ? first : second)(client),
      );
      const failed = secondError as { code?: string } | undefined;
      expect(failed?.code).not.toBe("40P01");
      // Approval first: the save finds a newer version. Save first: the approval finds no open request.
      expect([outcome, failed !== undefined, await textOf(p.variant)]).toEqual(
        order === "approval first" ? ["stale", false, "asked text"] : ["ok", true, ""],
      );
    },
  );
});

// Saves, lets the approval of the waiting edit arrive and wait, and only then publishes in the same transaction, as a
// publish that shortens links does.
async function publishAcrossApproval(
  p: Live,
  sibling: { channel: string; variant: string },
  request: unknown,
) {
  const sender = await openTx(t.pool("app"), seat(U.editor, p.ws));
  const approver = await openTx(t.pool("app"), seat(U.approver, p.ws));
  const codeOf = (error: unknown) => (error as { code?: string }).code ?? "error";
  try {
    const draft = snapshot([element(p.channel, ""), element(sibling.channel, SIBLING_TEXT)]);
    const saved = await sender.query(SAVE, [p.ws, p.post, p.version, draft, randomBytes(32)]);
    const pid = (await approver.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    const approval = approver
      .query(APPROVE, [p.ws, request, FACTS, requestId(), IP])
      .then(() => undefined, codeOf);
    await waitsForLock(t.rows, pid, 10_000);
    const published = await sender
      .query(PUBLISH, [p.ws, p.post, [sibling.variant], saved.rows[0].version_id])
      .then(() => undefined, codeOf);
    await sender.query("COMMIT");
    const approved = await approval;
    await approver.query(approved ? "ROLLBACK" : "COMMIT");
    return { published, approved };
  } finally {
    for (const client of [sender, approver]) {
      await client.query("ROLLBACK");
      client.release();
    }
  }
}

describe("S a publish that saves first, while the waiting edit is approved", () => {
  it("S no deadlock: the publish goes through, the approval is refused, and the live text stays", async () => {
    const p = await live();
    const asked = (await edit(p, seat(U.editor, p.ws), "asked text")).rows[0];
    const sibling = await t.admin((client) => withSibling(client, p));
    const { published, approved } = await publishAcrossApproval(p, sibling, asked?.approval_request_id);
    expect([published, approved === "40P01"]).toEqual([undefined, false]);
    expect([approved !== undefined, await textOf(p.variant)]).toEqual([true, ""]);
  });
});

// The publish request is not committed yet when the caller takes its request locks, so the caller cannot lock it in
// order once it holds the post.
describe("S a publish request that opens while the caller waits for the post", () => {
  type Sibling = { channel: string; variant: string };
  const both = (p: Live, sibling: Sibling) => [
    element(p.channel, "newer text"),
    element(sibling.channel, SIBLING_TEXT),
  ];

  it.each<[string, string, (p: Live, sibling: Sibling) => unknown[]]>([
    [
      "the changed-targets function",
      CHANGED,
      (p, sibling) => [p.ws, p.post, p.version, snapshot(both(p, sibling))],
    ],
    ["an edit", EDIT, (p, sibling) => editArgs(p, both(p, sibling))],
    [
      "a shortening save",
      SAVE,
      // A save may not change what went out, so it shortens the target still to go.
      (p, sibling) => [
        p.ws,
        p.post,
        p.version,
        snapshot([element(p.channel, ""), element(sibling.channel, "shortened")]),
        randomBytes(32),
      ],
    ],
  ])("S %s is refused and writes nothing", async (_name, sql, args) => {
    const p = await live();
    const sibling = await t.admin((client) => withSibling(client, p));
    const publisher = await openTx(t.pool("app"), seat(U.editor, p.ws));
    const caller = await openTx(t.pool("app"), seat(U.admin, p.ws));
    let opened: unknown;
    const { secondError } = await holdThenRace(t.rows, publisher, caller, async (client, n) => {
      if (n === 2) return client.query(sql, args(p, sibling));
      opened = (await client.query(PUBLISH, [p.ws, p.post, [sibling.variant], p.version])).rows[0].outcome;
    });
    expect(opened).toBe("needs_approval");
    expect((secondError as Error | undefined)?.message).toBe("approval: request_already_open");
    const texts = [await textOf(p.variant), await textOf(sibling.variant)];
    expect([texts, await currentOf(p.post)]).toEqual([["", SIBLING_TEXT], p.version]);
  });
});

async function withSibling(client: Client, p: Live) {
  const channel = await plantChannel(client, p.ws);
  const variant = (
    await client.query(
      `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, text, schedule_state)
         VALUES ($1, $2, $3, $4, 'draft') RETURNING id`,
      [p.ws, p.post, channel, SIBLING_TEXT],
    )
  ).rows[0].id as string;
  return { channel, variant };
}

describe("an edit of a live post names every target", () => {
  it("S omitting a target is refused; a partly published post is corrected and the other target stays", async () => {
    const p = await live();
    const sibling = await t.admin(async (client) => {
      const made = await withSibling(client, p);
      await client.query("UPDATE app.post_variants SET schedule_state = 'approved' WHERE id = $1", [
        made.variant,
      ]);
      const plan = await client.query("SELECT id FROM app.approval_policies WHERE workspace_id = $1", [p.ws]);
      const request = await plantRequest(client, p.ws, {
        planted: { post: p.post, version: p.version, variants: [made.variant], channels: [made.channel] },
        policy: plan.rows[0].id as string,
        plan: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver] }],
      });
      await plantGrant(client, p.ws, { request, variant: made.variant, fingerprint: "planted" });
      return made;
    });
    const otherRows = () =>
      t.rows(
        `SELECT to_jsonb(v) AS variant, (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM app.approval_requests AS r
           WHERE r.post_id = v.post_id) AS requests, (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id)
           FROM app.approval_grants AS g WHERE g.variant_id = v.id) AS grants
         FROM app.post_variants AS v WHERE v.id = $1`,
        [sibling.variant],
      );
    const before = await otherRows();
    const omitted = await t.exec(seat(U.admin, p.ws), EDIT, editArgs(p, [element(p.channel, "corrected")]));
    expect(omitted.error?.message).toBe("post: targets_missing");
    const all = [element(p.channel, "corrected"), element(sibling.channel, SIBLING_TEXT)];
    const done = await t.exec(seat(U.admin, p.ws), EDIT, editArgs(p, all));
    expect([done.error, done.rows[0]?.outcome]).toEqual([undefined, "ok"]);
    expect([await otherRows(), await textOf(p.variant)]).toEqual([before, "corrected"]);
  });

  it("S after someone else's live edit, a marked writer who sends their never-frozen sibling still waits", async () => {
    const p = await live();
    expect((await edit(p, seat(U.admin, p.ws), "the admin's text")).rows[0]?.outcome).toBe("ok");
    const sibling = await t.admin((client) => withSibling(client, p));
    const sent = await t.exec(seat(U.editor, p.ws), PUBLISH, [
      p.ws,
      p.post,
      [sibling.variant],
      await currentOf(p.post),
    ]);
    expect([sent.error, sent.rows[0]?.outcome]).toEqual([undefined, "needs_approval"]);
  });
});

const CARD = { uri: "https://a.example/x", title: "A page", description: "" };

describe("S a link card is part of what was approved", () => {
  async function changedBy(stored: object | null, sent: object | null): Promise<unknown[]> {
    const p = await live();
    await t.rows("UPDATE app.post_variants SET card = $2 WHERE id = $1", [p.variant, stored]);
    const [kept] = await t.rows(`SELECT "text" FROM app.post_variants WHERE id = $1`, [p.variant]);
    const same = { ...element(p.channel, String(kept?.text ?? "")), ...(sent ? { card: sent } : {}) };
    const answer = await t.exec(seat(U.admin, p.ws), CHANGED, [p.ws, p.post, p.version, snapshot([same])]);
    return answer.rows;
  }

  it.each([
    ["the same card", CARD, CARD, 0],
    ["no card before or after", null, null, 0],
    ["another card title", CARD, { ...CARD, title: "Another" }, 1],
    ["the card taken away", CARD, null, 1],
  ])("S %s", async (_what, stored, sent, changed) => {
    expect(await changedBy(stored, sent)).toHaveLength(changed);
  });
});

describe("S the changed targets of an edit", () => {
  it("S another workspace's post is refused by the changed-targets function and by post_edit", async () => {
    const theirs = await live();
    const mine = await live();
    const args = [mine.ws, theirs.post, theirs.version, snapshot([element(theirs.channel, "x")])];
    const changed = await t.exec(seat(U.admin, mine.ws), CHANGED, args);
    const edited = await t.exec(seat(U.admin, mine.ws), EDIT, [
      ...args,
      randomBytes(32),
      FACTS,
      requestId(),
      IP,
    ]);
    expect([changed.error?.code, edited.error?.code]).toEqual(["42501", "42501"]);
  });
});
