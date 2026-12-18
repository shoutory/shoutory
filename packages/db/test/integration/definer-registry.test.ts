import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

let db: TestDatabase;
const owner = (): Pool => db.pool("owner");
const admin = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, db.name, run);

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

type Row = [command: string, purpose: string, checkAllowed?: boolean];

async function plant(table: string, rows: Row[]): Promise<void> {
  await owner().query(`CREATE TABLE app."${table}" (id int)`);
  for (const [command, purpose, checkAllowed] of rows) {
    await owner().query(
      "INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES ($1, $2, $3, $4)",
      [table, command, purpose, checkAllowed ?? false],
    );
  }
}

const rebuild = (table: string) => owner().query("CALL app.rebuild_definer_policies($1)", [table]);

const policiesOf = async (table: string) =>
  (
    await owner().query(
      `SELECT polname, polcmd, polpermissive, pg_get_expr(polqual, polrelid) AS using_expr,
              pg_get_expr(polwithcheck, polrelid) AS check_expr,
              (SELECT array_agg(pg_get_userbyid(r)::text ORDER BY pg_get_userbyid(r)::text) FROM unnest(polroles) r) AS roles
       FROM pg_policy WHERE polrelid = $1::regclass ORDER BY polname`,
      [`app."${table.replaceAll('"', '""')}"`],
    )
  ).rows;

const names = async (table: string) => (await policiesOf(table)).map((row) => row.polname as string);

describe("the registry and the procedure: access", () => {
  it.each(["shoutory_app", "shoutory_worker", "shoutory_auth", "shoutory_readonly", "shoutory_definer"])(
    "%s holds no privilege on the registry and cannot run the procedure",
    async (role) => {
      const held = await owner().query(
        `SELECT p AS privilege FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
         WHERE has_table_privilege($1, 'app.definer_purposes', p)`,
        [role],
      );
      expect(held.rows).toEqual([]);
      const run = await owner().query(
        "SELECT has_function_privilege($1, 'app.rebuild_definer_policies(text)', 'EXECUTE') AS held",
        [role],
      );
      expect(run.rows).toEqual([{ held: false }]);
    },
  );

  it("PUBLIC holds no privilege on the registry and cannot run the procedure", async () => {
    const held = await owner().query(
      `SELECT 'table' AS kind FROM pg_class c
         CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
         WHERE c.oid = 'app.definer_purposes'::regclass AND a.grantee = 0
       UNION ALL
       SELECT 'procedure' FROM pg_proc p
         CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
         WHERE p.proname = 'rebuild_definer_policies' AND p.pronamespace = 'app'::regnamespace AND a.grantee = 0`,
    );
    expect(held.rows).toEqual([]);
  });

  it("the procedure runs with its caller's rights, pins its search_path and belongs to the owner role", async () => {
    const found = await owner().query(
      `SELECT p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner, p.prokind
       FROM pg_proc p WHERE p.proname = 'rebuild_definer_policies' AND p.pronamespace = 'app'::regnamespace`,
    );
    expect(found.rows).toEqual([
      {
        prosecdef: false,
        proconfig: ["search_path=pg_catalog, pg_temp"],
        owner: "shoutory_owner",
        prokind: "p",
      },
    ]);
  });
});

describe("registry: constraints", () => {
  const refused = async (values: [string, string, string, boolean]) => {
    const client = await owner().connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO app.definer_purposes (table_name, command, purpose, check_allowed) VALUES ($1, $2, $3, $4)",
        values,
      );
      return "accepted";
    } catch (error) {
      return (error as { code?: string }).code;
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };

  it.each([
    ["a command outside select, insert, update and delete", ["probe_t", "merge", "probe_purpose", false]],
    ["a purpose with a capital", ["probe_t", "select", "Probe_purpose", false]],
    ["a purpose with a space", ["probe_t", "select", "probe purpose", false]],
    ["a purpose with a dash", ["probe_t", "select", "probe-purpose", false]],
    ["a purpose with a quote", ["probe_t", "select", "probe'purpose", false]],
    ["an empty purpose", ["probe_t", "select", "", false]],
    ["check_allowed on a select row", ["probe_t", "select", "probe_purpose", true]],
    ["check_allowed on an insert row", ["probe_t", "insert", "probe_purpose", true]],
    ["check_allowed on a delete row", ["probe_t", "delete", "probe_purpose", true]],
  ] as [string, [string, string, string, boolean]][])("refuses %s", async (_name, values) => {
    expect(await refused(values)).toBe("23514");
  });

  it.each([
    ["an update row with check_allowed", ["probe_t", "update", "probe_purpose_1", true]],
    ["a purpose with digits and underscores", ["probe_t", "select", "probe_2_purpose", false]],
  ] as [string, [string, string, string, boolean]][])("accepts %s", async (_name, values) => {
    expect(await refused(values)).toBe("accepted");
  });
});

describe("procedure: policies built from the rows", () => {
  it("writes one policy per command with an explicit check, naming the purposes in order", async () => {
    await plant("probe_shape", [
      ["select", "zeta_read"],
      ["select", "alpha_read"],
      ["insert", "alpha_write"],
      ["update", "alpha_update", true],
      ["update", "zeta_update"],
      ["delete", "alpha_delete"],
    ]);
    await rebuild("probe_shape");
    const list = (...purposes: string[]) =>
      `(( SELECT app.job_purpose() AS job_purpose) = ANY ('{${purposes.join(",")}}'::text[]))`;
    expect(
      (await policiesOf("probe_shape")).map((row) => [
        row.polname,
        row.polcmd,
        row.using_expr,
        row.check_expr,
      ]),
    ).toEqual([
      ["probe_shape_definer_delete", "d", list("alpha_delete"), null],
      ["probe_shape_definer_insert", "a", null, list("alpha_write")],
      ["probe_shape_definer_select", "r", list("alpha_read", "zeta_read"), null],
      ["probe_shape_definer_update", "w", list("alpha_update", "zeta_update"), list("alpha_update")],
    ]);
    expect((await policiesOf("probe_shape")).map((row) => [row.polpermissive, row.roles])).toEqual(
      Array(4).fill([true, ["shoutory_definer"]]),
    );
  });

  it("writes an UPDATE check of false when no update purpose may keep a changed row", async () => {
    await plant("probe_nocheck", [["update", "only_reads_on_update"]]);
    await rebuild("probe_nocheck");
    expect((await policiesOf("probe_nocheck")).map((row) => row.check_expr)).toEqual(["false"]);
  });

  it("leaves the catalog identical on a second call", async () => {
    await plant("probe_twice", [
      ["select", "first_read"],
      ["insert", "first_write"],
      ["update", "first_update", true],
      ["delete", "first_delete"],
    ]);
    await rebuild("probe_twice");
    const once = await policiesOf("probe_twice");
    await rebuild("probe_twice");
    expect(once).toHaveLength(4);
    expect(await policiesOf("probe_twice")).toEqual(once);
  });
});

describe("procedure: the purposes it names", () => {
  it("lets a purpose that is named null match, and no other purpose", async () => {
    await plant("probe_null", [["select", "null"]]);
    await owner().query("INSERT INTO app.probe_null VALUES (1)");
    await owner().query("ALTER TABLE app.probe_null ENABLE ROW LEVEL SECURITY");
    await owner().query("ALTER TABLE app.probe_null FORCE ROW LEVEL SECURITY");
    await owner().query("GRANT SELECT ON app.probe_null TO shoutory_definer");
    await rebuild("probe_null");
    const seenUnder = async (purpose: string) => {
      const client = await owner().connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE shoutory_definer");
        await client.query("SELECT set_config('app.job_purpose', $1, true)", [purpose]);
        return (await client.query("SELECT count(*)::int AS n FROM app.probe_null")).rows[0].n;
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };
    expect([await seenUnder("null"), await seenUnder("other")]).toEqual([1, 0]);
  });
});

describe("procedure: which policies it touches", () => {
  it("replaces a stale policy of its own name and touches no other policy", async () => {
    await plant("probe_others", [["select", "kept_read"]]);
    await admin(async (client) => {
      await client.query(
        `CREATE POLICY probe_others_definer_select ON app.probe_others FOR SELECT TO shoutory_definer USING (true)`,
      );
      await client.query(
        `CREATE POLICY w_select ON app.probe_others FOR SELECT TO shoutory_app USING (id > 0)`,
      );
      await client.query(
        `CREATE POLICY portal_restrictive ON app.probe_others AS RESTRICTIVE FOR ALL TO shoutory_app USING (id > 1)`,
      );
      await client.query(
        `CREATE POLICY stray_select ON app.probe_others FOR SELECT TO shoutory_definer USING (id > 2)`,
      );
    });
    const before = (await policiesOf("probe_others")).filter(
      (row) => row.polname !== "probe_others_definer_select",
    );
    await rebuild("probe_others");
    const after = await policiesOf("probe_others");
    expect(after.filter((row) => row.polname !== "probe_others_definer_select")).toEqual(before);
    expect(after.find((row) => row.polname === "probe_others_definer_select")?.using_expr).toBe(
      "(( SELECT app.job_purpose() AS job_purpose) = ANY ('{kept_read}'::text[]))",
    );
  });

  it("creates a command's policy only when rows exist and drops it with the last row", async () => {
    await plant("probe_rows", [
      ["select", "row_read"],
      ["select", "row_read_2"],
      ["insert", "row_write"],
    ]);
    await rebuild("probe_rows");
    expect(await names("probe_rows")).toEqual(["probe_rows_definer_insert", "probe_rows_definer_select"]);
    await owner().query(
      "DELETE FROM app.definer_purposes WHERE table_name = 'probe_rows' AND command = 'select' AND purpose = 'row_read'",
    );
    await rebuild("probe_rows");
    expect(await names("probe_rows")).toEqual(["probe_rows_definer_insert", "probe_rows_definer_select"]);
    await owner().query(
      "DELETE FROM app.definer_purposes WHERE table_name = 'probe_rows' AND command = 'select'",
    );
    await rebuild("probe_rows");
    expect(await names("probe_rows")).toEqual(["probe_rows_definer_insert"]);
    await owner().query("DELETE FROM app.definer_purposes WHERE table_name = 'probe_rows'");
    await rebuild("probe_rows");
    expect(await names("probe_rows")).toEqual([]);
  });
});

describe("procedure: the tables it reaches", () => {
  it("covers the parent of a partitioned table and leaves its leaves with no policy", async () => {
    await owner().query("CREATE TABLE app.probe_parts (at timestamptz NOT NULL) PARTITION BY RANGE (at)");
    await owner().query(
      "CREATE TABLE app.probe_parts_2031 PARTITION OF app.probe_parts FOR VALUES FROM ('2031-01-01') TO ('2032-01-01')",
    );
    await owner().query(
      "INSERT INTO app.definer_purposes (table_name, command, purpose) VALUES ('probe_parts', 'select', 'parts_read')",
    );
    await rebuild("probe_parts");
    expect(await names("probe_parts")).toEqual(["probe_parts_definer_select"]);
    expect(await names("probe_parts_2031")).toEqual([]);
  });

  it("builds a policy on a table the definer role owns and leaves the session as the owner role", async () => {
    await plant("probe_owned", [["select", "owned_read"]]);
    await owner().query("ALTER TABLE app.probe_owned OWNER TO shoutory_definer");
    const client = await owner().connect();
    try {
      await client.query("BEGIN");
      await client.query("CALL app.rebuild_definer_policies('probe_owned')");
      const role = await client.query("SELECT current_user AS who");
      await client.query("COMMIT");
      expect(role.rows).toEqual([{ who: "shoutory_owner" }]);
    } finally {
      client.release();
    }
    expect(await names("probe_owned")).toEqual(["probe_owned_definer_select"]);
  });

  it("quotes names instead of reading them as SQL", async () => {
    await owner().query('CREATE TABLE app."Probe""Q" (id int)');
    await owner().query(
      `INSERT INTO app.definer_purposes (table_name, command, purpose) VALUES ('Probe"Q', 'select', 'quoted_read')`,
    );
    await rebuild('Probe"Q');
    expect((await policiesOf('Probe"Q')).map((row) => row.polname)).toEqual(['Probe"Q_definer_select']);
  });
});

describe("procedure: refusals", () => {
  it("refuses a table that does not exist", async () => {
    await expect(rebuild("probe_missing")).rejects.toMatchObject({ code: "42P01" });
  });

  it("refuses a table whose policy name would pass 63 bytes", async () => {
    const table = `probe_${"x".repeat(44)}`;
    expect(table.length + "_definer_select".length).toBeGreaterThan(63);
    await plant(table, [["select", "long_read"]]);
    await expect(rebuild(table)).rejects.toMatchObject({ code: "22023" });
    expect(await names(table)).toEqual([]);
  });
});
