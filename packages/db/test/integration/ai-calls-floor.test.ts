import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type CallScene,
  chooseProvider,
  plantCallScene,
  plantSecondWorkspace,
  removeServer,
  revokeKey,
  type SceneWanted,
  saveLimit,
  saveModel,
  seatOf,
  startCall,
  switchAi,
  takeOffKey,
  type Write,
} from "../support/ai-call-seed.js";
import { plantAiKey } from "../support/ai-seed.js";
import { approvalDb } from "../support/approval-db.js";
import { archive, plantMember, plantUser, requestDeletion } from "../support/clients-seed.js";
import { jobAs } from "../support/erasure-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

const t = approvalDb();
const RUNS = 20;
const RACE_TIMEOUT = 120_000;
const CAP = 1_000_000;

const scene = (wanted: SceneWanted = {}) => t.admin((admin) => plantCallScene(admin, wanted));

const run = (s: CallScene, user: string, write: Write) => t.exec(seatOf(s, user), write[0], write[1]);

/** `first` writes and holds; `second` must be seen waiting on a lock before `first` commits. */
async function race(s: CallScene, first: [string, Write], second: [string, Write]) {
  const holder = await openTx(t.pool("app"), seatOf(s, first[0]));
  const waiter = await openTx(t.pool("app"), seatOf(s, second[0]));
  const writes = { 1: first[1], 2: second[1] };
  return holdThenRace(t.rows, holder, waiter, (client, n) => client.query(writes[n][0], writes[n][1]));
}

const callsOf = async (s: CallScene) =>
  (await t.rows("SELECT count(*)::int AS n FROM app.ai_calls WHERE workspace_id = $1", [s.ws]))[0]?.n;
const creditsOf = async (s: CallScene) =>
  (
    await t.rows(
      "SELECT coalesce(sum(credits_used), 0)::int AS n FROM app.ai_workspace_counters WHERE workspace_id = $1",
      [s.ws],
    )
  )[0]?.n;

const refusal = (word: string) => ({ message: expect.stringContaining(word) });

describe("the daily cap", () => {
  it.each([
    ["one person", "ada"],
    ["two people", "ben"],
  ] as const)(
    "parallel reservations never pass the workspace daily cap: %s",
    async (_title, other) => {
      for (let at = 0; at < RUNS; at += 1) {
        const s = await scene({ cap: CAP });
        const raced = await race(s, [s.ada, startCall(s, 600_000)], [s[other], startCall(s, 600_000)]);
        expect(raced.secondError).toMatchObject(refusal("cap_reached"));
        expect(await creditsOf(s)).toBe(600_000);
        expect(await callsOf(s)).toBe(1);
      }
    },
    RACE_TIMEOUT,
  );
});

const lockWaiters = async () =>
  (
    await t.rows(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )
  )[0]?.n as number;

async function bothWaiting(): Promise<void> {
  const deadline = Date.now() + 10_000;
  while ((await lockWaiters()) < 2) {
    if (Date.now() > deadline) throw new Error("the two starts never both waited for the key");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("two workspaces on one organization key", () => {
  it(
    "starting at once both start, with no deadlock",
    async () => {
      for (let at = 0; at < RUNS; at += 1) {
        const s = await scene({ scope: "org" });
        const other = await t.admin((admin) => plantSecondWorkspace(admin, s));
        // The key is held while both arrive, so that they meet on it rather than by chance.
        const started = await t.admin(async (admin) => {
          await admin.query("BEGIN");
          await admin.query("SELECT 1 FROM app.ai_credentials WHERE id = $1 FOR UPDATE", [s.key]);
          const both = [run(s, s.ada, startCall(s)), run(other, other.ada, startCall(other))];
          await bothWaiting();
          await admin.query("COMMIT");
          return Promise.all(both);
        });
        expect(started.map((one) => one.error)).toEqual([undefined, undefined]);
        expect([await callsOf(s), await callsOf(other)]).toEqual([1, 1]);
      }
    },
    RACE_TIMEOUT,
  );
});

describe("a start that names a key as it was before", () => {
  it("with the generation a key had before it was replaced is refused", async () => {
    const s = await scene();
    await t.rows("UPDATE app.ai_credentials SET generation = generation + 1 WHERE id = $1", [s.key]);
    expect((await run(s, s.ada, startCall(s))).error).toMatchObject(refusal("key_gone"));
    expect(await callsOf(s)).toBe(0);
  });
});

// Two zones 26 hours apart are always on different dates, so this is a midnight passed without waiting for one.
const moveZone = (s: CallScene, zone: string) =>
  t.rows("UPDATE app.workspaces SET default_tz = $2 WHERE id = $1", [s.ws, zone]);

// Every earlier test of this file leaves calls open, so the sweeper runs until it says that nothing was due.
async function sweepEverything(): Promise<void> {
  for (let at = 0; at < 1_000; at += 1) {
    const swept = await t.exec(
      jobAs("ai_call_sweep"),
      "SELECT * FROM app.ai_call_expire(clock_timestamp() + interval '16 minutes')",
      [],
      "worker",
    );
    expect(swept.error).toBeUndefined();
    if (swept.rows.length === 0) return;
  }
  throw new Error("the sweeper still finds calls after 1000 runs");
}

describe("the open calls of a person", () => {
  it(
    "parallel starts never give a person a third open call, also across midnight; a crashed call frees its place at its lease",
    async () => {
      for (let at = 0; at < RUNS; at += 1) {
        const s = await scene();
        await moveZone(s, "Etc/GMT+12");
        expect((await run(s, s.ada, startCall(s))).error).toBeUndefined();
        await moveZone(s, "Pacific/Kiritimati");
        const raced = await race(s, [s.ada, startCall(s)], [s.ada, startCall(s)]);
        expect(raced.secondError).toMatchObject(refusal("busy"));
        expect(await callsOf(s)).toBe(2);
        expect((await run(s, s.ben, startCall(s))).error).toBeUndefined();
      }
      const s = await scene();
      await run(s, s.ada, startCall(s));
      await run(s, s.ada, startCall(s));
      expect((await run(s, s.ada, startCall(s))).error).toMatchObject(refusal("busy"));
      await sweepEverything();
      expect((await run(s, s.ada, startCall(s))).error).toBeUndefined();
    },
    RACE_TIMEOUT,
  );
});

interface Change {
  title: string;
  scope: "org" | "workspace";
  actor: (s: CallScene) => string;
  write: (s: CallScene) => Write;
  refused: string;
  server?: boolean;
}

const CHANGES: Change[] = [
  {
    title: "AI turned off",
    scope: "workspace",
    actor: (s) => s.admin,
    write: (s) => switchAi(s, false),
    refused: "off",
  },
  {
    title: "a revoked key",
    scope: "workspace",
    actor: (s) => s.orgOwner,
    write: revokeKey,
    refused: "key_gone",
  },
  {
    title: "a workspace taken off an organization key",
    scope: "org",
    actor: (s) => s.orgOwner,
    write: takeOffKey,
    refused: "not_granted",
  },
  {
    title: "another provider chosen",
    scope: "workspace",
    actor: (s) => s.admin,
    write: (s) => chooseProvider(s, "groq"),
    refused: "not_chosen",
  },
  {
    title: "another model chosen",
    scope: "workspace",
    actor: (s) => s.admin,
    write: (s) => chooseProvider(s, "openai", "model-b"),
    refused: "not_chosen",
  },
  {
    title: "a server removed",
    scope: "org",
    server: true,
    actor: (s) => s.orgOwner,
    write: removeServer,
    refused: "key_gone",
  },
];

describe("a change against a start on a second connection", () => {
  it.each(CHANGES)(
    "$title: no call starts after the change is saved",
    async ({ scope, server, actor, write, refused }) => {
      for (let at = 0; at < RUNS; at += 1) {
        const s = await scene({ scope, server });
        const raced = await race(s, [actor(s), write(s)], [s.ada, startCall(s)]);
        expect(raced.secondError).toMatchObject(refusal(refused));
        expect(await callsOf(s)).toBe(0);
        expect(await creditsOf(s)).toBe(0);
      }
    },
    RACE_TIMEOUT,
  );

  it.each(CHANGES)(
    "$title: the change waits for a start already under way",
    async ({ scope, server, actor, write, refused }) => {
      for (let at = 0; at < RUNS; at += 1) {
        const s = await scene({ scope, server });
        const raced = await race(s, [s.ada, startCall(s)], [actor(s), write(s)]);
        expect(raced.secondError).toBeUndefined();
        expect((await run(s, s.ben, startCall(s))).error).toMatchObject(refusal(refused));
        expect(await callsOf(s)).toBe(1);
      }
    },
    RACE_TIMEOUT,
  );
});

const settingsOf = async (s: CallScene) =>
  (
    await t.rows(
      `SELECT daily_credit_cap::int AS cap, provider_kind AS provider, model
       FROM app.workspace_ai_settings WHERE workspace_id = $1`,
      [s.ws],
    )
  )[0];

describe("two people saving at once", () => {
  it.each(["the limit first", "the model first"])(
    "a save of the limit and a save of the model both stay, %s",
    async (order) => {
      for (let at = 0; at < RUNS; at += 1) {
        const s = await scene();
        const writes: [string, Write][] = [
          [s.admin, saveLimit(s, 7_000_000)],
          [s.owner, saveModel(s, "model-b")],
        ];
        const [first, second] = order === "the limit first" ? writes : [writes[1], writes[0]];
        const raced = await race(s, first as [string, Write], second as [string, Write]);
        expect(raced.secondError).toBeUndefined();
        expect(await settingsOf(s)).toEqual({ cap: 7_000_000, provider: "openai", model: "model-b" });
      }
    },
    RACE_TIMEOUT,
  );
});

interface Refused {
  title: string;
  arrange: (s: CallScene) => Promise<[string, Write]>;
  refused: string;
}

const startAs = (user: (s: CallScene) => string, s: CallScene): [string, Write] => [user(s), startCall(s)];
const adaStarts = (s: CallScene) => startAs((of) => of.ada, s);

const REFUSED: Refused[] = [
  {
    title: "the key of another workspace",
    arrange: async (s) => adaStarts({ ...s, key: (await scene()).key }),
    refused: "key_gone",
  },
  {
    title: "an organization key not granted to this workspace",
    arrange: async (s) => {
      const own = { organization: s.org, user: s.orgOwner, scope: "org" } as const;
      return adaStarts({ ...s, key: await t.admin((admin) => plantAiKey(admin, own)) });
    },
    refused: "not_granted",
  },
  {
    title: "a Viewer",
    arrange: async (s) => {
      const viewer = await t.admin(async (admin) => {
        const user = await plantUser(admin, "ai-viewer");
        await plantMember(admin, s.ws, user, "viewer");
        return user;
      });
      return [viewer, startCall(s)];
    },
    refused: "ai_call: refused",
  },
  {
    title: "an archived workspace",
    arrange: async (s) => {
      await t.admin((admin) => archive(admin, s.ws));
      return adaStarts(s);
    },
    refused: "workspace_archived",
  },
  {
    title: "a workspace being deleted",
    arrange: async (s) => {
      await t.admin((admin) => requestDeletion(admin, s.ws));
      return adaStarts(s);
    },
    refused: "workspace_deletion_pending",
  },
  {
    title: "a reserve of 0",
    arrange: async (s) => [s.ada, startCall(s, 0)],
    refused: "bad_reserve",
  },
];

describe("a start that must not happen", () => {
  it.each(REFUSED)("is refused for $title, with no row and no credits", async ({ arrange, refused }) => {
    const s = await scene();
    const [user, write] = await arrange(s);
    expect((await run(s, user, write)).error).toMatchObject(refusal(refused));
    expect(await callsOf(s)).toBe(0);
    expect(await creditsOf(s)).toBe(0);
  });

  it("a booking of negative credits is refused and the call stays as it was", async () => {
    const s = await scene();
    const call = randomUUID();
    expect((await run(s, s.ada, startCall(s, 1_000, call))).error).toBeUndefined();
    const booking: Write = ["SELECT app.ai_call_book($1, -1, 1, 1, NULL)", [call]];
    expect((await run(s, s.ada, booking)).error).toMatchObject(refusal("bad_credits"));
    expect(await t.rows("SELECT state FROM app.ai_calls WHERE id = $1", [call])).toEqual([{ state: "open" }]);
    expect(await creditsOf(s)).toBe(1_000);
  });
});

const directWrites = (table: string): string[] => [
  `INSERT INTO ${table} DEFAULT VALUES`,
  `UPDATE ${table} SET workspace_id = workspace_id`,
  `DELETE FROM ${table}`,
];

describe("direct writes", () => {
  it.each(["app.ai_calls", "app.ai_workspace_counters"])(
    "the app role writes no row of %s except through the definers",
    async (table) => {
      const s = await scene();
      expect((await run(s, s.ada, startCall(s, 1_000, randomUUID()))).error).toBeUndefined();
      for (const sql of directWrites(table)) {
        for (const user of [s.ada, s.owner]) {
          expect((await run(s, user, [sql, []])).error?.code, sql).toBe("42501");
        }
      }
    },
  );

  it("a direct write to the settings is refused and an Admin cannot turn AI on", async () => {
    const s = await scene();
    for (const sql of directWrites("app.workspace_ai_settings")) {
      expect((await run(s, s.owner, [sql, []])).error?.code, sql).toBe("42501");
    }
    expect((await run(s, s.admin, switchAi(s, false))).error).toBeUndefined();
    expect((await run(s, s.admin, switchAi(s, true))).error).toMatchObject(refusal("ai_settings"));
    expect((await run(s, s.ada, switchAi(s, true))).error).toMatchObject(refusal("ai_settings"));
    const enabled = () =>
      t.rows("SELECT ai_enabled FROM app.workspace_ai_settings WHERE workspace_id = $1", [s.ws]);
    expect(await enabled()).toEqual([{ ai_enabled: false }]);
    expect((await run(s, s.owner, switchAi(s, true))).error).toBeUndefined();
    expect(await enabled()).toEqual([{ ai_enabled: true }]);
  });
});
