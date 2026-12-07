import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { withScope } from "../../src/context/with-scope.js";
import { approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import { plantPost } from "../support/approval-seed.js";
import { jobAs, plantScene, type Scene, SQL, seatIn, subjectHmac } from "../support/erasure-seed.js";

const t = approvalDb();

const startGrace = async (s: Scene) => {
  const answer = await t.exec(seatIn(s, s.owner), SQL.requestDeletion, [
    s.ws,
    s.name,
    new Date(),
    requestId(),
    IP,
    subjectHmac(s.ws),
  ]);
  expect(answer.error).toBeUndefined();
};
const admit = () => t.exec(LEDGER, "SELECT * FROM app.admit_due_targets(500, $1::jsonb)", [FACTS], "worker");
const operationsOf = (variant: string) =>
  t.rows("SELECT state FROM app.operations WHERE variant_id = $1", [variant]);

describe("in its deletion grace a workspace admits no due target", () => {
  it("admits the due target of an ordinary workspace and none of the workspace waiting to be deleted", async () => {
    const live = await t.admin((client) => plantScene(client, "grace-admit-live"));
    const waiting = await t.admin((client) => plantScene(client, "grace-admit-wait"));
    const due = await t.admin(async (client) => ({
      live: await plantPost(client, live.ws, {
        state: "scheduled",
        dueInSeconds: -60,
        channels: [live.channel],
      }),
      waiting: await plantPost(client, waiting.ws, {
        state: "scheduled",
        dueInSeconds: -60,
        channels: [waiting.channel],
      }),
    }));
    await startGrace(waiting);
    expect((await admit()).error).toBeUndefined();
    expect((await operationsOf(due.live.variants[0] as string)).length).toBe(1);
    expect(await operationsOf(due.waiting.variants[0] as string)).toEqual([]);
  });

  it("admits the target again once a restore ends the grace", async () => {
    const s = await t.admin((client) => plantScene(client, "grace-admit-restore"));
    const due = await t.admin((client) =>
      plantPost(client, s.ws, { state: "scheduled", dueInSeconds: -60, channels: [s.channel] }),
    );
    await startGrace(s);
    await t.exec(seatIn(s, s.owner), SQL.restore, [s.ws, new Date(), requestId(), IP]);
    expect((await admit()).error).toBeUndefined();
    expect((await operationsOf(due.variants[0] as string)).length).toBe(1);
  });
});

describe("in its deletion grace a workspace refuses a member's write and still reads", () => {
  it.each([
    ["the Owner", (s: Scene) => s.owner],
    ["an Admin", (s: Scene) => s.admin],
    ["an Editor", (s: Scene) => s.editor],
  ])("%s is refused a write, reads, and writes again after a restore", async (_who, pick) => {
    const s = await t.admin((client) => plantScene(client, "grace-write"));
    const user = pick(s);
    const attempt = (write: boolean) =>
      withScope(t.pool("app"), user, { target: s.ws, write }, async (tx) => {
        const seen = await tx.query("SELECT id FROM app.channels WHERE workspace_id = $1", [s.ws]);
        return seen.rowCount;
      });
    expect(await attempt(false)).toEqual({ ok: true, value: 1 });
    expect(await attempt(true)).toMatchObject({ ok: true });
    await startGrace(s);
    expect(await attempt(false)).toEqual({ ok: true, value: 1 });
    expect(await attempt(true)).toEqual({ ok: false, denial: "deletion_pending" });
    await t.exec(seatIn(s, s.owner), SQL.restore, [s.ws, new Date(), requestId(), IP]);
    expect(await attempt(true)).toMatchObject({ ok: true });
  });
});

describe("in its deletion grace a workspace is closed to its clients", () => {
  const device = (label: string) => createHash("sha256").update(label).digest();

  it("answers no portal principal and no share principal, and answers them again after a restore", async () => {
    const s = await t.admin((client) => plantScene(client, "grace-clients"));
    const shareDevice = device(`share-${s.ws}`);
    const portalDevice = Buffer.from(s.canary, "utf8");
    await t.admin((client) =>
      client.query("UPDATE app.share_links SET device_cookie_hash = $2 WHERE id = $1", [
        s.shareLink,
        shareDevice,
      ]),
    );
    const portal = () =>
      t.exec(jobAs("portal_context"), "SELECT workspace_id FROM app.portal_context($1)", [portalDevice]);
    const share = () =>
      t.exec(jobAs("share_context"), "SELECT workspace_id FROM app.share_context($1)", [shareDevice]);
    expect((await portal()).rows).toEqual([{ workspace_id: s.ws }]);
    expect((await share()).rows).toEqual([{ workspace_id: s.ws }]);
    await startGrace(s);
    expect([(await portal()).rows, (await share()).rows]).toEqual([[], []]);
    await t.exec(seatIn(s, s.owner), SQL.restore, [s.ws, new Date(), requestId(), IP]);
    expect((await portal()).rows).toEqual([{ workspace_id: s.ws }]);
    expect((await share()).rows).toEqual([{ workspace_id: s.ws }]);
  });
});

describe("a restore returns the workspace to the state it had before the deletion request", () => {
  const archivedAt = async (ws: string) =>
    (await t.rows("SELECT archived_at FROM app.workspaces WHERE id = $1", [ws]))[0]
      ?.archived_at as Date | null;

  it("finds a workspace that was archived before still archived, with the same time, and an active one active", async () => {
    const archived = await t.admin((client) => plantScene(client, "grace-was-archived"));
    const active = await t.admin((client) => plantScene(client, "grace-was-active"));
    await t.admin((client) =>
      client.query("UPDATE app.workspaces SET archived_at = now() - interval '2 days' WHERE id = $1", [
        archived.ws,
      ]),
    );
    const before = await archivedAt(archived.ws);
    expect(before).toBeInstanceOf(Date);
    await startGrace(archived);
    await startGrace(active);
    for (const s of [archived, active]) {
      await t.exec(seatIn(s, s.owner), SQL.restore, [s.ws, new Date(), requestId(), IP]);
    }
    expect(await archivedAt(archived.ws)).toEqual(before);
    expect(await archivedAt(active.ws)).toBeNull();
  });
});
