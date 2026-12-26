import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
// @ts-expect-error the measurement modules are plain JavaScript with no declaration file
import { staleWrites } from "../../../../perf/measure/stress.mjs";
import {
  ATTEMPTS_SQL,
  PUBLICATION_TIMES_SQL,
  UPLOADING_SQL,
  WRITES_SQL,
  // @ts-expect-error the measurement modules are plain JavaScript with no declaration file
} from "../../../../perf/measure/write-notes.mjs";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();
let db: TestDatabase;
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);
const OPERATION = "0a000000-0000-7000-8000-00000000000a";

// A table with the columns the note reads, so no operation has to be walked through its states.
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  await admin(async (a) => {
    for (const statement of WRITES_SQL.slice(0, 2)) await a.query(statement);
    await a.query(`CREATE TABLE public.note_probe (id uuid, state text, fencing_token bigint, lease_owner text,
      attempt_count int, next_escalation_at timestamptz, updated_at timestamptz)`);
    await a.query(`CREATE TRIGGER perf_note AFTER INSERT OR UPDATE ON public.note_probe
      FOR EACH ROW EXECUTE FUNCTION public.perf_note()`);
  });
}, 60_000);
afterAll(() => db.drop());

beforeEach(() =>
  admin(async (a) => {
    await a.query("DELETE FROM public.note_probe");
    await a.query("INSERT INTO public.note_probe VALUES ($1, 'needs_human', 3, NULL, 1, now(), now())", [
      OPERATION,
    ]);
    await a.query("DELETE FROM public.perf_writes");
  }),
);

const noted = (change: string) =>
  admin(async (a) => {
    await a.query(`UPDATE public.note_probe SET ${change}`);
    const found = await a.query("SELECT kind, state, token::int AS token FROM public.perf_writes");
    return found.rows as { kind: string; state: string; token: number }[];
  });

describe("what a case reads from the notes", () => {
  it.each([
    ["the time line of its publications", PUBLICATION_TIMES_SQL, [[OPERATION], 0]],
    ["who holds each open upload", UPLOADING_SQL, [[OPERATION]]],
    ["the attempts of its publications", ATTEMPTS_SQL, [[OPERATION], 0]],
  ])("asks for %s in words the schema takes", async (_what, sql, values) => {
    await expect(admin((a) => a.query(sql, values))).resolves.toMatchObject({ rows: [] });
  });
});

describe("the note of a ledger write", () => {
  it("leaves no note of an update that only moved the next notice", async () => {
    const moved = "next_escalation_at = now() + interval '1 day', updated_at = clock_timestamp()";
    expect(await noted(moved)).toEqual([]);
  });

  it.each([
    "attempt_count = 2",
    "attempt_count = 2, next_escalation_at = now() + interval '1 day'",
    "state = state",
  ])("notes an update that does anything else (%s), and it reads as stale", async (change) => {
    const notes = await noted(change);
    expect(notes).toEqual([{ kind: "note_probe", state: "needs_human", token: 3 }]);
    const writes = notes.map((one) => ({ ...one, kind: "operations", own: true, woken: true }));
    expect(staleWrites({ operation: OPERATION, writes })).toHaveLength(1);
  });
});
