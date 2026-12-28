import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { approvalDb, FACTS, IP, LEDGER, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantGrant,
  plantPolicy,
  plantPost,
  plantRequest,
  type Step,
  seat,
} from "../support/approval-seed.js";
import { plantKey } from "../support/key-seed.js";
import { asUser, U, WB } from "../support/members-seed.js";
import { plantContact } from "../support/portal-seed.js";

const t = approvalDb();

const INBOX = "SELECT * FROM app.approval_inbox($1, NULL::jsonb, 50)";
const VIEW = "SELECT app.approval_request_view($1, $2) AS view";

const APPROVERS: Step[] = [
  { step_no: 1, kind: "members", min_approvals: 1, approvers: [U.approver, U.admin] },
];

interface Home {
  ws: string;
  request: string;
  post: string;
  variant: string;
  second?: string | undefined;
}
interface Options {
  plan?: Step[];
  author?: string | undefined;
  kind?: string;
  state?: string;
  requestedBy?: string;
  marked?: true | undefined;
  /** The post goes to a second channel too. */
  twoTargets?: true;
}
// A workspace of its own with one request on a post written by `author`.
async function home(o: Options = {}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws, {
      steps: o.plan ?? APPROVERS,
    });
    const kind = o.kind ?? "publish";
    const planted = await plantPost(client, ws, {
      author: o.author,
      state: kind === "publish" || kind === "budget" ? "needs_approval" : "scheduled",
      ...(o.twoTargets ? { channels: [await plantChannel(client, ws), await plantChannel(client, ws)] } : {}),
    });
    const request = await plantRequest(client, ws, {
      planted,
      policy,
      plan,
      kind,
      ...(o.state === undefined ? {} : { state: o.state }),
      ...(o.requestedBy === undefined ? {} : { requestedBy: o.requestedBy }),
    });
    if (o.marked) await markNeedsApproval(client, ws, o.author ?? U.editor);
    const [variant, second] = planted.variants as [string, string?];
    return { ws, request, post: planted.post, variant, second };
  });
}

interface View {
  stale: boolean;
  successor_request_id: string | null;
  can_withdraw: boolean;
  decisions: Record<string, unknown>[];
  steps: { approvers: { name: string | null; former_member: boolean }[] }[];
}
const viewOf = async (who: string, h: Home, request = h.request): Promise<View> => {
  const answer = await t.exec(seat(who, h.ws), VIEW, [h.ws, request]);
  expect(answer.error).toBeUndefined();
  return answer.rows[0]?.view as View;
};

const member = (approvers: string[], min = 1): Step[] => [
  { step_no: 1, kind: "members", min_approvals: min, approvers },
];
interface InboxRow {
  name: string;
  who: string;
  plan: Step[];
  listed: boolean;
  author?: string;
  marked?: true;
  decided?: true;
}
const INBOX_ROWS: InboxRow[] = [
  { name: "an Approver named in the step", who: U.approver, plan: APPROVERS, listed: true },
  { name: "an Admin named in the step", who: U.admin, plan: APPROVERS, listed: true },
  {
    name: "an Approver of a role step",
    who: U.approver,
    plan: [{ step_no: 1, kind: "role", min_approvals: 1, role_key: "approver" }],
    listed: true,
  },
  {
    name: "an Editor in the step, post by the Owner",
    who: U.editor,
    plan: member([U.editor]),
    author: U.owner,
    listed: true,
  },
  {
    name: "the Editor who wrote the post",
    who: U.editor,
    plan: member([U.editor, U.approver]),
    marked: true,
    listed: false,
  },
  {
    name: "the Approver who wrote the post",
    who: U.approver,
    plan: APPROVERS,
    author: U.approver,
    marked: true,
    listed: false,
  },
  { name: "an Editor outside the step", who: U.editor, plan: APPROVERS, author: U.owner, listed: false },
  { name: "the Owner outside the step", who: U.owner, plan: APPROVERS, listed: false },
  { name: "a Viewer", who: U.viewer, plan: APPROVERS, listed: false },
  {
    name: "an Approver who already decided",
    who: U.approver,
    plan: member([U.approver, U.admin], 2),
    decided: true,
    listed: false,
  },
  {
    name: "the second Approver after the first",
    who: U.admin,
    plan: member([U.approver, U.admin], 2),
    decided: true,
    listed: true,
  },
];

describe("approval_inbox lists only requests the caller may decide now, never one they wrote, already decided this cycle, or from another workspace", () => {
  it.each(INBOX_ROWS)("$name: listed is $listed", async ({ who, plan, author, marked, decided, listed }) => {
    const h = await home({ plan, author, marked });
    if (decided) {
      await t.rows(
        `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
         VALUES ($1, $2, 1, 'member', $3, 'approve', 0) RETURNING id`,
        [h.ws, h.request, U.approver],
      );
    }
    const answer = await t.exec(seat(who, h.ws), INBOX, [h.ws]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows.map((row) => row.request_id)).toEqual(listed ? [h.request] : []);
  });

  it("a decision of an earlier cycle does not hide the request, and a closed request is not listed", async () => {
    const reopened = await home();
    await t.rows("UPDATE app.approval_requests SET cycle = 1 WHERE id = $1 RETURNING id", [reopened.request]);
    await t.rows(
      `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
       VALUES ($1, $2, 1, 'member', $3, 'approve', 0) RETURNING id`,
      [reopened.ws, reopened.request, U.approver],
    );
    const closed = await home({ state: "withdrawn" });
    const seen = async (h: Home) => {
      const answer = await t.exec(seat(U.approver, h.ws), INBOX, [h.ws]);
      expect(answer.error).toBeUndefined();
      return answer.rows;
    };
    expect((await seen(reopened)).map((row) => row.request_id)).toEqual([reopened.request]);
    expect(await seen(closed)).toEqual([]);
  });

  it("reports the number of the version the request froze", async () => {
    const h = await home();
    const frozen = await t.rows(
      "SELECT v.version_no FROM app.approval_requests AS x JOIN app.post_versions AS v ON v.id = x.version_id WHERE x.id = $1",
      [h.request],
    );
    const answer = await t.exec(seat(U.approver, h.ws), INBOX, [h.ws]);
    expect(answer.rows.map((row) => row.version_no)).toEqual([frozen[0]?.version_no]);
  });

  it("lists nothing of a workspace other than the one asked, even when the caller reaches both", async () => {
    const [first, second] = [await home(), await home()];
    const both = { ...seat(U.approver, first.ws), workspaceIds: [first.ws, second.ws] };
    const answer = await t.exec(both, INBOX, [first.ws]);
    expect(answer.error).toBeUndefined();
    expect(answer.rows.map((row) => row.request_id)).toEqual([first.request]);
  });
});

describe("approval_request_view reports stale after a bound field changed under an open request, and names the successor of a superseded request", () => {
  const MOVE = `UPDATE app.post_variants SET local_due = local_due + interval '1 hour',
    due_at = due_at + interval '1 hour' WHERE id = $1 RETURNING id`;

  it.each(["publish", "edit", "delete", "budget"])(
    "a %s request is current until a bound field moves",
    async (kind) => {
      const h = await home({ kind });
      expect((await viewOf(U.approver, h)).stale).toBe(false);
      await t.rows(MOVE, [h.variant]);
      expect((await viewOf(U.approver, h)).stale).toBe(true);
    },
  );

  it.each(["publish", "budget"])("a %s request whose target left needs_approval is stale", async (kind) => {
    const h = await home({ kind });
    expect((await viewOf(U.approver, h)).stale).toBe(false);
    await t.rows("UPDATE app.post_variants SET schedule_state = 'draft' WHERE id = $1 RETURNING id", [
      h.variant,
    ]);
    expect((await viewOf(U.approver, h)).stale).toBe(true);
  });

  it.each(["publish", "edit", "delete"])(
    "a superseded %s request names the open request of the same kind, not one of another kind",
    async (kind) => {
      const h = await home({ kind });
      const other = kind === "publish" ? "delete" : "publish";
      await t.rows(
        `UPDATE app.approval_requests SET state = 'withdrawn', closed_reason = 'superseded_by_new_version'
         WHERE id = $1 RETURNING id`,
        [h.request],
      );
      const open = (asKind: string) =>
        t.admin(async (client) => {
          const old = (
            await client.query(
              "SELECT policy_id, step_plan, version_id FROM app.approval_requests WHERE id = $1",
              [h.request],
            )
          ).rows[0];
          const planted = { post: h.post, version: old.version_id, variants: [h.variant], channels: [] };
          return plantRequest(client, h.ws, {
            planted,
            policy: old.policy_id,
            plan: old.step_plan,
            kind: asKind,
          });
        });
      await open(other);
      expect((await viewOf(U.approver, h)).successor_request_id).toBeNull();
      const named = await open(kind);
      expect((await viewOf(U.approver, h)).successor_request_id).toBe(named);
    },
  );
});

describe("the view shows a removed member as former member and returns no email or user id of a non-approver", () => {
  it.each([
    ["an Approver", U.approver],
    ["a Viewer", U.viewer],
  ])("%s reads current names, a former member without a name, and no address or id", async (_label, who) => {
    const h = await home();
    await t.rows(
      "DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2 RETURNING user_id",
      [h.ws, U.admin],
    );
    const view = await viewOf(who, h);
    const approvers = view.steps[0]?.approvers ?? [];
    expect(approvers).toHaveLength(2);
    expect(approvers).toEqual(
      expect.arrayContaining([
        { name: "m06a-approver", former_member: false },
        { name: null, former_member: true },
      ]),
    );
    const text = JSON.stringify(view);
    expect(text).not.toContain("@");
    for (const id of Object.values(U)) expect(text).not.toContain(id);
  });
});

describe("the view reads a client's decision by the name the contact holds, never by their address", () => {
  it.each([
    ["a contact with a name", "Nour Client", "Nour Client"],
    ["a contact with none", null, null],
    ["a contact with an empty one", "", null],
  ])("%s", async (_label, held, name) => {
    const h = await home();
    await t.admin(async (client) => {
      const contact = await plantContact(client, h.ws, { email: "never-shown@example.test" });
      await client.query("UPDATE app.portal_contacts SET display_name = $2 WHERE id = $1", [contact, held]);
      await client.query(
        `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
         SELECT $1, r.id, 1, 'portal', $3, 'approve', r.cycle FROM app.approval_requests AS r WHERE r.id = $2`,
        [h.ws, h.request, contact],
      );
    });
    const view = await viewOf(U.viewer, h);
    expect(view.decisions[0]).toMatchObject({ client: true, name, former_member: false, handed_by: null });
    expect(JSON.stringify(view)).not.toContain("never-shown");
  });
});

const APP_NAME = "definer test key";

// A decision as the ledger holds it, by a decider that is not a member seat. An agent's keeps whom it stood for.
const decidedBy = (client: Client, h: Home, kind: string, decider: string, actedFor?: string) =>
  client.query(
    `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle,
       acted_for)
     SELECT $1, r.id, 1, $3, $4, 'approve', r.cycle, $5 FROM app.approval_requests AS r WHERE r.id = $2`,
    [h.ws, h.request, kind, decider, actedFor ?? null],
  );
// The name the app's client goes by, which a decision through it is shown with.
const CONNECTED = "Planner App";
const connectedApp = async (client: Client, ws: string, person: string) => {
  const id = `read-app-${randomUUID()}`;
  await client.query(
    `INSERT INTO auth.oauth_client (client_id, name, redirect_uris)
     VALUES ($1, $2, '{https://client.example.test/cb}')`,
    [id, CONNECTED],
  );
  const grant = await client.query(
    `INSERT INTO app.oauth_workspace_grants (client_id, user_id, workspace_id, scopes)
     VALUES ($1, $2, $3, '{approvals:decide}') RETURNING id`,
    [id, person, ws],
  );
  return grant.rows[0].id as string;
};
const agentOf = async (client: Client, ws: string, person: string) =>
  plantKey(client, { createdBy: person, workspaces: [ws], noPolicy: true, scopes: ["approvals:decide"] });
const leaves = (client: Client, ws: string, person: string) =>
  client.query("DELETE FROM app.workspace_members WHERE workspace_id = $1 AND user_id = $2", [ws, person]);

interface Decided {
  title: string;
  plant: (client: Client, h: Home) => Promise<unknown>;
  shown: { name: string | null; via: string | null; former_member: boolean };
}
const DECIDED: Decided[] = [
  {
    title: "an Owner over the budget",
    plant: (client, h) => decidedBy(client, h, "owner_budget_override", U.owner),
    shown: { name: "m06a-owner", via: null, former_member: false },
  },
  {
    title: "an agent, by its person and the key's name",
    plant: async (client, h) =>
      decidedBy(client, h, "agent", await agentOf(client, h.ws, U.approver), U.approver),
    shown: { name: "m06a-approver", via: APP_NAME, former_member: false },
  },
  {
    title: "a connected app, by its person and the app's name",
    plant: async (client, h) =>
      decidedBy(client, h, "agent", await connectedApp(client, h.ws, U.approver), U.approver),
    shown: { name: "m06a-approver", via: CONNECTED, former_member: false },
  },
  {
    title: "an agent whose key is gone, by its person alone",
    plant: async (client, h) => {
      const agent = randomUUID();
      await client.query(
        "INSERT INTO app.agent_people (workspace_id, agent_id, user_id) VALUES ($1, $2, $3)",
        [h.ws, agent, U.approver],
      );
      await decidedBy(client, h, "agent", agent, U.approver);
    },
    shown: { name: "m06a-approver", via: null, former_member: false },
  },
  {
    title: "a member who has left",
    plant: async (client, h) => {
      await decidedBy(client, h, "member", U.approver);
      await leaves(client, h.ws, U.approver);
    },
    shown: { name: null, via: null, former_member: true },
  },
  {
    title: "an agent whose person has left",
    plant: async (client, h) => {
      await decidedBy(client, h, "agent", await agentOf(client, h.ws, U.approver), U.approver);
      await leaves(client, h.ws, U.approver);
    },
    shown: { name: null, via: APP_NAME, former_member: true },
  },
];

const restoreHeld = "UPDATE app.post_variants SET restore_held_at = clock_timestamp() WHERE id = $1";
const clientHeld = "UPDATE app.post_variants SET held_at = clock_timestamp() WHERE id = $1";

// The version names a file the workspace has not got ready.
const fileNotReady = (client: Client, h: Home) =>
  client.query(
    `UPDATE app.post_versions SET snapshot = jsonb_set(snapshot, '{resolved,media}', jsonb_build_object($3::text, 1))
     WHERE workspace_id = $1 AND id = (SELECT version_id FROM app.approval_requests WHERE id = $2)`,
    [h.ws, h.request, randomUUID()],
  );
// A queue paused over the post: its slot is the target's time, or another one.
const queuePaused = async (client: Client, h: Home, atSlot: boolean) => {
  const queue = await client.query(
    `INSERT INTO app.queues (workspace_id, name, tz, paused_at) VALUES ($1, 'held-queue', 'UTC', clock_timestamp())
     RETURNING id`,
    [h.ws],
  );
  await client.query(
    `UPDATE app.posts AS p SET queue_id = $2, queue_slot_at = v.due_at + make_interval(hours => $3)
     FROM app.post_variants AS v WHERE v.id = $1 AND p.id = v.post_id`,
    [h.variant, queue.rows[0].id, atSlot ? 0 : 1],
  );
};
const HELD: [string, (client: Client, h: Home) => Promise<unknown>, string | null][] = [
  ["nothing", async () => undefined, null],
  ["a restore hold", (c, h) => c.query(restoreHeld, [h.variant]), "held_restore"],
  ["a client's hold", (c, h) => c.query(clientHeld, [h.variant]), "held_client"],
  [
    "a restore hold of the whole workspace",
    (c, h) => c.query("UPDATE app.workspaces SET restore_hold_at = clock_timestamp() WHERE id = $1", [h.ws]),
    "held_restore",
  ],
  ["a file not ready", fileNotReady, "held_media"],
  ["a paused queue, at its slot", (c, h) => queuePaused(c, h, true), "held_queue_paused"],
  ["a paused queue, at another time", (c, h) => queuePaused(c, h, false), null],
];

const heldOf = async (h: Home) => {
  const view = (await viewOf(U.viewer, h)) as unknown as { targets: { variant_id: string; held: unknown }[] };
  return Object.fromEntries(view.targets.map((target) => [target.variant_id, target.held]));
};

describe("the view says what would hold each target", () => {
  it.each(HELD)("reads %s", async (_title, plant, held) => {
    const h = await home();
    await t.admin((client) => plant(client, h));
    expect(await heldOf(h)).toEqual({ [h.variant]: held });
  });

  // An edit or a delete goes out as soon as it is approved, so no hold stands in its way.
  it.each([
    ["publish", "held_client"],
    ["budget", "held_client"],
    ["edit", null],
    ["delete", null],
  ])("reads a client's hold on a %s request", async (kind, held) => {
    const h = await home({ kind });
    await t.admin((client) => client.query(clientHeld, [h.variant]));
    expect(await heldOf(h)).toEqual({ [h.variant]: held });
  });

  it("reads one target held beside one that is not", async () => {
    const h = await home({ twoTargets: true });
    await t.admin((client) => client.query(clientHeld, [h.variant]));
    expect(await heldOf(h)).toEqual({ [h.variant]: "held_client", [h.second as string]: null });
  });
});

describe("the view names who decided", () => {
  it.each(DECIDED)("reads a decision of $title", async ({ plant, shown }) => {
    const h = await home();
    await t.admin((client) => plant(client, h));
    const view = await viewOf(U.viewer, h);
    expect(view.decisions[0]).toMatchObject({ ...shown, client: false });
    const text = JSON.stringify(view.decisions);
    for (const id of Object.values(U)) expect(text).not.toContain(id);
  });
});

describe("the view offers withdraw only to the requester, an Owner or an Admin", () => {
  type Seat = "owner" | "admin" | "editor" | "approver";
  const ROWS: { who: Seat; by: Seat; state: string; withdraw: boolean }[] = [
    { who: "editor", by: "editor", state: "open", withdraw: true },
    { who: "approver", by: "approver", state: "open", withdraw: true },
    { who: "editor", by: "approver", state: "open", withdraw: false },
    { who: "approver", by: "editor", state: "open", withdraw: false },
    { who: "owner", by: "editor", state: "open", withdraw: true },
    { who: "admin", by: "editor", state: "open", withdraw: true },
    { who: "owner", by: "editor", state: "changes_requested", withdraw: true },
    { who: "owner", by: "editor", state: "approved", withdraw: false },
    { who: "owner", by: "editor", state: "withdrawn", withdraw: false },
    { who: "editor", by: "editor", state: "approved", withdraw: false },
  ];
  it.each(ROWS)(
    "$who asks about a request by $by in state $state: withdraw $withdraw",
    async ({ who, by, state, withdraw }) => {
      const h = await home({ state, requestedBy: U[by], author: U.viewer });
      const view = await viewOf(U[who], h);
      expect(view.can_withdraw).toBe(withdraw);
      expect(JSON.stringify(view)).not.toContain(U[by]);
    },
  );
});

const DECIDE = "SELECT * FROM app.decide_approval_step($1, $2, $3, $4, $5::jsonb, $6, $7)";
const UNDO = "SELECT app.undo_approval_decision($1, $2, $3, $4)";
const MOVE_TARGET = `UPDATE app.post_variants SET local_due = local_due + interval '1 hour',
  due_at = due_at + interval '1 hour' WHERE id = $1 RETURNING id`;
const decideAs = (who: string, h: Home) =>
  t.exec(seat(who, h.ws), DECIDE, [h.ws, h.request, "approve", null, FACTS, requestId(), IP]);
const undoAs = (who: string, h: Home) => t.exec(seat(who, h.ws), UNDO, [h.ws, h.request, requestId(), IP]);

interface Row {
  name: string;
  who: string;
  plan?: Step[];
  author?: string;
  marked?: true;
  state?: string;
  decided?: true;
  moved?: true;
  reason: string | null;
  refusal?: [string, string];
}
const ROWS: Row[] = [
  { name: "an Approver in the step", who: U.approver, reason: null },
  {
    name: "a request already approved",
    who: U.approver,
    state: "approved",
    reason: "already_decided",
    refusal: ["SH409", "already_decided"],
  },
  {
    name: "a request that asked for changes",
    who: U.approver,
    state: "changes_requested",
    reason: "already_decided",
    refusal: ["SH409", "already_decided"],
  },
  {
    name: "a withdrawn request",
    who: U.approver,
    state: "withdrawn",
    reason: "request_not_open",
    refusal: ["SH409", "request_not_open"],
  },
  {
    name: "the author of the post",
    who: U.approver,
    author: U.approver,
    marked: true,
    reason: "own_post",
    refusal: ["SH403", "self_approval_forbidden"],
  },
  {
    name: "an Editor outside the step",
    who: U.editor,
    author: U.owner,
    reason: "not_in_step",
    refusal: ["SH403", "not_in_step"],
  },
  {
    name: "a Viewer named in the step",
    who: U.viewer,
    plan: member([U.viewer]),
    reason: "role_lost",
    refusal: ["SH403", "role_lost"],
  },
  {
    name: "an Approver who decided this cycle",
    who: U.approver,
    decided: true,
    reason: "already_decided",
    refusal: ["SH409", "already_decided"],
  },
  { name: "an Approver after the target moved", who: U.approver, moved: true, reason: "stale" },
  {
    name: "an outsider after the target moved",
    who: U.editor,
    author: U.owner,
    moved: true,
    reason: "not_in_step",
    refusal: ["SH403", "not_in_step"],
  },
  {
    name: "the author after the target moved",
    who: U.approver,
    author: U.approver,
    marked: true,
    moved: true,
    reason: "own_post",
    refusal: ["SH403", "self_approval_forbidden"],
  },
];

describe("the view and the decision agree on who may decide, and on the reason when nobody may", () => {
  it.each(ROWS)("$name: reason $reason", async (row) => {
    const h = await home({
      plan: row.plan ?? APPROVERS,
      author: row.author,
      marked: row.marked,
      ...(row.state === undefined ? {} : { state: row.state }),
    });
    if (row.decided) {
      await t.rows(
        `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle)
         VALUES ($1, $2, 1, 'member', $3, 'approve', 0) RETURNING id`,
        [h.ws, h.request, row.who],
      );
    }
    if (row.moved) await t.rows(MOVE_TARGET, [h.variant]);
    const view = (await viewOf(row.who, h)) as View & { can_decide: boolean; decide_reason: string | null };
    expect([view.can_decide, view.decide_reason]).toEqual([row.reason === null, row.reason]);
    const done = await decideAs(row.who, h);
    if (row.refusal) {
      expect([done.error?.code, done.error?.message]).toEqual([
        row.refusal[0],
        expect.stringContaining(row.refusal[1]),
      ]);
      return;
    }
    expect(done.error).toBeUndefined();
    expect(done.rows[0]?.outcome).toBe(row.reason === "stale" ? "stale_version" : "approved");
  });
});

// A single-step request approved by the approver `ago` minutes back, its grant live or consumed.
async function approvedAgo(ago: number, consumed: boolean): Promise<Home> {
  const h = await home({ state: "approved" });
  await t.rows(
    `INSERT INTO app.approval_decisions (workspace_id, request_id, step_no, decider_kind, decider_id, decision, cycle, created_at)
     VALUES ($1, $2, 1, 'member', $3, 'approve', 0, now() - make_interval(mins => $4)) RETURNING id`,
    [h.ws, h.request, U.approver, ago],
  );
  await t.admin(async (client) => {
    const grant = await plantGrant(client, h.ws, { request: h.request, variant: h.variant });
    if (consumed)
      await client.query("UPDATE app.approval_grants SET consumed_at = now() WHERE id = $1", [grant]);
  });
  return h;
}
const undoUntil = async (h: Home) =>
  ((await viewOf(U.approver, h)) as View & { undo_until: string | null }).undo_until;
// Another request in the workspace: "same" is a later request of the same post and kind, as an edit after the
// approval makes; "kind" the same post with another kind; "post" another post; "behind" an older approved request
// of the same post and kind, so the home request is the newest.
type Later = "same" | "kind" | "post" | "behind";
const follow = async (h: Home, how: Later): Promise<string> => {
  const other = how === "post" ? await t.admin((client) => plantPost(client, h.ws)) : undefined;
  return (
    await t.rows(
      `INSERT INTO app.approval_requests (workspace_id, post_id, version_id, kind, policy_id, policy_version, step_plan,
         state, cycle, variant_fingerprints, requested_by, created_at)
       SELECT workspace_id, coalesce($2::uuid, post_id), coalesce($4::uuid, version_id), CASE WHEN $3 = 'kind' THEN 'edit' ELSE kind END,
         policy_id, policy_version, step_plan, CASE WHEN $3 = 'behind' THEN 'approved' ELSE 'open' END, 0,
         variant_fingerprints, requested_by,
         CASE WHEN $3 = 'behind' THEN created_at - interval '1 hour' ELSE clock_timestamp() END
       FROM app.approval_requests WHERE id = $1 RETURNING id`,
      [h.request, other?.post ?? null, how, other?.version ?? null],
    )
  )[0]?.id as string;
};
const statesOf = async (ids: string[]) =>
  (
    await t.rows(
      "SELECT id, state, cycle FROM app.approval_requests WHERE id = ANY($1) ORDER BY created_at",
      [ids],
    )
  ).map((row) => `${row.state}:${row.cycle}`);

describe("undo_until is set only while the decider may still undo, and the undo agrees", () => {
  it.each([
    { name: "inside the window", ago: 2, consumed: false, set: true, refusal: undefined },
    { name: "after the window", ago: 11, consumed: false, set: false, refusal: "undo_window_closed" },
    { name: "after a grant was consumed", ago: 2, consumed: true, set: false, refusal: "grant_consumed" },
    {
      name: "after a newer request followed it",
      ago: 2,
      consumed: false,
      later: "same",
      set: false,
      refusal: "request_replaced",
    },
    { name: "beside a newer request of another kind", ago: 2, consumed: false, later: "kind", set: true },
    { name: "beside a newer request on another post", ago: 2, consumed: false, later: "post", set: true },
    { name: "as the newest of the post", ago: 2, consumed: false, later: "behind", set: true },
  ] as {
    name: string;
    ago: number;
    consumed: boolean;
    later?: Later;
    set: boolean;
    refusal?: string;
  }[])("$name: undo_until set is $set", async ({ ago, consumed, later, set, refusal }) => {
    const h = await approvedAgo(ago, consumed);
    const other = later === undefined ? undefined : await follow(h, later);
    expect((await undoUntil(h)) !== null).toBe(set);
    const done = await undoAs(U.approver, h);
    expect(done.error?.message ?? "").toContain(refusal ?? "");
    expect(done.error === undefined).toBe(refusal === undefined);
    if (later === "same")
      expect(await statesOf([h.request, other as string])).toEqual(["approved:0", "open:0"]);
  });

  it("the window ends ten minutes after the decision, not after the request", async () => {
    const h = await approvedAgo(2, false);
    const until = new Date((await undoUntil(h)) as string).getTime();
    const decided = (
      await t.rows("SELECT created_at FROM app.approval_decisions WHERE request_id = $1", [h.request])
    )[0]?.created_at as Date;
    expect(until - decided.getTime()).toBe(10 * 60 * 1000);
  });

  it("after an undo the view has no undo_until and a second undo is refused", async () => {
    const h = await approvedAgo(2, false);
    expect((await undoAs(U.approver, h)).error).toBeUndefined();
    expect(await undoUntil(h)).toBeNull();
    const again = await undoAs(U.approver, h);
    expect([again.error?.code, again.error?.message]).toEqual([
      "SH403",
      expect.stringContaining("not_decider"),
    ]);
  });

  it("another member never sees an undo_until", async () => {
    const h = await approvedAgo(2, false);
    expect(((await viewOf(U.admin, h)) as View & { undo_until: string | null }).undo_until).toBeNull();
  });
});

type Person = "owner" | "admin" | "editor" | "approver";
interface Deciding {
  title: string;
  author: Person;
  versionBy?: Person;
  askedBy?: Person;
  kind?: "edit" | "delete";
  marked?: Person[];
  decider: Person;
  may: boolean;
}
const DECIDERS: Deciding[] = [
  { title: "an unmarked author, their own post", author: "editor", decider: "editor", may: true },
  {
    title: "a marked author, their own post",
    author: "editor",
    marked: ["editor"],
    decider: "editor",
    may: false,
  },
  {
    title: "a marked author, another person",
    author: "editor",
    marked: ["editor"],
    decider: "approver",
    may: true,
  },
  {
    title: "a marked Owner, their own post",
    author: "owner",
    marked: ["owner"],
    decider: "owner",
    may: true,
  },
  {
    title: "a marked Admin, their own post",
    author: "admin",
    marked: ["admin"],
    decider: "admin",
    may: true,
  },
  {
    title: "the marked writer of the version",
    author: "editor",
    versionBy: "approver",
    marked: ["approver"],
    decider: "approver",
    may: false,
  },
  {
    title: "the unmarked author of a version a marked person wrote",
    author: "editor",
    versionBy: "approver",
    marked: ["approver"],
    decider: "editor",
    may: true,
  },
  {
    title: "an unmarked editor of a marked author's post",
    author: "editor",
    versionBy: "approver",
    marked: ["editor"],
    decider: "approver",
    may: true,
  },
  {
    title: "the marked person who asks for an edit",
    author: "owner",
    askedBy: "approver",
    kind: "edit",
    marked: ["approver"],
    decider: "approver",
    may: false,
  },
  {
    title: "the unmarked author who asks for a delete",
    author: "editor",
    askedBy: "editor",
    kind: "delete",
    decider: "editor",
    may: true,
  },
];

async function deciding(row: Deciding): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws, { steps: member([U[row.decider]]) });
    const planted = await plantPost(client, ws, {
      author: U[row.author],
      editedBy: U[row.versionBy ?? row.author],
      state: row.kind ? "scheduled" : "needs_approval",
    });
    const request = await plantRequest(client, ws, {
      planted,
      policy,
      plan,
      ...(row.kind ? { kind: row.kind } : {}),
      requestedBy: U[row.askedBy ?? row.author],
    });
    await markNeedsApproval(client, ws, ...(row.marked ?? []).map((name) => U[name]));
    return { ws, request, post: planted.post, variant: planted.variants[0] as string };
  });
}

describe("who may decide is the same at every place that asks", () => {
  it.each(DECIDERS)("$title: may is $may", async (row) => {
    const h = await deciding(row);
    const as = seat(U[row.decider], h.ws);
    const inbox = await t.exec(as, INBOX, [h.ws]);
    const count = await t.exec(as, "SELECT app.approval_decidable_count($1) AS n", [h.ws]);
    const all = await t.exec(as, "SELECT * FROM app.approval_open_all(NULL::jsonb, 50)");
    const view = (await viewOf(U[row.decider], h)) as View & { can_decide: boolean };
    expect({
      inbox: inbox.rows.length,
      count: count.rows[0]?.n,
      all: all.rows.map((r) => r.may_decide),
      view: view.can_decide,
    }).toEqual({ inbox: row.may ? 1 : 0, count: row.may ? 1 : 0, all: [row.may], view: row.may });
    if (row.kind && row.may) return;
    const decided = await t.exec(
      as,
      "SELECT * FROM app.decide_approval_step($1, $2, 'approve', NULL, $3::jsonb, $4, $5)",
      [h.ws, h.request, FACTS, requestId(), IP],
    );
    expect(decided.error?.message).toBe(row.may ? undefined : "approval: self_approval_forbidden");
  });
});

describe("the approval read definers refuse a principal that is not a user and a workspace outside the caller's reach", () => {
  const outsider = { ...asUser(U.outsider), workspaceIds: [WB] };
  it.each([
    ["a job principal", () => LEDGER, (h: Home) => h.ws],
    ["a user who reaches no workspace", () => outsider, (h: Home) => h.ws],
    ["a member asking for a workspace that is not theirs", (h: Home) => seat(U.approver, h.ws), () => WB],
  ])("%s gets nothing from either definer", async (_label, ctxOf, wsOf) => {
    const h = await home();
    for (const [sql, params] of [
      [INBOX, [wsOf(h)]],
      [VIEW, [wsOf(h), h.request]],
    ] as const) {
      const answer = await t.exec(ctxOf(h), sql, [...params]);
      expect([answer.error?.code, answer.rows]).toEqual(["42501", []]);
    }
  });

  it("the view of a request id from another workspace is refused even when both are reached", async () => {
    const [first, second] = [await home(), await home()];
    const both = { ...seat(U.approver, first.ws), workspaceIds: [first.ws, second.ws] };
    const answer = await t.exec(both, VIEW, [second.ws, first.request]);
    expect([answer.error?.code, answer.rows]).toEqual(["42501", []]);
    const unknown = await t.exec(both, VIEW, [first.ws, randomUUID()]);
    expect(unknown.error?.code).toBe("42501");
  });
});
