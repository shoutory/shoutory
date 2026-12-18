import type { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
// @ts-expect-error the script is plain JavaScript with no declaration file
import { diffSnapshots, snapshot } from "../../../../scripts/catalog-diff.mjs";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
  withDatabase,
} from "../../src/testing/template.js";

const env = readTestEnv();
let left: TestDatabase;
let right: TestDatabase;

const adminUrl = (db: TestDatabase) => withDatabase(env.adminUrl, db.name);
const onRight = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, right.name, run);

beforeAll(async () => {
  left = await cloneTemplate(env, inject("shoutoryTemplate"));
});

// A fresh right-hand database for every row, so a difference planted by one row never answers for another.
beforeEach(async () => {
  right = await cloneTemplate(env, inject("shoutoryTemplate"));
});

afterEach(async () => {
  await right?.drop();
});

afterAll(async () => {
  await left?.drop();
});

const one = async (client: Client, sql: string): Promise<Record<string, string>> => {
  const row = (await client.query(sql)).rows[0] as Record<string, string> | undefined;
  if (!row) throw new Error(`nothing to plant a difference on: ${sql}`);
  return row;
};

const DEFINER_FUNCTION = `SELECT oid::regprocedure::text AS sig FROM pg_proc
  WHERE prosecdef AND pronamespace = 'app'::regnamespace ORDER BY 1 LIMIT 1`;

// Each row changes one security fact of the right-hand database and names the section that must show it.
const PLANTS: [string, string, (client: Client) => Promise<unknown>][] = [
  [
    "an owner",
    "relations",
    (client) => client.query("ALTER TABLE app.retention_classes OWNER TO shoutory_definer"),
  ],
  [
    "a table privilege",
    "relations",
    (client) => client.query("GRANT TRUNCATE ON app.retention_classes TO shoutory_readonly"),
  ],
  [
    "the roles of a policy",
    "policies",
    async (client) => {
      const policy = await one(
        client,
        `SELECT polname, polrelid::regclass::text AS tbl FROM pg_policy
         WHERE polroles <> '{0}' AND polrelid::regclass::text LIKE 'app.%' ORDER BY 1, 2 LIMIT 1`,
      );
      await client.query(`ALTER POLICY ${policy.polname} ON ${policy.tbl} TO PUBLIC`);
    },
  ],
  [
    "forced row security",
    "relations",
    async (client) => {
      const table = await one(
        client,
        `SELECT oid::regclass::text AS tbl FROM pg_class
         WHERE relforcerowsecurity AND relnamespace = 'app'::regnamespace ORDER BY 1 LIMIT 1`,
      );
      await client.query(`ALTER TABLE ${table.tbl} NO FORCE ROW LEVEL SECURITY`);
    },
  ],
  [
    "a disabled trigger",
    "triggers",
    async (client) => {
      const trigger = await one(
        client,
        `SELECT tgname, tgrelid::regclass::text AS tbl FROM pg_trigger
         WHERE NOT tgisinternal AND tgenabled = 'O' AND tgrelid::regclass::text LIKE 'app.%' ORDER BY 1, 2 LIMIT 1`,
      );
      await client.query(`ALTER TABLE ${trigger.tbl} DISABLE TRIGGER ${trigger.tgname}`);
    },
  ],
  [
    "a constraint left unvalidated",
    "constraints",
    async (client) => {
      const check = await one(
        client,
        `SELECT conname, conrelid::regclass::text AS tbl, pg_get_constraintdef(oid) AS def FROM pg_constraint
         WHERE contype = 'c' AND convalidated AND conrelid::regclass::text LIKE 'app.%' ORDER BY 1, 2 LIMIT 1`,
      );
      await client.query(`ALTER TABLE ${check.tbl} DROP CONSTRAINT ${check.conname}`);
      await client.query(`ALTER TABLE ${check.tbl} ADD CONSTRAINT ${check.conname} ${check.def} NOT VALID`);
    },
  ],
  [
    "a default privilege",
    "default_privileges",
    (client) =>
      client.query("ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO shoutory_readonly"),
  ],
  [
    "a function that stops being a definer",
    "functions",
    async (client) => {
      const fn = await one(
        client,
        `SELECT oid::regprocedure::text AS sig FROM pg_proc
         WHERE prosecdef AND pronamespace = 'app'::regnamespace ORDER BY 1 LIMIT 1`,
      );
      await client.query(`ALTER FUNCTION ${fn.sig} SECURITY INVOKER`);
    },
  ],
  [
    "a column privilege",
    "columns",
    (client) => client.query("GRANT SELECT (class) ON app.retention_classes TO shoutory_readonly"),
  ],
  [
    "a function setting",
    "functions",
    async (client) => {
      const fn = await one(client, DEFINER_FUNCTION);
      await client.query(`ALTER FUNCTION ${fn.sig} SET statement_timeout = '7s'`);
    },
  ],
  [
    "a function privilege given to everyone",
    "functions",
    async (client) => {
      const fn = await one(
        client,
        `SELECT oid::regprocedure::text AS sig FROM pg_proc p
         WHERE pronamespace = 'app'::regnamespace AND proacl IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) ORDER BY 1 LIMIT 1`,
      );
      await client.query(`GRANT EXECUTE ON FUNCTION ${fn.sig} TO PUBLIC`);
    },
  ],
  [
    "a function owner",
    "functions",
    async (client) => {
      const fn = await one(client, DEFINER_FUNCTION);
      await client.query(`ALTER FUNCTION ${fn.sig} OWNER TO shoutory_readonly`);
    },
  ],
  [
    "the using expression of a policy",
    "policies",
    async (client) => {
      const policy = await one(
        client,
        `SELECT polname, polrelid::regclass::text AS tbl FROM pg_policy
         WHERE polqual IS NOT NULL AND pg_get_expr(polqual, polrelid) <> 'true'
           AND polrelid::regclass::text LIKE 'app.%' ORDER BY 1, 2 LIMIT 1`,
      );
      await client.query(`ALTER POLICY ${policy.polname} ON ${policy.tbl} USING (true)`);
    },
  ],
  [
    "the check expression of a policy",
    "policies",
    async (client) => {
      const policy = await one(
        client,
        `SELECT polname, polrelid::regclass::text AS tbl FROM pg_policy
         WHERE polwithcheck IS NOT NULL AND pg_get_expr(polwithcheck, polrelid) <> 'true'
           AND polrelid::regclass::text LIKE 'app.%' ORDER BY 1, 2 LIMIT 1`,
      );
      await client.query(`ALTER POLICY ${policy.polname} ON ${policy.tbl} WITH CHECK (true)`);
    },
  ],
  [
    "a policy that stops being permissive",
    "policies",
    async (client) => {
      const policy = await one(
        client,
        `SELECT polname, polrelid::regclass::text AS tbl, pg_get_expr(polqual, polrelid) AS qual,
           (SELECT string_agg(CASE WHEN r = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(r)) END, ', ')
              FROM unnest(polroles) r) AS roles
         FROM pg_policy
         WHERE polpermissive AND polcmd = 'r' AND polqual IS NOT NULL
           AND polrelid::regclass::text LIKE 'app.%' ORDER BY 1, 2 LIMIT 1`,
      );
      await client.query(`DROP POLICY ${policy.polname} ON ${policy.tbl}`);
      await client.query(
        `CREATE POLICY ${policy.polname} ON ${policy.tbl} AS RESTRICTIVE FOR SELECT TO ${policy.roles} USING (${policy.qual})`,
      );
    },
  ],
  [
    "a view that stops running as its caller",
    "views",
    (client) => client.query("ALTER VIEW app.calendar_items_v SET (security_invoker = false)"),
  ],
  [
    "a comment",
    "comments",
    (client) => client.query("COMMENT ON TABLE app.operation_attempts IS 'a changed comment'"),
  ],
  ["a sequence", "sequences", (client) => client.query("CREATE SEQUENCE app.planted_sequence")],
  ["a type", "types", (client) => client.query("CREATE TYPE app.planted_kind AS ENUM ('one')")],
  ["a schema owner", "schemas", (client) => client.query("ALTER SCHEMA app OWNER TO shoutory_readonly")],
  ["a schema privilege", "schemas", (client) => client.query("GRANT USAGE ON SCHEMA app TO PUBLIC")],
  [
    "a seed row",
    "seed_rows",
    (client) =>
      client.query(
        "DELETE FROM app.retention_classes WHERE class = (SELECT min(class) FROM app.retention_classes)",
      ),
  ],
];

describe("the catalog snapshot and its diff", () => {
  it("is empty for two databases built from one template", async () => {
    expect(diffSnapshots(await snapshot(adminUrl(left)), await snapshot(adminUrl(right)))).toEqual({});
  });

  it("is empty when one database is read twice", async () => {
    expect(diffSnapshots(await snapshot(adminUrl(left)), await snapshot(adminUrl(left)))).toEqual({});
  });

  it.each(PLANTS)("shows %s in the %s section", async (_title, section, plant) => {
    await onRight(plant);
    const found = diffSnapshots(await snapshot(adminUrl(left)), await snapshot(adminUrl(right)));
    expect(Object.keys(found)).toContain(section);
  });
});

const DEFINER = "(SELECT oid FROM pg_roles WHERE rolname = 'shoutory_definer')";
const FIRST_DEFINER_POLICY = (
  where: string,
) => `SELECT polname, polrelid::regclass::text AS tbl FROM pg_policy
  WHERE polroles = ARRAY[${DEFINER}]::oid[] AND ${where} AND polrelid::regclass::text LIKE 'app.%' ORDER BY 1, 2 LIMIT 1`;

// Each row changes what one definer policy allows and names the section of the policy mode that must show it.
const POLICY_PLANTS: [string, string, (client: Client) => Promise<unknown>][] = [
  [
    "a purpose added through a second policy",
    "definer_policies",
    (client) =>
      client.query(
        `CREATE POLICY planted_extra ON app.roles FOR SELECT TO shoutory_definer
         USING ((SELECT app.job_purpose()) = ANY ('{planted_a,planted_b}'::text[]))`,
      ),
  ],
  [
    "a definer policy dropped",
    "definer_policies",
    async (client) => {
      const policy = await one(client, FIRST_DEFINER_POLICY("polcmd = 'r'"));
      await client.query(`DROP POLICY ${policy.polname} ON ${policy.tbl}`);
    },
  ],
  [
    "a check that stops allowing a purpose",
    "definer_policies",
    async (client) => {
      const policy = await one(
        client,
        FIRST_DEFINER_POLICY("polcmd = 'w' AND pg_get_expr(polwithcheck, polrelid) <> 'false'"),
      );
      await client.query(`ALTER POLICY ${policy.polname} ON ${policy.tbl} WITH CHECK (false)`);
    },
  ],
  [
    "a definer policy that gains another role",
    "definer_policies",
    async (client) => {
      const policy = await one(client, FIRST_DEFINER_POLICY("polcmd = 'r'"));
      await client.query(`ALTER POLICY ${policy.polname} ON ${policy.tbl} TO shoutory_definer, shoutory_app`);
    },
  ],
  [
    "a definer policy on a table of another schema",
    "definer_policies",
    async (client) => {
      await client.query("CREATE TABLE auth.planted_other (id int)");
      await client.query(
        "CREATE POLICY planted_other_select ON auth.planted_other FOR SELECT TO shoutory_definer USING (true)",
      );
    },
  ],
  [
    "a policy of another role",
    "policies",
    (client) => client.query("ALTER POLICY portal_restrictive ON app.posts USING (true)"),
  ],
];

describe("the policy mode", () => {
  const read = (db: TestDatabase) => snapshot(adminUrl(db), { policies: true });

  it("is empty for two databases built from one template, and reads one line per purpose", async () => {
    const one = await read(left);
    expect(diffSnapshots(one, await read(right))).toEqual({});
    expect(one.definer_policies.length).toBeGreaterThan(0);
    expect(
      one.definer_policies.every((line: string) =>
        /^app\.\w+ \| (select|insert|update|delete) \| /.test(line),
      ),
    ).toBe(true);
  });

  it.each(POLICY_PLANTS)("shows %s in the %s section", async (_title, section, plant) => {
    await onRight(plant);
    expect(Object.keys(diffSnapshots(await read(left), await read(right)))).toContain(section);
  });
});

describe("what the snapshot reads as data", () => {
  const onLeft = <T>(run: (client: Client) => Promise<T>) => withAdminClient(env, left.name, run);
  const SETTING = "INSERT INTO app.instance_settings (key, value) VALUES ('signup_enabled', 'true')";

  it("shows a seed id that the seed wrote itself, though the column has a generating default", async () => {
    await onRight(async (client) => {
      await client.query("ALTER TABLE app.roles DISABLE TRIGGER roles_guard");
      await client.query(
        `UPDATE app.roles SET id = '00000000-0000-7000-8000-000000000001'
         WHERE key = 'editor' AND workspace_id IS NULL`,
      );
    });
    const found = diffSnapshots(await snapshot(adminUrl(left)), await snapshot(adminUrl(right)));
    expect(Object.keys(found)).toContain("seed_rows");
  });

  it("does not show a clock value that the default filled at a different moment", async () => {
    await onLeft((client) => client.query(SETTING));
    try {
      await onRight((client) => client.query(SETTING));
      const found = diffSnapshots(await snapshot(adminUrl(left)), await snapshot(adminUrl(right)));
      expect(found).toEqual({});
    } finally {
      await onLeft((client) =>
        client.query("DELETE FROM app.instance_settings WHERE key = 'signup_enabled'"),
      );
    }
  });

  it("keeps the spaces inside a quoted literal, so two literals that differ only in spaces differ", async () => {
    const other = await cloneTemplate(env, inject("shoutoryTemplate"));
    try {
      const add = (literal: string) =>
        `ALTER TABLE app.retention_classes ADD CONSTRAINT planted_spaces CHECK (class <> '${literal}')`;
      await onRight((client) => client.query(add("a  b")));
      await withAdminClient(env, other.name, (client) => client.query(add("a b")));
      const found = diffSnapshots(await snapshot(adminUrl(other)), await snapshot(adminUrl(right)));
      expect(Object.keys(found)).toContain("constraints");
    } finally {
      await other.drop();
    }
  });
});
