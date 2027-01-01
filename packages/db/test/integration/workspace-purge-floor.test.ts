import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantPost } from "../support/approval-seed.js";
import { plantClient } from "../support/clients-seed.js";
import {
  brokenAuditRows,
  fingerprint,
  GRACE_DAYS,
  jobAs,
  later,
  ledgerRowsOf,
  plantDecisions,
  plantOperationOf,
  plantScene,
  readCatalog,
  type Scene,
  SQL,
  seatIn,
  subjectHmac,
  untilPurged,
} from "../support/erasure-seed.js";
import { holdThenRace, openTx, waitsForLock } from "../support/race.js";

const t = approvalDb();

const requestDeletion = (s: Scene, who: string, typed = s.name) =>
  t.exec(seatIn(s, who), SQL.requestDeletion, [s.ws, typed, new Date(), requestId(), IP, subjectHmac(s.ws)]);
const purge = (ws: string, now: Date) =>
  untilPurged(() => t.exec(jobAs("purge"), SQL.purge, [ws, now], "worker"));
const purgeOrg = (org: string) =>
  untilPurged(() => t.exec(jobAs("purge"), SQL.purgeOrg, [org, later(GRACE_DAYS + 1)], "worker"));
const afterGrace = () => later(GRACE_DAYS + 1);

// How many rows of the workspace each of the tables still holds; a table with none is left out.
async function rowsLeft(client: Client, tables: string[], ws: string): Promise<Record<string, number>> {
  const found: Record<string, number> = {};
  for (const table of tables) {
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM app.${table} WHERE workspace_id = $1`,
      [ws],
    );
    if (rows[0]?.n) found[table] = rows[0].n;
  }
  return found;
}

describe("a workspace deletion needs the Owner, the typed name and a 30-day grace", () => {
  it.each([
    ["an Admin", (s: Scene) => requestDeletion(s, s.admin)],
    ["an Editor", (s: Scene) => requestDeletion(s, s.editor)],
    [
      "the Owner with the name of another workspace",
      (s: Scene) => requestDeletion(s, s.owner, "another name"),
    ],
    [
      "the Owner with the name in other letter case",
      (s: Scene) => requestDeletion(s, s.owner, s.name.toUpperCase()),
    ],
  ])("%s does not start it", async (who, run) => {
    const s = await t.admin((client) => plantScene(client, "delete-refused"));
    const answer = await run(s);
    expect(answer.error?.code, who).toMatch(/^(SH403|SH422)$/);
    const row = await t.rows("SELECT deletion_requested_at FROM app.workspaces WHERE id = $1", [s.ws]);
    expect(row).toEqual([{ deletion_requested_at: null }]);
  });

  it("the Owner starts it, the purge refuses before the grace ends, and a restore within it keeps everything", async () => {
    const s = await t.admin((client) => plantScene(client, "delete-restore"));
    expect((await requestDeletion(s, s.owner)).error).toBeUndefined();
    expect((await purge(s.ws, later(GRACE_DAYS - 1))).rows[0]?.outcome).toBe("not_due");
    const restored = await t.exec(seatIn(s, s.owner), SQL.restore, [s.ws, new Date(), requestId(), IP]);
    expect(restored.error).toBeUndefined();
    const row = await t.rows("SELECT deletion_requested_at FROM app.workspaces WHERE id = $1", [s.ws]);
    expect(row).toEqual([{ deletion_requested_at: null }]);
    expect((await purge(s.ws, afterGrace())).rows[0]?.outcome).toBe("not_due");
  });

  it("an Admin cannot restore it and a restore after the grace is refused", async () => {
    const s = await t.admin((client) => plantScene(client, "delete-restore-late"));
    await requestDeletion(s, s.owner);
    const byAdmin = await t.exec(seatIn(s, s.admin), SQL.restore, [s.ws, new Date(), requestId(), IP]);
    expect(byAdmin.error?.code).toBe("SH403");
    const late = await t.exec(seatIn(s, s.owner), SQL.restore, [s.ws, afterGrace(), requestId(), IP]);
    expect(late.error).toBeDefined();
  });
});

describe("a purge removes the workspace's own rows and salt and nothing of another workspace", () => {
  it("leaves every row, salt and audit entry of the other workspace byte-identical and removes every purged row of this one", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-a"));
    const b = await t.admin((client) => plantScene(client, "purge-b"));
    await t.admin((client) => plantDecisions(client, a));
    await t.admin((client) => plantDecisions(client, b));
    await t.rows("INSERT INTO app.brand_kits (workspace_id) VALUES ($1), ($2)", [a.ws, b.ws]);
    await t.rows(
      `INSERT INTO app.ai_generations (workspace_id, ai_call_id, purpose, client_request_id, prompt_hash)
       SELECT id, uuidv7(), 'rewrite', uuidv7(), sha256('prompt') FROM app.workspaces WHERE id = ANY ($1)`,
      [[a.ws, b.ws]],
    );
    // A refused key in each workspace, and what was told about it.
    for (const scene of [a, b]) {
      await t.rows(
        `WITH made AS (
           INSERT INTO app.ai_credentials (scope, organization_id, workspace_id, provider_kind, label, last4,
             generation, key_format_version, key_key_id, key_iv, key_ciphertext, key_auth_tag, key_wrap_iv,
             key_wrap_tag, key_wrapped_dek, created_by)
           SELECT 'workspace', organization_id, id, 'openai', 'told', '0001', 1, 1, 'k1', '\\x00', '\\x00',
             '\\x00', '\\x00', '\\x00', '\\x00', $2 FROM app.workspaces WHERE id = $1
           RETURNING id, organization_id, workspace_id)
         INSERT INTO app.ai_key_notices (organization_id, workspace_id, credential_id, generation)
         SELECT organization_id, workspace_id, id, 1 FROM made`,
        [scene.ws, scene.owner],
      );
    }
    const catalog = (await t.admin(readCatalog)).filter((row) => row.scope === "workspace");
    const purged = catalog.filter((row) => row.purged).map((row) => row.table_name);
    expect(purged).toEqual(
      expect.arrayContaining(["channels", "posts", "portal_contacts", "workspace_key_salts"]),
    );
    const tables = purged.filter((name) => name !== "workspaces");
    const beforeB = await t.admin((client) => fingerprint(client, tables, "workspace_id", b.ws));
    const auditA = await t.admin((client) => ledgerRowsOf(client, a.ws));
    const auditB = await t.admin((client) => ledgerRowsOf(client, b.ws));
    await requestDeletion(a, a.owner);
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");

    expect(await t.admin((client) => rowsLeft(client, tables, a.ws))).toEqual({});
    expect(await t.rows("SELECT id FROM app.workspaces WHERE id = $1", [a.ws])).toEqual([]);
    expect(
      await t.rows("SELECT workspace_id FROM app.brand_kits WHERE workspace_id = ANY ($1)", [[a.ws, b.ws]]),
    ).toEqual([{ workspace_id: b.ws }]);
    expect(
      await t.rows("SELECT workspace_id FROM app.ai_generations WHERE workspace_id = ANY ($1)", [
        [a.ws, b.ws],
      ]),
    ).toEqual([{ workspace_id: b.ws }]);
    expect(await t.admin((client) => fingerprint(client, tables, "workspace_id", b.ws))).toEqual(beforeB);
    expect(
      await t.rows("SELECT workspace_id FROM app.workspace_key_salts WHERE workspace_id = $1", [b.ws]),
    ).toHaveLength(1);
    expect(await t.admin((client) => ledgerRowsOf(client, b.ws))).toEqual(auditB);
    expect((await t.admin((client) => ledgerRowsOf(client, a.ws))).audit.startsWith(auditA.audit)).toBe(true);
  });
});

const registerApp = async (ws: string, app: string) => {
  await t.rows(
    `INSERT INTO auth.oauth_client (client_id, redirect_uris, registration_kind, reference_id)
     VALUES ($1, '{https://client.example.test/callback}', 'k08', $2)`,
    [app, ws],
  );
};

// A grant of the app to a member of the workspace, with a request its agent waits on.
function grantWithRequest(s: Scene, app: string) {
  return t.admin(async (client) => {
    const grant = (
      await client.query(
        `INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
         VALUES ($1, $2, $3, '{posts:read}') RETURNING id`,
        [app, s.owner, s.ws],
      )
    ).rows[0].id as string;
    const policy = (
      await client.query(
        `INSERT INTO app.agent_policies (workspace_id, oauth_grant_id, mode, daily_post_cap, allowed_kinds)
         VALUES ($1, $2, 'bounded', 3, '{schedule}') RETURNING id`,
        [s.ws, grant],
      )
    ).rows[0].id as string;
    const { post, version, variants } = await plantPost(client, s.ws, { author: s.owner });
    await client.query("UPDATE app.post_variants SET sent_by_agent = $2 WHERE id = $1", [variants[0], grant]);
    const request = (
      await client.query(
        `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, agent_policy_id,
           policy_version, step_plan, variant_fingerprints, requested_by)
         VALUES ($1, $2, $3, 'budget', NULL, $4, 1, '[{"step_no":1,"kind":"owner_or_admin","min_approvals":1}]'::jsonb,
           jsonb_build_object($6::text, 'f'), $5) RETURNING id`,
        [s.ws, post, version, policy, grant, variants[0]],
      )
    ).rows[0].id as string;
    return { grant, request };
  });
}

const purgeApps = (ws: string, now: Date, job = "purge") =>
  t.exec(jobAs(job), "SELECT app.purge_workspace_apps($1, $2)", [ws, now], "worker");
const appExists = async (app: string) =>
  (await t.rows("SELECT 1 FROM auth.oauth_client WHERE client_id = $1", [app])).length === 1;
const requestState = async (id: string) =>
  (await t.rows("SELECT state, closed_reason FROM app.approval_requests WHERE id = $1", [id]))[0];
const revokedAudits = (ws: string) =>
  t.rows(
    "SELECT resource_id FROM app.audit_logs WHERE workspace_id = $1 AND action = 'oauth.grant_revoked'",
    [ws],
  );

describe("a purge removes the apps the workspace registered", () => {
  it("ends what they hold elsewhere in a step of its own, and leaves the other workspace's own", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-app-a"));
    const b = await t.admin((client) => plantScene(client, "purge-app-b"));
    const [app, ended, theirs] = [`purge-app-${a.ws}`, `purge-gone-${a.ws}`, `purge-app-${b.ws}`];
    await registerApp(a.ws, app);
    await registerApp(a.ws, ended);
    await registerApp(b.ws, theirs);
    const live = await grantWithRequest(b, app);
    const before = await grantWithRequest(b, ended);
    await t.rows("UPDATE app.oauth_workspace_grants SET revoked_at = now() WHERE id = $1", [before.grant]);
    const own = await grantWithRequest(b, theirs);
    await requestDeletion(a, a.owner);

    expect((await purgeApps(a.ws, afterGrace())).error).toBeUndefined();
    expect([await appExists(app), await appExists(ended), await appExists(theirs)]).toEqual([
      false,
      false,
      true,
    ]);
    expect(await requestState(live.request)).toEqual({ state: "withdrawn", closed_reason: "agent_revoked" });
    expect((await requestState(own.request))?.state).toBe("open");
    const kept = await t.rows("SELECT revoked_at FROM app.oauth_workspace_grants WHERE id = $1", [own.grant]);
    expect(kept).toEqual([{ revoked_at: null }]);
    expect(await revokedAudits(b.ws)).toEqual([{ resource_id: live.grant }]);

    // A run that stopped here is finished by the next one.
    expect((await purgeApps(a.ws, afterGrace())).error).toBeUndefined();
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    expect(await revokedAudits(b.ws)).toEqual([{ resource_id: live.grant }]);
  });

  it.each([
    ["before the grace ends", later(GRACE_DAYS - 1), "purge"],
    ["for another job", later(GRACE_DAYS + 1), "restore"],
  ])("is refused %s", async (_when, now, job) => {
    const a = await t.admin((client) => plantScene(client, "purge-app-early"));
    await registerApp(a.ws, `purge-early-${a.ws}`);
    await requestDeletion(a, a.owner);
    expect((await purgeApps(a.ws, now, job)).error?.code).toBe("42501");
    expect(await appExists(`purge-early-${a.ws}`)).toBe(true);
  });

  it.each([
    ["registers", "SELECT app.oauth_app_reserve($1)", []],
    ["claims", "SELECT app.oauth_app_claim($1, $2, 'purge-claim', NULL)", ["purge-claimed"]],
  ])("lets nobody who %s an app do so for a workspace asked to be deleted", async (_what, sql, extra) => {
    const a = await t.admin((client) => plantScene(client, "purge-app-late"));
    await requestDeletion(a, a.owner);
    const answer = await t.exec(seatIn(a, a.owner), sql, [a.ws, ...extra]);
    expect(answer.error?.message).toContain("workspace_deletion_pending");
  });
});

describe("a purge that ends an app's grant elsewhere", () => {
  it("closes what the app's agent asked for, also when the job's clock is behind the database's", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-app-slow"));
    const b = await t.admin((client) => plantScene(client, "purge-app-user"));
    const app = `purge-slow-${a.ws}`;
    await registerApp(a.ws, app);
    const live = await grantWithRequest(b, app);
    await requestDeletion(a, a.owner);
    // The grace ended two hours ago, and the job reads its clock an hour behind.
    await endGraceIn(a.org, -7200, a.ws);
    expect((await purgeApps(a.ws, new Date(Date.now() - 3_600_000))).error).toBeUndefined();
    expect(await requestState(live.request)).toEqual({ state: "withdrawn", closed_reason: "agent_revoked" });
  });
});

describe("a purge removes the records of the people behind agents", () => {
  it("leaves none of the purged workspace and those of another", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-person-a"));
    const b = await t.admin((client) => plantScene(client, "purge-person-b"));
    for (const s of [a, b])
      await t.rows(
        "INSERT INTO app.agent_people (workspace_id, agent_id, user_id) VALUES ($1, uuidv7(), $2)",
        [s.ws, s.editor],
      );
    await requestDeletion(a, a.owner);
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    const left = await t.rows(
      "SELECT workspace_id FROM app.agent_people WHERE workspace_id = ANY ($1::uuid[])",
      [[a.ws, b.ws]],
    );
    expect(left).toEqual([{ workspace_id: b.ws }]);
  });
});

describe("a purge records that it ran on its deletion request", () => {
  const requestsOf = (id: string) =>
    t.rows("SELECT state, ended_at IS NOT NULL AS ended FROM app.erasure_requests WHERE subject_id = $1", [
      id,
    ]);

  it("marks a workspace's request purged and leaves it as the record", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-record"));
    await requestDeletion(a, a.owner);
    expect(await requestsOf(a.ws)).toEqual([{ state: "grace", ended: false }]);
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    expect(await requestsOf(a.ws)).toEqual([{ state: "purged", ended: true }]);
    // The ledger entry names the workspace by the digest the request carried, so a restore can match it.
    expect(
      await t.rows("SELECT kind FROM app.erasure_ledger WHERE subject_hmac = $1", [subjectHmac(a.ws)]),
    ).toEqual([{ kind: "workspace" }]);
  });

  it("marks an organization's request purged, so none is left in its grace", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-record-org"));
    const owner = (
      await t.rows(
        "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
        [a.org],
      )
    )[0]?.user_id as string;
    const name = (await t.rows("SELECT name FROM app.organizations WHERE id = $1", [a.org]))[0]
      ?.name as string;
    await t.exec(
      { principalKind: "user" as const, principalId: owner, organizationId: a.org },
      SQL.requestOrgDeletion,
      [a.org, name, new Date(), requestId(), IP, subjectHmac(a.org)],
    );
    await purgeOrg(a.org);
    expect(await requestsOf(a.org)).toEqual([{ state: "purged", ended: true }]);
  });
});

describe("a purge keeps the audit log", () => {
  it("keeps the purged workspace's audit rows and their chain, which audit retention alone ends", async () => {
    const a = await t.admin((client) => plantScene(client, "purge-audit"));
    await t.admin((client) => plantDecisions(client, a));
    const before = await t.admin((client) => ledgerRowsOf(client, a.ws));
    await requestDeletion(a, a.owner);
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    const after = await t.admin((client) => ledgerRowsOf(client, a.ws));
    expect(before.audit.length).toBeGreaterThan(0);
    expect(after.audit.startsWith(before.audit)).toBe(true);
    expect(await t.admin((client) => brokenAuditRows(client, a.ws))).toEqual([]);
  });
});

describe("a purge waits for an operation that may have had an effect", () => {
  it("answers waiting while one is in flight, ends the effect-free ones as cancelled, and purges once it ended", async () => {
    const s = await t.admin((client) => plantScene(client, "purge-waits"));
    const flying = await t.admin((client) =>
      plantOperationOf(client, s, { state: "dispatching", effect: "possible" }),
    );
    const idle = await t.admin((client) => plantOperationOf(client, s, { state: "pending", effect: "none" }));
    await requestDeletion(s, s.owner);

    expect((await purge(s.ws, afterGrace())).rows[0]?.outcome).toBe("waiting");
    const held = await t.rows("SELECT id, state, reason_code FROM app.operations WHERE id = ANY ($1)", [
      [flying, idle],
    ]);
    expect(held.find((row) => row.id === flying)?.state).toBe("dispatching");
    expect(held.find((row) => row.id === idle)).toMatchObject({
      state: "cancelled",
      reason_code: "workspace_deleted",
    });
    expect(await t.rows("SELECT id FROM app.workspaces WHERE id = $1", [s.ws])).toHaveLength(1);

    await t.admin(async (client) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE app.operations SET state = 'failed', reason_code = NULL WHERE id = $1", [
        flying,
      ]);
      await client.query("COMMIT");
    });
    expect((await purge(s.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    expect(await t.rows("SELECT id FROM app.operations WHERE workspace_id = $1", [s.ws])).toEqual([]);
  });
});

describe("purging the same workspace from two sessions", () => {
  it("purges once: the first answers purged, the second waits for the workspace row and answers gone", async () => {
    const s = await t.admin((client) => plantScene(client, "purge-twice"));
    await requestDeletion(s, s.owner);
    const now = afterGrace();
    const answers: Record<number, unknown> = {};
    const result = await holdThenRace(
      t.rows,
      await openTx(t.pool("worker"), jobAs("purge")),
      await openTx(t.pool("worker"), jobAs("purge")),
      async (client, n) => {
        answers[n] = (await untilPurged(() => client.query(SQL.purge, [s.ws, now]))).rows[0]?.outcome;
      },
    );
    expect(result.secondError).toBeUndefined();
    expect(answers).toEqual({ 1: "purged", 2: "gone" });
    expect(
      await t.rows("SELECT kind FROM app.erasure_ledger WHERE subject_hmac = $1", [subjectHmac(s.ws)]),
    ).toEqual([{ kind: "workspace" }]);
  });
});

const orgNameOf = async (org: string) =>
  (await t.rows("SELECT name FROM app.organizations WHERE id = $1", [org]))[0]?.name as string;
const orgOwnerOf = async (org: string) =>
  (
    await t.rows(
      "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
      [org],
    )
  )[0]?.user_id as string;
const askOrgDeletion = (org: string, who: string, typed: string) =>
  t.exec({ principalKind: "user" as const, principalId: who, organizationId: org }, SQL.requestOrgDeletion, [
    org,
    typed,
    new Date(),
    requestId(),
    IP,
    subjectHmac(org),
  ]);

const dbNow = async () => (await t.rows("SELECT clock_timestamp() AS at"))[0]?.at as Date;

// Dates the open requests of an organization back by hand, so that their 30 days end `lead` seconds from now.
const endGraceIn = (org: string, lead: number, only?: string) =>
  t.admin(async (client) => {
    await client.query("SET session_replication_role = replica");
    const end = "clock_timestamp() - interval '30 days' + make_interval(secs => $2)";
    await client.query(
      `WITH at AS (SELECT ${end} AS value),
        dated AS (UPDATE app.workspaces SET deletion_requested_at = at.value, archived_at = at.value FROM at
          WHERE organization_id = $1 AND deletion_requested_at IS NOT NULL AND ($3::uuid IS NULL OR id = $3))
      UPDATE app.organizations SET deletion_requested_at = at.value FROM at
        WHERE id = $1 AND deletion_requested_at IS NOT NULL AND $3::uuid IS NULL`,
      [org, lead, only ?? null],
    );
  });

interface Cancel {
  s: Scene;
  owner: string;
  kind: "workspace" | "organization";
}
const cancelSeat = ({ s, owner, kind }: Cancel) =>
  kind === "workspace"
    ? seatIn(s, s.owner)
    : { principalKind: "user" as const, principalId: owner, organizationId: s.org };
const cancelCall = ({ s, kind }: Cancel, now: Date): [string, unknown[]] => [
  kind === "workspace" ? SQL.restore : SQL.restoreOrg,
  [kind === "workspace" ? s.ws : s.org, now, requestId(), IP],
];

async function asked(label: string, kind: Cancel["kind"]): Promise<Cancel> {
  const s = await t.admin((client) => plantScene(client, label));
  const owner = await orgOwnerOf(s.org);
  if (kind === "workspace") await requestDeletion(s, s.owner);
  else await askOrgDeletion(s.org, owner, await orgNameOf(s.org));
  return { s, owner, kind };
}

// Runs every step of a purge that removes nothing yet, so that the next call is its first delete.
async function probeUntilReady(kind: Cancel["kind"], id: string, now: Date): Promise<void> {
  const probe = "SELECT outcome FROM app.purge_probe($1, $2, $3, 100)";
  for (let calls = 0; calls < 100; calls += 1) {
    const { rows, error } = await t.exec(jobAs("purge"), probe, [kind, id, now], "worker");
    expect(error).toBeUndefined();
    if (rows.every((row) => row.outcome !== "more")) return;
  }
  throw new Error("the purge never became ready");
}

// Holds the purge's first batch open, then asks for the cancel, which has to wait for it.
async function cancelBehindPurge(cancel: Cancel, purge: [string, unknown[]]) {
  const answers: unknown[] = [];
  const result = await holdThenRace(
    t.rows,
    await openTx(t.pool("worker"), jobAs("purge")),
    await openTx(t.pool("app"), cancelSeat(cancel)),
    async (client, n) => {
      if (n === 1) answers.push((await client.query(...purge)).rows[0]?.outcome);
      else await client.query(...cancelCall(cancel, await dbNow()));
    },
    3_000,
  );
  expect(answers).toEqual(["more"]);
  return result.secondError as Error | undefined;
}

const countedOf = (ws: string) =>
  t.rows("SELECT outcomes_counted_at IS NOT NULL AS counted FROM app.workspaces WHERE id = $1", [ws]);

describe("cancelling a deletion behind a purge's first batch", () => {
  it.each(["workspace", "organization"] as const)(
    "of a %s is refused, though the request's 30 days are not over",
    async (kind) => {
      const cancel = await asked(`cancel-behind-${kind}`, kind);
      const id = kind === "workspace" ? cancel.s.ws : cancel.s.org;
      await endGraceIn(cancel.s.org, 3600);
      const due = new Date((await dbNow()).getTime() + 2 * 3600 * 1000);
      await probeUntilReady(kind, id, due);
      const purgeSql = `SELECT app.purge_${kind}($1, $2, 1) AS outcome`;
      const refused = await cancelBehindPurge(cancel, [purgeSql, [id, due]]);
      expect(refused?.message).toBe(`restore_${kind}: not_in_grace`);
      expect(await countedOf(cancel.s.ws)).toEqual([{ counted: true }]);
    },
  );

  it("of an organization goes through while a workspace of it is purged for its own deletion, which stays", async () => {
    const own = await asked("cancel-behind-own", "workspace");
    const cancel: Cancel = { ...own, kind: "organization" };
    await askOrgDeletion(own.s.org, own.owner, await orgNameOf(own.s.org));
    await endGraceIn(own.s.org, 3600, own.s.ws);
    const due = new Date((await dbNow()).getTime() + 2 * 3600 * 1000);
    await probeUntilReady("workspace", own.s.ws, due);
    const purgeSql = "SELECT app.purge_workspace($1, $2, 1) AS outcome";
    expect(await cancelBehindPurge(cancel, [purgeSql, [own.s.ws, due]])).toBeUndefined();
    const dated = "SELECT deletion_requested_at IS NOT NULL AS dated FROM app.";
    expect(await t.rows(`${dated}organizations WHERE id = $1`, [own.s.org])).toEqual([{ dated: false }]);
    expect(await t.rows(`${dated}workspaces WHERE id = $1`, [own.s.ws])).toEqual([{ dated: true }]);
    expect((await purge(own.s.ws, due)).rows[0]?.outcome).toBe("purged");
  });
});

// The cancel waits for a row another writer holds, and the 30 days end while it waits.
async function cancelAcrossTheEnd(cancel: Cancel): Promise<unknown> {
  const table = cancel.kind === "workspace" ? "workspaces" : "organizations";
  const id = cancel.kind === "workspace" ? cancel.s.ws : cancel.s.org;
  await endGraceIn(cancel.s.org, 3);
  const asking = await dbNow();
  const holder = await openTx(t.adminPool(), null);
  const second = await openTx(t.pool("app"), cancelSeat(cancel));
  try {
    await holder.query(`SELECT 1 FROM app.${table} WHERE id = $1 FOR UPDATE`, [id]);
    const pid = (await second.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    const pending = second.query(...cancelCall(cancel, asking)).then(
      () => undefined,
      (error: unknown) => error,
    );
    await waitsForLock(t.rows, pid, 2_000);
    await t.rows(
      `SELECT pg_sleep_until(deletion_requested_at + interval '30 days') FROM app.${table} WHERE id = $1`,
      [id],
    );
    await holder.query("COMMIT");
    return await pending;
  } finally {
    for (const client of [holder, second]) {
      await client.query("ROLLBACK");
      client.release();
    }
  }
}

// Each row waits out the last seconds of a grace.
describe("cancelling a deletion that waited past the end of its 30 days", { timeout: 20_000 }, () => {
  it.each(["workspace", "organization"] as const)(
    "of a %s is refused by the database's clock",
    async (kind) => {
      const cancel = await asked(`cancel-late-${kind}`, kind);
      const refused = (await cancelAcrossTheEnd(cancel)) as Error | undefined;
      expect(refused?.message).toBe(`restore_${kind}: not_in_grace`);
    },
  );
});

describe("an organization purge removes its workspaces, then itself, and nothing of another organization", () => {
  it("purges the workspaces, then the organization rows and salt, and leaves another organization byte-identical", async () => {
    const a = await t.admin((client) => plantScene(client, "org-purge-a"));
    const second = await t.admin((client) => plantClient(client, a.org, "org-purge-second"));
    const b = await t.admin((client) => plantScene(client, "org-purge-b"));
    const owner = await orgOwnerOf(a.org);
    const catalog = await t.admin(readCatalog);
    const orgTables = catalog
      .filter((row) => row.scope === "organization" && row.purged)
      .map((row) => row.table_name);
    const beforeB = await t.admin((client) => fingerprint(client, orgTables, "organization_id", b.org));

    expect((await askOrgDeletion(a.org, owner, "another name")).error?.code).toBe("SH422");
    expect((await askOrgDeletion(a.org, owner, await orgNameOf(a.org))).error).toBeUndefined();
    expect((await purgeOrg(a.org)).rows[0]?.outcome).toBe("purged");

    expect(await t.rows("SELECT id FROM app.workspaces WHERE id = ANY ($1)", [[a.ws, second]])).toEqual([]);
    expect(await t.rows("SELECT id FROM app.organizations WHERE id = $1", [a.org])).toEqual([]);
    expect(
      await t.rows("SELECT organization_id FROM app.organization_key_salts WHERE organization_id = $1", [
        a.org,
      ]),
    ).toEqual([]);
    expect(await t.admin((client) => fingerprint(client, orgTables, "organization_id", b.org))).toEqual(
      beforeB,
    );
    expect(
      await t.rows("SELECT workspace_id FROM app.workspace_key_salts WHERE workspace_id = $1", [b.ws]),
    ).toHaveLength(1);
  });
});

describe("a purge removes the flag overrides of its own scope and no other", () => {
  it("drops the workspace override with the workspace and the organization override with the organization", async () => {
    const a = await t.admin((client) => plantScene(client, "flag-a"));
    const b = await t.admin((client) => plantScene(client, "flag-b"));
    const flag = `purge-flag-${a.ws.slice(0, 8)}`;
    await t.admin(async (client) => {
      await client.query(
        "INSERT INTO app.feature_flags (key, description, owner, remove_by) VALUES ($1, 'purge test', 'tests', '2099-01-01')",
        [flag],
      );
      for (const [scope, id] of [
        ["workspace", a.ws],
        ["workspace", b.ws],
        ["organization", a.org],
        ["organization", b.org],
        ["instance", null],
      ] as const) {
        await client.query(
          'INSERT INTO app.feature_flag_overrides (flag_key, scope, scope_id, "on") VALUES ($1, $2, $3, true)',
          [flag, scope, id],
        );
      }
    });
    const left = async () =>
      (
        await t.rows(
          "SELECT scope, scope_id FROM app.feature_flag_overrides WHERE flag_key = $1 ORDER BY scope, scope_id",
          [flag],
        )
      ).map((row) => `${row.scope}:${row.scope_id ?? "-"}`);
    const key = (scope: string, id: string | null) => `${scope}:${id ?? "-"}`;

    await requestDeletion(a, a.owner);
    expect((await purge(a.ws, afterGrace())).rows[0]?.outcome).toBe("purged");
    expect(await left()).toEqual(
      [
        key("instance", null),
        key("organization", a.org),
        key("organization", b.org),
        key("workspace", b.ws),
      ].sort(),
    );

    const owner = await orgOwnerOf(a.org);
    await askOrgDeletion(a.org, owner, await orgNameOf(a.org));
    expect((await purgeOrg(a.org)).rows[0]?.outcome).toBe("purged");
    expect(await left()).toEqual(
      [key("instance", null), key("organization", b.org), key("workspace", b.ws)].sort(),
    );
  });
});

describe("a workspace of an organization in its deletion", () => {
  it("cannot be restored alone, even by its Owner", async () => {
    const a = await t.admin((client) => plantScene(client, "org-restore-ws"));
    const owner = await orgOwnerOf(a.org);
    expect((await askOrgDeletion(a.org, owner, await orgNameOf(a.org))).error).toBeUndefined();
    const alone = await t.exec(seatIn(a, a.owner), SQL.restore, [a.ws, new Date(), requestId(), IP]);
    expect([alone.error?.code, alone.error?.message]).toEqual([
      "SH409",
      "restore_workspace: organization_in_deletion",
    ]);
    expect(
      (await t.rows("SELECT deletion_requested_at FROM app.workspaces WHERE id = $1", [a.ws]))[0]
        ?.deletion_requested_at,
    ).toBeInstanceOf(Date);
  });

  it("holds the organization purge when a workspace is not due, instead of deleting it", async () => {
    const a = await t.admin((client) => plantScene(client, "org-purge-notdue"));
    const owner = await orgOwnerOf(a.org);
    await askOrgDeletion(a.org, owner, await orgNameOf(a.org));
    const late = await t.admin((client) => plantClient(client, a.org, "org-purge-notdue-late"));
    expect((await purgeOrg(a.org)).rows[0]?.outcome).toBe("waiting");
    expect(await t.rows("SELECT id FROM app.workspaces WHERE id = $1", [late])).toHaveLength(1);
    expect(await t.rows("SELECT id FROM app.organizations WHERE id = $1", [a.org])).toHaveLength(1);
  });
});

describe("an organization deletion is for its Owner only", () => {
  it("an organization Admin and a workspace Owner cannot start it", async () => {
    const a = await t.admin((client) => plantScene(client, "org-deny"));
    const name = await orgNameOf(a.org);
    for (const who of [a.owner, a.admin]) {
      expect((await askOrgDeletion(a.org, who, name)).error?.code).toBe("42501");
    }
  });

  it("tells only its Owner whether it is in its grace", async () => {
    const a = await t.admin((client) => plantScene(client, "org-state"));
    const ask = (who: string) =>
      t.exec(
        { principalKind: "user" as const, principalId: who, organizationId: a.org },
        SQL.orgDeletionState,
        [a.org],
      );
    const owner = await orgOwnerOf(a.org);
    expect((await ask(owner)).rows[0]?.requested).toBeNull();
    for (const who of [a.owner, a.admin]) expect((await ask(who)).error?.code).toBe("42501");
    await askOrgDeletion(a.org, owner, await orgNameOf(a.org));
    expect((await ask(owner)).rows[0]?.requested).toBeInstanceOf(Date);
  });
});
