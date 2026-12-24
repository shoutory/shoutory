import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeInstanceAdmin } from "../support/instance-admin.js";
import { signedUser } from "../support/tenancy.js";
import { cookieOf, type Fixture, PASSWORD, startFixture } from "./auth/harness.js";

const METRICS = "/api/v1/admin/metrics";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

let fx: Fixture;
let adminEmail: string;
let outsider: { id: string; cookie: string };
let seeded: { organization: string; workspace: string };

// The organization has no creation column: its UUIDv7 key carries the time, so a key made an hour ago is an hour old.
function uuidV7At(ms: number): string {
  const hex = ms.toString(16).padStart(12, "0");
  const random = randomUUID().replaceAll("-", "");
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7${random.slice(1, 4)}-8${random.slice(4, 7)}-${random.slice(7, 19)}`;
}

// An organization whose first operation was confirmed by a read-back, written as the ledger would leave it.
async function seedConfirmed(): Promise<{ organization: string; workspace: string }> {
  const [organization, workspace, user] = [uuidV7At(Date.now() - 3_600_000), randomUUID(), randomUUID()];
  await fx.admin(async (client) => {
    await client.query(
      'INSERT INTO auth."user" (id, name, email, email_verified) VALUES ($1, $2, $3, true)',
      [user, "metrics-seed", `${user}@example.test`],
    );
    await client.query(
      "INSERT INTO app.organizations (id, name, slug, type) VALUES ($1, 'metrics-seed', $2, 'team')",
      [organization, `metrics-${organization}`],
    );
    await client.query(
      "INSERT INTO app.workspaces (id, organization_id, name, slug) VALUES ($1, $2, 'ms', $3)",
      [workspace, organization, `metrics-ws-${workspace}`],
    );
    const channel = (
      await client.query(
        `INSERT INTO app.channels (workspace_id, provider_id, account_kind, provider_account_id, display_name, connection_state)
         VALUES ($1, 'fixture', 'profile', $2, 'ms', 'connected') RETURNING id`,
        [workspace, `metrics-${workspace}`],
      )
    ).rows[0].id;
    const post = (
      await client.query(
        "INSERT INTO app.posts (workspace_id, author_kind, author_id, status) VALUES ($1, 'user', $2, 'published') RETURNING id",
        [workspace, user],
      )
    ).rows[0].id;
    const variant = (
      await client.query(
        `INSERT INTO app.post_variants (workspace_id, post_id, channel_id, schedule_state, external_id, published_at, presence)
         VALUES ($1, $2, $3, 'settled', 'remote-ms', now(), 'present') RETURNING id`,
        [workspace, post, channel],
      )
    ).rows[0].id;
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    const op = (
      await client.query(
        `INSERT INTO app.operations (workspace_id, variant_id, channel_id, provider_id, queue, kind, state, effect,
           last_actor, due_at, lateness_deadline, idempotency_marker, requested_by, lease_seconds, fencing_token,
           external_id, settled_at)
         VALUES ($1, $2, $3, 'fixture', 'publish.fixture', 'publish', 'published', 'confirmed', 'S', now(),
           now() + interval '2 hours', $4, $5, 60, 1, 'remote-ms', now()) RETURNING id`,
        [workspace, variant, channel, `ms-${randomUUID()}`, user],
      )
    ).rows[0].id;
    await client.query("COMMIT");
    await client.query(
      `INSERT INTO app.operation_evidence (workspace_id, operation_id, kind, level, outcome_kind, external_id, source)
       VALUES ($1, $2, 'verified', 'read_back', 'post', 'remote-ms', 'adapter')`,
      [workspace, op],
    );
  });
  return { organization, workspace };
}

beforeAll(async () => {
  fx = await startFixture();
  const first = await signedUser(fx, "metrics-first");
  await fx.admin((client) => makeInstanceAdmin(client, first.id));
  adminEmail = (
    await fx.admin((client) => client.query('SELECT email FROM auth."user" WHERE id = $1', [first.id]))
  ).rows[0].email;
  outsider = await signedUser(fx, "metrics-outsider");
});
afterAll(() => fx.close());

const login = async (): Promise<string> =>
  cookieOf(await fx.request("/api/auth/sign-in/email", { body: { email: adminEmail, password: PASSWORD } }));
const read = (cookie: string) => fx.request(METRICS, { headers: { cookie } });

describe("GET /api/v1/admin/metrics", () => {
  it("answers 401 with no session and 404 to a user who is not an instance admin", async () => {
    expect((await read("")).status).toBe(401);
    expect((await read(outsider.cookie)).status).toBe(404);
  });

  it("answers the median as null, never 0, while no organization has a first post", async () => {
    const answer = await read(await login());
    expect(answer.status).toBe(200);
    const { data } = (await answer.json()) as { data: Record<string, unknown> };
    expect(data.organizations_with_first_post).toBe(0);
    expect(data.median_seconds_to_first_post).toBeNull();
  });

  it("answers an instance admin aggregate counts only: the keys are an allowlist and no organization or workspace id is in the body", async () => {
    seeded = await seedConfirmed();
    const answer = await read(await login());
    expect(answer.status).toBe(200);
    const text = await answer.text();
    const { data } = JSON.parse(text) as { data: Record<string, unknown> };
    expect(Object.keys(data).sort()).toEqual([
      "median_seconds_to_first_post",
      "organizations",
      "organizations_with_first_post",
    ]);
    expect(data.organizations_with_first_post).toBeGreaterThanOrEqual(1);
    expect(data.organizations).toBeGreaterThanOrEqual(data.organizations_with_first_post as number);
    expect(data.median_seconds_to_first_post).toBeGreaterThan(3_000);
    expect(data.median_seconds_to_first_post).toBeLessThan(4_000);
    expect(text).not.toMatch(UUID);
    expect(text).not.toContain(seeded.organization);
    expect(text).not.toContain(seeded.workspace);
  });
});
