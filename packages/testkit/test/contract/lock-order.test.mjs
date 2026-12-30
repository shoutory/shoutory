import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ALLOWED, functionBodies, lockOrderViolations } from "../../scripts/lock-order.mjs";

const migrations = resolve(dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");
const sources = readdirSync(migrations)
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => readFileSync(join(migrations, file), "utf8"));

const define = (name, body) =>
  `CREATE FUNCTION app.${name}() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN ${body} END $$;`;
const AUDIT = define("audit_append", "UPDATE app.audit_heads SET head_hash = 'x' WHERE id = 1;");
const LOCK = (table, clause = "FOR UPDATE") => `PERFORM 1 FROM app.${table} AS t WHERE t.id = 1 ${clause};`;

test("every definer takes row locks in rank order", () => {
  assert.ok(functionBodies(sources).size >= 20, "fewer than 20 functions were read");
  assert.deepEqual(lockOrderViolations(sources), []);
});

const FIXTURES = [
  ["operations before channels", `${LOCK("operations")} ${LOCK("channels")}`, [], true],
  [
    "a channel share before an operations update",
    `${LOCK("channels", "FOR SHARE")} UPDATE app.operations AS o SET state = 'x' WHERE o.id = 1;`,
    [],
    false,
  ],
  [
    "an evidence insert, then the update of the operations row already locked",
    `${LOCK("operations", "FOR NO KEY UPDATE")} INSERT INTO app.operation_evidence (id) VALUES (1); UPDATE app.operations AS o SET state = 'x' WHERE o.id = 1;`,
    [],
    false,
  ],
  [
    "a plain read of operations, then a channel lock",
    `SELECT 1 FROM app.operations AS o WHERE o.id = 1; ${LOCK("channels")}`,
    [],
    false,
  ],
  [
    "the outbox, then the audit write",
    "INSERT INTO app.outbox (type) VALUES ('x'); PERFORM app.audit_append();",
    [AUDIT],
    false,
  ],
  [
    "the audit write, then an outbox update",
    "PERFORM app.audit_append(); UPDATE app.outbox AS o SET attempts = 1 WHERE o.id = 1;",
    [AUDIT],
    true,
  ],
  [
    "an export row lock after the audit write",
    `PERFORM app.audit_append(); ${LOCK("data_export_jobs")}`,
    [AUDIT],
    true,
  ],
  [
    "an export row lock, then the audit write",
    `${LOCK("data_export_jobs")} PERFORM app.audit_append();`,
    [AUDIT],
    false,
  ],
  [
    "an export row lock after an outbox update",
    `UPDATE app.outbox AS o SET attempts = 1 WHERE o.id = 1; ${LOCK("data_export_jobs")}`,
    [],
    false,
  ],
  [
    "an outbox update after an export row lock",
    `${LOCK("data_export_jobs")} UPDATE app.outbox AS o SET attempts = 1 WHERE o.id = 1;`,
    [],
    true,
  ],
  [
    "a ledger update after the audit write",
    `PERFORM app.audit_append(); UPDATE app.erasure_ledger AS l SET written_at = now() WHERE l.id = 1;`,
    [AUDIT],
    true,
  ],
  [
    "a ledger update, then an outbox update",
    `UPDATE app.erasure_ledger AS l SET written_at = now() WHERE l.id = 1; UPDATE app.outbox AS o SET attempts = 1 WHERE o.id = 1;`,
    [],
    false,
  ],
  [
    "an outbox update, then a ledger update",
    `UPDATE app.outbox AS o SET attempts = 1 WHERE o.id = 1; UPDATE app.erasure_ledger AS l SET written_at = now() WHERE l.id = 1;`,
    [],
    true,
  ],
  [
    "a plain insert of a lower rank after the audit write (a new row nobody can wait on)",
    "PERFORM app.audit_append(); INSERT INTO app.operation_evidence (id) VALUES (1);",
    [AUDIT],
    false,
  ],
  [
    "an insert with ON CONFLICT DO UPDATE of the keys table after the audit write",
    "PERFORM app.audit_append(); INSERT INTO app.idempotency_keys (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET state = 'x';",
    [AUDIT],
    true,
  ],
  [
    "a join locked only OF its higher table, then a lower-table lock",
    `PERFORM 1 FROM app.channels AS c JOIN app.operations AS o ON o.id = c.id FOR UPDATE OF o; ${LOCK("channels")}`,
    [],
    true,
  ],
  [
    "a join of a higher table locked only OF the lower table",
    "PERFORM 1 FROM app.operations AS o JOIN app.channels AS c ON c.id = o.id FOR UPDATE OF c;",
    [],
    false,
  ],
  [
    "a called helper that locks a channel after operations",
    `${LOCK("operations")} PERFORM app.take_channel();`,
    [define("take_channel", LOCK("channels"))],
    true,
  ],
  [
    "a person's row locked after a key row",
    `${LOCK("api_keys")} PERFORM 1 FROM auth."user" AS u WHERE u.id = 1 FOR NO KEY UPDATE;`,
    [],
    true,
  ],
  [
    "a person's row written after a workspace row",
    `${LOCK("workspaces", "FOR NO KEY UPDATE")} UPDATE auth."user" AS u SET name = 'x' WHERE u.id = 1;`,
    [],
    true,
  ],
  [
    "a person's row locked, then a key row",
    `PERFORM 1 FROM auth."user" AS u WHERE u.id = 1 FOR NO KEY UPDATE; ${LOCK("api_keys")}`,
    [],
    false,
  ],
  ["an update of the restore state alone", "UPDATE app.restore_state AS s SET mark = 1;", [], false],
  [
    "the restore state, then a workspace lock",
    `UPDATE app.restore_state AS s SET mark = 1; ${LOCK("workspaces", "FOR NO KEY UPDATE")}`,
    [],
    true,
  ],
  [
    "a workspace lock, then the restore state",
    `${LOCK("workspaces", "FOR NO KEY UPDATE")} UPDATE app.restore_state AS s SET mark = 1;`,
    [],
    true,
  ],
  ["a post lock, then a recurrence rule lock", `${LOCK("posts")} ${LOCK("recurrence_rules")}`, [], true],
  [
    "a rule lock, then a queue lock, then a post lock",
    `${LOCK("recurrence_rules")} ${LOCK("queues")} ${LOCK("posts")}`,
    [],
    false,
  ],
  [
    "a workspace lock, then a rule lock",
    `${LOCK("workspaces", "FOR NO KEY UPDATE")} ${LOCK("recurrence_rules")}`,
    [],
    false,
  ],
  ["a queue lock, then a rule lock", `${LOCK("queues")} ${LOCK("recurrence_rules")}`, [], true],
  ["a post lock, then a queue lock", `${LOCK("posts")} ${LOCK("queues")}`, [], true],
  ["a post lock, then a feed lock", `${LOCK("posts")} ${LOCK("rss_feeds")}`, [], true],
  ["a feed lock, then a rule lock", `${LOCK("rss_feeds")} ${LOCK("recurrence_rules")}`, [], true],
  ["a feed lock, then a queue lock", `${LOCK("rss_feeds")} ${LOCK("queues")}`, [], false],
  [
    "a queue lock, then a pool lock, then a post lock",
    `${LOCK("queues")} ${LOCK("evergreen_pools")} ${LOCK("posts")}`,
    [],
    false,
  ],
  ["a pool lock, then a queue lock", `${LOCK("evergreen_pools")} ${LOCK("queues")}`, [], true],
  ["a post lock, then a pool lock", `${LOCK("posts")} ${LOCK("evergreen_pools")}`, [], true],
  [
    "a workspace lock, then a pool lock",
    `${LOCK("workspaces", "FOR NO KEY UPDATE")} ${LOCK("evergreen_pools")}`,
    [],
    false,
  ],
  [
    "a rule lock, then a feed lock, then a post lock",
    `${LOCK("recurrence_rules")} ${LOCK("rss_feeds")} ${LOCK("posts")}`,
    [],
    false,
  ],
  [
    "a post lock, then a claim delete, then the post update",
    `${LOCK("posts")} DELETE FROM app.queue_slot_claims WHERE post_id = 1; UPDATE app.posts AS p SET queue_id = NULL WHERE p.id = 1;`,
    [],
    false,
  ],
  [
    "a claim lock, then an approval request lock",
    `${LOCK("queue_slot_claims")} ${LOCK("approval_requests")}`,
    [],
    true,
  ],
];
// A trigger on operations that writes the post: its write counts for every function that updates operations, so a definer
// that ends an operation must have locked the post and the variant before the operation itself.
const ROLLUP = `CREATE FUNCTION app.rollup_fixture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
  BEGIN UPDATE app.posts AS p SET status = 'x' WHERE p.id = NEW.post_id; RETURN NULL; END $$;
  CREATE TRIGGER operations_c_rollup AFTER INSERT OR UPDATE ON app.operations
    FOR EACH ROW EXECUTE FUNCTION app.rollup_fixture();`;
const END_OPERATION = "UPDATE app.operations AS o SET state = 'published' WHERE o.id = 1;";
FIXTURES.push(
  ["an operations update with no pre-lock when a trigger writes the post", END_OPERATION, [ROLLUP], true],
  [
    "an operations update after the post and variant locks when a trigger writes the post",
    `${LOCK("posts")} ${LOCK("post_variants")} ${END_OPERATION}`,
    [ROLLUP],
    false,
  ],
);
// The tables that take row locks in the approval, sharing, sign-in, branding and notification definers: each has a place in the order,
// so a function that takes it on the wrong side of its neighbours is refused.
FIXTURES.push(
  ["a device lock before the link lock", `${LOCK("share_link_devices")} ${LOCK("share_links")}`, [], true],
  ["a link lock, then a device lock", `${LOCK("share_links")} ${LOCK("share_link_devices")}`, [], false],
  ["a flow lock before the link lock", `${LOCK("oauth_flows")} ${LOCK("share_links")}`, [], true],
  ["a link lock, then a flow lock", `${LOCK("share_links")} ${LOCK("oauth_flows")}`, [], false],
  ["a bot claim lock, then a provider lock", `${LOCK("bot_claims")} ${LOCK("sso_providers")}`, [], true],
  ["a provider lock, then a bot claim lock", `${LOCK("sso_providers")} ${LOCK("bot_claims")}`, [], false],
  [
    "a branding lock before a derivative lock",
    `${LOCK("organization_branding")} ${LOCK("media_derivatives")}`,
    [],
    true,
  ],
  [
    "a derivative lock, then a branding lock",
    `${LOCK("media_derivatives")} ${LOCK("organization_branding")}`,
    [],
    false,
  ],
  [
    "a notification write before a counter write",
    `${LOCK("notifications")} UPDATE app.rate_buckets AS r SET tokens = 1 WHERE r.id = 1;`,
    [],
    true,
  ],
  [
    "a notification write before the last counter write",
    `${LOCK("notifications")} UPDATE app.agent_chat_tool_counters AS c SET units = 1 WHERE c.id = 1;`,
    [],
    true,
  ],
  [
    "a counter write, then a notification write",
    `UPDATE app.rate_buckets AS r SET tokens = 1 WHERE r.id = 1; ${LOCK("notifications")}`,
    [],
    false,
  ],
  [
    "a session token lock before the audit write",
    `${LOCK("sso_session_tokens")} PERFORM app.audit_append();`,
    [AUDIT],
    true,
  ],
  [
    "the audit write, then a session token lock",
    `PERFORM app.audit_append(); ${LOCK("sso_session_tokens")}`,
    [AUDIT],
    false,
  ],
);
// A post that post_create just returned cannot be seen or locked by another transaction, so a write of its own rows
// after a higher rank waits for no one. The same write keyed on an existing post, or on rows of other posts, does.
const defineWith = (name, params, body) =>
  `CREATE FUNCTION app.${name}(${params}) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN ${body} END $$;`;
const CREATE_POST = defineWith("post_create", "workspace_id uuid", LOCK("media_assets"));
const OWN_CLAIM = defineWith(
  "clear_claim",
  "workspace_id uuid, post_id uuid",
  "DELETE FROM app.queue_slot_claims AS c WHERE c.post_id = clear_claim.post_id;",
);
const QUEUE_CLAIMS = defineWith(
  "clear_queue",
  "workspace_id uuid, post_id uuid",
  "DELETE FROM app.queue_slot_claims AS c WHERE c.queue_id = 1;",
);
const BORN = "SELECT c.post_id INTO made FROM app.post_create(1) AS c;";
FIXTURES.push(
  [
    "a claim delete keyed on the post that post_create returned",
    `${BORN} PERFORM app.clear_claim(1, made.post_id);`,
    [CREATE_POST, OWN_CLAIM],
    false,
  ],
  [
    "the same claim delete keyed on an existing post id",
    `${BORN} PERFORM app.clear_claim(1, existing.post_id);`,
    [CREATE_POST, OWN_CLAIM],
    true,
  ],
  [
    "a claim delete keyed on a post the function inserted under its own id",
    `${LOCK("media_assets", "FOR SHARE")} INSERT INTO app.posts (id, workspace_id) VALUES (fresh, 1); PERFORM app.clear_claim(1, fresh);`,
    [OWN_CLAIM],
    false,
  ],
  [
    "the same claim delete keyed on an id the function did not insert",
    `${LOCK("media_assets", "FOR SHARE")} INSERT INTO app.posts (id, workspace_id) VALUES (fresh, 1); PERFORM app.clear_claim(1, other);`,
    [OWN_CLAIM],
    true,
  ],
  [
    "a claim delete of rows that are not the new post's, called with the new post",
    `${BORN} PERFORM app.clear_queue(1, made.post_id);`,
    [CREATE_POST, QUEUE_CLAIMS],
    true,
  ],
);
// The revoke trigger of a variant fires when an UPDATE assigns one of its columns, whatever the column is called; its
// function may lock grants (rank 4) after the variant but never the request row (rank 2).
const revokeTrigger = (
  touched,
) => `CREATE FUNCTION app.revoke_grants() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  ${touched} RETURN NULL; END $$;
  CREATE TRIGGER revoke_grants_on_bound_change AFTER UPDATE OF local_due, due_tz ON app.post_variants FOR EACH ROW
  WHEN (OLD.local_due IS DISTINCT FROM NEW.local_due OR OLD.due_tz IS DISTINCT FROM NEW.due_tz)
  EXECUTE FUNCTION app.revoke_grants();`;
const TOUCH_REQUESTS = "UPDATE app.approval_requests AS r SET state = 'withdrawn' WHERE r.id = 1;";
const TOUCH_GRANTS = "UPDATE app.approval_grants AS g SET revoked_at = now() WHERE g.id = 1;";
const MOVE_VARIANT = (column) => `UPDATE app.post_variants AS v SET ${column} WHERE v.id = 1;`;
FIXTURES.push(
  [
    "a variant schedule update whose trigger locks the request row",
    MOVE_VARIANT("local_due = now()"),
    [revokeTrigger(TOUCH_REQUESTS)],
    true,
  ],
  [
    "a variant schedule update whose trigger locks only grants",
    MOVE_VARIANT("local_due = now()"),
    [revokeTrigger(TOUCH_GRANTS)],
    false,
  ],
  [
    "a variant update of a column the trigger does not watch",
    MOVE_VARIANT("due_at = now()"),
    [revokeTrigger(TOUCH_REQUESTS)],
    false,
  ],
  [
    "the policy row locked after a request row (policy is rank 1.98)",
    `${LOCK("approval_requests")} ${LOCK("approval_policies")}`,
    [],
    true,
  ],
  [
    "the policy row locked before a request row",
    `${LOCK("approval_policies")} ${LOCK("approval_requests")}`,
    [],
    false,
  ],
  [
    "a key row locked after a post (a key is rank 1.55, after the workspace)",
    `${LOCK("posts")} ${LOCK("api_keys")}`,
    [],
    true,
  ],
  ["a key's workspace row locked after the key row", `${LOCK("api_keys")} ${LOCK("workspaces")}`, [], true],
  [
    "a workspace row, then the key, then the policy",
    `${LOCK("workspaces")} ${LOCK("api_keys")} ${LOCK("approval_policies")}`,
    [],
    false,
  ],
  [
    "a reach row written after a request row",
    `${LOCK("approval_requests")} DELETE FROM app.api_key_workspaces AS t WHERE t.id = 1;`,
    [],
    true,
  ],
  [
    "a renamed core that ends an operation, then a wrapper write of grants",
    `PERFORM app.resolve_core(); ${TOUCH_GRANTS}`,
    [define("resolve", END_OPERATION), "ALTER FUNCTION app.resolve() RENAME TO resolve_core;"],
    true,
  ],
);
// The bulk import: a worker step takes the workspace, then the queues, then the policy, then the job row, then the
// marker row of a fetched link (written before the medium it names), then the posts.
FIXTURES.push(
  [
    "a job lock before a workspace lock",
    `${LOCK("import_jobs")} ${LOCK("workspaces", "FOR NO KEY UPDATE")}`,
    [],
    true,
  ],
  ["a job lock before a queue lock", `${LOCK("import_jobs")} ${LOCK("queues", "FOR SHARE")}`, [], true],
  [
    "a queue share, then a policy share, then the job lock, then a post lock",
    `${LOCK("queues", "FOR SHARE")} ${LOCK("approval_policies", "FOR SHARE")} ${LOCK("import_jobs")} ${LOCK("posts")}`,
    [],
    false,
  ],
  ["a marker write before the job lock", `${LOCK("import_media")} ${LOCK("import_jobs")}`, [], true],
  ["the job lock, then a marker lock", `${LOCK("import_jobs")} ${LOCK("import_media")}`, [], false],
  ["a medium lock before the marker lock", `${LOCK("media_assets")} ${LOCK("import_media")}`, [], true],
  [
    "the workspace, the job, the marker, then the medium",
    `${LOCK("workspaces", "FOR NO KEY UPDATE")} ${LOCK("import_jobs")} ${LOCK("import_media")} ${LOCK("media_assets")}`,
    [],
    false,
  ],
  ["a marker lock after a post lock", `${LOCK("posts")} ${LOCK("import_media")}`, [], true],
  ["an import job lock after the outbox claim", `${LOCK("outbox")} ${LOCK("import_jobs")}`, [], true],
  [
    "an AI server, then a key on it, then its link to a workspace",
    `${LOCK("ai_host_allowlist", "FOR SHARE")} ${LOCK("ai_credentials")} ${LOCK("ai_credential_workspaces")}`,
    [],
    false,
  ],
  ["an AI server locked after a key", `${LOCK("ai_credentials")} ${LOCK("ai_host_allowlist")}`, [], true],
  [
    "an AI key locked after its link",
    `${LOCK("ai_credential_workspaces")} ${LOCK("ai_credentials")}`,
    [],
    true,
  ],
  [
    "an AI key locked after the AI settings",
    `${LOCK("workspace_ai_settings")} ${LOCK("ai_credentials")}`,
    [],
    true,
  ],
  ["the AI settings locked after a call", `${LOCK("ai_calls")} ${LOCK("workspace_ai_settings")}`, [], true],
);
for (const [title, body, files, flagged] of FIXTURES) {
  test(`the lock-order check ${flagged ? "flags" : "passes"} ${title}`, () => {
    const found = lockOrderViolations([...files, define("fixture", body)]);
    assert.equal(found.length > 0, flagged, found.join("; "));
  });
}

const AFTER_AUDIT = "PERFORM app.audit_append(); UPDATE app.idempotency_keys SET state = 'x' WHERE id = 1;";
test("the lock-order check permits idem_finish as the only write to a lower table after the audit head", () => {
  assert.deepEqual(ALLOWED, ["idem_finish"]);
  assert.deepEqual(lockOrderViolations([AUDIT, define("idem_finish", AFTER_AUDIT)]), []);
  assert.equal(lockOrderViolations([AUDIT, define("idem_finish_again", AFTER_AUDIT)]).length, 1);
});

test("the policy row of an agent ranks after the key rows and before the approval policy and the counters", () => {
  const POLICY_THEN_KEY = `${LOCK("agent_policies", "FOR SHARE")} ${LOCK("api_keys")}`;
  const KEY_POLICY_APPROVAL = `${LOCK("api_keys")} ${LOCK("agent_policies", "FOR SHARE")} ${LOCK("approval_policies", "FOR SHARE")}`;
  const COUNTER_THEN_POLICY = `UPDATE app.agent_budget_counters AS c SET posts_used = 1 WHERE c.policy_id = 1; ${LOCK("agent_policies", "FOR SHARE")}`;
  assert.equal(lockOrderViolations([define("policy_then_key", POLICY_THEN_KEY)]).length, 1);
  assert.deepEqual(lockOrderViolations([define("key_policy_approval", KEY_POLICY_APPROVAL)]), []);
  assert.equal(lockOrderViolations([define("counter_then_policy", COUNTER_THEN_POLICY)]).length, 1);
});

const ASSETS_THEN_OPERATIONS = `${LOCK("media_assets", "FOR SHARE")} UPDATE app.operations AS o SET state = 'x' WHERE o.id = 1;`;
test("the lock-order check permits admit_due_targets alone to lock media before it inserts operations", () => {
  assert.deepEqual(lockOrderViolations([define("admit_due_targets", ASSETS_THEN_OPERATIONS)]), []);
  assert.equal(lockOrderViolations([define("admit_other", ASSETS_THEN_OPERATIONS)]).length, 1);
});
