// A plain SELECT and a plain INSERT are no lock event: a new row cannot be locked by anyone before it commits. Not
// modelled: the order of rows within one rank, and the key-share lock a foreign-key check takes on a parent.

// The counters of rank 9 keep the order in which this list has them, so each has its own fraction.
const COUNTERS = [
  "rate_buckets",
  "provider_quota_ledger",
  "usage_reservations",
  "ai_calls",
  "ai_workspace_counters",
  "agent_budget_counters",
  "agent_chat_tool_counters",
];
export const RANKS = new Map([
  // The number and the hold of a restored copy: see ALONE.
  ["restore_state", 1],
  // A person's own row, before anything of theirs and before any organization of theirs.
  ["user", 1],
  ...["organizations", "workspaces"].map((table) => [table, 1.5]),
  // The claim of a bot is taken before anything else of a connect, and a challenge after the credentials it ends with.
  // A key is created, revoked and reassigned under the workspace rows it reaches; its reach rows follow it.
  ...["api_keys", "api_key_workspaces", "oauth_workspace_grants"].map((table) => [table, 1.55]),
  // The policy of an agent is saved under the key it belongs to; only the decision on a budget request holds it shared.
  ["agent_policies", 1.56],
  // The row of one writing request: held first by whoever takes it, starts its call or writes its answer.
  ["ai_generations", 1.565],
  // A customer's model server, then the keys that use it, then the workspaces an organization key serves.
  ["ai_host_allowlist", 1.57],
  ["ai_credentials", 1.58],
  ["ai_credential_workspaces", 1.59],
  // What was told about a refused key is written after the key and its grant are held.
  ["ai_key_notices", 1.592],
  // A start of a call holds the workspace's AI settings after its key, and counts under that lock.
  ["workspace_ai_settings", 1.595],
  ["sso_providers", 1.6],
  ["bot_claims", 1.7],
  ["recurrence_rules", 1.8],
  // The feed row guards recording, failure, pause and delete against each other before any post or variant is touched.
  ["rss_feeds", 1.85],
  ["queues", 1.9],
  // The fill takes the queue, then the pool, then the posts it makes; a pool save, delete and item change take the pool alone.
  ["evergreen_pools", 1.95],
  // Save, deactivate and the issue and revoke of a scope grant lock the policy before any request; every caller that
  // reaches submit or decides a step holds it shared first.
  ["approval_policies", 1.98],
  // Issue and revoke lock the contact, then its grants; a portal decision or comment holds its grant shared.
  ["portal_contacts", 1.985],
  ["portal_grants", 1.99],
  // A preview is consumed, commented and revoked by one conditional update or one row lock; the audit head follows.
  ["share_links", 1.995],
  // A device row is written only under its link row; a spent flow follows the link that owns it.
  ["share_link_devices", 1.996],
  ["oauth_flows", 1.997],
  ["approval_requests", 2],
  // The job row guards cancel, validate and commit against each other before any post or label is touched.
  ["import_jobs", 2.5],
  // A link's marker follows the job row it belongs to and is written only under that row.
  ["import_media", 2.6],
  // A queue slot claim is written only while its post row is held, one claim per post, like a variant under its post.
  ...["post_variants", "reply_targets", "moderation_targets", "posts", "queue_slot_claims"].map((table) => [
    table,
    3,
  ]),
  // Saved text and ideas: a save takes the workspace row for its cap, then its own row; a convert holds the post first.
  ...["snippets", "hashtag_groups", "templates", "ideas", "idea_posts"].map((table) => [table, 3.5]),
  ...["utm_presets", "link_shortener_configs", "short_links"].map((table) => [table, 3.5]),
  // A suggestion is applied under its post's lock, and its comment is locked next, before the new version is written.
  ["content_comments", 3.2],
  ["approval_grants", 4],
  ["channels", 5],
  ["mention_cache", 5.5],
  ["operations", 6],
  ...["operation_attempts", "operation_media", "operation_evidence", "operation_resolutions"].map((table) => [
    table,
    7,
  ]),
  ...["media_assets", "media_derivatives", "media_uploads"].map((table) => [table, 7.5]),
  // A branding save locks the logo asset first, then its own row.
  ["organization_branding", 7.6],
  ["channel_credentials", 8],
  ["connect_challenges", 8.5],
  // All four sit between the credentials and the first counter. A failed delivery locks its target (the failure count
  // and the episode), then its delivery row, and only then writes the Admin notice; the fan-out writes deliveries, reads
  // preferences, then writes notifications; the digest claim locks the member's runs.
  ["notification_targets", 8.7],
  ["webhook_endpoints", 8.75],
  ["notification_deliveries", 8.8],
  ["notification_preferences", 8.85],
  ["digest_runs", 8.9],
  ...COUNTERS.map((table, at) => [table, 9 + at / 10]),
  // What a copy of the server reports about itself: each row is written alone, in a transaction of its own.
  ["worker_heartbeats", 9.65],
  ["copy_minutes", 9.66],
  // The totals a purge keeps: added in key order, by a transaction that then removes rows of its own workspace alone.
  ["removed_totals", 9.68],
  // A bell row is written after every ledger, channel and counter row its event touched.
  ["notifications", 9.7],
  // The erasure ledger row is written, then the outbox row that copies it out of the backups, then the audit head.
  ["erasure_ledger", 9.95],
  ...["idempotency_keys", "outbox", "webhook_deliveries", "webhook_endpoint_sequences"].map((table) => [
    table,
    10,
  ]),
  // A data export job is claimed, ended and removed alone, after the outbox and before the audit head.
  ["data_export_jobs", 10.4],
  // An export request is taken after the outbox and before the audit head: the row of the one export in flight.
  ["audit_exports", 10.5],
  ["audit_heads", 11],
  // A sign-in token is spent after the audit row of its sign-in, and nothing is waited on after it.
  ["sso_session_tokens", 11.5],
]);

// The one function that may write a rank-10 row after the audit head (rank 11): its single-row update of its own request
// key, which no other transaction can hold. No other name is ever added.
export const ALLOWED = ["idem_finish"];

// The one function that takes the media rows of a whole batch (rank 7.5, shared, ascending id) before the operation
// rows it inserts (ranks 6 and 7): no writer of a medium holds an operation row when it locks the medium.
export const ASSETS_FIRST = ["admit_due_targets"];

// Locked in a transaction of its own: a function that touches one of these takes no other ranked row.
export const ALONE = ["restore_state"];

const CALL_DEPTH = 4;
const FUNCTION =
  /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:\w+\.)?(\w+)\s*\([\s\S]*?\bAS\s+(\$\w*\$)([\s\S]*?)\2/gi;
const LOCKING = /\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)\b/i;
// A table name may be quoted, as auth."user" has to be.
const WRITES = [
  /\bUPDATE\s+(?:ONLY\s+)?(?:\w+\.)?"?(\w+)"?\s+(?:(?:AS\s+)?\w+\s+)?SET\b/g,
  /\bDELETE\s+FROM\s+(?:ONLY\s+)?(?:\w+\.)?"?(\w+)"?/g,
];

const RENAME = /ALTER\s+FUNCTION\s+(?:\w+\.)?(\w+)\s*\([^)]*\)\s+RENAME\s+TO\s+(\w+)/gi;

// A later definition of a function replaces an earlier one, and a rename moves the body to its new name, so the
// function a wrapper later takes the old name from is still checked.
export function functionBodies(files) {
  const bodies = new Map();
  for (const file of files) {
    const steps = [
      ...[...file.matchAll(FUNCTION)].map((m) => [m.index, () => bodies.set(m[1].toLowerCase(), m[3])]),
      ...[...file.matchAll(RENAME)].map((m) => [m.index, () => renamed(bodies, m[1], m[2])]),
    ].sort((a, b) => a[0] - b[0]);
    for (const [, apply] of steps) apply();
  }
  return bodies;
}

function renamed(bodies, from, to) {
  const body = bodies.get(from.toLowerCase());
  if (body === undefined) return;
  bodies.set(to.toLowerCase(), body);
  bodies.delete(from.toLowerCase());
}

// Both keep the length of the text, so a position in one is a position in the other.
const withoutComments = (body) => body.replace(/--[^\n]*/g, (found) => " ".repeat(found.length));
const withoutText = (body) =>
  withoutComments(body).replace(/'(?:[^']|'')*'/g, (found) => `''${" ".repeat(found.length - 2)}`);

// `literals` null means the trigger has no WHEN and fires on every change; `columns` is the UPDATE OF list, or null when
// the trigger watches the state. A trigger's writes happen inside the statement that fires it.
const TRIGGER =
  /CREATE\s+TRIGGER\s+\w+\s+(?:AFTER|BEFORE)\s([\s\S]*?)\sON\s+(?:\w+\.)?(\w+)\s+(?:FOR\s+EACH\s+ROW\s*)?(?:WHEN\s*\(([\s\S]*?)\)\s*)?EXECUTE\s+(?:FUNCTION|PROCEDURE)\s+(?:\w+\.)?(\w+)\s*\(/gi;
// Only a trigger that watches UPDATE can fire on the UPDATE of a function; one on DELETE or INSERT alone cannot.
export function triggersOf(files) {
  const found = new Map();
  for (const file of files) {
    for (const [, events, table, when, fn] of withoutComments(file).matchAll(TRIGGER)) {
      if (!/\bUPDATE\b/i.test(events)) continue;
      const literals = when === undefined ? null : [...when.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
      const listed = /\bUPDATE\s+OF\s+([\w\s,]+?)(?:\s+OR\s|$)/i.exec(events)?.[1];
      const columns = listed ? listed.split(",").map((column) => column.trim().toLowerCase()) : null;
      found.set(table.toLowerCase(), [
        ...(found.get(table.toLowerCase()) ?? []),
        { fn: fn.toLowerCase(), literals, columns },
      ]);
    }
  }
  return found;
}

// Whether an UPDATE of a table with triggers can fire one: it assigns `state` (a column of that name, not a suffix of
// another) and either assigns something that is not a literal, or a literal the WHEN of a trigger names (any literal when
// a trigger has no WHEN). An update that never assigns a state fires none of the triggers that watch the state.
function firesTrigger(setClause, trigger) {
  if (trigger.columns)
    return trigger.columns.some((column) => new RegExp(`\\b${column}\\s*=`, "i").test(setClause));
  const assigned = /\bstate\s*=\s*([\s\S]*?)(?:,\s*[a-z_]+\s*=|$)/i.exec(setClause);
  if (!assigned) return false;
  const literals = [...assigned[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  return (
    literals.length === 0 || trigger.literals === null || literals.some((l) => trigger.literals.includes(l))
  );
}

function triggerCalls(text, raw, match, triggerMap) {
  const triggers = triggerMap.get(match[1].toLowerCase());
  if (!triggers) return [];
  const from = match.index + match[0].length;
  const to = text.slice(from).search(/\bWHERE\b|\bFROM\b|\bRETURNING\b|;|$/i);
  const setClause = raw.slice(from, from + to);
  return triggers
    .filter((trigger) => firesTrigger(setClause, trigger))
    .map(({ fn }) => [match.index, fn, "call"]);
}

function writes(text, raw, triggerMap) {
  const found = [];
  for (const pattern of WRITES) {
    for (const match of text.matchAll(pattern)) {
      found.push([match.index, match[1].toLowerCase(), "write", text.slice(match.index).split(";", 1)[0]]);
      if (pattern === WRITES[0]) found.push(...triggerCalls(text, raw, match, triggerMap));
    }
  }
  return found;
}

// `FOR UPDATE OF a, b` locks only the rows of those aliases; without OF every table the statement reads is locked.
const LOCKED_OF = new RegExp(`${LOCKING.source}\\s+OF\\s+(\\w+(?:\\s*,\\s*\\w+)*)`, "i");
function lockedTables(statement) {
  const of = LOCKED_OF.exec(statement);
  const only = of ? new Set(of[1].split(",").map((alias) => alias.trim().toLowerCase())) : null;
  return [...statement.matchAll(/\b(?:FROM|JOIN)\s+(?:\w+\.)?"?(\w+)"?(?:\s+(?:AS\s+)?(\w+))?/gi)]
    .filter((match) => !only || only.has(match[1].toLowerCase()) || only.has(match[2]?.toLowerCase()))
    .map((match) => match[1].toLowerCase());
}

function events(body, names, triggerMap) {
  const text = withoutText(body);
  const found = writes(text, withoutComments(body), triggerMap);
  let from = 0;
  for (const statement of text.split(";")) {
    // An insert that can meet an existing row (ON CONFLICT) waits on it and may update it, so it is an event.
    const insert = /\bINSERT\s+INTO\s+(?:\w+\.)?"?(\w+)"?/i.exec(statement);
    if (insert && /\bON\s+CONFLICT\b/i.test(statement))
      found.push([from + insert.index, insert[1].toLowerCase()]);
    const lock = LOCKING.exec(statement);
    if (lock) for (const table of lockedTables(statement)) found.push([from + lock.index, table]);
    from += statement.length + 1;
  }
  for (const match of text.matchAll(/\b(?:\w+\.)?(\w+)\s*\(/g)) {
    if (names.has(match[1].toLowerCase())) {
      const args = argumentsAfter(text, match.index + match[0].length);
      found.push([match.index, match[1].toLowerCase(), "call", args]);
    }
  }
  return found.sort((a, b) => a[0] - b[0]);
}

// The text between the parenthesis that opens a call (just before `from`) and the one that closes it.
function argumentsAfter(text, from) {
  let depth = 1;
  for (let at = from; at < text.length; at += 1) {
    if (text[at] === "(") depth += 1;
    if (text[at] === ")") depth -= 1;
    if (depth === 0) return text.slice(from, at);
  }
  return text.slice(from);
}

function splitArguments(args) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < args.length; at += 1) {
    if (args[at] === "(" || args[at] === "[") depth += 1;
    else if (args[at] === ")" || args[at] === "]") depth -= 1;
    else if (args[at] === "," && depth === 0) {
      parts.push(args.slice(start, at));
      start = at + 1;
    }
  }
  return [...parts, args.slice(start)];
}

// The parameter names of each function, the latest definition winning like the bodies.
const SIGNATURE =
  /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:\w+\.)?(\w+)\s*\(([\s\S]*?)\)\s*(?:RETURNS|LANGUAGE|AS)\b/gi;
function signaturesOf(files) {
  const found = new Map();
  for (const file of files) {
    for (const [, name, params] of file.matchAll(SIGNATURE)) {
      const names = splitArguments(params).map(
        (param) => /^\s*(?:(?:IN|OUT|INOUT|VARIADIC)\s+)?(\w+)/i.exec(param)?.[1]?.toLowerCase() ?? "",
      );
      found.set(name.toLowerCase(), params.trim() === "" ? [] : names);
    }
  }
  return found;
}

// A post that `post_create` returned into a variable earlier in the same function is not committed yet: no other
// transaction can see or lock its rows. A write that only touches rows of that post is therefore no lock wait, whatever
// it has locked before. The post is passed on only as the argument of the callee's `post_id` parameter. A function that
// inserts the post row itself under an id it holds in a variable has made the post the same way.
function bornVariables(text) {
  const created = /\bINTO\s+(\w+)\s+FROM\s+(?:\w+\.)?post_create\s*\(/gi;
  const inserted = /\bINSERT\s+INTO\s+(?:\w+\.)?posts\s*\([^)]*\)\s*VALUES\s*\(\s*(\w+)\s*,/gi;
  return [
    ...[...text.matchAll(created)].map((match) => [match[1], match.index, `${match[1]}\\.post_id`]),
    ...[...text.matchAll(inserted)].map((match) => [match[1], match.index, match[1]]),
  ];
}

function passesNewPost(caller, born, fresh, call, sigs) {
  const [at, target, , args] = call;
  const position = sigs.get(target)?.indexOf("post_id") ?? -1;
  const argument = position < 0 ? undefined : splitArguments(args ?? "")[position]?.trim();
  if (argument === undefined) return false;
  if (fresh && new RegExp(`^${caller}\\.post_id$`, "i").test(argument)) return true;
  return born.some(([, from, shape]) => from < at && new RegExp(`^${shape}$`, "i").test(argument));
}

function touches(name, context, seen = [], depth = 0, fresh = false) {
  if (depth > CALL_DEPTH || seen.includes(name)) return [];
  const body = context.bodies.get(name);
  const born = bornVariables(withoutText(body));
  return events(body, context.bodies, context.triggers).flatMap((event) => {
    const [, target, kind, statement] = event;
    if (kind === "call") {
      const next = passesNewPost(name, born, fresh, event, context.signatures);
      return touches(target, context, [...seen, name], depth + 1, next);
    }
    if (!RANKS.has(target)) return [];
    const ownRows = new RegExp(`\\b${name}\\.post_id\\b`, "i");
    return [
      {
        table: target,
        exempt: fresh && kind === "write" && RANKS.get(target) === 3 && ownRows.test(statement),
      },
    ];
  });
}

function sharedAlone(name, touched) {
  const alone = touched.find(({ table }) => ALONE.includes(table));
  if (!alone || touched.every(({ table }) => table === alone.table)) return [];
  return [`${name}: ${alone.table} is locked beside another row`];
}

function allowedMove(name, rank, topRank) {
  return (
    (ALLOWED.includes(name) && rank === 10 && topRank === 11) ||
    (ASSETS_FIRST.includes(name) && rank >= 6 && rank <= 7 && topRank === 7.5)
  );
}

export function lockOrderViolations(files) {
  const bodies = functionBodies(files);
  const context = { bodies, triggers: triggersOf(files), signatures: signaturesOf(files) };
  const found = [];
  for (const name of bodies.keys()) {
    const held = new Set();
    let top = "";
    const touched = touches(name, context);
    found.push(...sharedAlone(name, touched));
    for (const { table, exempt: ownPost } of touched) {
      const rank = RANKS.get(table);
      const late = top && rank < RANKS.get(top) && !held.has(table);
      if (late && !ownPost && !allowedMove(name, rank, RANKS.get(top)))
        found.push(`${name}: ${table} (rank ${rank}) after ${top} (rank ${RANKS.get(top)})`);
      held.add(table);
      if (!ownPost && (!top || rank > RANKS.get(top))) top = table;
    }
  }
  return found;
}
