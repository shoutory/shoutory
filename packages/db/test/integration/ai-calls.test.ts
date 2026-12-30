import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type CallScene,
  chooseProvider,
  plantCallScene,
  revokeKey,
  type SceneWanted,
  seatOf,
  startCall,
  switchAi,
  type Write,
} from "../support/ai-call-seed.js";
import { plantAiKey, plantEntry } from "../support/ai-seed.js";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { jobAs } from "../support/erasure-seed.js";

const t = approvalDb();
const scene = (wanted: SceneWanted = {}) => t.admin((admin) => plantCallScene(admin, wanted));
const run = (s: CallScene, user: string, write: Write) => t.exec(seatOf(s, user), write[0], write[1]);
const refusal = (word: string) => ({ message: expect.stringContaining(word) });

const book = (call: string, booked: number, response = "r-1", input = 10, output = 20): Write => [
  "SELECT app.ai_call_book($1, $2, $3, $4, $5) AS settled",
  [call, booked, input, output, response],
];
const release = (call: string): Write => [
  "SELECT app.ai_call_release($1, 'rate_limited') AS settled",
  [call],
];
const sweep = () =>
  t.exec(
    jobAs("ai_call_sweep"),
    "SELECT * FROM app.ai_call_expire(clock_timestamp() + interval '16 minutes')",
    [],
    "worker",
  );

const callOf = async (call: string) =>
  (
    await t.rows(
      `SELECT state, key_source, booked_credits::int AS booked, overage_credits::int AS overage, input_tokens,
         output_tokens, error_class, principal_id FROM app.ai_calls WHERE id = $1`,
      [call],
    )
  )[0];
const usedOf = async (s: CallScene) =>
  (
    await t.rows(
      "SELECT coalesce(sum(credits_used), 0)::int AS n FROM app.ai_workspace_counters WHERE workspace_id = $1",
      [s.ws],
    )
  )[0]?.n;

/** A call of `ada` that has started. */
async function started(s: CallScene, reserve = 1_000): Promise<string> {
  const call = randomUUID();
  expect((await run(s, s.ada, startCall(s, reserve, call))).error).toBeUndefined();
  return call;
}

describe("settling a call", () => {
  it("books what was measured in place of the reserve, the excess as overage", async () => {
    const s = await scene();
    const [under, over] = [await started(s), await started(s)];
    await run(s, s.ada, book(under, 400));
    await run(s, s.ada, book(over, 1_500, "r-2"));
    expect(await callOf(under)).toMatchObject({ state: "booked", booked: 400, overage: 0 });
    expect(await callOf(over)).toMatchObject({ state: "booked", booked: 1_500, overage: 500 });
    expect(await usedOf(s)).toBe(1_900);
  });

  it("settles once: a second booking or release changes nothing, and a response id may repeat", async () => {
    const s = await scene();
    const [first, second] = [await started(s), await started(s)];
    expect((await run(s, s.ada, book(first, 400))).rows).toEqual([{ settled: true }]);
    expect((await run(s, s.ada, book(first, 900))).rows).toEqual([{ settled: false }]);
    expect((await run(s, s.ada, release(first))).rows).toEqual([{ settled: false }]);
    expect((await run(s, s.ada, book(second, 300))).rows).toEqual([{ settled: true }]);
    expect(await usedOf(s)).toBe(700);
  });

  it("a release gives the reserve back and keeps the error class", async () => {
    const s = await scene();
    const call = await started(s);
    await run(s, s.ada, release(call));
    expect(await callOf(call)).toMatchObject({ state: "released", booked: 0, error_class: "rate_limited" });
    expect(await usedOf(s)).toBe(0);
  });
});

describe("a call that settles late or with a doubtful report", () => {
  it("a call past its lease is booked at its reserve once, and a late booking or release changes nothing", async () => {
    const s = await scene();
    const call = await started(s);
    while ((await sweep()).rows.length > 0);
    expect((await run(s, s.ada, book(call, 1))).rows).toEqual([{ settled: false }]);
    expect((await run(s, s.ada, release(call))).rows).toEqual([{ settled: false }]);
    expect(await callOf(call)).toMatchObject({ state: "expired_booked", booked: 1_000 });
    expect(await usedOf(s)).toBe(1_000);
  });

  it("a token count outside 0 to 10,000,000 is kept as not reported", async () => {
    const s = await scene();
    const call = await started(s);
    await run(s, s.ada, book(call, 400, "r-1", -1, 10_000_001));
    expect(await callOf(call)).toMatchObject({ input_tokens: null, output_tokens: null });
  });

  it("moves the counter of the day the call reserved on, after midnight too", async () => {
    const s = await scene();
    const zone = (name: string) =>
      t.rows("UPDATE app.workspaces SET default_tz = $2 WHERE id = $1", [s.ws, name]);
    await zone("Etc/GMT+12");
    const [booked, released] = [await started(s), await started(s)];
    await zone("Pacific/Kiritimati");
    await run(s, s.ada, book(booked, 400));
    await run(s, s.ada, release(released));
    const days = await t.rows(
      "SELECT credits_used::int AS used FROM app.ai_workspace_counters WHERE workspace_id = $1",
      [s.ws],
    );
    expect(days).toEqual([{ used: 400 }]);
  });
});

describe("the key a call starts on", () => {
  it("an organization key is named as the source of the call and is marked as used", async () => {
    const s = await scene({ scope: "org" });
    const call = await started(s);
    expect(await callOf(call)).toMatchObject({ key_source: "org", principal_id: s.ada });
    const key = await t.rows("SELECT last_used_at FROM app.ai_credentials WHERE id = $1", [s.key]);
    expect(key[0]?.last_used_at).toBeInstanceOf(Date);
  });
});

const save = (s: CallScene, kind: string | null, model: string | null, cap: number | null): Write => [
  "SELECT app.ai_settings_save($1, $2, NULL, $3, $4, $5, $6)",
  [s.ws, kind, model, cap, requestId(), IP],
];
const viewOf = async (s: CallScene, user = s.admin) =>
  run(s, user, ["SELECT app.ai_settings_view($1) AS view", [s.ws]]);

describe("the settings of a workspace", () => {
  it("with no row a start is refused as not chosen, and saving a provider and a model gives AI on and the default cap", async () => {
    const s = await scene();
    await t.rows("DELETE FROM app.workspace_ai_settings WHERE workspace_id = $1", [s.ws]);
    expect((await run(s, s.ada, startCall(s))).error).toMatchObject(refusal("ai_not_chosen"));
    expect((await run(s, s.admin, save(s, "openai", "model-a", null))).error).toBeUndefined();
    expect((await viewOf(s)).rows[0]?.view).toMatchObject({ ai_enabled: true, daily_credit_cap: 5_000_000 });
    expect((await run(s, s.ada, startCall(s))).error).toBeUndefined();
  });

  it("a save and a switch each write one audit row, and a switch to the same state writes none", async () => {
    const s = await scene();
    await run(s, s.admin, chooseProvider(s, "openai"));
    await run(s, s.admin, switchAi(s, false));
    await run(s, s.admin, switchAi(s, false));
    await run(s, s.owner, switchAi(s, true));
    const audit = await t.rows(
      "SELECT action FROM app.audit_logs WHERE workspace_id = $1 AND action LIKE 'ai_settings.%' ORDER BY action",
      [s.ws],
    );
    expect(audit.map((row) => row.action)).toEqual([
      "ai_settings.saved",
      "ai_settings.switched",
      "ai_settings.switched",
    ]);
  });

  it.each([
    ["a provider without a model", (s: CallScene) => save(s, "openai", null, null)],
    ["a cap under US$1", (s: CallScene) => save(s, "openai", "model-a", 999_999)],
    ["a cap over US$10,000", (s: CallScene) => save(s, "openai", "model-a", 10_000_000_001)],
    ["a customer's server without its entry", (s: CallScene) => save(s, "openai_compatible", "m", null)],
  ])("refuses %s", async (_title, write) => {
    const s = await scene();
    expect((await run(s, s.admin, write(s))).error).toMatchObject(refusal("bad_value"));
  });
});

const listKey = (s: CallScene): Write => ["SELECT id FROM app.ai_key_for_models($1, 'openai', NULL)", [s.ws]];

describe("what the settings screen reads", () => {
  it("an editor reads neither the settings nor a key for the model list", async () => {
    const s = await scene();
    expect((await viewOf(s, s.ada)).error).toMatchObject({ code: "42501" });
    expect((await run(s, s.ada, listKey(s))).error).toMatchObject({ code: "42501" });
  });

  it("the screen reads today's credits and each provider a key serves, with whose key it is", async () => {
    const s = await scene();
    const entry = await t.admin(async (admin) => {
      const id = await plantEntry(admin, s.org, s.orgOwner);
      const own = { organization: s.org, user: s.orgOwner, kind: "openai_compatible", entry: id };
      await plantAiKey(admin, { ...own, scope: "workspace", workspace: s.ws });
      return id;
    });
    await started(s, 700);
    expect((await viewOf(s)).rows[0]?.view).toMatchObject({
      used_credits: 700,
      provider_kind: "openai",
      model: "model-a",
      providers: [
        { provider_kind: "openai", host_entry_id: null, source: "workspace", server: null },
        { provider_kind: "openai_compatible", host_entry_id: entry, source: "workspace" },
      ],
    });
  });

  it("today's credits by feature add up to the total, without yesterday's or another workspace's", async () => {
    const s = await scene();
    const zone = (name: string) =>
      t.rows("UPDATE app.workspaces SET default_tz = $2 WHERE id = $1", [s.ws, name]);
    const call = async (purpose: string, reserve: number, who = s.ada) => {
      const id = randomUUID();
      expect((await run(s, who, startCall(s, reserve, id, purpose))).error).toBeUndefined();
      return id;
    };
    // The two zones are more than a day apart, so the first call stays on a day that is past.
    await zone("Etc/GMT+12");
    await run(s, s.ada, book(await call("rewrite", 5_000), 5_000));
    await zone("Pacific/Kiritimati");
    const other = await scene();
    await started(other, 9_000);
    await run(s, s.ada, book(await call("rewrite", 1_000), 400));
    await run(s, s.ada, book(await call("translate", 1_000), 1_500));
    await run(s, s.ada, release(await call("shorten", 700)));
    await call("adapt", 300, s.ben);
    await call("rewrite", 200);
    const view = (await viewOf(s)).rows[0]?.view as { used_credits: number; by_feature: object };
    expect(view.by_feature).toEqual({ rewrite: 600, translate: 1_500, adapt: 300 });
    expect(view.used_credits).toBe(2_400);
  });

  it("the key for the model list is the workspace's live key, and none after it is revoked", async () => {
    const s = await scene();
    expect((await run(s, s.admin, listKey(s))).rows).toEqual([{ id: s.key }]);
    await run(s, s.orgOwner, revokeKey(s));
    expect((await run(s, s.admin, listKey(s))).rows).toEqual([]);
  });
});
