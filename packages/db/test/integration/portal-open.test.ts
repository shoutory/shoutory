import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TenantCtx } from "../../src/context/with-tenant.js";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import { plantContact, plantGrant, portalCtx } from "../support/portal-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

const t = approvalDb();
const digest = (text: string) => createHash("sha256").update(text).digest();
const IP = Buffer.alloc(32, 3);
const job = (purpose: string): TenantCtx => ({ principalKind: "job", jobPurpose: purpose });
// Shorter than the test timeout, so a second writer that never waits fails with the helper's own error.
const RACE_WAIT_MS = 3000;
const OPEN = "SELECT * FROM app.portal_open($1, $2, $3, $4, $5, $6)";
const NEW_LINK = "SELECT * FROM app.portal_request_new_link($1, $2, $3, $4)";
const ADD = "SELECT app.add_portal_contact($1, $2, $3, $4) AS id";

type State = "live" | "consumed" | "revoked" | "expired" | "disabled";
interface World {
  ws: string;
  contact: string;
  grant: string;
  token: Buffer;
  device: Buffer | null;
  email: string;
}

async function plant(state: State = "live"): Promise<World> {
  const token = digest(`token-${randomUUID()}`);
  const device = state === "consumed" ? digest(`device-${randomUUID()}`) : null;
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const email = `reviewer-${randomUUID()}@example.test`;
    const contact = await plantContact(client, ws, {
      email,
      status: state === "disabled" ? "disabled" : "active",
    });
    const { grant } = await plantGrant(client, ws, contact, {
      scope: "workspace_review_scope",
      state: state === "expired" ? "expired" : state === "revoked" ? "revoked" : "live",
    });
    await client.query(
      "UPDATE app.portal_grants SET token_hash = $2, device_cookie_hash = $3 WHERE id = $1",
      [grant, token, device],
    );
    if (state === "consumed") {
      await client.query("UPDATE app.portal_grants SET token_consumed_at = now() WHERE id = $1", [grant]);
    }
    return { ws, contact, grant, token, device, email };
  });
}

const open = (
  w: World,
  device: Buffer,
  current: Buffer | null = null,
  ctx = job("portal_open"),
  drained = false,
) => t.exec(ctx, OPEN, [w.token, device, current, `req-${randomUUID()}`, IP, drained]);
const grantOf = async (id: string) =>
  (
    await t.rows(
      "SELECT token_consumed_at, device_cookie_hash, revoked_at FROM app.portal_grants WHERE id = $1",
      [id],
    )
  )[0] as {
    token_consumed_at: Date | null;
    device_cookie_hash: Buffer | null;
    revoked_at: Date | null;
  };

describe("portal_open", () => {
  it("opens a live grant: one consume, the device digest swapped in, one audit row, and no contact data", async () => {
    const w = await plant();
    const device = digest("fresh-device");
    const answer = await open(w, device);
    expect(answer.error).toBeUndefined();
    expect(answer.rows).toEqual([
      expect.objectContaining({
        outcome: "opened",
        grant_id: w.grant,
        workspace_id: w.ws,
        contact_email: null,
      }),
    ]);
    const stored = await grantOf(w.grant);
    expect(stored.token_consumed_at).not.toBeNull();
    expect(stored.device_cookie_hash).toEqual(device);
    const audited = await t.rows(
      "SELECT actor_kind FROM app.audit_logs WHERE action = 'portal.link_opened' AND workspace_id = $1",
      [w.ws],
    );
    expect(audited).toEqual([{ actor_kind: "portal" }]);
  });

  it("a revoked grant answers dead and names no contact, so a revoked link is never mailed about", async () => {
    const w = await plant("revoked");
    const before = await grantOf(w.grant);
    const answer = await open(w, digest("another-device"));
    expect(answer.rows).toEqual([
      expect.objectContaining({ outcome: "dead", contact_email: null, workspace_id: w.ws }),
    ]);
    expect(await grantOf(w.grant)).toEqual(before);
  });

  it.each([
    ["an expired grant", "expired"],
    ["a grant of a disabled contact", "disabled"],
  ] as const)("%s answers dead with the contact's address and changes nothing", async (_title, state) => {
    const w = await plant(state);
    const before = await grantOf(w.grant);
    const answer = await open(w, digest("another-device"));
    expect(answer.rows).toEqual([
      expect.objectContaining({ outcome: "dead", contact_email: w.email, workspace_id: w.ws }),
    ]);
    expect(await grantOf(w.grant)).toEqual(before);
  });
});

describe("portal_open on a link that is already open", () => {
  it("a consumed grant answers consumed, says whether the cookie is its own, and changes nothing", async () => {
    const w = await plant("consumed");
    const before = await grantOf(w.grant);
    const foreign = await open(w, digest("other-device"), digest("not-its-device"));
    const own = await open(w, digest("other-device"), w.device);
    expect(foreign.rows[0]).toMatchObject({ outcome: "consumed", own_device: false, contact_email: w.email });
    expect(own.rows[0]).toMatchObject({ outcome: "consumed", own_device: true });
    expect(await grantOf(w.grant)).toEqual(before);
  });

  it("an unknown token answers unknown and returns no contact data", async () => {
    const w = await plant();
    const answer = await t.exec(job("portal_open"), OPEN, [
      digest("nobody"),
      digest("d"),
      null,
      "req-1",
      IP,
      false,
    ]);
    expect(answer.rows).toEqual([
      expect.objectContaining({ outcome: "unknown", contact_email: null, workspace_id: null }),
    ]);
    expect((await grantOf(w.grant)).token_consumed_at).toBeNull();
  });
});

describe("portal_open lock audit", () => {
  const locked = (ws: string) =>
    t.rows(
      "SELECT actor_kind, resource_id FROM app.audit_logs WHERE action = 'portal.link_locked' AND workspace_id = $1",
      [ws],
    );

  it.each([
    ["a revoked grant", "revoked"],
    ["an expired grant", "expired"],
    ["a consumed grant", "consumed"],
  ] as const)(
    "a drained take on %s appends one lock row naming the grant and no token",
    async (_title, state) => {
      const w = await plant(state);
      await open(w, digest("lock-device"), null, job("portal_open"), true);
      expect(await locked(w.ws)).toEqual([{ actor_kind: "portal", resource_id: w.grant }]);
    },
  );

  it.each([
    ["a take that left tokens", "dead", false],
    ["an unknown token", "unknown", true],
    ["a successful open", "live", true],
  ] as const)("%s appends no lock row", async (_title, state, drained) => {
    const w = await plant(state === "dead" ? "revoked" : "live");
    const nobody = { ...w, token: digest(`nobody-${randomUUID()}`) };
    await open(state === "unknown" ? nobody : w, digest("lock-device"), null, job("portal_open"), drained);
    expect(await locked(w.ws)).toEqual([]);
  });
});

describe("portal_open refusals", () => {
  it.each([
    ["a member", (w: World) => seat(U.admin, w.ws)],
    ["a portal principal", (w: World) => portalCtx(w.ws, w.grant)],
    ["a job under another purpose", () => job("maintenance")],
    ["the portal_link job", () => job("portal_link")],
    [
      "a service",
      (w: World) => ({
        principalKind: "service" as const,
        serviceKind: "api_key" as const,
        principalId: randomUUID(),
        workspaceIds: [w.ws],
        writeWorkspaceId: w.ws,
      }),
    ],
  ])("refuses %s and changes nothing", async (_title, ctx) => {
    const w = await plant();
    const answer = await open(w, digest("d"), null, ctx(w));
    expect(answer.error?.code).toBe("42501");
    expect((await grantOf(w.grant)).token_consumed_at).toBeNull();
  });

  it.each([
    ["a NULL token", [null, digest("d"), null, "req", IP, false]],
    ["a token of 31 bytes", [Buffer.alloc(31, 1), digest("d"), null, "req", IP, false]],
    ["a NULL device", [digest("t"), null, null, "req", IP, false]],
    ["a device of 33 bytes", [digest("t"), Buffer.alloc(33, 1), null, "req", IP, false]],
    ["a current cookie of 31 bytes", [digest("t"), digest("d"), Buffer.alloc(31, 1), "req", IP, false]],
    ["a NULL request id", [digest("t"), digest("d"), null, null, IP, false]],
    ["an address digest of 31 bytes", [digest("t"), digest("d"), null, "req", Buffer.alloc(31, 1), false]],
    ["a NULL drained flag", [digest("t"), digest("d"), null, "req", IP, null]],
  ])("answers 22023 for %s", async (_title, params) => {
    const answer = await t.exec(job("portal_open"), OPEN, params);
    expect(answer.error?.code).toBe("22023");
  });
});

const ask = (w: World, fresh: Buffer, ctx = job("portal_link")) =>
  t.exec(ctx, NEW_LINK, [w.token, fresh, `req-${randomUUID()}`, IP]);
const grantsOf = (contact: string) =>
  t.rows(
    "SELECT id, revoked_at, expires_at, created_by, scope FROM app.portal_grants WHERE portal_contact_id = $1",
    [contact],
  );

describe("portal_request_new_link", () => {
  it.each([
    ["an expired grant", "expired"],
    ["a consumed grant", "consumed"],
  ] as const)(
    "%s gets a new grant of 14 days that replaces it, and the row carries the contact's address",
    async (_title, state) => {
      const w = await plant(state);
      const fresh = digest(`new-token-${randomUUID()}`);
      const answer = await ask(w, fresh);
      expect(answer.error).toBeUndefined();
      const [home] = await t.rows("SELECT organization_id FROM app.workspaces WHERE id = $1", [w.ws]);
      expect(home?.organization_id).toEqual(expect.any(String));
      expect(answer.rows).toEqual([
        expect.objectContaining({
          workspace_id: w.ws,
          organization_id: home?.organization_id,
          contact_email: w.email,
          contact_locale: "en",
        }),
      ]);
      const grants = await grantsOf(w.contact);
      expect(grants).toHaveLength(2);
      const made = grants.find((g) => g.id !== w.grant);
      expect(made?.revoked_at).toBeNull();
      expect(grants.find((g) => g.id === w.grant)?.revoked_at).not.toBeNull();
      const span = new Date(String(made?.expires_at)).getTime() - Date.now();
      expect(Math.abs(span - 14 * 86_400_000)).toBeLessThan(60_000);
      expect((await t.rows("SELECT 1 FROM app.portal_grants WHERE token_hash = $1", [fresh])).length).toBe(1);
      const audited = await t.rows(
        "SELECT actor_kind, resource_id, metadata FROM app.audit_logs WHERE action = 'portal.new_link_requested' AND workspace_id = $1",
        [w.ws],
      );
      expect(audited).toEqual([
        { actor_kind: "portal", resource_id: made?.id, metadata: { previous_grant_id: w.grant } },
      ]);
    },
  );

  it.each([
    ["a live unopened grant", "live"],
    ["a revoked grant", "revoked"],
    ["a grant of a disabled contact", "disabled"],
  ] as const)("%s answers no row and changes nothing", async (_title, state) => {
    const w = await plant(state);
    const before = await grantsOf(w.contact);
    const answer = await ask(w, digest("new-token"));
    expect([answer.error, answer.rows]).toEqual([undefined, []]);
    expect(await grantsOf(w.contact)).toEqual(before);
  });
});

describe("portal_request_new_link refusals", () => {
  it("an unknown token answers no row", async () => {
    const answer = await t.exec(job("portal_link"), NEW_LINK, [digest("nobody"), digest("n"), "req", IP]);
    expect([answer.error, answer.rows]).toEqual([undefined, []]);
  });

  it.each([
    ["a member", (w: World) => seat(U.admin, w.ws)],
    ["a portal principal", (w: World) => portalCtx(w.ws, w.grant)],
    ["the portal_open job", () => job("portal_open")],
    ["a job under another purpose", () => job("maintenance")],
  ])("refuses %s", async (_title, ctx) => {
    const w = await plant("expired");
    const answer = await ask(w, digest("n"), ctx(w));
    expect(answer.error?.code).toBe("42501");
    expect(await grantsOf(w.contact)).toHaveLength(1);
  });

  it.each([
    ["a NULL token", [null, digest("n"), "req", IP]],
    ["a new digest of 31 bytes", [digest("t"), Buffer.alloc(31, 1), "req", IP]],
    ["a NULL request id", [digest("t"), digest("n"), null, IP]],
    ["an address digest of 33 bytes", [digest("t"), digest("n"), "req", Buffer.alloc(33, 1)]],
  ])("answers 22023 for %s", async (_title, params) => {
    expect((await t.exec(job("portal_link"), NEW_LINK, params)).error?.code).toBe("22023");
  });
});

const add = (ctx: TenantCtx, ws: string, email = `c-${randomUUID()}@example.test`) =>
  t.exec(ctx, ADD, [ws, email, "A Client", "en"]);

describe("add_portal_contact", () => {
  it("an Admin adds a contact, which is audited and seen by the workspace", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const answer = await add(seat(U.admin, ws), ws, "Client@Example.test");
    expect(answer.error).toBeUndefined();
    const id = answer.rows[0]?.id;
    expect(await t.rows("SELECT email, status, locale FROM app.portal_contacts WHERE id = $1", [id])).toEqual(
      [{ email: "Client@Example.test", status: "active", locale: "en" }],
    );
    expect(
      await t.rows(
        "SELECT 1 FROM app.audit_logs WHERE action = 'portal.contact_added' AND workspace_id = $1",
        [ws],
      ),
    ).toHaveLength(1);
  });

  it.each([
    ["an editor", U.editor],
    ["an approver", U.approver],
    ["a viewer", U.viewer],
  ])("refuses %s", async (_title, user) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    expect((await add(seat(user, ws), ws)).error?.code).toBe("42501");
    expect(await t.rows("SELECT 1 FROM app.portal_contacts WHERE workspace_id = $1", [ws])).toEqual([]);
  });

  it("refuses an Admin of another workspace, a portal principal and a job", async () => {
    const [ws, other] = await t.admin(
      async (client) => [await freshWorkspace(client), await freshWorkspace(client)] as const,
    );
    const refused = [
      await add(seat(U.admin, other), ws),
      await add(portalCtx(ws, randomUUID()), ws),
      await add(job("maintenance"), ws),
    ];
    for (const answer of refused) expect(answer.error?.code).toBe("42501");
  });
});

describe("add_portal_contact bounds", () => {
  it("a duplicate address, in any case, answers a defined conflict", async () => {
    const ws = await t.admin((client) => freshWorkspace(client));
    await add(seat(U.admin, ws), ws, "dupe@example.test");
    const again = await add(seat(U.admin, ws), ws, "DUPE@example.test");
    expect([again.error?.code, again.error?.message]).toEqual(["SH409", "portal: contact_exists"]);
  });

  it("refuses the 501st contact of a workspace", async () => {
    const ws = await t.admin(async (client) => {
      const id = await freshWorkspace(client);
      await client.query(
        `INSERT INTO app.portal_contacts (workspace_id, email) SELECT $1, 'bulk-' || n || '@example.test' FROM generate_series(1, 500) AS n`,
        [id],
      );
      return id;
    });
    const answer = await add(seat(U.admin, ws), ws);
    expect([answer.error?.code, answer.error?.message]).toEqual(["53400", "portal: contact_cap"]);
  });

  it.each([
    ["a NULL workspace", [null, "a@example.test", "n", "en"]],
    ["a NULL email", ["WS", null, "n", "en"]],
    ["an email of two characters", ["WS", "ab", "n", "en"]],
    ["a NULL locale", ["WS", "a@example.test", "n", null]],
    ["a name of 201 characters", ["WS", "a@example.test", "x".repeat(201), "en"]],
  ])("answers 22023 for %s", async (_title, params) => {
    const ws = await t.admin((client) => freshWorkspace(client));
    const answer = await t.exec(
      seat(U.admin, ws),
      ADD,
      params.map((p) => (p === "WS" ? ws : p)),
    );
    expect(answer.error?.code).toBe("22023");
  });
});

type Side = "open" | "revoke" | "issue" | "newLink";
const statement = (side: Side, w: World, n: 1 | 2): [string, unknown[]] => {
  const unique = (name: string) => digest(`${name}-${n}-${w.grant}`);
  if (side === "open") return [OPEN, [w.token, unique("race-device"), null, "req", IP, false]];
  if (side === "revoke") return ["SELECT app.revoke_portal_grant($1, $2)", [w.ws, w.grant]];
  if (side === "newLink") return [NEW_LINK, [w.token, unique("race-new"), "req", IP]];
  return [
    "SELECT app.issue_portal_grant($1, $2, 'workspace_review_scope', NULL, $3, now() + interval '14 days')",
    [w.ws, w.contact, unique("race-issue")],
  ];
};
const ctxOf = (side: Side, w: World): TenantCtx =>
  side === "open" ? job("portal_open") : side === "newLink" ? job("portal_link") : seat(U.admin, w.ws);

async function race(first: Side, second: Side, w: World) {
  const results: Record<string, Record<string, unknown>[]> = {};
  const write = async (client: Awaited<ReturnType<typeof openTx>>, n: 1 | 2) => {
    const side = n === 1 ? first : second;
    const [sql, params] = statement(side, w, n);
    results[side] = (await client.query(sql, params)).rows;
  };
  const a = await openTx(t.pool("app"), ctxOf(first, w));
  const b = await openTx(t.pool("app"), ctxOf(second, w));
  const outcome = await holdThenRace(t.rows, a, b, write, RACE_WAIT_MS);
  expect(outcome.secondError).toBeUndefined();
  return results;
}

const liveGrants = (contact: string) =>
  t.rows("SELECT 1 FROM app.portal_grants WHERE portal_contact_id = $1 AND revoked_at IS NULL", [contact]);

describe("opening against revoking and issuing", () => {
  it("portal_open consumes in one statement: two concurrent opens, one wins", async () => {
    const w = await plant();
    const results: string[] = [];
    const a = await openTx(t.pool("app"), job("portal_open"));
    const b = await openTx(t.pool("app"), job("portal_open"));
    const outcome = await holdThenRace(
      t.rows,
      a,
      b,
      async (client, n) => {
        const rows = (await client.query(OPEN, [w.token, digest(`device-${n}`), null, "req", IP, false]))
          .rows;
        results.push(String(rows[0]?.outcome));
      },
      RACE_WAIT_MS,
    );
    expect(outcome.secondError).toBeUndefined();
    expect(results).toEqual(["opened", "consumed"]);
    expect((await grantOf(w.grant)).device_cookie_hash).toEqual(digest("device-1"));
  });

  it("open against revoke: revoke first, the open finds it dead and consumes nothing", async () => {
    const w = await plant();
    const results = await race("revoke", "open", w);
    expect(results.open?.[0]?.outcome).toBe("dead");
    expect((await grantOf(w.grant)).token_consumed_at).toBeNull();
  });

  it("open against revoke: open first, the revoke then ends the opened grant", async () => {
    const w = await plant();
    const results = await race("open", "revoke", w);
    expect(results.open?.[0]?.outcome).toBe("opened");
    const stored = await grantOf(w.grant);
    expect([stored.token_consumed_at === null, stored.revoked_at === null]).toEqual([false, false]);
  });

  it("open against issue: issue first, the open finds the grant it replaced dead", async () => {
    const w = await plant();
    const results = await race("issue", "open", w);
    expect(results.open?.[0]?.outcome).toBe("dead");
    expect((await grantOf(w.grant)).token_consumed_at).toBeNull();
  });

  it("open against issue: open first, the issue then replaces the opened grant and ends its session", async () => {
    const w = await plant();
    const results = await race("open", "issue", w);
    expect(results.open?.[0]?.outcome).toBe("opened");
    expect((await grantOf(w.grant)).revoked_at).not.toBeNull();
    expect(await liveGrants(w.contact)).toHaveLength(1);
  });
});

describe("opening against asking for a new link", () => {
  it("new link against open: new link first, the grant is still unopened, so it asks nothing and the open then succeeds", async () => {
    const w = await plant();
    const results = await race("newLink", "open", w);
    expect(results.newLink).toEqual([]);
    expect(results.open?.[0]?.outcome).toBe("opened");
    expect((await grantOf(w.grant)).revoked_at).toBeNull();
  });

  it("new link against open: open first, the new link then replaces the consumed grant", async () => {
    const w = await plant();
    const results = await race("open", "newLink", w);
    expect(results.open?.[0]?.outcome).toBe("opened");
    expect(results.newLink).toHaveLength(1);
    expect((await grantOf(w.grant)).revoked_at).not.toBeNull();
    expect(await liveGrants(w.contact)).toHaveLength(1);
  });
});
