import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revokeAllSessions } from "../../src/auth/sessions.js";
import { sessionsRevokeHandler } from "../../src/jobs/sessions-revoke.js";
import { unique, userIdOf } from "../support/tenancy.js";
import { type Fixture, startFixture } from "./auth/harness.js";

let fx: Fixture;
beforeAll(async () => {
  fx = await startFixture();
});
afterAll(() => fx.close());

const sessionsOf = async (email: string) => {
  await fx.signedIn(email);
  await fx.signedIn(email);
  return fx.sessionCount(email);
};

describe("ending every session of a removed user", () => {
  it("deletes all of that user's sessions and none of anyone else's", async () => {
    const removed = `${unique("removed")}@example.test`;
    const bystander = `${unique("bystander")}@example.test`;
    expect(await sessionsOf(removed)).toBe(2);
    await fx.signedIn(bystander);

    await revokeAllSessions(fx.auth, await userIdOf(fx, removed));

    expect(await fx.sessionCount(removed)).toBe(0);
    expect(await fx.sessionCount(bystander)).toBe(1);
  });

  it("is done again by the worker's handler of the outbox row, for the user the row names", async () => {
    const removed = `${unique("removed-by-row")}@example.test`;
    const bystander = `${unique("bystander-by-row")}@example.test`;
    expect(await sessionsOf(removed)).toBe(2);
    await fx.signedIn(bystander);
    const handle = sessionsRevokeHandler(fx.db.pool("worker"))["auth.sessions_revoke"];

    await handle?.(
      {
        id: crypto.randomUUID(),
        type: "auth.sessions_revoke",
        workspaceId: null,
        payload: { user_id: await userIdOf(fx, removed) },
        attempts: 1,
        createdAt: new Date().toISOString(),
      },
      new AbortController().signal,
    );

    expect(await fx.sessionCount(removed)).toBe(0);
    expect(await fx.sessionCount(bystander)).toBe(1);
  });

  it("refuses a payload that names anything but a user id", async () => {
    const handle = sessionsRevokeHandler(fx.db.pool("worker"))["auth.sessions_revoke"];
    const refused = handle?.(
      {
        id: crypto.randomUUID(),
        type: "auth.sessions_revoke",
        workspaceId: null,
        payload: { user_id: "x'; DELETE FROM auth.session; --" },
        attempts: 1,
        createdAt: new Date().toISOString(),
      },
      new AbortController().signal,
    );
    await expect(refused).rejects.toThrow();
  });
});
