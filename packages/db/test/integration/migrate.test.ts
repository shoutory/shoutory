import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withAdvisoryLock } from "../../src/locks.js";
import {
  type AcceptedRevision,
  type MigrateLimits,
  MigrationChecksumError,
  MigrationLintError,
  migrateDatabase,
} from "../../src/migrate/runner.js";
import { emptyDatabase, readTestEnv, type TestDatabase } from "../../src/testing/template.js";

const env = readTestEnv();
const CREATE_WIDGETS = "CREATE TABLE public.widgets (id int);";

function sandbox() {
  let db: TestDatabase;
  let dir: string;
  beforeEach(async () => {
    db = await emptyDatabase(env);
    dir = await mkdtemp(join(tmpdir(), "migrations-"));
  });
  afterEach(async () => {
    await db.drop();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    write: (name: string, sql: string) => writeFile(join(dir, name), sql),
    remove: (name: string) => rm(join(dir, name)),
    migrate: (limits?: MigrateLimits, accepted?: AcceptedRevision[]) =>
      migrateDatabase(db.url("owner"), dir, limits, accepted),
    query: (sql: string) => db.pool("owner").query(sql),
    db: () => db,
    recorded: async () =>
      (await db.pool("owner").query("SELECT name FROM app.schema_migrations ORDER BY name")).rows.map(
        (row) => row.name as string,
      ),
  };
}

async function writingClient(url: string): Promise<Client> {
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query("BEGIN");
  await client.query("INSERT INTO public.widgets VALUES (1)");
  return client;
}

describe("migration runner: history", () => {
  const box = sandbox();

  it("applies pending files in order and records each once", async () => {
    await box.write("0001_widgets.sql", CREATE_WIDGETS);
    await box.write("0002_widget_row.sql", "INSERT INTO public.widgets VALUES (1);");
    expect(await box.migrate()).toEqual(["0001_widgets.sql", "0002_widget_row.sql"]);
    expect(await box.migrate()).toEqual([]);
    expect(await box.recorded()).toEqual(["0001_widgets.sql", "0002_widget_row.sql"]);
  });

  it("refuses an applied file whose checksum changed", async () => {
    await box.write("0001_widgets.sql", CREATE_WIDGETS);
    await box.migrate();
    await box.write("0001_widgets.sql", "CREATE TABLE public.widgets (id int, extra int);");
    await box.write("0002_more.sql", "SELECT 1;");
    await expect(box.migrate()).rejects.toThrow(MigrationChecksumError);
    expect(await box.recorded()).toEqual(["0001_widgets.sql"]);
  });

  it("refuses a pending file with an unsafe statement before applying any file", async () => {
    await box.write("0001_widgets.sql", CREATE_WIDGETS);
    await box.write("0002_widget_index.sql", "CREATE INDEX widgets_id_idx ON public.widgets (id);");
    await expect(box.migrate()).rejects.toThrow(MigrationLintError);
    expect((await box.query("SELECT to_regclass('public.widgets') AS found")).rows).toEqual([
      { found: null },
    ]);
  });

  it("applies each file once when two runners start together", async () => {
    // The file is not idempotent and slow, so a second concurrent apply would fail on the table or the record.
    await box.write("0001_widgets.sql", `SELECT pg_sleep(0.5); ${CREATE_WIDGETS}`);
    const applied = await Promise.all([box.migrate(), box.migrate()]);
    expect(applied.flat()).toEqual(["0001_widgets.sql"]);
    expect(await box.recorded()).toEqual(["0001_widgets.sql"]);
  });
});

// The table has rows and forced row security with no policy, so the owner who runs a file sees none of them.
const FORCED_WIDGETS = `
  CREATE TABLE public.widgets (id int, label text);
  CREATE TABLE public.results (step text, changed int);
  INSERT INTO public.widgets VALUES (1, 'old'), (2, 'old'), (3, 'old');
  ALTER TABLE public.widgets ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.widgets FORCE ROW LEVEL SECURITY;`;
const BACKFILL = (step: string, policy: boolean) => `
  DO $$
  DECLARE changed integer;
  BEGIN
    ${policy ? "CREATE POLICY backfill_probe ON public.widgets FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);" : ""}
    UPDATE public.widgets SET label = 'new';
    GET DIAGNOSTICS changed = ROW_COUNT;
    INSERT INTO public.results VALUES ('${step}', changed);
    ${policy ? "DROP POLICY backfill_probe ON public.widgets;" : ""}
  END
  $$;`;

describe("migration runner: one table's policies a file", () => {
  const box = sandbox();
  const TWO_TABLES = "CREATE POLICY p ON public.a USING (true);\nCREATE POLICY p ON public.b USING (true);";

  it.each([
    ["applies the policies of two tables in a file numbered 0052", 52, true],
    ["refuses them in a file numbered 0053", 53, false],
  ])("%s", async (_title, number, applies) => {
    await box.write("0001_tables.sql", "CREATE TABLE public.a (id int); CREATE TABLE public.b (id int);");
    for (let n = 2; n < number; n += 1)
      await box.write(`${String(n).padStart(4, "0")}_part.sql`, "SELECT 1;");
    await box.write(`00${number}_two_tables.sql`, TWO_TABLES);
    const ran = box.migrate().then(
      () => true,
      (error: Error) => {
        expect(error.message).toContain(`00${number}_two_tables.sql: policies-of-two-tables`);
        return false;
      },
    );
    expect(await ran).toBe(applies);
  });
});

describe("migration runner: backfill under forced row security", () => {
  const box = sandbox();

  it("a backfill under FORCE RLS as the owner updates the expected count, 0 without its temporary policy, and none remains", async () => {
    await box.write("0001_widgets.sql", FORCED_WIDGETS);
    await box.write("0002_blind.sql", BACKFILL("blind", false));
    await box.write("0003_seen.sql", BACKFILL("seen", true));
    await box.migrate();
    const results = await box.query("SELECT step, changed FROM public.results ORDER BY step");
    expect(results.rows).toEqual([
      { step: "blind", changed: 0 },
      { step: "seen", changed: 3 },
    ]);
    expect(
      (await box.query("SELECT count(*)::int AS n FROM pg_policies WHERE tablename = 'widgets'")).rows,
    ).toEqual([{ n: 0 }]);
  });
});

describe("migration runner: accepted revisions", () => {
  const box = sandbox();
  const sum = (text: string) => createHash("sha256").update(text).digest("hex");
  const V1 = "-- first wording\nCREATE TABLE public.widgets (id int);";
  const V2 = "-- second wording\nCREATE TABLE public.widgets (id int);";
  const NAME = "0001_widgets.sql";
  const stored = async () =>
    (await box.query("SELECT checksum FROM app.schema_migrations")).rows.map((row) => row.checksum);

  it("passes and replaces the stored checksum when the pair of sums is listed", async () => {
    await box.write(NAME, V1);
    await box.migrate();
    await box.write(NAME, V2);
    expect(await box.migrate(undefined, [{ name: NAME, from: sum(V1), to: sum(V2) }])).toEqual([]);
    expect(await stored()).toEqual([sum(V2)]);
  });

  it.each([V1, V2])("passes from either of two earlier sums when both are listed", async (start) => {
    const V3 = "-- third wording\nCREATE TABLE public.widgets (id int);";
    await box.write(NAME, start);
    await box.migrate();
    await box.write(NAME, V3);
    const listed = [V1, V2].map((from) => ({ name: NAME, from: sum(from), to: sum(V3) }));
    expect(await box.migrate(undefined, listed)).toEqual([]);
    expect(await stored()).toEqual([sum(V3)]);
  });

  it("is refused when the file no longer holds the listed new sum", async () => {
    await box.write(NAME, V1);
    await box.migrate();
    await box.write(NAME, `${V2}\nALTER TABLE public.widgets ADD COLUMN extra int;`);
    const listed = [{ name: NAME, from: sum(V1), to: sum(V2) }];
    await expect(box.migrate(undefined, listed)).rejects.toThrow(MigrationChecksumError);
    expect(await stored()).toEqual([sum(V1)]);
  });

  it("is refused when the stored sum is not the listed old sum", async () => {
    await box.write(NAME, V1);
    await box.migrate();
    await box.write(NAME, V2);
    const listed = [{ name: NAME, from: sum("another history"), to: sum(V2) }];
    await expect(box.migrate(undefined, listed)).rejects.toThrow(MigrationChecksumError);
    expect(await stored()).toEqual([sum(V1)]);
  });
});

describe("migration runner: transaction modes", () => {
  const box = sandbox();
  const INDEX = "CREATE INDEX CONCURRENTLY IF NOT EXISTS widgets_id_idx ON public.widgets (id);";

  it("runs a marked file outside a transaction so an index can be built concurrently", async () => {
    await box.write("0001_widgets.sql", CREATE_WIDGETS);
    await box.write("0002_widget_index.sql", `-- shoutory:no-transaction\n${INDEX}`);
    expect(await box.migrate()).toEqual(["0001_widgets.sql", "0002_widget_index.sql"]);
    const index = await box.query(
      "SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.widgets_id_idx'::regclass",
    );
    expect(index.rows).toEqual([{ indisvalid: true }]);
  });

  it("runs an unmarked file in one transaction that rolls back whole on error", async () => {
    await box.write("0001_half.sql", "CREATE TABLE public.half (id int); SELECT 1 / 0;");
    await expect(box.migrate()).rejects.toThrow("division by zero");
    expect((await box.query("SELECT to_regclass('public.half') AS found")).rows).toEqual([{ found: null }]);
    expect(await box.recorded()).toEqual([]);
  });

  // A failed concurrent build leaves an invalid index; "IF NOT EXISTS" then skips it on the rerun, so the file
  // would be recorded as applied while the index is unusable. An index this file did not make is not the run's to drop.
  it("refuses to record a marked file while an invalid index of another name exists", async () => {
    await box.write("0001_dups.sql", "CREATE TABLE public.dups AS SELECT 1 AS id UNION ALL SELECT 1;");
    await box.migrate();
    await expect(box.query("CREATE UNIQUE INDEX CONCURRENTLY by_hand ON public.dups (id)")).rejects.toThrow(
      "could not create unique index",
    );
    await box.write(
      "0002_dups_index.sql",
      "-- shoutory:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS dups_id_idx ON public.dups (id);",
    );
    await expect(box.migrate()).rejects.toMatchObject({
      name: "MigrationInvalidIndexError",
      message: expect.stringContaining("by_hand"),
    });
    expect(await box.recorded()).toEqual(["0001_dups.sql"]);
    expect(
      (await box.query("SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.by_hand'::regclass")).rows,
    ).toEqual([{ indisvalid: false }]);
  });
});

const INDEX_FILE =
  "-- shoutory:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS widgets_id_idx ON public.widgets (id);";

describe("migration runner: concurrent index builds", () => {
  const box = sandbox();
  const isValid = async () =>
    (
      await box.query(
        "SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('public.widgets_id_idx')",
      )
    ).rows;
  // A transaction that has written to the table: a concurrent build waits for it to end.
  const writer = () => writingClient(box.db().url("owner"));

  beforeEach(async () => {
    await box.write("0001_widgets.sql", CREATE_WIDGETS);
    await box.migrate();
    await box.write("0002_widget_index.sql", INDEX_FILE);
  });

  // The hold is longer than the 5 s lock limit of an ordinary file, so the test needs a longer time limit of its own.
  it("a concurrent build waits out a 10 s transaction", async () => {
    const holder = await writer();
    const told: string[] = [];
    const ended = new Promise((resolve) => setTimeout(resolve, 10_000)).then(() => holder.query("COMMIT"));
    try {
      expect(await box.migrate({ tell: (line) => told.push(line) })).toEqual(["0002_widget_index.sql"]);
    } finally {
      await ended;
      await holder.end();
    }
    expect(told).toEqual([expect.stringContaining("building index widgets_id_idx")]);
    expect(await isValid()).toEqual([{ indisvalid: true }]);
  }, 30_000);

  it("a concurrent build cut half way is finished by the next run", async () => {
    const holder = await writer();
    const first = box.migrate().then(
      () => undefined,
      (error: Error) => error,
    );
    try {
      await expect.poll(isValid).toEqual([{ indisvalid: false }]);
      await box.query(
        "SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND query LIKE '%CREATE INDEX CONCURRENTLY%' AND pid <> pg_backend_pid()",
      );
      expect(await first).toMatchObject({ code: "57014" });
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
    expect(await isValid()).toEqual([{ indisvalid: false }]);
    expect(await box.migrate()).toEqual(["0002_widget_index.sql"]);
    expect(await isValid()).toEqual([{ indisvalid: true }]);
  });
});

describe("migration runner: folder", () => {
  const box = sandbox();

  it.each([
    ["a file whose name misses the pattern", ["0001_ok.sql", "0002-dash.sql"]],
    ["an upper-case name", ["0001_ok.sql", "0002_Upper.sql"]],
    ["two files with one number", ["0001_ok.sql", "0002_a.sql", "0002_b.sql"]],
    ["a gap in the sequence", ["0001_ok.sql", "0003_gap.sql"]],
    ["a sequence that does not start at 0001", ["0002_late.sql"]],
  ])("refuses %s before anything runs", async (_title, names) => {
    for (const name of names) await box.write(name, "SELECT 1;");
    await expect(box.migrate()).rejects.toMatchObject({ name: "MigrationFolderError" });
    const bootstrapped = await box.query("SELECT to_regclass('app.schema_migrations') AS found");
    expect(bootstrapped.rows).toEqual([{ found: null }]);
  });

  it("refuses a pending file numbered below the highest applied one", async () => {
    await box.write("0001_one.sql", "SELECT 1;");
    await box.write("0002_two.sql", "SELECT 2;");
    await box.migrate();
    await box.query("DELETE FROM app.schema_migrations WHERE name = '0001_one.sql'");
    await expect(box.migrate()).rejects.toMatchObject({ name: "MigrationFolderError" });
    expect(await box.recorded()).toEqual(["0002_two.sql"]);
  });
});

describe("migration runner: baseline files", () => {
  const box = sandbox();
  const BASELINE = "-- shoutory:baseline\n";
  const WIDGET_INDEX = "CREATE INDEX widgets_id_idx ON public.widgets (id);";
  const indexExists = async () =>
    (await box.query("SELECT to_regclass('public.widgets_id_idx') AS found")).rows[0]?.found !== null;

  it("applies marked files to an empty ledger without the lock rules", async () => {
    await box.write("0001_widgets.sql", `${BASELINE}${CREATE_WIDGETS}`);
    await box.write("0002_widget_index.sql", `${BASELINE}${WIDGET_INDEX}`);
    expect(await box.migrate()).toEqual(["0001_widgets.sql", "0002_widget_index.sql"]);
    expect(await box.recorded()).toEqual(["0001_widgets.sql", "0002_widget_index.sql"]);
    expect(await indexExists()).toBe(true);
  });

  it("resumes at the failed file when only marked files are recorded", async () => {
    await box.write("0001_widgets.sql", `${BASELINE}${CREATE_WIDGETS}`);
    await box.write("0002_widget_index.sql", `${BASELINE}SELECT 1 / 0;`);
    await expect(box.migrate()).rejects.toThrow("division by zero");
    expect(await box.recorded()).toEqual(["0001_widgets.sql"]);
    await box.write("0002_widget_index.sql", `${BASELINE}${WIDGET_INDEX}`);
    expect(await box.migrate()).toEqual(["0002_widget_index.sql"]);
    expect(await indexExists()).toBe(true);
  });

  it("refuses a marked file when the ledger holds a file that is not marked, and runs none of it", async () => {
    await box.write("0001_widgets.sql", CREATE_WIDGETS);
    await box.migrate();
    await box.write("0002_widget_index.sql", `${BASELINE}${WIDGET_INDEX}`);
    await expect(box.migrate()).rejects.toMatchObject({ name: "MigrationBaselineError" });
    expect(await box.recorded()).toEqual(["0001_widgets.sql"]);
    expect(await indexExists()).toBe(false);
  });

  it("refuses a marked file that follows a file that is not marked, on an empty ledger, and runs none of it", async () => {
    await box.write("0001_widgets.sql", `${BASELINE}${CREATE_WIDGETS}`);
    await box.write("0002_plain.sql", "SELECT 1;");
    await box.write("0003_widget_index.sql", `${BASELINE}${WIDGET_INDEX}`);
    await expect(box.migrate()).rejects.toMatchObject({ name: "MigrationBaselineError" });
    expect(await box.recorded()).toEqual([]);
  });

  it("refuses a new marked file after the last baseline file when every baseline file is applied", async () => {
    const files = Array.from({ length: 17 }, (_, i) => `${String(i + 1).padStart(4, "0")}_part.sql`);
    for (const [i, name] of files.entries()) {
      await box.write(name, `${BASELINE}CREATE TABLE public.part_${i} (id int);`);
    }
    expect(await box.migrate()).toEqual(files);
    await box.write("0018_late.sql", `${BASELINE}SELECT 1;`);
    await expect(box.migrate()).rejects.toMatchObject({ name: "MigrationBaselineError" });
    expect(await box.recorded()).toEqual(files);
  });
});

describe("migration runner: a database built from an older file set", () => {
  const box = sandbox();

  it.each([
    [
      "a database newer than the release is told to start without migrating",
      "0002_second.sql",
      undefined,
      "this database is from a newer release",
      "--no-deps",
    ],
    [
      "a file under another name is not called newer",
      "0001_first.sql",
      ["0001_other.sql", "SELECT 3;"],
      "this database was built from a different set of migration files",
      "restore the backup",
    ],
  ] as const)("%s", async (_title, gone, replacement, says, road) => {
    await box.write("0001_first.sql", "SELECT 1;");
    await box.write("0002_second.sql", "SELECT 2;");
    await box.migrate();
    await box.remove(gone);
    if (replacement) await box.write(replacement[0], replacement[1]);
    const refused = await box.migrate().then(
      () => undefined,
      (error: Error) => error,
    );
    expect(refused?.name).toBe("MigrationOldSetError");
    expect(refused?.message).toContain(says);
    expect(refused?.message).toContain(road);
    expect(refused?.message).toContain("nothing was changed");
    expect(refused?.message).not.toContain("recreate");
    expect(await box.recorded()).toEqual(["0001_first.sql", "0002_second.sql"]);
  });
});

describe("migration runner: a busy table", () => {
  const box = sandbox();

  it("a migration that meets a busy table tries again and finishes", async () => {
    await box.write("0001_widgets.sql", CREATE_WIDGETS);
    await box.migrate();
    await box.write("0002_note.sql", "ALTER TABLE public.widgets ADD COLUMN note text;");
    const holder = await writingClient(box.db().url("owner"));
    const told: string[] = [];
    const release = (line: string) => {
      told.push(line);
      if (told.length === 2) void holder.query("ROLLBACK");
    };
    try {
      const limits = { fileLockTimeoutMs: 200, retryPausesMs: [50, 50, 50, 50], tell: release };
      expect(await box.migrate(limits)).toEqual(["0002_note.sql"]);
    } finally {
      await holder.end();
    }
    expect(told).toEqual([
      expect.stringContaining("0002_note.sql met a busy table; trying again in 0.05 s (try 2 of 5)"),
      expect.stringContaining("(try 3 of 5)"),
    ]);
  });

  // The sequence counts the tries, because a rollback does not take a number back.
  const failing = (code: string, times: number) =>
    `DO $$ BEGIN IF nextval('public.tries') <= ${times} THEN RAISE EXCEPTION 'no' USING ERRCODE = '${code}'; END IF; END $$;`;

  it.each([
    ["a lock that is busy four times", "55P03", 4, 5, undefined],
    ["a deadlock four times", "40P01", 4, 5, undefined],
    ["a lock that stays busy", "55P03", 99, 5, "MigrationLockTimeoutError"],
    ["a deadlock every time", "40P01", 99, 5, "MigrationLockTimeoutError"],
    ["any other error, which is not tried again", "22012", 99, 1, "error"],
  ])("tries a file at most five times: %s", async (_title, code, times, tries, failure) => {
    await box.write("0001_tries.sql", "CREATE SEQUENCE public.tries;");
    await box.migrate();
    await box.write("0002_busy.sql", failing(code, times));
    const ran = box.migrate({ retryPausesMs: [0, 0, 0, 0] });
    if (failure === undefined) expect(await ran).toEqual(["0002_busy.sql"]);
    else await expect(ran).rejects.toMatchObject({ name: failure });
    expect((await box.query("SELECT last_value::int AS n FROM public.tries")).rows).toEqual([{ n: tries }]);
  });

  it("names the file in the error of the last try", async () => {
    await box.write("0001_tries.sql", "CREATE SEQUENCE public.tries;");
    await box.migrate();
    await box.write("0002_busy.sql", failing("55P03", 99));
    await expect(box.migrate({ retryPausesMs: [] })).rejects.toThrow(
      "a lock was not available in time for 0002_busy.sql",
    );
  });
});

describe("migration runner: timeouts", () => {
  const box = sandbox();

  it("fails with a named error when a file waits too long for a table lock, and records nothing", async () => {
    await box.write("0001_widgets.sql", CREATE_WIDGETS);
    await box.migrate();
    await box.write("0002_note.sql", "ALTER TABLE public.widgets ADD COLUMN note text;");
    const holder = new Client({ connectionString: box.db().url("owner") });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE public.widgets IN ACCESS EXCLUSIVE MODE");
      await expect(
        box.migrate({ fileLockTimeoutMs: 300, retryPausesMs: [0, 0, 0, 0] }),
      ).rejects.toMatchObject({ name: "MigrationLockTimeoutError" });
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
    expect(await box.recorded()).toEqual(["0001_widgets.sql"]);
  });

  it("fails with a named error when another runner holds the migrate lock too long", async () => {
    await box.write("0001_widgets.sql", CREATE_WIDGETS);
    let release = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = withAdvisoryLock(box.db().pool("owner"), "migrate", () => hold);
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await expect(box.migrate({ lockWaitMs: 300 })).rejects.toMatchObject({
        name: "MigrationLockTimeoutError",
      });
    } finally {
      release();
      await holding;
    }
    expect((await box.query("SELECT to_regclass('public.widgets') AS found")).rows).toEqual([
      { found: null },
    ]);
  });
});
