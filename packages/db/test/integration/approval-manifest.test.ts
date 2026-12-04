import { describe, expect, it } from "vitest";
import { approvalDb, LEDGER } from "../support/approval-db.js";
import {
  freshWorkspace,
  plantChannel,
  plantGrant,
  plantPolicy,
  plantPost,
  plantRequest,
  seat,
} from "../support/approval-seed.js";
import { U } from "../support/members-seed.js";

const t = approvalDb();

// Two targets of one approved request on two providers, each with its live grant on the digest the provider had.
async function approvedOnTwoProviders() {
  return t.admin(async (client) => {
    const ws = await freshWorkspace(client);
    const { policy, plan } = await plantPolicy(client, ws);
    const channels = [
      await plantChannel(client, ws, "manifest-a"),
      await plantChannel(client, ws, "manifest-b"),
    ];
    const planted = await plantPost(client, ws, { channels, state: "scheduled" });
    const request = await plantRequest(client, ws, { planted, policy, plan, state: "approved" });
    const [first, second] = planted.variants as [string, string];
    await plantGrant(client, ws, { request, variant: first });
    await plantGrant(client, ws, { request, variant: second });
    await client.query("UPDATE app.approval_grants SET manifest_digest = 'digest-a' WHERE variant_id = $1", [
      first,
    ]);
    await client.query("UPDATE app.approval_grants SET manifest_digest = 'digest-b' WHERE variant_id = $1", [
      second,
    ]);
    return { ws, request, first, second };
  });
}
const recheck = (digests: Record<string, string>) =>
  t.exec(
    LEDGER,
    "SELECT app.approval_manifest_recheck($1::jsonb, 100) AS revoked",
    [JSON.stringify(digests)],
    "worker",
  );

describe("a provider manifest whose resolved digest changed", () => {
  it("revokes only the affected grants with manifest_changed, returns their targets to needs_approval and tells the author and approvers", async () => {
    const w = await approvedOnTwoProviders();
    const done = await recheck({ "manifest-a": "digest-a", "manifest-b": "digest-b-upgraded" });
    expect(done.error).toBeUndefined();
    const grants = await t.rows(
      "SELECT variant_id, revoked_at IS NOT NULL AS revoked, revoke_reason FROM app.approval_grants WHERE workspace_id = $1",
      [w.ws],
    );
    const byVariant = Object.fromEntries(grants.map((g) => [g.variant_id, [g.revoked, g.revoke_reason]]));
    expect(byVariant).toEqual({ [w.first]: [false, null], [w.second]: [true, "manifest_changed"] });
    const states = await t.rows("SELECT id, schedule_state FROM app.post_variants WHERE workspace_id = $1", [
      w.ws,
    ]);
    expect(Object.fromEntries(states.map((s) => [s.id, s.schedule_state]))).toEqual({
      [w.first]: "scheduled",
      [w.second]: "needs_approval",
    });
    const request = await t.rows("SELECT state FROM app.approval_requests WHERE id = $1", [w.request]);
    const notices = await t.rows(
      "SELECT payload FROM app.outbox WHERE workspace_id = $1 AND type = 'approval.manifest_changed'",
      [w.ws],
    );
    expect([request[0]?.state, notices.map((n) => n.payload.variant_id)]).toEqual(["approved", [w.second]]);
    expect(await recheck({ "manifest-a": "digest-a", "manifest-b": "digest-b-upgraded" })).toMatchObject({
      rows: [{ revoked: 0 }],
    });
  });

  it("is refused to a person and leaves a provider that is not in the registry alone", async () => {
    const w = await approvedOnTwoProviders();
    const asPerson = await t.exec(
      seat(U.owner, w.ws),
      "SELECT app.approval_manifest_recheck($1::jsonb, 100)",
      ["{}"],
    );
    expect(asPerson.error?.code).toBe("42501");
    await recheck({});
    const live = await t.rows(
      "SELECT count(*)::int AS n FROM app.approval_grants WHERE workspace_id = $1 AND revoked_at IS NULL",
      [w.ws],
    );
    expect(live[0]?.n).toBe(2);
  });
});
