import { randomUUID } from "node:crypto";
import { Client, type ClientConfig, Pool } from "pg";
import { migrateDatabase } from "../migrate/runner.js";

const ROLES = ["owner", "app", "worker", "auth", "readonly"] as const;
type DbRole = (typeof ROLES)[number];

export interface TestEnv {
  /** Cloning a template needs more than the owner role holds, so only tests use this superuser URL. */
  adminUrl: string;
  roleUrls: Record<DbRole, string>;
}

export interface TestDatabase {
  name: string;
  url(role: DbRole): string;
  pool(role: DbRole): Pool;
  drop(): Promise<void>;
}

const CONNECT_TIMEOUT_MS = 5_000;
const CLOSE_TIMEOUT_MS = 10_000;
const TERMINATED_BY_ADMIN = "57P01";

// A missing setting fails the run: database tests are never skipped.
export function readTestEnv(env: NodeJS.ProcessEnv = process.env): TestEnv {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) {
      throw new Error(`${name} is not set; the database tests need a running PostgreSQL (see README)`);
    }
    return value;
  };
  const roleUrls = Object.fromEntries(
    ROLES.map((role) => [role, need(`SHOUTORY_DATABASE_URL_${role.toUpperCase()}`)]),
  ) as Record<DbRole, string>;
  return { adminUrl: need("SHOUTORY_TEST_ADMIN_URL"), roleUrls };
}

export function withDatabase(url: string, name: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

// A connection the server ends is reported as an 'error' event, and an event with no listener is an uncaught exception
// (https://node-postgres.com/apis/client, https://node-postgres.com/apis/pool). The first such error fails the work that
// owns the client, after the work ended.
async function withClient<T>(config: ClientConfig, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ ...config, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  let failure: Error | undefined;
  client.on("error", (error) => {
    failure ??= error;
  });
  await client.connect();
  try {
    const result = await run(client);
    if (failure) throw failure;
    return result;
  } finally {
    await client.end();
  }
}

function asAdmin<T>(env: TestEnv, run: (client: Client) => Promise<T>): Promise<T> {
  return withClient({ connectionString: env.adminUrl }, run);
}

// Names are generated here and never contain a quote, so quoting them is enough.
async function createDatabase(env: TestEnv, source?: string): Promise<string> {
  const name = `shoutory_test_${randomUUID().replaceAll("-", "_")}`;
  const template = source ? ` TEMPLATE "${source}"` : "";
  await asAdmin(env, (client) => client.query(`CREATE DATABASE "${name}" OWNER shoutory_owner${template}`));
  return name;
}

export interface RoleLogin {
  url(database: string): string;
  drop(): Promise<void>;
}

// The development password of a role is a known example value that the API refuses at start-up, so a start-up test
// needs a login with another password.
export async function createRoleLogin(
  env: TestEnv,
  role: "app" | "worker" | "auth" = "app",
): Promise<RoleLogin> {
  const id = randomUUID().replaceAll("-", "_");
  const name = `shoutory_login_${id}`;
  const password = `login-secret-${id}`;
  await asAdmin(env, (client) =>
    client.query(`CREATE ROLE "${name}" LOGIN PASSWORD '${password}' IN ROLE shoutory_${role}`),
  );
  return {
    url(database) {
      const url = new URL(withDatabase(env.roleUrls[role], database));
      url.username = name;
      url.password = password;
      return url.toString();
    },
    drop: () => asAdmin(env, async (client) => void (await client.query(`DROP ROLE IF EXISTS "${name}"`))),
  };
}

// Seeding rows the runtime roles cannot write and moving time need the superuser: the migration owner sees no rows
// of a FORCE table without a policy.
export async function withAdminClient<T>(
  env: TestEnv,
  database: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  return withClient({ connectionString: withDatabase(env.adminUrl, database) }, run);
}

// The outbox has one leaf per UTC day and the template holds only today and the next three: a test that plants or
// moves a row into an earlier day, which a few minutes back is just after 00:00 UTC, makes that day's leaf first.
export async function ensureOutboxLeaf(client: Client, at: Date): Promise<void> {
  const from = at.toISOString().slice(0, 10);
  const to = new Date(Date.parse(`${from}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  await client.query(
    `CREATE TABLE IF NOT EXISTS app.outbox_${from.replaceAll("-", "")} PARTITION OF app.outbox
     FOR VALUES FROM ('${from} 00:00+00') TO ('${to} 00:00+00')`,
  );
}

export async function dropDatabase(env: TestEnv, name: string): Promise<void> {
  await asAdmin(env, (client) => client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
}

export async function createTemplate(env: TestEnv): Promise<string> {
  const name = await createDatabase(env);
  try {
    await migrateDatabase(withDatabase(env.roleUrls.owner, name));
  } catch (error) {
    await dropDatabase(env, name);
    throw error;
  }
  return name;
}

export function cloneTemplate(env: TestEnv, template: string): Promise<TestDatabase> {
  return open(env, template);
}

export function emptyDatabase(env: TestEnv): Promise<TestDatabase> {
  return open(env);
}

async function allClosed(closed: Promise<void>[], name: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const stuck = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`a connection to ${name} did not close`)), CLOSE_TIMEOUT_MS);
  });
  try {
    await Promise.race([Promise.all(closed), stuck]);
  } finally {
    clearTimeout(timer);
  }
}

async function open(env: TestEnv, template?: string): Promise<TestDatabase> {
  const name = await createDatabase(env, template);
  // One pool per role for the life of the clone: a pool per call would each hold connections until the drop and
  // exhaust the server's connection slots when many test files run at once.
  const pools = new Map<DbRole, Pool>();
  let dropped = false;
  // pool.end() resolves before each socket has closed, and a client that is still connecting has not announced itself
  // yet; dropping the database with FORCE in that gap kills a live connection. So every client is tracked from its
  // creation until its own 'end' event.
  const closed: Promise<void>[] = [];
  class TrackedClient extends Client {
    constructor(config?: ClientConfig) {
      super(config);
      closed.push(new Promise<void>((resolve) => this.once("end", resolve)));
    }
  }
  // The server ending a connection is reported on the pool. That is expected once the drop began; anything else fails
  // the drop, which runs after the test that owns the clone.
  const failures: Error[] = [];
  const watch = (pool: Pool): void => {
    pool.on("error", (error: Error & { code?: string }) => {
      if (dropped && error.code === TERMINATED_BY_ADMIN) return;
      failures.push(error);
    });
  };
  const url = (role: DbRole): string => withDatabase(env.roleUrls[role], name);
  return {
    name,
    url,
    pool(role) {
      if (dropped) throw new Error(`the test database ${name} was dropped`);
      const existing = pools.get(role);
      if (existing) return existing;
      const pool = new Pool({
        connectionString: url(role),
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        max: 4,
        Client: TrackedClient,
      });
      watch(pool);
      pools.set(role, pool);
      return pool;
    },
    async drop() {
      // From here no new pool may open: it would connect to a database that the drop below terminates, and the pool
      // would report the killed connection as an uncaught error.
      dropped = true;
      await Promise.all([...pools.values()].map((pool) => pool.end()));
      await allClosed(closed, name);
      await dropDatabase(env, name);
      if (failures[0]) throw failures[0];
    },
  };
}
