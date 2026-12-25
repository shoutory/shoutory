import { withTenant } from "@shoutory/db/context";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeInstanceAdmin } from "../support/instance-admin.js";
import { signedUser } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

type User = Awaited<ReturnType<typeof signedUser>>;

const WRITE = "/api/v1/admin/notice";
const READ = "/api/v1/instance/admin";

let fx: Fixture;
let admin: User;
let member: User;

beforeAll(async () => {
  fx = await startFixture();
  admin = await signedUser(fx, "notice-admin");
  await fx.admin((client) => makeInstanceAdmin(client, admin.id));
  member = await signedUser(fx, "notice-member");
});
afterAll(() => fx.close());

const rows = async (sql: string, params: unknown[] = []) =>
  (await fx.admin((client) => client.query(sql, params))).rows;
beforeEach(() => rows("DELETE FROM app.instance_settings WHERE key = 'notice'"));

const DAY_MS = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();
const put = (cookie: string, body: unknown) =>
  fx.request(WRITE, { method: "PUT", headers: { cookie }, body });
const codeOf = async (answer: Response) =>
  ((await answer.json()) as { error?: { code: string } }).error?.code;
const noticeOf = async (user: User) => {
  const answer = await fx.request(READ, { headers: { cookie: user.cookie } });
  return ((await answer.json()) as { data: { notice: unknown } }).data.notice;
};
const stored = () => rows("SELECT value FROM app.instance_settings WHERE key = 'notice'");
const audited = () =>
  rows(
    `SELECT action, actor_ref, metadata, request_id FROM app.audit_logs
     WHERE resource_kind = 'instance_setting' AND resource_id = 'notice' ORDER BY at, id`,
  );
const stepUpAgedBy = (user: User, minutes: number) =>
  rows("UPDATE app.session_step_ups SET at = now() - make_interval(mins => $2) WHERE user_id = $1", [
    user.id,
    minutes,
  ]);

describe("the notice to everyone", () => {
  it("S is written by the instance admin with a fresh sign-in alone", async () => {
    const body = { text: "Down for upkeep", ends_at: inDays(1) };
    expect((await put("", body)).status).toBe(401);
    const refused = await put(member.cookie, body);
    expect([refused.status, await codeOf(refused)]).toEqual([404, "not_found"]);
    await stepUpAgedBy(admin, 11);
    const stale = await put(admin.cookie, body);
    expect([stale.status, await codeOf(stale)]).toEqual([403, "step_up_required"]);
    expect(await stored()).toEqual([]);
    await stepUpAgedBy(admin, 0);
    expect((await put(admin.cookie, body)).status).toBe(200);
    expect(await stored()).toHaveLength(1);
  });

  it("S is refused by the database itself to anyone who is not an instance admin", async () => {
    const seat = { principalKind: "user" as const, principalId: member.id };
    const call = withTenant(fx.db.pool("app"), seat, (tx) =>
      tx.query("SELECT app.instance_notice_set('x', now() + interval '1 day', 'req-notice', NULL)"),
    );
    await expect(call).rejects.toThrow("instance_notice_set: refused");
    expect(await stored()).toEqual([]);
  });

  it("S is read by anyone signed in as its text and end, never who wrote it", async () => {
    await stepUpAgedBy(admin, 0);
    const ends = inDays(2);
    await put(admin.cookie, { text: "Down for upkeep", ends_at: ends });
    expect(await noticeOf(member)).toEqual({ text: "Down for upkeep", ends_at: ends });
    expect((await fx.request(READ)).status).toBe(401);
  });

  it("S leaves an audit row for each write and clear, without the text", async () => {
    await stepUpAgedBy(admin, 0);
    const before = (await audited()).length;
    const set = await put(admin.cookie, { text: "Down for upkeep", ends_at: inDays(1) });
    const cleared = await put(admin.cookie, { text: "" });
    expect([set.status, cleared.status]).toEqual([200, 200]);
    expect(await noticeOf(member)).toBeNull();
    const row = (action: string, answer: Response) => ({
      action,
      actor_ref: admin.id,
      metadata: {},
      request_id: answer.headers.get("x-request-id"),
    });
    expect((await audited()).slice(before)).toEqual([
      row("instance.notice_set", set),
      row("instance.notice_cleared", cleared),
    ]);
  });
});

describe("what a notice may say and until when", () => {
  it.each([
    ["no end", { text: "Down" }],
    ["an end that has passed", { text: "Down", ends_at: inDays(-1) }],
    ["an end over 30 days off", { text: "Down", ends_at: inDays(31) }],
    ["nothing left after cleaning", { text: " \u0007\u202e\u2066\n ", ends_at: inDays(1) }],
    ["501 characters", { text: "a".repeat(501), ends_at: inDays(1) }],
  ])("refuses %s", async (_what, body) => {
    await stepUpAgedBy(admin, 0);
    const answer = await put(admin.cookie, body);
    expect([answer.status, await codeOf(answer)]).toEqual([400, "validation_failed"]);
    expect(await stored()).toEqual([]);
  });

  it.each([
    ["500 characters of two units each", "\u{1f600}".repeat(500), "\u{1f600}".repeat(500)],
    ["control and direction characters", "\u202eDown\u0000 at \u2067noon\u200f", "Down at noon"],
    ["line breaks", "Down\r\nat\u2028noon\n", "Down at noon"],
    ["a joined emoji and markup", "\u{1f469}\u200d\u{1f4bb} <b>x</b>", "\u{1f469}\u200d\u{1f4bb} <b>x</b>"],
  ])("keeps %s as plain text", async (_what, text, kept) => {
    await stepUpAgedBy(admin, 0);
    expect((await put(admin.cookie, { text, ends_at: inDays(1) })).status).toBe(200);
    expect(await noticeOf(member)).toMatchObject({ text: kept });
  });

  it("is not read once its end has passed", async () => {
    await stepUpAgedBy(admin, 0);
    await put(admin.cookie, { text: "Down for upkeep", ends_at: inDays(1) });
    await rows(
      `UPDATE app.instance_settings SET value = jsonb_set(value, '{ends_at}', to_jsonb(now() - interval '1 second'))
       WHERE key = 'notice'`,
    );
    expect(await noticeOf(member)).toBeNull();
  });
});
