import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { approvalDb, IP, requestId } from "../support/approval-db.js";
import { plantClient, plantOrganization } from "../support/clients-seed.js";
import { plantUser } from "../support/custom-roles-seed.js";
import { GRACE_DAYS, later, plantScene, SQL, subjectHmac } from "../support/erasure-seed.js";
import { holdThenRace, openTx } from "../support/race.js";

const t = approvalDb();

const ask = (org: string, who: string, typed: string, now = new Date()) =>
  t.exec({ principalKind: "user" as const, principalId: who, organizationId: org }, SQL.requestOrgDeletion, [
    org,
    typed,
    now,
    requestId(),
    IP,
    subjectHmac(org),
  ]);
const restore = (org: string, who: string, now = new Date()) =>
  t.exec({ principalKind: "user" as const, principalId: who, organizationId: org }, SQL.restoreOrg, [
    org,
    now,
    requestId(),
    IP,
  ]);
const nameOf = async (org: string) =>
  (await t.rows("SELECT name FROM app.organizations WHERE id = $1", [org]))[0]?.name as string;
const requestedOf = async (org: string) =>
  (await t.rows("SELECT deletion_requested_at FROM app.organizations WHERE id = $1", [org]))[0]
    ?.deletion_requested_at as Date | null;
const workspaceRow = async (ws: string) =>
  (await t.rows("SELECT deletion_requested_at, archived_at FROM app.workspaces WHERE id = $1", [ws]))[0] as {
    deletion_requested_at: Date | null;
    archived_at: Date | null;
  };

describe("starting an organization deletion", () => {
  it.each([
    ["the wrong typed name", "team", "not the name"],
    ["a personal organization", "personal", undefined],
  ])("refuses %s with a validation error and changes nothing", async (_what, type, typed) => {
    const { org, owner } = await t.admin((client) => plantOrganization(client, { type }));
    const ws = await t.admin((client) => plantClient(client, org, "deletion-refused"));
    const answer = await ask(org, owner, typed ?? (await nameOf(org)));
    expect(answer.error?.code).toBe("22023");
    expect(await requestedOf(org)).toBeNull();
    expect((await workspaceRow(ws)).deletion_requested_at).toBeNull();
  });
});

const RESTORE_ONE = "SELECT app.instance_workspace_restore($1, now(), $2, $3)";
const CREATE_ONE = "SELECT app.workspace_create($1, 'beside', $2, 'UTC', NULL, NULL, $3, $4, NULL, true)";
type Scene = { org: string; owner: string; ws: string; operator: string; name: string };
type Writer = (scene: Scene) => { principal: string; sql: string; params: unknown[] };

const restoring: Writer = ({ operator, ws }) => ({
  principal: operator,
  sql: RESTORE_ONE,
  params: [ws, requestId(), IP],
});
const creating: Writer = ({ org, owner }) => ({
  principal: owner,
  sql: CREATE_ONE,
  params: [org, `beside-${requestId()}`, createHash("sha256").update(requestId()).digest("hex"), null],
});
const asking: Writer = ({ org, owner, name }) => ({
  principal: owner,
  sql: SQL.requestOrgDeletion,
  params: [org, name, new Date(), requestId(), IP, subjectHmac(org)],
});

async function scene(): Promise<Scene> {
  const { org, owner } = await t.admin((client) => plantOrganization(client));
  const ws = await t.admin((client) => plantClient(client, org, "beside"));
  const operator = (await t.admin((client) => plantUser(client, "operator"))).id;
  await t.admin(async (client) => {
    await client.query("INSERT INTO app.instance_admins (user_id) VALUES ($1)", [operator]);
    await client.query(
      "UPDATE app.workspaces SET deletion_requested_at = now(), archived_at = now() WHERE id = $1",
      [ws],
    );
  });
  return { org, owner, ws, operator, name: await nameOf(org) };
}

async function race(at: Scene, writers: readonly [Writer, Writer]) {
  const [one, two] = [writers[0](at), writers[1](at)];
  const open = (principal: string) =>
    openTx(t.pool("app"), { principalKind: "user", principalId: principal, organizationId: at.org });
  return holdThenRace(
    t.rows,
    await open(one.principal),
    await open(two.principal),
    (client, n) => (n === 1 ? client.query(one.sql, one.params) : client.query(two.sql, two.params)),
    3_000,
  );
}
const undated = async (org: string) =>
  (
    await t.rows(
      "SELECT count(*)::int AS n FROM app.workspaces WHERE organization_id = $1 AND deletion_requested_at IS NULL",
      [org],
    )
  )[0]?.n;

describe("a workspace brought back or made beside a deletion request", () => {
  it.each([
    ["an operator's restore, asked while the request is open", [asking, restoring], "restore_workspace"],
    ["an operator's restore, open when the request arrives", [restoring, asking], null],
    ["a new workspace, asked while the request is open", [asking, creating], "workspace_create"],
    ["a new workspace, open when the request arrives", [creating, asking], null],
  ] as const)("%s waits, and no workspace is left without a date", async (_what, writers, refusedAs) => {
    const at = await scene();
    const { secondError } = await race(at, writers);
    expect((secondError as Error | undefined)?.message).toBe(
      refusedAs === null ? undefined : `${refusedAs}: organization_in_deletion`,
    );
    expect(await requestedOf(at.org)).not.toBeNull();
    expect(await undated(at.org)).toBe(0);
  });
});

describe("a workspace made while its organization waits for deletion", () => {
  const CREATE =
    "SELECT id, replayed FROM app.workspace_create($1, 'late', $2, 'UTC', NULL, NULL, $3, $4, NULL, true)";
  const bucket = () => createHash("sha256").update(requestId()).digest("hex");
  const create = (org: string, who: string, slug: string, key: string, bucketKey: string) =>
    t.exec({ principalKind: "user" as const, principalId: who, organizationId: org }, CREATE, [
      org,
      slug,
      bucketKey,
      key,
    ]);
  const written = async (org: string, bucketKey: string) =>
    (
      await t.rows(
        `SELECT (SELECT count(*)::int FROM app.workspaces WHERE organization_id = $1) AS workspaces,
           (SELECT count(*)::int FROM app.audit_logs WHERE organization_id = $1 AND action = 'workspace.created') AS audit,
           (SELECT count(*)::int FROM app.rate_buckets WHERE key = $2) AS buckets`,
        [org, bucketKey],
      )
    )[0];

  it("is refused with nothing written, a repeated key still answers, and a restore allows it again", async () => {
    const { org, owner } = await t.admin((client) => plantOrganization(client));
    const before = (await t.rows("SELECT uuidv7() AS id"))[0]?.id as string;
    expect((await create(org, owner, "late-before", before, bucket())).error).toBeUndefined();
    expect((await ask(org, owner, await nameOf(org))).error).toBeUndefined();

    const after = (await t.rows("SELECT uuidv7() AS id"))[0]?.id as string;
    const refusedBucket = bucket();
    const refused = await create(org, owner, "late-after", after, refusedBucket);
    expect([refused.error?.code, refused.error?.message]).toEqual([
      "SH409",
      "workspace_create: organization_in_deletion",
    ]);
    expect(await written(org, refusedBucket)).toEqual({ workspaces: 1, audit: 1, buckets: 0 });
    expect((await create(org, owner, "late-before", before, bucket())).rows).toEqual([
      { id: before, replayed: true },
    ]);

    expect((await restore(org, owner)).error).toBeUndefined();
    expect((await create(org, owner, "late-after", after, bucket())).rows).toEqual([
      { id: after, replayed: false },
    ]);
  });
});

describe("restoring an organization", () => {
  it("puts every workspace back inside the grace, and one archived beforehand stays archived", async () => {
    const a = await t.admin((client) => plantScene(client, "org-restore-inside"));
    const kept = await t.admin((client) => plantClient(client, a.org, "org-restore-archived"));
    await t.admin((client) =>
      client.query("UPDATE app.workspaces SET archived_at = now() - interval '2 days' WHERE id = $1", [kept]),
    );
    const before = (await workspaceRow(kept)).archived_at;
    const owner = (
      await t.rows(
        "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
        [a.org],
      )
    )[0]?.user_id as string;
    expect((await ask(a.org, owner, await nameOf(a.org))).error).toBeUndefined();
    expect((await workspaceRow(kept)).deletion_requested_at).toBeInstanceOf(Date);

    expect((await restore(a.org, owner, later(GRACE_DAYS - 1))).error).toBeUndefined();
    expect(await requestedOf(a.org)).toBeNull();
    expect(await workspaceRow(a.ws)).toEqual({ deletion_requested_at: null, archived_at: null });
    expect(await workspaceRow(kept)).toEqual({ deletion_requested_at: null, archived_at: before });
  });

  it("is refused after the grace and for anyone but the Owner", async () => {
    const a = await t.admin((client) => plantScene(client, "org-restore-late"));
    const owner = (
      await t.rows(
        "SELECT user_id FROM app.organization_members WHERE organization_id = $1 AND org_role = 'owner'",
        [a.org],
      )
    )[0]?.user_id as string;
    await ask(a.org, owner, await nameOf(a.org));
    expect((await restore(a.org, a.admin)).error?.code).toBe("42501");
    const late = await restore(a.org, owner, later(GRACE_DAYS + 1));
    expect([late.error?.code, late.error?.message]).toEqual(["SH409", "restore_organization: not_in_grace"]);
    expect(await requestedOf(a.org)).toBeInstanceOf(Date);
  });
});
