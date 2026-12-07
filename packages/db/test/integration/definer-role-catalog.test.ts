import { ADMIN_LACKS, PERMISSIONS } from "@shoutory/core/authz";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  cloneTemplate,
  readTestEnv,
  type TestDatabase,
  withAdminClient,
} from "../../src/testing/template.js";

const env = readTestEnv();

let db: TestDatabase;
let sources: { proname: string; prosrc: string }[] = [];
beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
  sources = await withAdminClient(env, db.name, async (client) => {
    const found = await client.query(
      `SELECT p.proname, p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'app' AND p.prokind = 'f' AND p.prolang IN (SELECT oid FROM pg_language WHERE lanname IN ('sql', 'plpgsql'))
       ORDER BY p.proname`,
    );
    return found.rows;
  });
});
afterAll(() => db.drop());

// The owner-only checks that name the key `owner`, and the helpers that define a rank, are the only places that may
// look at a role's key or weight; every other decision reads the role's codes.
const ALLOWED = new Set([
  // The one place a role key from the outside becomes a role (a built-in one or a live role of the workspace).
  "role_by_key",
  "role_weight",
  "tenancy_rank",
  "workspace_owner_guard",
  // Lists the workspaces that have no stored Owner, which is the same owner-only question as the guard's.
  "replay_ownerless_workspaces",
  "workspace_create",
  "owner_override_publish",
  "member_role_set",
  // An organization's roles are a closed list of three kept on the member row, not workspace roles with codes.
  "organization_invitation_create",
  // The group mapping targets the same closed list of organization roles.
  "sso_mapping_set",
  "sso_membership_apply",
]);

const WEIGHT_CALL = /\brole_weight\s*\(/i;
const KEY_COMPARE = /\.key\s*(?:=|<>|!=|NOT\s+IN\b|IN\b)\s*(?!\(?\s*'owner'\s*\)?(?:\s|;|\)|$))/i;
const KEY_SWITCH = /\.key\s+WHEN\b|CASE\s+(?:\w+\.)?key\s+WHEN\b/i;
const BUILTIN_FILTER = /\b(?:r|ro|roles)\.workspace_id\s+IS\s+NULL/i;
const ROLE_KEY_LIST = /\brole_key\s+(?:NOT\s+)?IN\s*\(/i;
const ROLE_KEY_LITERAL = /\brole_key\s*(?:=|<>|!=)\s*'(?!owner')/i;
const MY_ROLE_LIST = /\bmy_role\b[^;]*?\bIN\s*\(/i;
// A built-in key other than `owner` compared to anything that names a role or a key.
const BUILTIN_KEY_LITERAL =
  /(?:\brole\w*|\w*_role|\bkey)\s*(?:=|<>|!=|(?:NOT\s+)?IN)\s*\(?\s*'(?:admin|editor|approver|viewer)'|'(?:admin|editor|approver|viewer)'\s*(?:=|<>|!=)\s*\w*(?:role|key)/i;
const READS_ROLES = /\bapp\.roles\b/i;

function violations(source: string): string[] {
  const found: string[] = [];
  if (ROLE_KEY_LITERAL.test(source)) found.push("compares role_key to a literal");
  if (MY_ROLE_LIST.test(source)) found.push("tests my_role against a list");
  if (BUILTIN_KEY_LITERAL.test(source)) found.push("compares a role to a built-in key");
  if (WEIGHT_CALL.test(source)) found.push("calls role_weight");
  if (READS_ROLES.test(source) && KEY_COMPARE.test(source))
    found.push("compares roles.key to something but 'owner'");
  if (READS_ROLES.test(source) && KEY_SWITCH.test(source)) found.push("switches on roles.key");
  if (READS_ROLES.test(source) && BUILTIN_FILTER.test(source)) found.push("filters built-in roles");
  if (ROLE_KEY_LIST.test(source)) found.push("lists role keys");
  return found;
}

describe("the definers authorize by permission code, never by role name or weight", () => {
  it("no live function in schema app compares roles.key, calls role_weight or filters built-in roles outside the allowlist", () => {
    const offenders = sources
      .filter((row) => !ALLOWED.has(row.proname))
      .map((row) => ({ name: row.proname, found: violations(row.prosrc) }))
      .filter((row) => row.found.length > 0)
      .map((row) => `${row.name}: ${row.found.join(", ")}`);
    expect(offenders).toEqual([]);
  });

  it("the allowlisted functions exist, so the list cannot go stale", () => {
    const names = new Set(sources.map((row) => row.proname));
    expect([...ALLOWED].filter((name) => !names.has(name))).toEqual([]);
  });
});

// Rank 4 means settings.manage and nothing else: a rank-4 literal belongs only to a definer whose routes declare that
// code. Every other definer checks the code its route declares.
const RANK_FOUR = [
  /\btenancy_rank\s*\((?:[^()]|\([^()]*\))*\)\s*(?:>=|<|>)\s*4\b/i,
  /\btenancy_enter\s*\(\s*'[a-z_]+'\s*,[^;]*?\b4\b\s*(?:END\s*)?\)/i,
  /\bgreatest\s*\(\s*4\s*,/i,
];
const SETTINGS_MANAGE_DEFINERS = [
  "audit_retention_set",
  "deactivate_approval_policy",
  "invitation_create",
  "invitation_revoke",
  "member_remove",
  "member_role_set",
  "save_approval_policy",
  "workspace_archive",
  "workspace_avatar_set",
  "workspace_unarchive",
];

describe("the rank-4 literals", () => {
  it("appear in exactly the definers whose routes declare settings.manage", () => {
    const found = sources
      .filter((row) => !["role_weight", "tenancy_rank", "tenancy_enter"].includes(row.proname))
      .filter((row) => RANK_FOUR.some((pattern) => pattern.test(row.prosrc)))
      .map((row) => row.proname);
    expect([...new Set(found)].sort()).toEqual(SETTINGS_MANAGE_DEFINERS);
  });
});

describe("the code table and the core code list", () => {
  it("hold the same codes, and the owner-only flags are the codes the Admin lacks", async () => {
    const codes = await withAdminClient(
      env,
      db.name,
      async (client) =>
        (await client.query('SELECT code, owner_only FROM app.permission_codes ORDER BY code COLLATE "C"'))
          .rows,
    );
    expect(codes.map((row) => row.code)).toEqual([...PERMISSIONS].sort());
    expect(codes.filter((row) => row.owner_only).map((row) => row.code)).toEqual([...ADMIN_LACKS].sort());
  });
});

describe("the code table", () => {
  it("holds the closed code list with its tiers and the owner-only codes", async () => {
    const codes = await withAdminClient(
      env,
      db.name,
      async (client) =>
        (await client.query("SELECT code, tier, owner_only FROM app.permission_codes ORDER BY code")).rows,
    );
    const ownerOnly = codes.filter((row) => row.owner_only).map((row) => row.code);
    expect(ownerOnly).toEqual(["keys.auto_approve", "publish.override", "sso.manage", "workspace.danger"]);
    expect(codes.map((row) => row.code)).toEqual(
      expect.arrayContaining(["portal.manage", "share.manage", "audit.read", "settings.manage"]),
    );
    const tiers = Object.fromEntries(codes.map((row) => [row.code, row.tier]));
    expect(tiers).toMatchObject({
      "settings.manage": 4,
      "channels.manage": 1,
      "audit.read": 1,
      "portal.manage": 1,
      "share.manage": 1,
      "publish.resolve": 3,
      "posts.edit": 3,
      "approval.decide": 2,
      "posts.view": 1,
    });
  });
});
