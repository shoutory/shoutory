import { randomUUID } from "node:crypto";
import { CALENDAR_STATES } from "@shoutory/core/calendar";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, plantPost, plantRequest, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import {
  type LinkKind,
  plantContact,
  plantGrant,
  plantPortalPolicy,
  portalCtx,
  portalExec,
} from "../support/portal-seed.js";
import { holdThenRace, openTx } from "../support/race.js";
import {
  digest,
  plantMedium,
  plantShareLink,
  plantShown,
  type ShareKind,
  type ShareState,
  shareCtx,
} from "../support/share-seed.js";

const t = approvalDb();
const IP = Buffer.alloc(32, 5);
const RACE_WAIT_MS = 3000;
const job = (purpose: string): TenantCtx => ({ principalKind: "job", jobPurpose: purpose });

const OPEN = "SELECT * FROM app.share_open($1, $2, $3, $4, $5, $6, $7)";
const CONTEXT = "SELECT * FROM app.share_context($1)";
const RANGE = "SELECT * FROM app.share_calendar_range($1, $2::timestamptz, $3::timestamptz)";
const PREVIEW = "SELECT app.share_preview($1) AS view";
const COMMENT = "SELECT app.share_preview_comment($1, $2, 'A Visitor', $3, $4) AS made";
const MEDIA = "SELECT * FROM app.share_media($1, $2, $3)";
const CREATE = "SELECT app.create_share_link($1, $2, $3, $4::timestamptz, $5) AS id";
const REVOKE = "SELECT app.revoke_share_link($1, $2)";
const SOON = "2000-01-01T00:00:00Z";
const LATE = "2100-01-01T00:00:00Z";

const asShare = (ws: string, link: string, kind: LinkKind, sql: string, params: unknown[]) =>
  portalExec(t.pool("app"), shareCtx(ws, link), kind, sql, params);
const DAY_MS = 86_400_000;
const range = (ws: string, link: string) =>
  asShare(ws, link, "calendar", RANGE, [
    ws,
    new Date(Date.now() - 30 * DAY_MS).toISOString(),
    new Date(Date.now() + 30 * DAY_MS).toISOString(),
  ]);
const linkRow = async (id: string) =>
  (
    await t.rows(
      "SELECT consumed_at, revoked_at, device_cookie_hash, last_used_at FROM app.share_links WHERE id = $1",
      [id],
    )
  )[0] as {
    consumed_at: Date | null;
    revoked_at: Date | null;
    device_cookie_hash: Buffer | null;
    last_used_at: Date | null;
  };
const openLink = (
  token: Buffer,
  kind: string,
  device: Buffer,
  current: Buffer | null = null,
  drained = false,
) => t.exec(job("share_open"), OPEN, [token, kind, device, current, "req", IP, drained]);
const audits = (action: string, resource: string) =>
  t.rows("SELECT metadata FROM app.audit_logs WHERE action = $1 AND resource_id = $2", [action, resource]);

interface Calendar {
  ws: string;
  link: string;
  token: Buffer;
}
async function calendar(ws?: string): Promise<Calendar> {
  return t.admin(async (client) => {
    const home = ws ?? (await freshWorkspace(client));
    const planted = await plantShareLink(client, home, "calendar");
    return { ws: home, link: planted.link, token: planted.token };
  });
}

interface Preview {
  ws: string;
  link: string;
  token: Buffer;
  post: string;
  version: string;
  medium: string;
  outside: string;
}
async function preview(state: ShareState = "live"): Promise<Preview> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const medium = await plantMedium(client, ws, "shared");
    const outside = await plantMedium(client, ws, "outside");
    const shown = await plantShown(client, ws, {
      text: "pinned preview text",
      newerText: "unapproved newer text",
      media: medium,
    });
    const planted = await plantShareLink(client, ws, "preview", {
      state,
      item: { post: shown.post, version: shown.version },
    });
    return {
      ws,
      link: planted.link,
      token: planted.token,
      post: shown.post,
      version: shown.version,
      medium,
      outside,
    };
  });
}

describe("share_calendar_range", () => {
  it("returns only this link's workspace, explicit columns, the state-map states, and nothing after revoke, expiry or archive", async () => {
    const mine = await calendar();
    const other = await t.admin((client) => freshWorkspace(client));
    await t.admin(async (client) => {
      await plantShown(client, mine.ws, { text: "mine" });
      await plantShown(client, other, { text: "theirs" });
    });
    const seen = await range(mine.ws, mine.link);
    expect(seen.error).toBeUndefined();
    expect(seen.rows).toHaveLength(1);
    expect(Object.keys(seen.rows[0] ?? {}).sort()).toEqual([
      "channel_name",
      "due_tz",
      "excerpt",
      "local_due",
      "ref",
      "status",
      "truncated",
    ]);
    expect(seen.rows[0]).toMatchObject({ excerpt: "mine", status: "scheduled" });
    const foreign = await range(other, mine.link);
    expect(foreign.error?.code).toBe("42501");
    for (const [how, ending] of [
      ["revoke", "UPDATE app.share_links SET revoked_at = now() WHERE id = $1"],
      ["expiry", "UPDATE app.share_links SET expires_at = now() - interval '1 second' WHERE id = $1"],
    ] as const) {
      const w = await calendar();
      await t.admin((client) => plantShown(client, w.ws, { text: how }));
      await t.rows(ending, [w.link]);
      expect((await range(w.ws, w.link)).error?.code).toBe("42501");
    }
    const archived = await calendar();
    await t.admin((client) => plantShown(client, archived.ws, { text: "archived" }));
    await t.rows("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [archived.ws]);
    expect((await range(archived.ws, archived.link)).error?.code).toBe("42501");
  });
});

type Plant = { scheduleState: string } | { opState: string };
const ops = (opState: string, shown: "scheduled" | "published" | null) => ({ plant: { opState }, shown });
const own = (scheduleState: string, shown: "scheduled" | "published" | null) => ({
  plant: { scheduleState },
  shown,
});
// One entry per calendar state, so a state added to the calendar fails the typecheck until it is placed here.
const SHOWN: Record<
  (typeof CALENDAR_STATES)[number],
  { plant: Plant; shown: "scheduled" | "published" | null }
> = {
  draft: own("draft", null),
  needs_approval: own("needs_approval", null),
  approved: own("approved", null),
  scheduled: own("scheduled", "scheduled"),
  held: own("held", "scheduled"),
  in_progress: own("in_progress", "scheduled"),
  settled: own("settled", "published"),
  pending: ops("pending", "scheduled"),
  claimed: ops("claimed", "scheduled"),
  processing: ops("processing", "scheduled"),
  dispatching: ops("dispatching", "scheduled"),
  provider_accepted: ops("provider_accepted", "scheduled"),
  retry_wait: ops("retry_wait", "scheduled"),
  paused: ops("paused", "scheduled"),
  blocked_reconnect: ops("blocked_reconnect", "scheduled"),
  unknown_external_state: ops("unknown_external_state", "scheduled"),
  reconciling: ops("reconciling", "scheduled"),
  needs_human: ops("needs_human", "scheduled"),
  unverified: ops("unverified", "scheduled"),
  published: ops("published", "published"),
  failed: ops("failed", null),
  cancelled: ops("cancelled", null),
  missed: ops("missed", null),
  superseded_after_unknown_outcome: ops("superseded_after_unknown_outcome", null),
};

describe("the states share_calendar_range shows", () => {
  it.each(CALENDAR_STATES)("shows %s as the closed map says", async (state) => {
    const { plant, shown } = SHOWN[state];
    const w = await calendar();
    await t.admin((client) => plantShown(client, w.ws, { scheduleState: "scheduled", ...plant }));
    const answer = await range(w.ws, w.link);
    expect(answer.error).toBeUndefined();
    expect(answer.rows.map((row) => row.status)).toEqual(shown === null ? [] : [shown]);
  });

  it("shows a published post as published while an edit or delete of it is in flight", async () => {
    const w = await calendar();
    await t.admin(async (client) => {
      const shown = await plantShown(client, w.ws, { scheduleState: "settled", opState: "published" });
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           fencing_token, last_actor, idempotency_marker, requested_by, lease_seconds, due_at, next_attempt_at,
           lateness_deadline)
         VALUES ($1, $2, $3, 'fixture_oauth', 'publish.fixture_oauth', 'delete', 'processing', 'none', 1, 'S', $4, $5,
           60, now(), now(), now() + interval '2 hours')`,
        [w.ws, shown.variant, shown.channel, randomUUID(), U.editor],
      );
      await client.query("COMMIT");
    });
    const answer = await range(w.ws, w.link);
    expect(answer.rows.map((row) => row.status)).toEqual(["published"]);
  });
});

describe("the window of share_calendar_range", () => {
  it("bounds the range itself: over 62 days, or an end not after the start, is refused", async () => {
    const w = await calendar();
    const over = await asShare(w.ws, w.link, "calendar", RANGE, [w.ws, SOON, "2000-04-01T00:00:00Z"]);
    const empty = await asShare(w.ws, w.link, "calendar", RANGE, [w.ws, LATE, SOON]);
    const edge = await asShare(w.ws, w.link, "calendar", RANGE, [w.ws, SOON, "2000-03-03T00:00:00Z"]);
    expect([over.error?.code, empty.error?.code, edge.error]).toEqual(["22023", "22023", undefined]);
  });

  it("answers the first 1000 items with a truncated flag, and no flag at exactly 1000", async () => {
    const w = await calendar();
    await t.admin(async (client) => {
      const shown = await plantShown(client, w.ws, {});
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, locale, schedule_state, local_due, due_tz,
           due_at, frozen_version_id)
         SELECT $1, $2, $3, 'xx-' || g, 'scheduled', now() + interval '1 day', 'UTC', now() + interval '1 day', $4
         FROM generate_series(1, 1000) AS g`,
        [w.ws, shown.post, shown.channel, shown.version],
      );
    });
    const next2days = "SELECT * FROM app.share_calendar_range($1, now(), now() + interval '2 days')";
    const over = await asShare(w.ws, w.link, "calendar", next2days, [w.ws]);
    expect(over.rows).toHaveLength(1000);
    expect(new Set(over.rows.map((row) => row.truncated))).toEqual(new Set([true]));
    await t.rows("DELETE FROM app.post_variants WHERE workspace_id = $1 AND locale = 'xx-1'", [w.ws]);
    const exact = await asShare(w.ws, w.link, "calendar", next2days, [w.ws]);
    expect(exact.rows).toHaveLength(1000);
    expect(new Set(exact.rows.map((row) => row.truncated))).toEqual(new Set([false]));
  });

  it("takes the excerpt from the frozen version, never from a newer unapproved one", async () => {
    const w = await calendar();
    await t.admin((client) => plantShown(client, w.ws, { text: "frozen text", newerText: "newer text" }));
    const answer = await range(w.ws, w.link);
    expect(answer.rows.map((row) => row.excerpt)).toEqual(["frozen text"]);
  });
});

// The keys of the one channel in a preview: the network is what names the content warning a target carries.
const CHANNEL_KEYS = [["display_name", "provider_id"]];

describe("share_preview", () => {
  it("returns only the pinned post and version, never a draft not in share_link_items, never another post; a deleted post kills the link", async () => {
    const w = await preview();
    const elsewhere = await t.admin((client) =>
      plantShown(client, w.ws, { text: "another post text", scheduleState: "draft" }),
    );
    const seen = await asShare(w.ws, w.link, "preview", PREVIEW, [w.ws]);
    expect(seen.error).toBeUndefined();
    const text = JSON.stringify(seen.rows[0]?.view);
    expect(text).toContain("pinned preview text");
    expect(text).not.toContain("unapproved newer text");
    expect(text).not.toContain("another post text");
    expect(text).not.toContain(elsewhere.post);
    const calendarOnly = await t.admin((client) => plantShareLink(client, w.ws, "calendar"));
    expect((await asShare(w.ws, calendarOnly.link, "calendar", PREVIEW, [w.ws])).error?.code).toBe("42501");
    await t.rows("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [w.post]);
    expect((await asShare(w.ws, w.link, "preview", PREVIEW, [w.ws])).error?.code).toBe("42501");
  });

  it("builds its targets from the pinned snapshot: a channel added or re-frozen later changes nothing, and no handle leaves", async () => {
    const w = await preview();
    await t.admin(async (client) => {
      const added = await plantShown(client, w.ws, { text: "added later" });
      await client.query(
        "INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state) VALUES ($1, $2, $3, 'draft')",
        [w.ws, w.post, added.channel],
      );
      await client.query("UPDATE app.post_variants SET frozen_version_id = NULL WHERE post_id = $1", [
        w.post,
      ]);
    });
    const seen = await asShare(w.ws, w.link, "preview", PREVIEW, [w.ws]);
    expect(seen.error).toBeUndefined();
    const view = seen.rows[0]?.view as { targets: object[]; channels: Record<string, object> };
    expect(view.targets.map((target) => Object.keys(target).sort())).toEqual([
      ["channel_id", "due_at", "due_tz", "local_due", "locale", "post_type", "published_at"],
    ]);
    expect(view.targets).toEqual([expect.objectContaining({ published_at: null })]);
    expect(Object.values(view.channels).map((channel) => Object.keys(channel).sort())).toEqual(CHANNEL_KEYS);
  });

  it("shows a post that was never scheduled, with no schedule", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const draft = await t.admin(async (client) => {
      const shown = await plantShown(client, ws, { text: "draft only", scheduleState: "draft" });
      await client.query(
        "UPDATE app.post_variants SET local_due = NULL, due_tz = NULL, due_at = NULL WHERE post_id = $1",
        [shown.post],
      );
      return { shown, planted: await plantShareLink(client, ws, "preview", { item: shown }) };
    });
    const seen = await asShare(ws, draft.planted.link, "preview", PREVIEW, [ws]);
    expect(seen.error).toBeUndefined();
    const view = seen.rows[0]?.view as { targets: { local_due: string | null }[] };
    expect(view.targets).toEqual([expect.objectContaining({ local_due: null })]);
  });
});

describe("share_open", () => {
  it("consumes a preview by exactly one open and leaves a calendar unconsumed; a second calendar device replaces the first", async () => {
    const p = await preview();
    const first = await openLink(p.token, "preview", digest("dev-1"));
    expect(first.rows[0]).toMatchObject({ outcome: "opened" });
    expect(Object.keys(first.rows[0] ?? {}).sort()).toEqual(["expires_at", "outcome", "own_device"]);
    const second = await openLink(p.token, "preview", digest("dev-2"));
    expect(second.rows[0]).toMatchObject({ outcome: "consumed", own_device: false });
    const own = await openLink(p.token, "preview", digest("dev-3"), digest("dev-1"));
    expect(own.rows[0]).toMatchObject({ outcome: "consumed", own_device: true });
    expect((await linkRow(p.link)).device_cookie_hash).toEqual(digest("dev-1"));
    expect((await audits("share.opened", p.link)).length).toBe(1);

    const c = await calendar();
    const one = await openLink(c.token, "calendar", digest("cal-1"));
    const two = await openLink(c.token, "calendar", digest("cal-2"), digest("cal-1"));
    expect([one.rows[0]?.outcome, two.rows[0]?.outcome]).toEqual(["opened", "opened"]);
    const stored = await linkRow(c.link);
    expect([stored.consumed_at, stored.device_cookie_hash, stored.last_used_at === null]).toEqual([
      null,
      digest("cal-2"),
      false,
    ]);
    expect((await t.exec(job("share_context"), CONTEXT, [digest("cal-1")])).rows).toEqual([]);
    expect((await t.exec(job("share_context"), CONTEXT, [digest("cal-2")])).rows).toHaveLength(1);
  });

  it("unknown, revoked, expired and wrong-kind tokens answer identically", async () => {
    const live = await preview();
    const revoked = await preview("revoked");
    const expired = await preview("expired");
    const asked = [
      [digest("no-such-token"), "preview"],
      [revoked.token, "preview"],
      [expired.token, "preview"],
      [live.token, "calendar"],
    ] as const;
    const answers = await Promise.all(
      asked.map(([token, kind]) =>
        t.exec(job("share_open"), OPEN, [token, kind, digest(`dev-${randomUUID()}`), null, "req", IP, false]),
      ),
    );
    expect(answers.map((answer) => answer.error)).toEqual(Array(4).fill(undefined));
    expect(answers[0]?.rows[0]).toMatchObject({ outcome: "dead" });
    expect(new Set(answers.map((answer) => JSON.stringify(answer.rows))).size).toBe(1);
    expect((await linkRow(live.link)).consumed_at).toBeNull();
  });
});

describe("share_open on archived and locked links", () => {
  it("answers unavailable for an archived workspace, consumes no preview, and portal_context refuses it too", async () => {
    const p = await preview();
    await t.rows("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [p.ws]);
    const opened = await openLink(p.token, "preview", digest("dev-a"));
    expect(opened.rows[0]?.outcome).toBe("unavailable");
    expect((await linkRow(p.link)).consumed_at).toBeNull();
    const device = digest("archived-device");
    await t.rows("UPDATE app.share_links SET device_cookie_hash = $2 WHERE id = $1", [p.link, device]);
    expect((await t.exec(job("share_context"), CONTEXT, [device])).rows).toEqual([]);
    const refused = await Promise.all([
      asShare(p.ws, p.link, "preview", PREVIEW, [p.ws]),
      asShare(p.ws, p.link, "preview", COMMENT, [p.ws, "a comment", "req", IP]),
      asShare(p.ws, p.link, "preview", MEDIA, [p.ws, p.medium, "thumb"]),
    ]);
    expect(refused.map((answer) => answer.error?.code)).toEqual(["42501", "42501", "42501"]);
    const review = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const contact = await plantContact(client, ws);
      const { device: reviewDevice } = await plantGrant(client, ws, contact);
      return { ws, reviewDevice };
    });
    const live = await t.exec(job("portal_context"), "SELECT * FROM app.portal_context($1)", [
      review.reviewDevice,
    ]);
    expect(live.rows).toHaveLength(1);
    await t.rows("UPDATE app.workspaces SET archived_at = now() WHERE id = $1", [review.ws]);
    const gone = await t.exec(job("portal_context"), "SELECT * FROM app.portal_context($1)", [
      review.reviewDevice,
    ]);
    expect(gone.rows).toEqual([]);
  });

  it("audits a drained take as share.link_locked and a plain one not", async () => {
    const p = await preview();
    await openLink(p.token, "preview", digest("dev-x"), null, true);
    expect((await audits("share.link_locked", p.link)).length).toBe(1);
    const q = await preview();
    await openLink(q.token, "preview", digest("dev-y"));
    expect((await audits("share.link_locked", q.link)).length).toBe(0);
  });
});

describe("share_open input and callers", () => {
  it.each([
    ["a null token", [null, "preview", digest("d"), null, "req", IP, false]],
    ["a short token", [Buffer.alloc(8), "preview", digest("d"), null, "req", IP, false]],
    ["an unknown kind", [digest("t"), "report", digest("d"), null, "req", IP, false]],
    ["a short IP digest", [digest("t"), "preview", digest("d"), null, "req", Buffer.alloc(8), false]],
  ])("answers 22023 for %s", async (_title, params) => {
    expect((await t.exec(job("share_open"), OPEN, params)).error?.code).toBe("22023");
  });

  it("refuses every caller that is not the open job", async () => {
    const p = await preview();
    const params = [p.token, "preview", digest("d"), null, "req", IP, false];
    const callers = [seat(U.admin, p.ws), shareCtx(p.ws, p.link), job("portal_open"), job("share_context")];
    const answers = await Promise.all(callers.map((ctx) => t.exec(ctx, OPEN, params)));
    expect(answers.map((answer) => answer.error?.code)).toEqual(Array(4).fill("42501"));
  });
});

type Side = "open" | "revoke" | "comment";
const statement = (side: Side, w: Preview, n: 1 | 2): [string, unknown[]] => {
  if (side === "open")
    return [OPEN, [w.token, "preview", digest(`race-${n}-${w.link}`), null, "req", IP, false]];
  if (side === "revoke") return [REVOKE, [w.ws, w.link]];
  return [COMMENT, [w.ws, `race comment ${n}`, "req", IP]];
};
async function race(first: Side, second: Side, w: Preview) {
  const results: Record<string, Record<string, unknown>[]> = {};
  const open = (side: Side) =>
    side === "open"
      ? openTx(t.pool("app"), job("share_open"))
      : side === "revoke"
        ? openTx(t.pool("app"), seat(U.admin, w.ws))
        : openTx(t.pool("app"), { ...shareCtx(w.ws, w.link), portalLinkKind: "preview" });
  const write = async (client: Awaited<ReturnType<typeof openTx>>, n: 1 | 2) => {
    const side = n === 1 ? first : second;
    const [sql, params] = statement(side, w, n);
    results[`${n}:${side}`] = (await client.query(sql, params)).rows;
  };
  const a = await open(first);
  const b = await open(second);
  const outcome = await holdThenRace(t.rows, a, b, write, RACE_WAIT_MS);
  return { results, secondError: outcome.secondError as { message?: string } | undefined };
}
const commentsOf = (post: string) =>
  t.rows("SELECT author_kind, author_id FROM app.content_comments WHERE post_id = $1", [post]);

describe("share links racing", () => {
  it("open against open: exactly one open wins", async () => {
    const w = await preview();
    const { results, secondError } = await race("open", "open", w);
    expect(secondError).toBeUndefined();
    expect([results["1:open"]?.[0]?.outcome, results["2:open"]?.[0]?.outcome]).toEqual([
      "opened",
      "consumed",
    ]);
  });

  it("open against revoke: revoke first, the open finds it dead and consumes nothing", async () => {
    const w = await preview();
    const { results } = await race("revoke", "open", w);
    expect(results["2:open"]?.[0]?.outcome).toBe("dead");
    expect((await linkRow(w.link)).consumed_at).toBeNull();
  });

  it("open against revoke: open first, the revoke then ends the opened link", async () => {
    const w = await preview();
    const { results } = await race("open", "revoke", w);
    expect(results["1:open"]?.[0]?.outcome).toBe("opened");
    const stored = await linkRow(w.link);
    expect([stored.consumed_at === null, stored.revoked_at === null]).toEqual([false, false]);
  });

  it("comment against revoke: revoke first, the comment is refused and nothing is written", async () => {
    const w = await preview("consumed");
    const { secondError } = await race("revoke", "comment", w);
    expect(secondError?.message).toMatch(/^share:/);
    expect(await commentsOf(w.post)).toEqual([]);
  });

  it("comment against revoke: comment first, it lands and the revoke then ends the link", async () => {
    const w = await preview("consumed");
    const { secondError } = await race("comment", "revoke", w);
    expect(secondError).toBeUndefined();
    expect(await commentsOf(w.post)).toHaveLength(1);
    expect((await linkRow(w.link)).revoked_at).not.toBeNull();
  });
});

describe("share_preview_comment", () => {
  it("stores the comment and its typed name on the whole post and refuses after revoke or expiry", async () => {
    const w = await preview("consumed");
    const made = await asShare(w.ws, w.link, "preview", COMMENT, [w.ws, "a first note", "req-1", IP]);
    expect(made.error).toBeUndefined();
    const stored = await t.rows(
      "SELECT author_kind, author_id, anchor, post_id, version_id FROM app.content_comments WHERE id = $1",
      [made.rows[0]?.made],
    );
    expect(stored).toEqual([
      { author_kind: "share", author_id: w.link, anchor: null, post_id: w.post, version_id: w.version },
    ]);
    expect(await audits("share.commented", w.link)).toEqual([{ metadata: {} }]);
    for (const ending of [
      "UPDATE app.share_links SET revoked_at = now() WHERE id = $1",
      "UPDATE app.share_links SET revoked_at = NULL, expires_at = now() - interval '1 second' WHERE id = $1",
    ]) {
      await t.rows(ending, [w.link]);
      const refused = await asShare(w.ws, w.link, "preview", COMMENT, [w.ws, "late", "req-3", IP]);
      expect(refused.error?.message).toMatch(/^share:/);
    }
  });
});

describe("the hourly cap of a preview link", () => {
  const note = (w: Preview, text: string) =>
    asShare(w.ws, w.link, "preview", COMMENT, [w.ws, text, "req", IP]);
  const made = async (w: Preview, count: number) => {
    const errors: (string | undefined)[] = [];
    for (let n = 1; n <= count; n += 1) errors.push((await note(w, `note ${n}`)).error?.message);
    return errors;
  };

  it("takes twenty comments in an hour and refuses the twenty-first", async () => {
    const w = await preview("consumed");
    expect(await made(w, 20)).toEqual(Array(20).fill(undefined));
    expect((await note(w, "one too many")).error?.message).toMatch(/^share:/);
    expect(await commentsOf(w.post)).toHaveLength(20);
  });

  it("ends at two hundred comments in its life, deleted ones counted", async () => {
    const w = await preview("consumed");
    const hourPasses = () =>
      t.rows("UPDATE app.share_links SET comment_window_at = now() - interval '61 minutes' WHERE id = $1", [
        w.link,
      ]);
    for (let hour = 0; hour < 10; hour += 1) {
      await made(w, 20);
      await hourPasses();
    }
    await t.rows(
      `UPDATE app.content_comments SET deleted_at = now(), body = '', author_name = NULL
       WHERE id = (SELECT id FROM app.content_comments WHERE post_id = $1 LIMIT 1)`,
      [w.post],
    );
    const refused = await note(w, "the two hundred and first");
    const seen = await asShare(w.ws, w.link, "preview", PREVIEW, [w.ws]);
    const view = seen.rows[0]?.view as { can_comment: boolean } | undefined;
    expect([refused.error?.message?.startsWith("share:"), view?.can_comment]).toEqual([true, false]);
  });

  it("takes comments again once the hour has passed", async () => {
    const w = await preview("consumed");
    await made(w, 20);
    await t.rows(
      "UPDATE app.share_links SET comment_window_at = now() - interval '61 minutes' WHERE id = $1",
      [w.link],
    );
    expect((await note(w, "a new hour")).error?.message).toBeUndefined();
  });

  it("two comments at once cannot pass twenty", async () => {
    const w = await preview("consumed");
    expect(await made(w, 19)).toEqual(Array(19).fill(undefined));
    const open = () => openTx(t.pool("app"), { ...shareCtx(w.ws, w.link), portalLinkKind: "preview" });
    const write = (client: Awaited<ReturnType<typeof openTx>>, n: 1 | 2) =>
      client.query(COMMENT, [w.ws, `last note ${n}`, "req", IP]);
    const outcome = await holdThenRace(t.rows, await open(), await open(), write, RACE_WAIT_MS);
    expect((outcome.secondError as { message?: string } | undefined)?.message).toMatch(/^share:/);
    expect(await commentsOf(w.post)).toHaveLength(20);
  });
});

describe("share comments and the review portal", () => {
  it("is invisible to the review portal and to the bulk-approve open-comment count", async () => {
    const seen = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const contact = await plantContact(client, ws);
      const planted = await plantPost(client, ws);
      const { policy, plan } = await plantPortalPolicy(client, ws, [contact]);
      const request = await plantRequest(client, ws, { planted, policy, plan });
      const { grant } = await plantGrant(client, ws, contact, {
        items: [{ post: planted.post, version: planted.version }],
      });
      const link = await plantShareLink(client, ws, "preview", {
        state: "consumed",
        item: { post: planted.post, version: planted.version },
      });
      return { ws, planted, request, grant, link: link.link };
    });
    await asShare(seen.ws, seen.link, "preview", COMMENT, [seen.ws, "from a preview", "req", IP]);
    const listed = await portalExec(
      t.pool("app"),
      portalCtx(seen.ws, seen.grant),
      "review",
      "SELECT * FROM app.portal_review_list($1, false, NULL)",
      [seen.ws],
    );
    expect(listed.rows.map((row) => row.open_comments)).toEqual([0]);
    const comments = await portalExec(
      t.pool("app"),
      portalCtx(seen.ws, seen.grant),
      "review",
      "SELECT * FROM app.portal_comments($1, $2, $3, NULL, 50)",
      [seen.ws, seen.planted.post, seen.planted.version],
    );
    expect(comments.rows).toEqual([]);
  });
});

describe("share definers and their callers", () => {
  const CALLS: [string, string, (w: Preview) => unknown[], ShareKind][] = [
    ["share_calendar_range", RANGE, (w) => [w.ws, SOON, LATE], "calendar"],
    ["share_preview", PREVIEW, (w) => [w.ws], "preview"],
    ["share_preview_comment", COMMENT, (w) => [w.ws, "note", "req", IP], "preview"],
    ["share_media", MEDIA, (w) => [w.ws, w.medium, "thumb"], "preview"],
  ];
  it.each(CALLS)(
    "%s refuses a user, a review portal, a job and the wrong kind with 42501",
    async (_name, sql, params, kind) => {
      const w = await preview("consumed");
      const calendarLink = await t.admin((client) => plantShareLink(client, w.ws, "calendar"));
      const own = kind === "calendar" ? calendarLink.link : w.link;
      const wrong = kind === "calendar" ? w.link : calendarLink.link;
      const review = await t.admin(async (client) => {
        const contact = await plantContact(client, w.ws);
        return (await plantGrant(client, w.ws, contact)).grant;
      });
      const answers = await Promise.all([
        t.exec(seat(U.admin, w.ws), sql, params(w)),
        portalExec(t.pool("app"), portalCtx(w.ws, review), "review", sql, params(w)),
        t.exec(job("share_open"), sql, params(w)),
        portalExec(
          t.pool("app"),
          shareCtx(w.ws, wrong),
          kind === "calendar" ? "preview" : "calendar",
          sql,
          params(w),
        ),
        portalExec(t.pool("app"), shareCtx(w.ws, own), null, sql, params(w)),
      ]);
      expect(answers.map((answer) => answer.error?.code)).toEqual(Array(5).fill("42501"));
    },
  );
});

const create = (who: string, ws: string, kind: string, post: string | null, days = 14) =>
  t.exec(seat(who, ws), CREATE, [
    ws,
    kind,
    post,
    new Date(Date.now() + days * 86_400_000).toISOString(),
    digest(`new-${randomUUID()}`),
  ]);

describe("create_share_link", () => {
  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["approver", false],
    ["viewer", false],
  ] as const)("a %s creating a link is allowed: %s", async (role, allowed) => {
    const w = await preview();
    const answer = await create(U[role], w.ws, "preview", w.post);
    expect(answer.error?.code).toBe(allowed ? undefined : "42501");
    if (!allowed) return;
    const pinned = await t.rows("SELECT version_id FROM app.share_link_items WHERE link_id = $1", [
      answer.rows[0]?.id,
    ]);
    const current = await t.rows("SELECT current_version_id FROM app.posts WHERE id = $1", [w.post]);
    expect(pinned).toEqual([{ version_id: current[0]?.current_version_id }]);
    expect(pinned).not.toEqual([{ version_id: w.version }]);
    expect((await audits("share.created", String(answer.rows[0]?.id))).length).toBe(1);
  });

  it("refuses a calendar link with a post, a preview without one, an expiry past 90 days, a deleted post and another workspace's post", async () => {
    const w = await preview();
    const other = await preview();
    await t.rows("UPDATE app.posts SET deleted_at = now() WHERE id = $1", [other.post]);
    const refused = await Promise.all([
      create(U.admin, w.ws, "calendar", w.post),
      create(U.admin, w.ws, "preview", null),
      create(U.admin, w.ws, "preview", w.post, 91),
      create(U.admin, w.ws, "preview", other.post),
      create(U.admin, w.ws, "report", null),
    ]);
    expect(refused.map((answer) => answer.error?.code)).toEqual([
      "22023",
      "22023",
      "22023",
      "42501",
      "22023",
    ]);
    const calendarOk = await create(U.admin, w.ws, "calendar", null, 90);
    expect(calendarOk.error).toBeUndefined();
  });
});

describe("share link caps, revoke and audit", () => {
  it("refuses the 201st live link of a workspace, counting only live ones", async () => {
    const w = await preview();
    await t.rows(
      `INSERT INTO app.share_links (workspace_id, kind, token_hash, created_by)
       SELECT $1, 'calendar', sha256(convert_to('cap-' || n::text, 'UTF8')), $2 FROM generate_series(1, 198) AS n`,
      [w.ws, U.admin],
    );
    expect((await create(U.admin, w.ws, "calendar", null)).error).toBeUndefined();
    expect((await create(U.admin, w.ws, "calendar", null)).error?.code).toBe("53400");
    await t.rows(
      "UPDATE app.share_links SET revoked_at = now() WHERE id = (SELECT id FROM app.share_links WHERE workspace_id = $1 LIMIT 1)",
      [w.ws],
    );
    expect((await create(U.admin, w.ws, "calendar", null)).error).toBeUndefined();
  });

  it("revoke needs settings.manage, is idempotent, and audits once", async () => {
    const w = await preview();
    expect((await t.exec(seat(U.editor, w.ws), REVOKE, [w.ws, w.link])).error?.code).toBe("42501");
    expect((await t.exec(seat(U.admin, w.ws), REVOKE, [w.ws, w.link])).error).toBeUndefined();
    expect((await t.exec(seat(U.admin, w.ws), REVOKE, [w.ws, w.link])).error).toBeUndefined();
    expect((await audits("share.revoked", w.link)).length).toBe(1);
    const stranger = await preview();
    expect((await t.exec(seat(U.admin, w.ws), REVOKE, [w.ws, stranger.link])).error?.code).toBe("42501");
  });

  const ACTIONS = ["share.created", "share.opened", "share.link_locked", "share.commented", "share.revoked"];
  const CAUSES: Record<string, (w: Preview) => Promise<string>> = {
    "share.created": async (w) => String((await create(U.admin, w.ws, "preview", w.post)).rows[0]?.id),
    "share.opened": async (w) => {
      await openLink(w.token, "preview", digest(`audit-device-${randomUUID()}`));
      return w.link;
    },
    "share.link_locked": async (w) => {
      // A drained take on a link that cannot open records the lock and nothing else.
      await t.rows("UPDATE app.share_links SET consumed_at = now() WHERE id = $1", [w.link]);
      await openLink(w.token, "preview", digest(`audit-device-${randomUUID()}`), null, true);
      return w.link;
    },
    "share.commented": async (w) => {
      await asShare(w.ws, w.link, "preview", COMMENT, [w.ws, "audit note", "req", IP]);
      return w.link;
    },
    "share.revoked": async (w) => {
      await t.exec(seat(U.admin, w.ws), REVOKE, [w.ws, w.link]);
      return w.link;
    },
  };

  it.each(ACTIONS)("%s is written once, by its own definer call and by no other", async (action) => {
    const id = await (CAUSES[action] as (w: Preview) => Promise<string>)(await preview());
    const counts = await Promise.all(ACTIONS.map(async (name) => [name, (await audits(name, id)).length]));
    expect(Object.fromEntries(counts)).toEqual(
      Object.fromEntries(ACTIONS.map((name) => [name, name === action ? 1 : 0])),
    );
  });
});

describe("share_media", () => {
  it("serves thumb or stripped media of the pinned version only; an uncovered id answers unknown", async () => {
    const w = await preview();
    const ok = await asShare(w.ws, w.link, "preview", MEDIA, [w.ws, w.medium, "thumb"]);
    expect([ok.error, Object.keys(ok.rows[0] ?? {}).sort()]).toEqual([
      undefined,
      ["byte_size", "mime", "object_key", "sha256"],
    ]);
    expect(
      (await asShare(w.ws, w.link, "preview", MEDIA, [w.ws, w.medium, "stripped"])).error,
    ).toBeUndefined();
    const refused = await Promise.all(
      [
        [w.medium, "original"],
        [w.outside, "thumb"],
        [randomUUID(), "thumb"],
      ].map(([id, profile]) => asShare(w.ws, w.link, "preview", MEDIA, [w.ws, id, profile])),
    );
    expect(refused.map((answer) => [answer.error?.code, answer.error?.message])).toEqual(
      Array(3).fill(["42501", "share: refused"]),
    );
  });
});

describe("the open throttle", () => {
  it.each([
    ["share_ip", 10, 900],
    ["share_link", 5, 3600],
    ["share_comment", 30, 3600],
  ])(
    "%s holds %i tokens and refills one in %i seconds divided by its capacity",
    async (scope, capacity, refill) => {
      const [row] = await t.rows("SELECT * FROM app.bucket_limits($1)", [scope]);
      expect(row).toEqual({ capacity, refill_seconds: refill });
      const key = digest(`bucket-${scope}-${randomUUID()}`).toString("hex");
      const taken = await t.exec(job("maintenance"), "SELECT * FROM app.bucket_take($1, $2, 1)", [
        key,
        scope,
      ]);
      expect([taken.error, taken.rows[0]?.allowed, taken.rows[0]?.remaining]).toEqual([
        undefined,
        true,
        capacity - 1,
      ]);
      const refunded = await t.exec(job("maintenance"), "SELECT * FROM app.bucket_take($1, $2, -1)", [
        key,
        scope,
      ]);
      expect(refunded.rows[0]?.allowed).toBe(true);
    },
  );
});

describe("secrets of a share link", () => {
  it("the app role cannot SELECT token_hash or device_cookie_hash, and a column scan finds no token canary", async () => {
    const w = await preview();
    for (const column of ["token_hash", "device_cookie_hash"]) {
      const answer = await t.exec(seat(U.admin, w.ws), `SELECT ${column} FROM app.share_links`);
      expect(answer.error?.code).toBe("42501");
    }
    const readable = await t.exec(
      seat(U.admin, w.ws),
      "SELECT id, kind, expires_at, revoked_at FROM app.share_links WHERE id = $1",
      [w.link],
    );
    expect(readable.error).toBeUndefined();
    // Space, slash, plus and quotes make every encoded form differ from the raw one.
    const canary = 'share token/canary+value="1"';
    const made = await t.exec(seat(U.admin, w.ws), CREATE, [
      w.ws,
      "preview",
      w.post,
      new Date(Date.now() + 86_400_000).toISOString(),
      digest(canary),
    ]);
    expect(made.error).toBeUndefined();
    const stored = await t.rows(
      "SELECT row_to_json(l)::text AS text FROM app.share_links AS l WHERE id = $1",
      [made.rows[0]?.id],
    );
    const text = String(stored[0]?.text);
    // The scan reads the digest column, so a clear token in it would be found.
    expect(text).toContain(digest(canary).toString("hex"));
    const all = await t.rows("SELECT string_agg(row_to_json(a)::text, ' ') AS text FROM app.audit_logs AS a");
    const found = [
      canary,
      encodeURIComponent(canary),
      JSON.stringify(canary).slice(1, -1),
      Buffer.from(canary).toString("base64"),
      Buffer.from(canary).toString("base64url"),
      Buffer.from(canary).toString("hex"),
    ].filter((form) => text.includes(form) || String(all[0]?.text ?? "").includes(form));
    expect(found).toEqual([]);
  });
});
