import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOutboxRelay } from "../../src/jobs/outbox-relay.js";
import { sessionsRevokeHandler } from "../../src/jobs/sessions-revoke.js";
import { createLogger } from "../../src/logging/logger.js";
import { addOrganizationMember, seedOrganization, signedUser, unique, userIdOf } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

// The outbox relay reads the cluster's visibility horizon, so this file runs alone.
type User = { id: string; cookie: string };
let fx: Fixture;
let org: string;
let admin: User;

beforeAll(async () => {
  fx = await startFixture();
  const owner = await signedUser(fx, "org-sessions-owner");
  org = await seedOrganization(fx, owner.id);
  admin = await signedUser(fx, "org-sessions-admin");
  await addOrganizationMember(fx, org, admin.id, "admin");
});
afterAll(() => fx.close());

describe("ending the sessions of a member removed from an organization", () => {
  it("answers success when ending them fails after the removal commits, and the outbox row ends them", async () => {
    const email = `${unique("org-removed-late")}@example.test`;
    await fx.signedIn(email);
    const id = await userIdOf(fx, email);
    await addOrganizationMember(fx, org, id, "member");
    await fx.admin((client) =>
      client.query(`
        CREATE FUNCTION public.refuse_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'sessions cannot be ended now'; END $$;
        CREATE TRIGGER refuse_session_delete BEFORE DELETE ON auth.session
          FOR EACH ROW EXECUTE FUNCTION public.refuse_session_delete()`),
    );
    try {
      const removed = await fx.request(`/api/v1/organizations/${org}/members/${id}`, {
        method: "DELETE",
        headers: { cookie: admin.cookie },
      });
      expect(removed.status).toBe(200);
    } finally {
      await fx.admin((client) =>
        client.query(
          "DROP TRIGGER refuse_session_delete ON auth.session; DROP FUNCTION public.refuse_session_delete()",
        ),
      );
    }
    expect(await fx.sessionCount(email)).toBeGreaterThan(0);
    const relay = createOutboxRelay({
      pool: fx.db.pool("worker"),
      handlers: sessionsRevokeHandler(fx.db.pool("worker")),
      logger: createLogger({ secrets: [], stream: { write: () => undefined } }),
      batch: 10,
    });
    for (let round = 0; round < 20 && (await fx.sessionCount(email)) > 0; round++) await relay.tick();
    expect(await fx.sessionCount(email)).toBe(0);
  });
});
