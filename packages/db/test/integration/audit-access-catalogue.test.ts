import { AUDIT_ACCESS } from "@shoutory/core/audit/access";
import { AUDIT_ACTIONS } from "@shoutory/core/audit/actions";
import { expect, it } from "vitest";
import { approvalDb } from "../support/approval-db.js";

const t = approvalDb();

const EXPECTED = {
  replay: [
    "agent_policy.saved",
    "api_key.revoked",
    "auth.password_change",
    "auth.social_unlink",
    "channel.disconnected",
    "member.approval_requirement_changed",
    "member.left",
    "member.removed",
    "member.role_changed",
    "oauth.client_deleted",
    "oauth.grant_revoked",
    "oauth.grant_scopes_changed",
    "organization.member_removed",
    "sso.enforcement_changed",
    "user.reinstated",
    "user.suspended",
    "webhook_endpoint.secret_rotated",
    "workspace.archived",
    "workspace.owner_transferred",
  ],
  name: [
    "approval.policy_deactivated",
    "approval.policy_saved",
    "channel.disabled",
    "feed.deleted",
    "feed.paused",
    "instance.app_replaced",
    "instance.setting_set",
    "instance.social_provider_set",
    "oauth.client_updated",
    "queue.paused",
    "recurrence.deleted",
    "recurrence.paused",
    "sso.mapping_changed",
    "sso.provider_saved",
    "sso.session_lifetime_changed",
  ],
  none: ["api_key.created", "auth.sign_in", "label.deleted", "workspace.created"],
} as const;

it("every audit action has an answer in core's table, and the database's copy equals it", async () => {
  expect(Object.keys(AUDIT_ACCESS).sort()).toEqual([...AUDIT_ACTIONS].sort());
  for (const [answer, actions] of Object.entries(EXPECTED))
    expect(actions.filter((action) => AUDIT_ACCESS[action] !== answer)).toEqual([]);
  const stored = await t.rows("SELECT action, answer FROM app.audit_access_actions");
  expect(Object.fromEntries(stored.map((row) => [row.action, row.answer]))).toEqual(AUDIT_ACCESS);
});
