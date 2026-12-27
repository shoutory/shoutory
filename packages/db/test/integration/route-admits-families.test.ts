import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { freshWorkspace, plantPolicy, plantPost, plantRequest, seat } from "../support/approval-seed.js";
import {
  digest,
  type FamilyWorld,
  only,
  plantFamilyWorld,
  plantHolderOf,
} from "../support/custom-roles-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

interface Refusal {
  code: string;
  message: string;
}

// One row per definer family of the authorization inventory. A custom role holding the code its route declares gets
// through the definer; a role holding another code is refused with exactly the answer a built-in role below that code
// gets today. A higher-tier definer floor (rank 3 for posts, rank 4 for settings) admits the code of a higher tier, so
// each reverse role holds a code of a lower tier or of another area.
interface Row {
  readonly family: string;
  readonly definer: string;
  readonly codes: string[];
  readonly reverse: string[];
  readonly refusal: Refusal;
  readonly sql: string;
  readonly params: (w: FamilyWorld) => unknown[];
  /** Set when the row names a custom role, which a built-in Admin could not be given before custom roles exist. */
  readonly customRole?: true;
}

const media: Refusal = { code: "42501", message: "media: refused" };
const rank = (name: string): Refusal => ({ code: "SH403", message: `${name}: rank_too_low` });
const LATER = {
  local_due: "2099-07-01T10:00",
  due_tz: "UTC",
  due_at: "2099-07-01T10:00:00Z",
  due_disambiguation: "earlier",
};
const RESOLVER = ["posts.view", "posts.edit", "publish.resolve"];
const EDITOR = ["posts.view", "posts.edit"];

const ROWS: readonly Row[] = [
  {
    family: "posts and variants",
    definer: "post_unschedule",
    codes: only("posts.edit"),
    reverse: only("channels.manage"),
    refusal: media,
    sql: "SELECT app.post_unschedule($1, $2, $3::uuid[]) AS ids",
    params: (w) => [w.ws, w.unsentPost, [w.unsentVariant]],
  },
  {
    family: "media and library",
    definer: "media_register",
    codes: only("library.edit"),
    reverse: only("channels.manage"),
    refusal: media,
    sql: "SELECT app.media_register($1, 'family.png', 'image/png', 'upload', NULL, NULL, NULL, 1000, NULL) AS id",
    params: (w) => [w.ws],
  },
  {
    family: "queues, labels, imports, feeds and evergreen",
    definer: "label_save",
    codes: only("posts.edit"),
    reverse: only("channels.manage"),
    refusal: media,
    sql: "SELECT * FROM app.label_save($1, NULL, 'family', 'red', NULL)",
    params: (w) => [w.ws],
  },
  {
    family: "comments",
    definer: "comment_set_visibility (another member's comment)",
    codes: only("settings.manage"),
    reverse: ["posts.view"],
    refusal: { code: "SH403", message: "comment: not_author" },
    sql: "SELECT app.comment_set_visibility($1, $2, 'client', $3, $4)",
    params: (w) => [w.ws, w.comment, requestId(), IP],
  },
  {
    family: "portal",
    definer: "add_portal_contact",
    codes: only("portal.manage"),
    reverse: only("posts.edit"),
    refusal: { code: "42501", message: "portal: refused" },
    sql: "SELECT app.add_portal_contact($1, $2, 'Family', 'en')",
    params: (w) => [w.ws, `family-${randomUUID().slice(0, 8)}@example.test`],
  },
  {
    family: "share links",
    definer: "create_share_link",
    codes: only("share.manage"),
    reverse: only("posts.edit"),
    refusal: { code: "42501", message: "share: refused" },
    sql: "SELECT app.create_share_link($1, 'calendar', NULL, now() + interval '30 days', $2) AS id",
    params: (w) => [w.ws, digest()],
  },
  {
    family: "connect links and connect challenges",
    definer: "connect_challenge_status",
    codes: only("channels.manage"),
    reverse: only("settings.manage"),
    refusal: { code: "42501", message: "connect_challenge_status: refused" },
    sql: "SELECT * FROM app.connect_challenge_status($1, 'approval-floor', $2)",
    params: (w) => [w.ws, randomUUID()],
  },
  ...["channel_disable", "channel_enable", "channel_disconnect"].map(
    (definer): Row => ({
      family: "channel disable, enable and disconnect",
      definer,
      codes: only("channels.manage"),
      reverse: only("settings.manage"),
      refusal: rank(definer),
      sql: `SELECT app.${definer}($1, $2, $3, $4)`,
      params: (w) => [w.ws, definer === "channel_enable" ? w.disabledChannel : w.channel, requestId(), IP],
    }),
  ),
  {
    family: "credentials under channels.manage",
    definer: "credential_destroy",
    codes: only("channels.manage"),
    reverse: only("settings.manage"),
    refusal: { code: "42501", message: "credential_destroy: refused" },
    sql: "SELECT app.credential_destroy($1, $2)",
    params: (w) => [w.ws, w.channel],
  },
  {
    family: "credentials under settings.manage",
    definer: "link_shortener_config_delete",
    codes: only("settings.manage"),
    reverse: only("channels.manage"),
    refusal: { code: "42501", message: "credential: refused" },
    sql: "SELECT app.link_shortener_config_delete($1)",
    params: (w) => [w.ws],
  },
  {
    family: "operations: cancel",
    definer: "operation_cancel",
    codes: RESOLVER,
    reverse: EDITOR,
    refusal: { code: "42501", message: "operation_cancel: refused" },
    sql: "SELECT app.operation_cancel($1, $2)",
    params: (w) => [w.ws, w.operation],
  },
  {
    family: "operations: resolve",
    definer: "resolve_operation",
    codes: RESOLVER,
    reverse: EDITOR,
    refusal: { code: "42501", message: "resolve_operation: refused" },
    sql: "SELECT * FROM app.resolve_operation($1, $2, 'reschedule', $3::jsonb)",
    params: (w) => [w.ws, w.missedOperation, JSON.stringify({ ...LATER, confirm_approval_reset: true })],
  },
  {
    family: "operations: reschedule",
    definer: "post_reschedule",
    codes: RESOLVER,
    reverse: EDITOR,
    refusal: { code: "42501", message: "post: refused" },
    sql: "SELECT * FROM app.post_reschedule($1, $2, $3::jsonb)",
    // The target must already be admitted (its variant is in progress): only then is a move reserved to who may resolve.
    params: (w) => [w.ws, w.missedVariant, JSON.stringify({ variant_id: w.missedVariant, ...LATER })],
  },
  {
    family: "members and invitations: remove",
    definer: "member_remove",
    codes: only("settings.manage"),
    reverse: only("posts.edit"),
    refusal: rank("member_remove"),
    sql: "SELECT app.member_remove($1, $2, $3, $4)",
    params: (w) => [w.ws, w.lowMember, requestId(), IP],
  },
  {
    family: "members and invitations: invite",
    definer: "invitation_create",
    codes: only("settings.manage"),
    reverse: only("posts.edit"),
    refusal: rank("invitation_create"),
    customRole: true,
    sql: "SELECT app.invitation_create($1, $2, $3, interval '1 day', $4, $5, $6)",
    params: (w) => [
      w.ws,
      `family-${randomUUID().slice(0, 8)}@example.test`,
      w.lowRoleKey,
      digest(),
      requestId(),
      IP,
    ],
  },
  {
    family: "workspace archive",
    definer: "workspace_archive",
    codes: only("settings.manage"),
    reverse: only("posts.edit"),
    refusal: rank("workspace_archive"),
    sql: "SELECT app.workspace_archive($1, $2, $3)",
    params: (w) => [w.ws, requestId(), IP],
  },
  {
    family: "audit retention",
    definer: "audit_retention_set",
    codes: only("settings.manage"),
    reverse: only("audit.read"),
    refusal: rank("audit_retention_set"),
    sql: "SELECT app.audit_retention_set($1, 24, $2, $3)",
    params: (w) => [w.ws, requestId(), IP],
  },
  {
    family: "audit export",
    definer: "audit_export_request",
    codes: only("audit.read"),
    reverse: only("settings.manage"),
    refusal: rank("audit_export_request"),
    sql: "SELECT app.audit_export_request($1, current_date - 5, current_date - 1, now(), 1000, 60, $2, $3)",
    params: (w) => [w.ws, requestId(), IP],
  },
  {
    family: "members and invitations: revoke",
    definer: "invitation_revoke",
    codes: only("settings.manage"),
    reverse: only("posts.edit"),
    refusal: rank("invitation_revoke"),
    sql: "SELECT app.invitation_revoke($1, $2, $3, $4)",
    params: (w) => [w.ws, w.invitation, requestId(), IP],
  },
];

async function call(row: Row, codes: string[], authorIsHolder = false) {
  const w = await t.admin((client) => plantFamilyWorld(client, codes, authorIsHolder));
  return t.exec(seat(w.who, w.ws), row.sql, row.params(w));
}
const label = (row: Row) => `${row.family}: ${row.definer}`;

describe("control: the built-in Admin gets through the definer of every family, so each row is well formed", () => {
  it.each(ROWS.filter((row) => !row.customRole).map((row) => [label(row), row] as const))(
    "%s",
    async (_name, row) => {
      const w = await t.admin((client) => plantFamilyWorld(client, row.codes));
      const answer = await t.exec(seat(U.admin, w.ws), row.sql, row.params(w));
      expect(
        answer.error?.code === "42501" || answer.error?.code === "SH403",
        JSON.stringify(answer.error),
      ).toBe(false);
    },
  );
});

describe("a custom role holding a route's code gets through the definer of every family", () => {
  it.each(ROWS.map((row) => [label(row), row] as const))("%s", async (_name, row) => {
    const answer = await call(row, row.codes);
    expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
  });
});

describe("a custom role holding another code is refused with the answer of a built-in role below that code", () => {
  it.each(ROWS.map((row) => [label(row), row] as const))("%s", async (_name, row) => {
    const answer = await call(row, row.reverse);
    expect({ code: answer.error?.code, message: answer.error?.message }).toEqual(row.refusal);
  });
});

// The tier floor is kept: a role's rank is the highest tier among its codes, so a role holding settings.manage (tier 4)
// passes a definer that asks for rank 3. The barrier is the route's code, which the API test below pins.
describe("the tier floor: a role holding only settings.manage passes a rank-3 definer", () => {
  it("post_unschedule admits it, as it admits a built-in Admin", async () => {
    const row = ROWS.find((one) => one.definer === "post_unschedule") as Row;
    const answer = await call(row, only("settings.manage"));
    expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
  });
});

describe("the author rows: whoever wrote the post keeps their own reach without publish.resolve", () => {
  it.each([
    ["operation_cancel", "SELECT app.operation_cancel($1, $2)", (w: FamilyWorld) => [w.ws, w.operation]],
    [
      "resolve_operation",
      "SELECT * FROM app.resolve_operation($1, $2, 'reschedule', $3::jsonb)",
      (w: FamilyWorld) => [
        w.ws,
        w.missedOperation,
        JSON.stringify({ ...LATER, confirm_approval_reset: true }),
      ],
    ],
  ])("the holder of posts.edit alone passes %s on their own post", async (_name, sql, params) => {
    const own = await t.admin((client) => plantFamilyWorld(client, EDITOR, true));
    const ownAnswer = await t.exec(seat(own.who, own.ws), sql, params(own));
    expect(ownAnswer.error, JSON.stringify(ownAnswer.error)).toBeUndefined();
  });
});

describe("approval reads follow the codes: a custom role named as an approver sees and decides, one without the codes does not", () => {
  const VIEW = "SELECT app.approval_request_view($1, $2) AS view";
  const INBOX = "SELECT * FROM app.approval_inbox($1, NULL::jsonb, 50)";

  async function open(codes: string[]) {
    return t.admin(async (client) => {
      const ws = await freshWorkspace(client);
      const holder = await plantHolderOf(client, ws, codes, "reader");
      const { policy, plan } = await plantPolicy(client, ws, {
        steps: [{ step_no: 1, kind: "members", min_approvals: 1, approvers: [holder.id] }],
      });
      const planted = await plantPost(client, ws);
      const request = await plantRequest(client, ws, { planted, policy, plan });
      return { ws, request, who: holder.id };
    });
  }

  it("a role holding approval.decide has can_decide and the request in its inbox", async () => {
    const home = await open([...only("posts.edit"), "approval.decide"]);
    const view = await t.exec(seat(home.who, home.ws), VIEW, [home.ws, home.request]);
    expect(view.rows[0]?.view).toMatchObject({ can_decide: true });
    const inbox = await t.exec(seat(home.who, home.ws), INBOX, [home.ws]);
    expect(inbox.rows.map((row) => row.request_id)).toContain(home.request);
  });

  it("a role holding neither approval.decide nor posts.edit has neither", async () => {
    const home = await open(only("library.edit"));
    const view = await t.exec(seat(home.who, home.ws), VIEW, [home.ws, home.request]);
    expect(view.rows[0]?.view).toMatchObject({ can_decide: false });
    const inbox = await t.exec(seat(home.who, home.ws), INBOX, [home.ws]);
    expect(inbox.rows.map((row) => row.request_id)).not.toContain(home.request);
  });
});
