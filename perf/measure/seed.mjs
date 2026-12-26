// The volume steps of a measurement run. Real workspaces are made through the API; this file then copies their rows into
// more workspaces as the database superuser, for every table with a `workspace_id` column found from the catalog, so a
// new tenant table is covered without a list to forget. A copy of a row gets new ids from md5(id || new workspace id),
// the same function for every table, so the foreign keys between copied tables stay whole. Tables whose rows must never
// be copied are skipped with a stated reason: tokens and secrets, the ledger and the event logs, mail and notifications.

import { randomBytes, scrypt } from "node:crypto";
import { signInRequest } from "./k6/sign-in.js";

const SKIP_REASONS = new Map([
  ["app.channel_credentials", "sealed secrets are never copied"],
  ["app.oauth_flows", "a flow holds a one-time state"],
  ["app.connect_challenges", "a challenge holds a one-time code"],
  ["app.bot_claims", "a claim is globally unique by design"],
  ["app.portal_grants", "a grant holds a link token"],
  ["app.portal_contact_identities", "an identity is per person"],
  ["app.portal_decision_ips", "per-person address data is never copied"],
  ["app.client_review_items", "review items follow the portal grants"],
  ["app.share_links", "a link holds a token"],
  ["app.share_link_connect", "follows the share links"],
  ["app.share_link_devices", "a device cookie is globally unique"],
  ["app.share_link_items", "follows the share links"],
  ["app.invitations", "an invitation holds a token and a person's address"],
  ["app.idempotency_keys", "keys are per caller"],
  ["app.data_export_jobs", "an export job holds a person's files"],
  ["app.erasure_requests", "an erasure request is per person"],
  ["app.workspace_key_salts", "a salt is per workspace and made with it"],
  ["app.media_uploads", "an upload in flight has no counterpart"],
  ["app.operations", "a copy would be a second claim on one external target"],
  ["app.operation_attempts", "follows the ledger"],
  ["app.operation_evidence", "follows the ledger"],
  ["app.operation_media", "follows the ledger"],
  ["app.operation_resolutions", "follows the ledger"],
  ["app.usage_reservations", "follows the ledger"],
  ["app.provider_quota_ledger", "follows the ledger"],
  ["app.outbox", "a copy would wake the relays"],
  ["app.audit_logs", "insert-only hash chain"],
  ["app.audit_heads", "insert-only hash chain"],
  ["app.audit_exports", "an export holds a person's files"],
  ["app.email_outbox", "a copy would send mail"],
  ["app.notifications", "a copy would notify people"],
  ["app.notification_deliveries", "a copy would notify people"],
  ["app.notification_targets", "targets are per person"],
  ["app.webhook_endpoints", "a copy would share a signing secret"],
  ["app.webhook_endpoint_sequences", "a sequence follows its endpoint"],
  ["app.notification_preferences", "preferences are per person"],
  ["app.digest_runs", "a copy would send digests"],
  ["app.sync_cursors", "a cursor is rebuilt by the sync"],
  ["app.mention_cache", "a cache the sync rebuilds"],
]);

const q = (name) => `"${name.replaceAll('"', '""')}"`;
const qualified = (name) => name.split(".").map(q).join(".");

async function catalog(client) {
  const tables = await client.query(
    `SELECT c.oid, format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE a.attname = 'workspace_id' AND NOT a.attisdropped AND n.nspname = 'app'
        AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY 2`,
  );
  const columns = await client.query(
    `SELECT a.attrelid AS oid, a.attname AS name, a.attnotnull AS required, t.typname AS type,
            a.attgenerated <> '' AS generated, a.attidentity <> '' AS identity
       FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = ANY ($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`,
    [tables.rows.map((one) => one.oid)],
  );
  const keys = await client.query(
    `SELECT k.conrelid AS oid, k.contype AS kind, k.confrelid AS target,
            (SELECT array_agg(a.attname::text ORDER BY o.ord) FROM unnest(k.conkey) WITH ORDINALITY AS o(num, ord)
               JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = o.num) AS cols
       FROM pg_constraint k WHERE k.conrelid = ANY ($1::oid[]) AND k.contype IN ('p', 'f')`,
    [tables.rows.map((one) => one.oid)],
  );
  const unique = await client.query(
    `SELECT i.indrelid AS oid, array_agg(a.attname::text) FILTER (WHERE a.attname IS NOT NULL) AS cols
       FROM pg_index i LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey::int2[]) AND a.attnum > 0
      WHERE i.indrelid = ANY ($1::oid[]) AND i.indisunique AND NOT i.indisprimary GROUP BY i.indexrelid, i.indrelid`,
    [tables.rows.map((one) => one.oid)],
  );
  return { tables: tables.rows, columns: columns.rows, keys: keys.rows, unique: unique.rows };
}

function describeTables(found) {
  const byOid = new Map(
    found.tables.map((one) => [one.oid, { ...one, columns: [], keys: [], globalUnique: false }]),
  );
  for (const one of found.columns) byOid.get(one.oid).columns.push(one);
  for (const one of found.keys) byOid.get(one.oid).keys.push(one);
  for (const one of found.unique)
    if (!one.cols.includes("workspace_id")) byOid.get(one.oid).globalUnique = true;
  return byOid;
}

function fixedKey(one) {
  const primary = one.keys.find((key) => key.kind === "p");
  if (!primary || primary.cols.includes("workspace_id")) return false;
  return primary.cols.some((col) => one.columns.find((c) => c.name === col)?.type !== "uuid");
}

// A table is skipped for a stated reason, then for what it depends on: a required foreign key to a skipped table makes it
// skipped too, and an optional one is copied as null. The loop ends when no table is added.
function ownReason(one) {
  const reason = SKIP_REASONS.get(one.name);
  if (reason) return reason;
  if (one.globalUnique) return "a unique key without workspace_id would collide in a copy";
  if (fixedKey(one)) return "a primary key without workspace_id that is not a uuid cannot be renewed";
  return null;
}

function requiredSkippedKey(one, skipped) {
  return one.keys.find(
    (key) =>
      key.kind === "f" &&
      skipped.has(key.target) &&
      key.cols.some((col) => one.columns.find((c) => c.name === col)?.required && col !== "workspace_id"),
  );
}

function decide(tables) {
  const skipped = new Map();
  for (const one of tables.values()) {
    const reason = ownReason(one);
    if (reason) skipped.set(one.oid, reason);
  }
  for (let again = true; again; ) {
    again = false;
    for (const one of tables.values()) {
      const bad = skipped.has(one.oid) ? undefined : requiredSkippedKey(one, skipped);
      if (!bad) continue;
      skipped.set(one.oid, `requires a row of ${tables.get(bad.target).name}, which is skipped`);
      again = true;
    }
  }
  return skipped;
}

/** Which tables a copy covers and which it skips, each skip with its reason; found from the catalog on each call. */
export async function replicationPlan(client) {
  const tables = describeTables(await catalog(client));
  const skipped = decide(tables);
  return {
    replicated: [...tables.values()].filter((one) => !skipped.has(one.oid)).map((one) => one.name),
    skipped: [...tables.values()]
      .filter((one) => skipped.has(one.oid))
      .map((one) => ({ table: one.name, reason: skipped.get(one.oid) })),
  };
}

const NEW_ID = (column) => `md5(t.${q(column)}::text || m.dst::text)::uuid`;

// The columns of a copy: the workspace becomes the new one, a key that points into another copied table follows it,
// an optional key into a skipped table becomes null, and everything else is carried over.
function keyRole(key, tables, skipped) {
  const tenant = key.kind === "f" && tables.has(key.target);
  const target = tenant && key.cols.length === 1 ? tables.get(key.target) : undefined;
  if (key.kind === "p" || (tenant && !skipped.has(key.target))) return { role: "follows", target };
  return { role: tenant ? "dropped" : "kept", target };
}

function classifyKeys(one, tables, skipped) {
  const remapped = new Set();
  const dropped = new Set();
  const shared = new Map();
  for (const key of one.keys) {
    const { role, target } = keyRole(key, tables, skipped);
    for (const col of key.cols.filter((name) => name !== "workspace_id")) {
      if (role === "follows") remapped.add(col);
      if (role === "dropped") dropped.add(col);
      if (target) shared.set(col, target);
    }
  }
  return { remapped, dropped, shared };
}

// A table whose workspace_id may be null (roles) also holds rows shared by every workspace; a key to one of those stays.
function renewedId(col, target) {
  if (!target?.columns.some((one) => one.name === "workspace_id" && !one.required)) return NEW_ID(col);
  const id = target.keys.find((key) => key.kind === "p").cols[0];
  return `CASE WHEN EXISTS (SELECT 1 FROM ${qualified(target.name)} AS r WHERE r.${q(id)} = t.${q(col)} AND r.workspace_id IS NOT NULL)
              THEN ${NEW_ID(col)} ELSE t.${q(col)} END`;
}

function selectList(one, tables, skipped) {
  const { remapped, dropped, shared } = classifyKeys(one, tables, skipped);
  const expressionOf = (col) => {
    if (col.name === "workspace_id") return "m.dst";
    // A storage key names its workspace and a check holds the two together.
    if (col.name === "object_key") return `replace(t.${q(col.name)}, t.workspace_id::text, m.dst::text)`;
    if (dropped.has(col.name) && !remapped.has(col.name)) return "NULL";
    if (remapped.has(col.name) && col.type === "uuid") return renewedId(col.name, shared.get(col.name));
    return `t.${q(col.name)}`;
  };
  return one.columns
    .filter((col) => !col.generated && !col.identity)
    .map((col) => ({ name: col.name, expression: expressionOf(col) }));
}

// Parents first, so a copied row's foreign keys find their rows; a cycle keeps the catalog order.
function inOrder(tables, skipped) {
  const live = [...tables.values()].filter((one) => !skipped.has(one.oid));
  const done = new Set();
  const order = [];
  for (let pending = live; pending.length > 0; ) {
    const ready = pending.filter((one) =>
      one.keys.every(
        (key) =>
          key.kind !== "f" ||
          key.target === one.oid ||
          skipped.has(key.target) ||
          done.has(key.target) ||
          !tables.has(key.target),
      ),
    );
    const batch = ready.length > 0 ? ready : [pending[0]];
    for (const one of batch) {
      done.add(one.oid);
      order.push(one);
    }
    pending = pending.filter((one) => !done.has(one.oid));
  }
  return order;
}

/**
 * Copies every source workspace `copies` times. The workspace row itself is copied first with a new name and slug; each
 * table then gets one INSERT ... SELECT for all copies. Answers the rows written per table.
 */
export async function replicate(client, { sources, copies }) {
  const tables = describeTables(await catalog(client));
  const skipped = decide(tables);
  await client.query("BEGIN");
  try {
    // The superuser's replica mode skips triggers and foreign-key checks for this transaction: some tables point at each
    // other, and the copy keeps every key whole by construction (the test of this file counts the orphans).
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `CREATE TEMP TABLE measure_map ON COMMIT DROP AS
         SELECT w.id AS src, gen_random_uuid() AS dst, g AS n FROM app.workspaces AS w CROSS JOIN generate_series(1, $2::int) AS g
          WHERE w.id = ANY ($1::uuid[])`,
      [sources, copies],
    );
    const written = {};
    const made = await client.query(
      `INSERT INTO app.workspaces (id, organization_id, name, slug, colour, default_tz, lateness_tolerance, region, week_start,
                                   weekend_days, portal_default_locale, audit_retention_months)
         SELECT m.dst, t.organization_id, t.name || ' copy ' || m.n, t.slug || '-' || substr(m.dst::text, 1, 8), t.colour,
                t.default_tz, t.lateness_tolerance, t.region, t.week_start, t.weekend_days, t.portal_default_locale,
                t.audit_retention_months
           FROM measure_map AS m JOIN app.workspaces AS t ON t.id = m.src`,
    );
    written["app.workspaces"] = made.rowCount;
    for (const one of inOrder(tables, skipped)) {
      const list = selectList(one, tables, skipped);
      const result = await client.query(
        `INSERT INTO ${qualified(one.name)} (${list.map((col) => q(col.name)).join(", ")})
           SELECT ${list.map((col) => col.expression).join(", ")}
             FROM ${qualified(one.name)} AS t JOIN measure_map AS m ON t.workspace_id = m.src`,
      );
      written[one.name] = result.rowCount;
    }
    await client.query("COMMIT");
    return written;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export const STEPS = [10_000, 100_000];
export const POSTS_PER_WORKSPACE = 10;
export const MEDIA_PER_WORKSPACE = 10;
const BATCH_COPIES = 10;

/** Media records only: a row per file, no object behind it, so the step counts records and disk use. */
export const seedMedia = (workspace, count, author) => `
INSERT INTO app.media_assets (workspace_id, object_key, file_name, mime, byte_size, sha256, state, source, created_by)
SELECT '${workspace}', 'ws/${workspace}/measure-' || g, 'measure-' || g || '.png', 'image/png', 1000,
       sha256(convert_to('${workspace} ' || g, 'UTF8')), 'ready', 'upload', '${author}'
  FROM generate_series(1, ${count}) AS g;`;

async function workspaceCount(client) {
  return Number((await client.query("SELECT count(*) AS n FROM app.workspaces")).rows[0].n);
}

/** The disk the tables of a copy hold per workspace now, so the next step's size is estimated before it runs. */
export async function bytesPerWorkspace(client) {
  const row = (
    await client.query(
      `SELECT sum(pg_total_relation_size(c.oid))::bigint AS bytes
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')`,
    )
  ).rows[0];
  return Number(row.bytes) / Math.max(1, await workspaceCount(client));
}

/**
 * Grows the database to `target` workspaces by copying `sources`, in batches that bound one transaction, then ANALYZE.
 * Answers what was estimated before and what was measured after, so the report shows the estimate's error.
 */
export async function growTo(client, { sources, target }) {
  const before = await workspaceCount(client);
  const estimate = Math.round((await bytesPerWorkspace(client)) * Math.max(0, target - before));
  for (let have = before; have < target; have = await workspaceCount(client)) {
    const copies = Math.min(BATCH_COPIES, Math.ceil((target - have) / sources.length));
    await replicate(client, { sources, copies });
  }
  await client.query("ANALYZE");
  const size = (await client.query("SELECT pg_database_size(current_database()) AS bytes")).rows[0].bytes;
  return {
    workspaces: await workspaceCount(client),
    estimatedGrowthBytes: estimate,
    databaseBytes: Number(size),
  };
}

export const SIGN_IN_USERS = 200;
export const LOAD_PEOPLE = 200;
const SIGN_INS_AT_A_TIME = 10;

/**
 * The hash the app stores for a password, in its own format (a salt, a colon and the scrypt key with the library's
 * parameters, N 16384, r 16, p 1, 64 bytes, the password normalised to NFKC). It is computed once and shared by every
 * seeded user, so the sign-in load pays the real password check without a sign-up for each user.
 */
export function passwordHash(password) {
  const salt = randomBytes(16).toString("hex");
  return new Promise((done, fail) => {
    scrypt(
      password.normalize("NFKC"),
      salt,
      64,
      { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 },
      (error, key) => (error ? fail(error) : done(`${salt}:${key.toString("hex")}`)),
    );
  });
}

/** How many sign-ins one address may make before the app limits it, from the app's own limit function in the database. */
export async function signInBucketSize(client) {
  const { rows } = await client.query("SELECT capacity FROM app.bucket_limits('login_ip')");
  if (rows.length !== 1) throw new Error("the database does not define a per-address sign-in limit");
  return Number(rows[0].capacity);
}

/**
 * The check before the sign-in load: one real sign-in with no forwarded address, then one more forwarded sign-in than the
 * per-address bucket holds, each from a distinct made-up address, must all answer 200. An app that ignores the forwarded
 * address counts them all against one peer and limits the last, and the load would then measure the limiter, not the
 * password check. `post` sends one request and answers its status.
 */
export async function checkSignIn(post, users, bucketSize) {
  const { email, body } = signInRequest(0, users);
  const real = await post({ email, body, forwardedFor: null });
  if (real !== 200)
    throw new Error(
      `the seeded user could not sign in (status ${real}): the shared hash, the verified flag or the password do not match what the app checks`,
    );
  for (let iteration = 0; iteration <= bucketSize; iteration += 1) {
    const one = signInRequest(iteration, users);
    const status = await post(one);
    if (status !== 200)
      throw new Error(
        `a sign-in from the forwarded address ${one.forwardedFor} answered ${status}: the app does not take the forwarded address as the client's, so the per-address limiter would limit the load`,
      );
  }
}

/** One statement that adds a verified user and its credential account for each (lower-case) email, all with one hash. */
export const signInSeed = (emails, hash) => ({
  text: `WITH made AS (
    INSERT INTO auth."user" (name, email, email_verified)
    SELECT 'Load user', email, true FROM unnest($1::text[]) AS email
    RETURNING id
  )
  INSERT INTO auth.account (account_id, provider_id, user_id, password)
  SELECT id, 'credential', id, $2 FROM made`,
  values: [emails, hash],
});

// Seeded users as admins of every one of the workspaces, so each may read and publish wherever the load goes.
const memberSeed = (emails, workspaces) => ({
  text: `INSERT INTO app.workspace_members (workspace_id, user_id, role_id)
  SELECT w.id, u.id, (SELECT id FROM app.roles WHERE workspace_id IS NULL AND key = 'admin')
  FROM auth."user" AS u CROSS JOIN unnest($2::uuid[]) AS w(id)
  WHERE u.email = ANY($1::text[])`,
  values: [emails, workspaces],
});

/** The session cookie of one sign-in against the app at `url`, sent from the request's forwarded address. */
export async function signInCookie(url, origin, { who, body, forwardedFor }) {
  const answer = await fetch(`${url}/api/auth/sign-in/email`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      "x-shoutory-client": "web",
      "x-forwarded-for": forwardedFor,
    },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (answer.status !== 200) throw new Error(`the sign-in of ${who} answered ${answer.status}`);
  return answer.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** The people the load is made of, seeded once: members of every workspace the load spreads over. */
export async function loadPeople(world, { url, origin }) {
  const targets = [...world.targets, ...(world.neighbourTargets ?? [])];
  world.seededPeople ??= await seedPeople({
    client: world.client,
    url,
    origin,
    label: "person",
    count: LOAD_PEOPLE,
    workspaces: [...new Set(targets.map((one) => one.workspace))],
  });
  return world.seededPeople;
}

/**
 * Seeds `count` users named after `label`, makes them members of the workspaces and signs each in from an address of its
 * own, so that no one person's or address's limit is met by their load. Answers each one's email, address and cookie.
 * The addresses are in a range set aside for documentation, which no proxy list trusts.
 */
export async function seedPeople({ client, url, origin, label, count, workspaces }) {
  const password = `load-${label}-password-1`;
  const people = Array.from({ length: count }, (_, at) => ({
    email: `load-${label}-${at}@e2e.test`,
    address: `203.0.113.${at + 1}`,
  }));
  const emails = people.map((one) => one.email);
  await client.query(signInSeed(emails, await passwordHash(password)));
  await client.query(memberSeed(emails, workspaces));
  const signedIn = async ({ email, address }) => {
    const request = { who: email, body: JSON.stringify({ email, password }), forwardedFor: address };
    return { email, address, cookie: await signInCookie(url, origin, request) };
  };
  const signed = [];
  for (let at = 0; at < people.length; at += SIGN_INS_AT_A_TIME)
    signed.push(...(await Promise.all(people.slice(at, at + SIGN_INS_AT_A_TIME).map(signedIn))));
  return signed;
}
