import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
// @ts-expect-error the script is plain JavaScript with no declaration file
import { heldOn, PROBES, seedProbeRows } from "../../../../scripts/definer-behaviour-diff.mjs";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
  withDatabase,
} from "../../src/testing/template.js";

const env = readTestEnv();

const COMMANDS = ["select", "insert", "update", "delete"] as const;
type Command = (typeof COMMANDS)[number];
const TENANCY = ["organizations", "organization_members", "workspaces", "workspace_members", "roles"];

interface RegistryRow {
  table: string;
  command: Command;
  purpose: string;
  checkAllowed: boolean;
}

interface Held {
  select: boolean;
  insert: boolean;
  delete: boolean;
  updateColumn: string | null;
}

type Answer = { rows: number } | { code: string; message: string };

// Each purpose is probed in one transaction under the definer role, so a probe sees what a definer function sees.
const PROBE_TIMEOUT_MS = 60_000;

// An insert of nothing but defaults is expected to end in the row-security error. On these tables something else
// answers first, so the insert ends in another error; there the test asks only that no row gets in.
const INSERT_ANSWERED_FIRST: Record<string, string> = {
  audit_logs:
    "no partition takes a row with an empty partition key, which the insert finds before row security",
  invitations: "a trigger refuses a role the caller does not reach",
  operations: "the ledger guard trigger refuses a move that is not in the transition table",
  roles: "a trigger refuses to write a built-in role",
  workspace_members: "a trigger refuses a role the caller does not reach",
};

async function registryOf(client: Client): Promise<RegistryRow[]> {
  const found = await client.query(
    "SELECT table_name, command, purpose, check_allowed FROM app.definer_purposes ORDER BY 1, 2, 3",
  );
  return found.rows.map((row) => ({
    table: row.table_name as string,
    command: row.command as Command,
    purpose: row.purpose as string,
    checkAllowed: row.check_allowed as boolean,
  }));
}

const probe = (client: Client, table: string, held: Held, command: Command): Promise<Answer | null> =>
  PROBES[command](client, table, held);

const rowSecurityRefusal = (answer: Answer): boolean =>
  "code" in answer && answer.code === "42501" && /row-level security/.test(answer.message);

// Where the definer holds the privilege, a purpose with no row for the command reads nothing, changes nothing and gets
// no insert through. Returns the problem of one probe, or null.
function problemOf(command: Command, table: string, answer: Answer | null): string | null {
  if (answer === null) return null;
  if (command === "insert") {
    if (rowSecurityRefusal(answer)) return null;
    const answeredFirst = table in INSERT_ANSWERED_FIRST && "code" in answer;
    return answeredFirst ? null : `was not refused by row security (${JSON.stringify(answer)})`;
  }
  return "rows" in answer && answer.rows > 0 ? `reached ${answer.rows} rows` : null;
}

async function refusals(client: Client, purpose: string | null, table: string, held: Held, command: Command) {
  const problem = problemOf(command, table, await probe(client, table, held, command));
  return problem === null ? [] : [`${purpose ?? "no purpose"} ${command} on ${table}: ${problem}`];
}

async function setPurpose(client: Client, purpose: string | null): Promise<void> {
  if (purpose !== null) await client.query("SELECT set_config('app.job_purpose', $1, true)", [purpose]);
}

async function asDefiner<T>(client: Client, run: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL ROLE shoutory_definer");
    return await run();
  } finally {
    await client.query("ROLLBACK");
  }
}

const key = (table: string, command: string, purpose: string) => `${table}/${command}/${purpose}`;

/** Probes every purpose on the tenancy tables and one foreign purpose on every other table. */
async function matrixViolations(client: Client): Promise<string[]> {
  const registry = await registryOf(client);
  const granted = new Set(registry.map((row) => key(row.table, row.command, row.purpose)));
  const purposes = [...new Set(registry.map((row) => row.purpose))].sort();
  const tables = [...new Set(registry.map((row) => row.table))].sort();
  const problems: string[] = [];
  const foreignTo = (table: string) =>
    purposes.filter((p) => !COMMANDS.some((c) => granted.has(key(table, c, p)))).slice(0, 1);
  await asDefiner(client, async () => {
    for (const table of tables) {
      const held = (await heldOn(client, table)) as Held;
      for (const purpose of TENANCY.includes(table) ? purposes : foreignTo(table)) {
        await setPurpose(client, purpose);
        const refused = COMMANDS.filter((command) => !granted.has(key(table, command, purpose)));
        for (const command of refused)
          problems.push(...(await refusals(client, purpose, table, held, command)));
      }
    }
  });
  return problems;
}

/** Each purpose a tenancy table grants a read to sees its rows there, so the refusals above are not empty ones. */
async function readControls(client: Client): Promise<string[]> {
  const rows = (await registryOf(client)).filter(
    (row) => row.command === "select" && TENANCY.includes(row.table),
  );
  const problems: string[] = [];
  await asDefiner(client, async () => {
    for (const row of rows) {
      await setPurpose(client, row.purpose);
      const n = (await client.query(`SELECT count(*)::int AS n FROM app.${row.table}`)).rows[0].n as number;
      if (n === 0) problems.push(`${row.purpose} reads no row of ${row.table}`);
    }
  });
  return problems;
}

/** No purpose, or an empty one, reads or writes anything on any table the definer role has a policy on. */
async function unsetViolations(client: Client, purpose: "" | null): Promise<string[]> {
  const tables = [...new Set((await registryOf(client)).map((row) => row.table))].sort();
  const problems: string[] = [];
  await asDefiner(client, async () => {
    await setPurpose(client, purpose);
    for (const table of tables) {
      const held = (await heldOn(client, table)) as Held;
      for (const command of COMMANDS)
        problems.push(...(await refusals(client, purpose, table, held, command)));
    }
  });
  return problems;
}

/** An update purpose without check_allowed reads its rows but has any UPDATE of one refused by the check. */
async function checkViolations(client: Client): Promise<string[]> {
  const rows = (await registryOf(client)).filter((row) => row.command === "update" && !row.checkAllowed);
  const problems: string[] = [];
  await asDefiner(client, async () => {
    for (const row of rows) {
      const held = (await heldOn(client, row.table)) as Held;
      await setPurpose(client, row.purpose);
      const seen = (await client.query(`SELECT count(*)::int AS n FROM app.${row.table}`)).rows[0]
        .n as number;
      if (seen === 0) problems.push(`${row.purpose} reads no row of ${row.table}`);
      const answer = await probe(client, row.table, held, "update");
      if (answer === null) problems.push(`${row.purpose} has no column to update on ${row.table}`);
      else if (!rowSecurityRefusal(answer))
        problems.push(`${row.purpose} update on ${row.table} was not refused by the check`);
    }
  });
  return problems;
}

function useSeededClone(): {
  run: <T>(work: (client: Client) => Promise<T>) => Promise<T>;
  unseeded: () => string[];
} {
  let db: TestDatabase;
  let unseeded: string[] = [];
  beforeAll(async () => {
    db = await cloneTemplate(env, inject("shoutoryTemplate"));
    const tables = [...new Set((await withAdminClient(env, db.name, registryOf)).map((row) => row.table))];
    unseeded = await seedProbeRows(withDatabase(env.adminUrl, db.name), tables);
  }, PROBE_TIMEOUT_MS);
  afterAll(() => db.drop());
  return { run: (work) => withAdminClient(env, db.name, work), unseeded: () => unseeded };
}

describe("definer matrix", () => {
  const clone = useSeededClone();

  it("every table the definer role has a policy on holds a row to probe", () => {
    expect(clone.unseeded()).toEqual([]);
  });

  it(
    "a purpose reads and writes nothing on a table it has no row for, and reads rows where it has one",
    async () => {
      expect(await clone.run(matrixViolations)).toEqual([]);
      expect(await clone.run(readControls)).toEqual([]);
    },
    PROBE_TIMEOUT_MS,
  );

  it.each([
    ["no purpose set", null],
    ["an empty purpose", ""],
  ] as const)("%s reads and writes nothing", async (_name, purpose) => {
    expect(await clone.run((client) => unsetViolations(client, purpose))).toEqual([]);
  });

  it("an update purpose without check_allowed has its changing UPDATE refused while its SELECT works", async () => {
    expect(await clone.run(checkViolations)).toEqual([]);
  });
});

// A purpose the table does not list for any command, or with `readsOnly` one that only reads it: an UPDATE or a DELETE
// reaches rows only for a purpose that can also see them.
const foreignPurpose = async (client: Client, table: string, readsOnly: boolean): Promise<string> =>
  (
    await client.query(
      `SELECT purpose FROM app.definer_purposes
       WHERE purpose ${readsOnly ? "IN" : "NOT IN"} (SELECT purpose FROM app.definer_purposes
                                                     WHERE table_name = $1 AND command = 'select')
         AND purpose NOT IN (SELECT purpose FROM app.definer_purposes WHERE table_name = $1 AND command <> 'select')
       ORDER BY purpose COLLATE "C" LIMIT 1`,
      [table],
    )
  ).rows[0].purpose as string;

const widen =
  (table: string, clause: string, readsOnly = false) =>
  async (client: Client) => {
    const foreign = await foreignPurpose(client, table, readsOnly);
    await client.query(
      `CREATE POLICY probe_extra ON app.${table} ${clause.replaceAll("$purpose", `'${foreign}'`)}`,
    );
  };

const PLANTS: [string, (client: Client) => Promise<void>, (client: Client) => Promise<string[]>][] = [
  [
    "a merged check taken from the USING list",
    async (client) => {
      const policy = (
        await client.query(
          `SELECT polname, pg_get_expr(polqual, polrelid) AS using_expr FROM pg_policy
           WHERE polrelid = 'app.organizations'::regclass AND polcmd = 'w'
             AND (SELECT oid FROM pg_roles WHERE rolname = 'shoutory_definer') = ANY (polroles)`,
        )
      ).rows[0];
      await client.query(
        `ALTER POLICY ${policy.polname} ON app.organizations WITH CHECK (${policy.using_expr})`,
      );
    },
    checkViolations,
  ],
  [
    "a purpose added to a table it has no row for",
    widen("roles", "FOR SELECT TO shoutory_definer USING ((SELECT app.job_purpose()) = $purpose)"),
    matrixViolations,
  ],
  [
    "a widened INSERT",
    widen(
      "organizations",
      "FOR INSERT TO shoutory_definer WITH CHECK ((SELECT app.job_purpose()) = $purpose)",
    ),
    matrixViolations,
  ],
  [
    "a widened DELETE",
    widen(
      "organization_members",
      "FOR DELETE TO shoutory_definer USING ((SELECT app.job_purpose()) = $purpose)",
      true,
    ),
    matrixViolations,
  ],
  [
    "a widened UPDATE USING",
    widen(
      "organizations",
      "FOR UPDATE TO shoutory_definer USING ((SELECT app.job_purpose()) = $purpose)",
      true,
    ),
    matrixViolations,
  ],
  [
    "an insert that fails on a trigger before row security, on a table not on the list",
    async (client) => {
      await client.query(
        `CREATE FUNCTION app.planted_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'planted' USING ERRCODE = '23514'; END $$`,
      );
      await client.query(
        `CREATE TRIGGER planted_refuse BEFORE INSERT ON app.organizations
         FOR EACH ROW EXECUTE FUNCTION app.planted_refuse()`,
      );
    },
    matrixViolations,
  ],
];

describe.each(PLANTS)("definer matrix: %s", (_name, plant, find) => {
  const clone = useSeededClone();

  it(
    "is reported",
    async () => {
      await clone.run(plant);
      expect((await clone.run(find)).length).toBeGreaterThan(0);
    },
    PROBE_TIMEOUT_MS,
  );
});
