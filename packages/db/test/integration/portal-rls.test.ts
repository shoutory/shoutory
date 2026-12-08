import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP, requestId } from "../support/approval-db.js";
import { freshWorkspace, plantPost, plantRequest, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import {
  type LinkKind,
  PORTAL_DECIDE,
  plantContact,
  plantGrant,
  plantPortalPolicy,
  portalCtx,
  portalDecideParams,
  portalExec,
} from "../support/portal-seed.js";
import { plantShareLink, plantShown, shareCtx } from "../support/share-seed.js";

const t = approvalDb();
const SHARE_RANGE = "SELECT * FROM app.share_calendar_range($1, $2::timestamptz, $3::timestamptz)";
const SHARE_PREVIEW = "SELECT app.share_preview($1) AS view";
const PORTAL_TABLES = ["app.client_review_items", "app.content_comments"];

const LIST = "SELECT * FROM app.portal_review_list($1, $2, $3::jsonb)";
const VIEW = "SELECT app.portal_review_view($1, $2) AS view";
const COMMENTS = "SELECT * FROM app.portal_comments($1, $2, $3, NULL, 50)";
const COMMENT = "SELECT app.portal_comment($1, $2, $3, $4::jsonb, $5, $6, $7)";

interface World {
  ws: string;
  contact: string;
  post: string;
  version: string;
  request: string;
  grant: string;
}
async function world(): Promise<World> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const contact = await plantContact(client, ws);
    const planted = await plantPost(client, ws);
    const { policy, plan } = await plantPortalPolicy(client, ws, [contact]);
    const request = await plantRequest(client, ws, { planted, policy, plan });
    const { grant } = await plantGrant(client, ws, contact, {
      items: [{ post: planted.post, version: planted.version }],
    });
    return { ws, contact, post: planted.post, version: planted.version, request, grant };
  });
}
const plantComment = (w: { ws: string; post: string; version: string }, visibility: "team" | "client") =>
  t.rows(
    `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
     VALUES ($1, $2, $3, $4, 'member', $5, $4 || ' comment') RETURNING id`,
    [w.ws, w.post, w.version, visibility, U.editor],
  );
const asPortal = (w: World, kind: LinkKind | null, sql: string, params: unknown[] = []) =>
  portalExec(t.pool("app"), portalCtx(w.ws, w.grant), kind, sql, params);
// A table the app role holds no privilege on answers 42501, which reads nothing as well as an empty answer does.
const countOf = async (w: World, kind: LinkKind | null, table: string) => {
  const answer = await asPortal(w, kind, `SELECT count(*)::int AS n FROM ${table}`);
  if (answer.error?.code === "42501") return 0;
  if (answer.error) throw answer.error;
  return answer.rows[0]?.n;
};

async function tenantTables(): Promise<string[]> {
  const found = await t.rows(
    `SELECT DISTINCT c.oid::regclass::text AS name FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
     WHERE c.relnamespace = 'app'::regnamespace AND NOT c.relispartition AND p.polname IN ('w_select', 'o_select')`,
  );
  return found.map((row) => row.name as string).sort();
}

describe("the portal principal and the tenant tables", () => {
  it("reads zero rows of every tenant table, the two portal tables included", async () => {
    const w = await world();
    await plantComment(w, "team");
    await plantComment(w, "client");
    const tables = await tenantTables();
    expect(tables).toEqual(expect.arrayContaining(PORTAL_TABLES));
    const leaks: string[] = [];
    for (const table of tables) {
      if ((await countOf(w, "review", table)) !== 0) leaks.push(table);
    }
    expect(leaks).toEqual([]);
    const member = await t.exec(seat(U.owner, w.ws), "SELECT count(*)::int AS n FROM app.post_versions");
    expect(member.rows[0]?.n).toBeGreaterThanOrEqual(1);
  });

  it.each(["calendar", "preview", "connect"] as const)(
    "a %s link reads zero rows of the two portal tables and of every other tenant table",
    async (kind) => {
      const w = await world();
      await plantComment(w, "client");
      const leaks: string[] = [];
      for (const table of await tenantTables()) {
        if ((await countOf(w, kind, table)) !== 0) leaks.push(table);
      }
      expect(leaks).toEqual([]);
    },
  );
});

describe("the share principal and the tenant tables", () => {
  it.each(["calendar", "preview"] as const)(
    "a calendar link reads zero rows of every tenant table, share tables included; a preview link too (%s)",
    async (kind) => {
      const w = await world();
      const shown = await t.admin(async (client) => {
        const planted = await plantShown(client, w.ws, { scheduleState: "scheduled" });
        const linked = await plantShareLink(client, w.ws, kind, {
          item: { post: planted.post, version: planted.version },
        });
        await plantShareLink(client, w.ws, "calendar");
        return { link: linked.link };
      });
      const tables = await tenantTables();
      expect(tables).toEqual(expect.arrayContaining(["app.share_links", "app.share_link_items"]));
      const leaks: string[] = [];
      for (const table of tables) {
        const answer = await portalExec(
          t.pool("app"),
          shareCtx(w.ws, shown.link),
          kind,
          `SELECT count(*)::int AS n FROM ${table}`,
        );
        if (answer.error && answer.error.code !== "42501") throw answer.error;
        if ((answer.rows[0]?.n ?? 0) !== 0) leaks.push(table);
      }
      expect(leaks).toEqual([]);
      const positive = await portalExec(
        t.pool("app"),
        shareCtx(w.ws, shown.link),
        kind,
        kind === "calendar" ? SHARE_RANGE : SHARE_PREVIEW,
        kind === "calendar"
          ? [
              w.ws,
              new Date(Date.now() - 30 * 86_400_000).toISOString(),
              new Date(Date.now() + 30 * 86_400_000).toISOString(),
            ]
          : [w.ws],
      );
      expect([positive.error, positive.rows.length]).toEqual([undefined, 1]);
    },
  );
});

describe("a portal context without a link kind", () => {
  it("a portal context with no link kind reads nothing of the portal tables", async () => {
    const w = await world();
    expect(await countOf(w, null, "app.client_review_items")).toBe(0);
    expect(await countOf(w, null, "app.content_comments")).toBe(0);
  });
});

const POLICIES = `
  SELECT c.relname AS tbl, p.polname, p.polpermissive AS permissive, p.polcmd AS cmd,
    (SELECT array_agg(r.rolname::text ORDER BY r.rolname) FROM pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles,
    pg_get_expr(p.polqual, p.polrelid) AS qual
  FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
  WHERE c.relnamespace = 'app'::regnamespace AND NOT c.relispartition`;

type PolicyRow = {
  tbl: string;
  polname: string;
  permissive: boolean;
  cmd: string;
  roles: string[];
  qual: string;
};

const P_TABLES = ["client_review_items", "content_comments"];
const TEMPLATE_POLICIES = ["w_select", "w_insert", "w_update", "w_delete"];

function groupByTable(rows: PolicyRow[]): Map<string, PolicyRow[]> {
  const byTable = new Map<string, PolicyRow[]>();
  for (const row of rows) byTable.set(row.tbl, [...(byTable.get(row.tbl) ?? []), row]);
  return byTable;
}

function restrictiveProblems(byTable: Map<string, PolicyRow[]>): string[] {
  const problems: string[] = [];
  const aware: string[] = [];
  for (const [tbl, list] of byTable) {
    const tenant = list.some((row) => row.polname === "w_select" || row.polname === "o_select");
    const restrictive = list.find((row) => row.polname === "portal_restrictive");
    if (tenant && !restrictive) problems.push(`${tbl} has no portal_restrictive`);
    if (restrictive?.qual.includes("portal_link_kind")) aware.push(tbl);
  }
  if (aware.length > 0) problems.push(`the portal-aware list is [${aware.sort().join(",")}]`);
  return problems;
}

function shapeProblems(tbl: string, list: PolicyRow[]): string[] {
  const policy = list.find((row) => row.polname === "portal_restrictive");
  const qual = policy?.qual ?? "";
  const checks: [boolean, string][] = [
    [policy?.permissive === false, "is restrictive"],
    [policy?.cmd === "*", "is FOR ALL"],
    [
      JSON.stringify(policy?.roles) === JSON.stringify(["shoutory_app", "shoutory_worker"]),
      "names the roles",
    ],
    [
      /principal_kind/.test(qual) && !/portal_link_kind|current_user/i.test(qual),
      "refuses every portal principal",
    ],
  ];
  const extra = list.filter(
    (row) => row.permissive && row.roles.includes("shoutory_app") && !TEMPLATE_POLICIES.includes(row.polname),
  );
  return [
    ...checks.filter(([ok]) => !ok).map(([, what]) => `${tbl} portal_restrictive ${what} is false`),
    ...extra.map((row) => `${tbl} has ${row.polname}`),
  ];
}

function portalViolations(rows: PolicyRow[]): string[] {
  const byTable = groupByTable(rows);
  return [
    ...restrictiveProblems(byTable),
    ...P_TABLES.flatMap((tbl) => shapeProblems(tbl, byTable.get(tbl) ?? [])),
  ];
}

describe("the portal restrictive policies and the definer role", () => {
  it.each(["shoutory_app", "shoutory_worker"])(
    "the definer role is not a member of %s, so a portal policy named for that role never applies to it",
    async (role) => {
      const [row] = await t.rows("SELECT pg_has_role('shoutory_definer', $1, 'USAGE') AS member", [role]);
      expect(row?.member).toBe(false);
    },
  );
});

describe("the portal policy catalog contract", () => {
  it("holds for the catalog: no portal-aware policy, and a restrictive policy on every tenant table", async () => {
    expect(portalViolations((await t.rows(POLICIES)) as PolicyRow[])).toEqual([]);
  });

  it("a tenant table made without the restrictive policy fails the contract", async () => {
    await t.admin(async (client) => {
      await client.query("CREATE TABLE app.fx_portal_probe (workspace_id uuid NOT NULL)");
      await client.query("SELECT app.apply_rls_template('app.fx_portal_probe'::regclass, 'W')");
      await client.query("DROP POLICY portal_restrictive ON app.fx_portal_probe");
    });
    try {
      expect(portalViolations((await t.rows(POLICIES)) as PolicyRow[])).toContain(
        "fx_portal_probe has no portal_restrictive",
      );
    } finally {
      await t.rows("DROP TABLE app.fx_portal_probe");
    }
  });
});

describe("a grant that ends after the context was set", () => {
  const END: Record<string, string> = {
    revoked: "revoked_at = now()",
    expired: "expires_at = now() - interval '1 minute'",
  };

  it.each(Object.keys(END))(
    "every portal definer refuses a %s grant even while its item rows still look live",
    async (how) => {
      const w = await world();
      await t.rows(`UPDATE app.portal_grants SET ${END[how]} WHERE id = $1`, [w.grant]);
      const calls: [string, string, unknown[]][] = [
        ["list", LIST, [w.ws, false, null]],
        ["view", VIEW, [w.ws, w.request]],
        ["comments", COMMENTS, [w.ws, w.post, w.version]],
        ["comment", COMMENT, [w.ws, w.post, w.version, null, "late", requestId(), IP]],
        ["decide", PORTAL_DECIDE, portalDecideParams(w.ws, w.request, FACTS, requestId(), IP)],
      ];
      const codes = [];
      for (const [name, sql, params] of calls) {
        codes.push([name, (await asPortal(w, "review", sql, params)).error?.code]);
      }
      expect(codes).toEqual(calls.map(([name]) => [name, "42501"]));
    },
  );
});

describe("another workspace's grant", () => {
  it("its items, names and counts cannot be inferred from this grant", async () => {
    const mine = await world();
    const theirs = await world();
    const probes = [
      `SELECT count(*)::int AS n FROM app.client_review_items WHERE grant_id = '${theirs.grant}'`,
      `SELECT count(*)::int AS n FROM app.client_review_items WHERE workspace_id = '${theirs.ws}'`,
      `SELECT count(*)::int AS n FROM app.content_comments WHERE workspace_id = '${theirs.ws}'`,
      "SELECT count(*)::int AS n FROM app.workspaces",
      "SELECT count(*)::int AS n FROM app.portal_contacts",
      "SELECT count(*)::int AS n FROM app.portal_grants",
      `SELECT count(*)::int AS n FROM app.posts WHERE id = '${theirs.post}'`,
    ];
    const counts = [];
    for (const sql of probes) counts.push((await asPortal(mine, "review", sql)).rows[0]?.n);
    expect(counts).toEqual([0, 0, 0, 0, 0, 0, 0]);
    const exists = await asPortal(
      mine,
      "review",
      "SELECT EXISTS (SELECT 1 FROM app.client_review_items WHERE post_id = $1) AS e",
      [theirs.post],
    );
    expect(exists.rows).toEqual([{ e: false }]);
  });

  it("a definer answers the same refusal for another workspace's post as for a post that does not exist", async () => {
    const mine = await world();
    const theirs = await world();
    const missing = "00000000-0000-4000-8000-000000000000";
    const answers = [];
    for (const [ws, request] of [
      [theirs.ws, theirs.request],
      [mine.ws, theirs.request],
      [mine.ws, missing],
    ]) {
      const read = await asPortal(mine, "review", VIEW, [ws, request]);
      answers.push([read.error?.code, read.error?.message]);
    }
    expect(answers[0]).toEqual(["42501", expect.any(String)]);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect((await asPortal(mine, "review", LIST, [theirs.ws, false, null])).error?.code).toBe("42501");
  });
});

describe("comments and the portal", () => {
  it("a team-only comment never reaches the portal, and the portal writes only a client comment on an item of its grant", async () => {
    const w = await world();
    const other = await t.admin((client) => plantPost(client, w.ws));
    await plantComment(w, "team");
    await plantComment(w, "client");
    await t.rows(
      `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
       VALUES ($1, $2, $3, 'client', 'member', $4, 'client comment on a post outside the grant')`,
      [w.ws, other.post, other.version, U.editor],
    );
    const seen = await asPortal(w, "review", COMMENTS, [w.ws, w.post, w.version]);
    expect(seen.rows.map((row) => row.body)).toEqual(["client comment"]);

    const written = await asPortal(w, "review", COMMENT, [
      w.ws,
      w.post,
      w.version,
      null,
      "looks good",
      requestId(),
      IP,
    ]);
    expect(written.error).toBeUndefined();
    const stored = await t.rows(
      "SELECT visibility, author_kind, author_id FROM app.content_comments WHERE body = 'looks good'",
    );
    expect(stored).toEqual([{ visibility: "client", author_kind: "portal", author_id: w.contact }]);

    const outside = await asPortal(w, "review", COMMENT, [
      w.ws,
      other.post,
      other.version,
      null,
      "not mine",
      requestId(),
      IP,
    ]);
    expect(outside.error?.code).toBe("42501");
    const direct = await asPortal(
      w,
      "review",
      `INSERT INTO app.content_comments (workspace_id, post_id, version_id, visibility, author_kind, author_id, body)
       VALUES ($1, $2, $3, 'client', 'portal', $4, 'direct')`,
      [w.ws, w.post, w.version, w.contact],
    );
    expect(direct.error?.code).toBe("42501");
  });
});
