import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import {
  freshWorkspace,
  markNeedsApproval,
  plantChannel,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";
import { plantContact, plantPortalPolicy } from "../support/portal-seed.js";

const t = approvalDb();

// A portal step names contacts the way a members step names members: the policy save, the frozen plan, the submit,
// the no-eligible check and the recheck all read the same list.
const SAVE = "SELECT * FROM app.save_approval_policy($1, $2, $3, $4, $5::jsonb)";
const SCHEDULE = `SELECT * FROM app.post_schedule($1, $2, NULL, '2099-07-01 10:00', 'UTC',
  '2099-07-01T10:00:00Z', false, $3, NULL)`;

const portalStep = (contacts: string[], min = 1) => ({ kind: "portal", min_approvals: min, contacts });
const save = (ws: string, steps: unknown[], version: number | null = null) =>
  t.exec(seat(U.owner, ws), SAVE, [ws, version, true, null, JSON.stringify(steps)]);
const stepContacts = (ws: string) =>
  t.rows(
    `SELECT s.step_no, s.kind, s.min_approvals, c.portal_contact_id
     FROM app.approval_policy_steps s JOIN app.approval_step_portal_contacts c ON c.step_id = s.id
     WHERE s.workspace_id = $1 ORDER BY s.step_no, c.portal_contact_id`,
    [ws],
  );

describe("saving a policy with a portal step", () => {
  it("stores the step and its contacts, and an edit replaces the contacts", async () => {
    const [ws, first, second] = await t.admin(async (client) => {
      const made = await freshWorkspace(client);
      return [made, await plantContact(client, made), await plantContact(client, made)] as const;
    });
    const saved = await save(ws, [portalStep([first])]);
    expect(saved.error).toBeUndefined();
    expect(await stepContacts(ws)).toEqual([
      { step_no: 1, kind: "portal", min_approvals: 1, portal_contact_id: first },
    ]);
    const edited = await save(ws, [portalStep([second])], saved.rows[0]?.version as number);
    expect(edited.error).toBeUndefined();
    expect((await stepContacts(ws)).map((row) => row.portal_contact_id)).toEqual([second]);
  });

  it.each([
    ["no contacts", "none", "22023"],
    ["a contact of another workspace", "foreign", "22023"],
    ["a disabled contact", "disabled", "22023"],
    ["min approvals above the contact count", "min", "22023"],
    ["26 contacts", "many", "SH429"],
  ])("refuses %s and writes nothing", async (_title, flaw, code) => {
    const { ws, step } = await t.admin(async (client) => {
      const made = await freshWorkspace(client);
      const other = await freshWorkspace(client);
      const own = await plantContact(client, made);
      const built = {
        none: portalStep([]),
        foreign: portalStep([await plantContact(client, other)]),
        disabled: portalStep([await plantContact(client, made, { status: "disabled" })]),
        min: portalStep([own], 2),
        many: portalStep(Array.from({ length: 26 }, () => own)),
      }[flaw as "none" | "foreign" | "disabled" | "min" | "many"];
      return { ws: made, step: built };
    });
    expect((await save(ws, [step])).error?.code).toBe(code);
    expect(await t.rows("SELECT 1 FROM app.approval_policies WHERE workspace_id = $1", [ws])).toEqual([]);
  });
});

interface Home {
  ws: string;
  post: string;
  version: string;
  request: string | undefined;
  contacts: string[];
}
async function home(o: { statuses?: string[]; open?: boolean } = {}): Promise<Home> {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const contacts: string[] = [];
    for (const status of o.statuses ?? ["active"]) contacts.push(await plantContact(client, ws, { status }));
    const { policy, plan } = await plantPortalPolicy(client, ws, contacts);
    await markNeedsApproval(client, ws, U.editor);
    const channel = await plantChannel(client, ws);
    const planted = o.open
      ? await plantPost(client, ws)
      : await plantPost(client, ws, { state: "draft", channels: [channel] });
    const request = o.open ? await plantRequest(client, ws, { planted, policy, plan }) : undefined;
    return { ws, post: planted.post, version: planted.version, request, contacts };
  });
}
const requestState = async (request: string | undefined) =>
  (await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [request]))[0]?.state;

describe("a portal step in a submit", () => {
  it("freezes the contacts into the step plan and opens the request", async () => {
    const h = await home();
    const done = await t.exec(seat(U.editor, h.ws), SCHEDULE, [h.ws, h.post, h.version]);
    expect(done.error).toBeUndefined();
    const planned = "SELECT step_plan FROM app.approval_requests WHERE post_id = $1";
    const [request] = await t.rows(planned, [h.post]);
    expect(request?.step_plan).toEqual([
      { step_no: 1, kind: "portal", min_approvals: 1, contacts: h.contacts },
    ]);
  });

  it("refuses with no_eligible_approver when every listed contact is disabled, and writes nothing", async () => {
    const h = await home({ statuses: ["disabled"] });
    const done = await t.exec(seat(U.editor, h.ws), SCHEDULE, [h.ws, h.post, h.version]);
    expect([done.error?.code, done.error?.message]).toEqual([
      "SH409",
      expect.stringContaining("no_eligible_approver"),
    ]);
    expect(await t.rows("SELECT 1 FROM app.approval_requests WHERE post_id = $1", [h.post])).toEqual([]);
  });
});

describe("the recheck of a waiting portal step", () => {
  // Removing a member the step does not name runs the recheck for the workspace.
  const recheck = (ws: string) =>
    t.exec(seat(U.owner, ws), "SELECT app.member_remove($1, $2, $3, $4)", [ws, U.viewer, requestId(), IP]);
  const disable = (contact: string) =>
    t.rows("UPDATE app.portal_contacts SET status = 'disabled' WHERE id = $1", [contact]);

  it("ends the request when the last listed contact is no longer active", async () => {
    const h = await home({ open: true });
    await disable(h.contacts[0] as string);
    expect((await recheck(h.ws)).error).toBeUndefined();
    expect(await requestState(h.request)).toBe("no_eligible_approver");
  });

  it("keeps the request open while another listed contact is active", async () => {
    const h = await home({ open: true, statuses: ["active", "active"] });
    await disable(h.contacts[0] as string);
    expect((await recheck(h.ws)).error).toBeUndefined();
    expect(await requestState(h.request)).toBe("open");
  });
});
