import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { type Answer, AT, approvalDb, FACTS, LEDGER, SCHEDULE } from "../support/approval-db.js";
import { plantChannel, plantOperation, seat } from "../support/approval-seed.js";
import {
  approvedByClient,
  force,
  type HeldWorld,
  markHeld,
  markOf,
  operationsOf,
  release,
  said,
  statesOf,
} from "../support/hold-seed.js";
import { keySeat, plantKey, snapshotHash } from "../support/key-seed.js";
import { U } from "../support/members-seed.js";

// Every other way a scheduled post can move or go out refuses one a client put on hold.
const t = approvalDb();

const RESCHEDULE = "SELECT * FROM app.post_reschedule($1, $2, $3::jsonb)";
const RESOLVE = "SELECT * FROM app.resolve_operation($1, $2, 'reschedule', $3::jsonb)";
const PUBLISH_NOW = "SELECT * FROM app.post_publish_now($1, $2, NULL, $3)";
const ALLOCATE = "SELECT * FROM app.allocate_queue_slot($1, $2, $3, 'slot', $4::timestamptz[], 0, $5, NULL)";
const SAVE = "SELECT * FROM app.post_save($1, $2, $3, $4::jsonb, $5)";
const AGENT_CONFIRM = `SELECT * FROM app.post_schedule($1, $2, NULL, ${AT}, $3, NULL,
  confirm_hold_release => true)`;

async function marked(o: Parameters<typeof approvedByClient>[1] = {}): Promise<HeldWorld> {
  const w = await approvedByClient(t, o);
  await t.admin((admin) => markHeld(admin, w.variant, w.client.contact));
  return w;
}
const rowOf = async (w: HeldWorld) =>
  (
    await t.rows(
      `SELECT v.schedule_state AS state, v.due_at, v.publish_now, to_jsonb(v) ->> 'held_at' AS held_at
       FROM app.post_variants AS v WHERE v.id = $1`,
      [w.variant],
    )
  )[0];
const NEW_TIME = { local_due: "2099-08-01T10:00", due_tz: "UTC", due_at: "2099-08-01T10:00:00Z" };
const editor = (w: HeldWorld) => seat(U.editor, w.ws);

const reschedule = async (w: HeldWorld) => {
  const { due_at } = (await rowOf(w)) as { due_at: Date };
  const expected = due_at.toISOString();
  const args = { ...NEW_TIME, expected_due_at: expected, confirm_approval_reset: "true" };
  return t.exec(editor(w), RESCHEDULE, [w.ws, w.variant, JSON.stringify(args)]);
};
// A missed send leaves its variant settled, with the operation the resolve names.
const missASend = async (w: HeldWorld) => {
  await t.admin((admin) =>
    plantOperation(admin, w.ws, { variant: w.variant, channel: w.channel, state: "missed" }),
  );
  await force(t, "UPDATE app.post_variants SET schedule_state = 'settled' WHERE id = $1", [w.variant]);
};
const resolveMissed = async (w: HeldWorld) => {
  const [operation] = await operationsOf(t, w.variant);
  const args = { ...NEW_TIME, confirm_approval_reset: "true" };
  return t.exec(editor(w), RESOLVE, [w.ws, operation?.id, JSON.stringify(args)]);
};
const schedule = (w: HeldWorld) => t.exec(editor(w), SCHEDULE, [w.ws, w.post, null, w.version]);
const publishNow = (w: HeldWorld) => t.exec(editor(w), PUBLISH_NOW, [w.ws, w.post, w.version]);
const toQueue = async (w: HeldWorld) => {
  const [queue] = await t.rows(
    "INSERT INTO app.queues (workspace_id, name, tz) VALUES ($1, 'held queue', 'UTC') RETURNING id",
    [w.ws],
  );
  await t.rows("INSERT INTO app.queue_channels (workspace_id, queue_id, channel_id) VALUES ($1, $2, $3)", [
    w.ws,
    queue?.id,
    w.channel,
  ]);
  const slot = new Date(Date.now() + 3 * 86_400_000).toISOString();
  return t.exec(editor(w), ALLOCATE, [w.ws, queue?.id, w.post, [slot], w.version]);
};
const saveWithout = async (w: HeldWorld) => {
  const other = await t.admin((admin) => plantChannel(admin, w.ws));
  const draft = {
    variants: [
      {
        channel_id: other,
        locale: null,
        post_type: "text",
        text: "for another channel",
        parts: [],
        settings: {},
        media: [],
      },
    ],
  };
  const snapshot = { version: 1, draft, resolved: { variants: [] }, media: {}, manifestDigest: {} };
  return t.exec(editor(w), SAVE, [
    w.ws,
    w.post,
    w.version,
    JSON.stringify(snapshot),
    snapshotHash(`dropped-${w.post}`),
  ]);
};

describe("a writer that would move or send a held post", () => {
  it.each<[string, (w: HeldWorld) => Promise<Answer>, ((w: HeldWorld) => Promise<void>)?]>([
    ["a reschedule", reschedule],
    ["a new time chosen while resolving a missed send", resolveMissed, missASend],
    ["scheduling without the confirm", schedule],
    ["publish now", publishNow],
    ["adding it to a queue", toQueue],
    ["a save that drops the held channel", saveWithout],
  ])("%s is refused held_by_client", async (_title, write, arrange) => {
    const w = await marked();
    await arrange?.(w);
    const before = await rowOf(w);
    const answer = await write(w);
    expect(said(answer)).toContain("held_by_client");
    expect(await rowOf(w)).toEqual(before);
  });
});

const asKey = async (w: HeldWorld, kind: "api_key" | "agent_runner"): Promise<TenantCtx> => {
  const key = await t.admin((admin) =>
    plantKey(admin, { createdBy: U.editor, workspaces: [w.ws], scopes: ["posts:create", "posts:schedule"] }),
  );
  return keySeat(key, w.ws, kind);
};

describe("a key or an agent cannot lift a hold", () => {
  // An agent runner may not schedule at all, so it is turned away before the hold is looked at.
  it.each([
    ["api_key", "held_by_client"],
    ["agent_runner", "refused"],
  ] as const)("%s: scheduling with the confirm is refused", async (kind, said) => {
    const w = await marked();
    const answer = await t.exec(await asKey(w, kind), AGENT_CONFIRM, [w.ws, w.post, w.version]);
    expect(answer.error?.message).toContain(said);
    expect((await markOf(t, w.variant)).held_at).not.toBeNull();
  });

  it.each(["api_key", "agent_runner"] as const)("%s: the release is refused", async (kind) => {
    const w = await marked();
    const answer = await release(t, w, await asKey(w, kind));
    expect(answer.error?.code).toBe("42501");
    expect((await markOf(t, w.variant)).held_at).not.toBeNull();
  });
});

describe("admission of a whole set", () => {
  it("skips a held variant and admits the others", async () => {
    const held = await marked({ dueInSeconds: 200 });
    const other = await approvedByClient(t, { dueInSeconds: 200 });
    await t.admit();
    expect(await statesOf(t, other.variant)).toEqual(["pending"]);
    expect(await statesOf(t, held.variant)).toEqual([]);
  });
});

describe("admission one target at a time", () => {
  it("skips a held variant when the set as a whole was refused", async () => {
    const held = await marked({ dueInSeconds: 200 });
    const other = await approvedByClient(t, { dueInSeconds: 200 });
    await t.rows("CREATE SEQUENCE public.hold_fallback_probe");
    await t.rows("GRANT USAGE ON SEQUENCE public.hold_fallback_probe TO shoutory_definer");
    await t.rows(`CREATE FUNCTION public.hold_fallback() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('public.hold_fallback_probe') = 1 THEN
          RAISE EXCEPTION 'probe' USING ERRCODE = 'unique_violation';
        END IF;
        RETURN NEW;
      END $$`);
    await t.rows(`CREATE TRIGGER operations_0_hold_fallback BEFORE INSERT ON app.operations
      FOR EACH ROW EXECUTE FUNCTION public.hold_fallback()`);
    try {
      const run = await t.exec(
        LEDGER,
        "SELECT * FROM app.admit_due_targets(500, $1::jsonb)",
        [FACTS],
        "worker",
      );
      expect(run.error?.message).toBeUndefined();
      const [probe] = await t.rows("SELECT last_value::int AS inserts FROM public.hold_fallback_probe");
      expect(probe?.inserts).toBeGreaterThan(1);
      expect(await statesOf(t, other.variant)).toEqual(["pending"]);
      expect(await statesOf(t, held.variant)).toEqual([]);
    } finally {
      await t.rows("DROP TRIGGER operations_0_hold_fallback ON app.operations");
      await t.rows("DROP FUNCTION public.hold_fallback()");
      await t.rows("DROP SEQUENCE public.hold_fallback_probe");
    }
  });
});
