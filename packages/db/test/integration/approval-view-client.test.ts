import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";
import { freshWorkspace, plantPost, plantRequest, seat } from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import { type GrantState, plantContact, plantGrant, plantPortalPolicy } from "../support/portal-seed.js";
import { openTx } from "../support/race.js";

const t = approvalDb();

const VIEW = "SELECT app.approval_request_view($1, $2) AS view";

interface View {
  lateness_tolerance_minutes: number;
  steps: { contacts: { name: string | null }[]; live_grant: boolean | null }[];
}
interface Asked {
  ws: string;
  request: string;
  post: string;
  version: string;
  contacts: [string, string];
}

async function asked(): Promise<Asked> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const contacts: [string, string] = [await plantContact(client, ws), await plantContact(client, ws)];
    await client.query("UPDATE app.portal_contacts SET display_name = 'Nour Client' WHERE id = $1", [
      contacts[0],
    ]);
    await client.query("UPDATE app.portal_contacts SET display_name = '' WHERE id = $1", [contacts[1]]);
    const { policy, plan } = await plantPortalPolicy(client, ws, contacts);
    const planted = await plantPost(client, ws, { author: U.editor });
    const request = await plantRequest(client, ws, { planted, policy, plan });
    return { ws, request, post: planted.post, version: planted.version, contacts };
  });
}

const viewOf = async (who: string, a: Pick<Asked, "ws" | "request">): Promise<View> => {
  const answer = await t.exec(seat(who, a.ws), VIEW, [a.ws, a.request]);
  expect(answer.error).toBeUndefined();
  return answer.rows[0]?.view as View;
};

describe("the view names the contacts a client step asks only to those who may manage the portal", () => {
  const NAMED = [{ name: null }, { name: "Nour Client" }];
  it.each([
    ["the Owner", U.owner, NAMED],
    ["an Admin", U.admin, NAMED],
    ["an Editor", U.editor, []],
    ["an Approver", U.approver, []],
    ["a Viewer", U.viewer, []],
  ])("%s", async (_label, who, names) => {
    const a = await asked();
    const view = await viewOf(who, a);
    const read = view.steps[0]?.contacts;
    expect(read).toBeDefined();
    expect([...(read ?? [])].sort((x, y) => (x.name ?? "").localeCompare(y.name ?? ""))).toEqual(names);
    expect(JSON.stringify(view)).not.toContain("@");
    for (const contact of a.contacts) expect(JSON.stringify(view.steps)).not.toContain(contact);
  });
});

interface Link {
  name: string;
  live: boolean;
  grant?: GrantState;
  item?: false;
  disabled?: true;
  stranger?: true;
}
const LINKS: Link[] = [
  { name: "no grant", live: false },
  { name: "a live grant holding the post", grant: "live", live: true },
  { name: "a revoked grant", grant: "revoked", live: false },
  { name: "an expired grant", grant: "expired", live: false },
  { name: "a live grant that does not hold the post", grant: "live", item: false, live: false },
  { name: "a grant of a disabled contact", grant: "live", disabled: true, live: false },
  { name: "a grant of a contact the step does not ask", grant: "live", stranger: true, live: false },
];

describe("the view says whether a contact the current client step asks holds a link to the post", () => {
  it.each(LINKS)("$name: $live", async ({ grant, item, disabled, stranger, live }) => {
    const a = await asked();
    if (grant) {
      await t.admin(async (client) => {
        const holder = stranger ? await plantContact(client, a.ws) : a.contacts[0];
        const items = item === false ? [] : [{ post: a.post, version: a.version }];
        await plantGrant(client, a.ws, holder, { state: grant, items });
        if (disabled)
          await client.query("UPDATE app.portal_contacts SET status = 'disabled' WHERE id = $1", [holder]);
      });
    }
    expect((await viewOf(U.viewer, a)).steps[0]?.live_grant).toBe(live);
  });

  it("a step of members carries no contacts and no answer about a link", async () => {
    const h = await t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const planted = await plantPost(client, ws, { author: U.editor });
      const policy = (
        await client.query("INSERT INTO app.approval_policies (workspace_id) VALUES ($1) RETURNING id", [ws])
      ).rows[0].id as string;
      const plan = [{ step_no: 1, kind: "members" as const, min_approvals: 1, approvers: [U.approver] }];
      return { ws, request: await plantRequest(client, ws, { planted, policy, plan }) };
    });
    expect((await viewOf(U.owner, h)).steps[0]).toMatchObject({ contacts: [], live_grant: null });
  });
});

const ROWS_READ = `SELECT relname AS table, (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int AS rows
  FROM pg_stat_xact_user_tables WHERE schemaname = 'app' AND relname LIKE 'portal%'`;

async function askedAmongMany(): Promise<Asked> {
  const a = await asked();
  await t.rows(
    `INSERT INTO app.portal_contacts (workspace_id, email, display_name, locale, status)
     SELECT $1, 'other-' || n || '@example.test', 'other', 'en', 'active' FROM generate_series(1, 5000) AS n`,
    [a.ws],
  );
  await t.rows("ANALYZE app.portal_contacts");
  return a;
}

describe("the view reads the asked contacts, not the workspace's", () => {
  it("in a workspace of five thousand contacts", async () => {
    const a = await askedAmongMany();
    const tx = await openTx(t.pool("app"), seat(U.owner, a.ws));
    const read = async () => (await tx.query(ROWS_READ)).rows.reduce((sum, row) => sum + Number(row.rows), 0);
    const before = await read();
    await tx.query(VIEW, [a.ws, a.request]);
    const counted = (await read()) - before;
    await tx.query("ROLLBACK");
    tx.release();
    expect(counted).toBeLessThan(10);
  });

  it("when the step's candidates are asked for, and a disabled or unknown id is left out", async () => {
    const a = await askedAmongMany();
    await t.rows("UPDATE app.portal_contacts SET status = 'disabled' WHERE id = $1", [a.contacts[1]]);
    const step = { kind: "portal", contacts: [...a.contacts, randomUUID()] };
    const [people, counted] = await t.admin(async (client) => {
      const read = async () =>
        (await client.query(ROWS_READ)).rows.reduce((sum, row) => sum + Number(row.rows), 0);
      await client.query("BEGIN");
      const before = await read();
      const found = await client.query("SELECT app.approval_step_candidates($1, $2::jsonb) AS people", [
        a.ws,
        JSON.stringify(step),
      ]);
      const after = await read();
      await client.query("ROLLBACK");
      return [found.rows[0]?.people, after - before] as const;
    });
    expect(people).toEqual([a.contacts[0]]);
    expect(counted).toBeLessThan(10);
  });
});

describe("the view tells the lateness window of the workspace", () => {
  it.each([
    [null, 120],
    [30, 30],
  ])("set to %s: %s minutes", async (set, minutes) => {
    const a = await asked();
    if (set !== null) {
      await t.rows(
        "UPDATE app.workspaces SET lateness_tolerance = make_interval(mins => $2) WHERE id = $1 RETURNING id",
        [a.ws, set],
      );
    }
    expect((await viewOf(U.viewer, a)).lateness_tolerance_minutes).toBe(minutes);
  });
});
