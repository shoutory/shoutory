// A database function that answers something is not called with its answer dropped unless this file says why. A dropped
// `false` or NULL is how a refusal gets lost. The functions are read from the live catalogue, so the definition checked is
// the one in force.
//
// What is found: a call to a function of schema `app` that returns neither void nor a trigger, in a `PERFORM` statement,
// wherever its value is not handed to a call or a condition. Not found: `SELECT ... INTO` a variable nobody reads, a row
// read in part, an answer read and then ignored, `EXECUTE`, a built-in function that answers (the try form of an advisory lock), a
// call passed as an argument (`coalesce`), a `SELECT` that is not last in a SQL function, a `BEGIN ATOMIC` body, `CALL`
// with INOUT arguments, and calls from TypeScript.
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { cloneTemplate, readTestEnv, type TestDatabase } from "../../src/testing/template.js";

// Functions that refuse by raising, or only take a lock: why the answer can go is the same at every caller.
const BY_FUNCTION: Record<string, string> = {
  agent_decider: "raises when the agent's key or grant is not live here, or lacks the scope",
  ai_settings_caller: "raises when the caller may not manage the workspace's settings",
  approval_lock_held: "called for its lock; the answer is the locked ids, never a refusal",
  approval_lock_open: "called for its lock; the answer is the locked ids, never a refusal",
  instance_admin_enter: "raises when the caller is not an instance admin",
  permission_enter:
    "raises when the permission is not held or the workspace is archived; `need` is never NULL",
  portal_lock_grant: "raises when the portal grant does not hold",
  tenancy_enter: "raises when the rank is not held or the workspace is archived; `need` is never NULL",
  webhook_caller: "raises when the caller may not manage webhooks",
};

// Everything else, as `caller > function`, with the number of calls: one more call is judged again.
const units = (why: string): [number, string] => [1, `${why}, so no unpaid channel is left to act on`];
const submitted: [number, string] = [
  1,
  "asked for `publish`: NULL means no new request is needed and the states are set; a refusal raises",
];
const budgetAsk: [number, string] = [
  1,
  "called without sent channels, so always NULL; it moves the states itself",
];
// The other callers of these grants close the agent's open approval requests; these three do not.
const fault: [number, string] = [
  1,
  "known fault, not safe: the grants end here, but the agent's approval requests stay open",
];
const BY_CALL: Record<string, [calls: number, why: string]> = {
  "account_handover > revoke_member_oauth_grants": fault,
  "admin_link_spend > account_handover": [
    1,
    "false is a confirmed account, which goes on, or a suspended or leaving one, which the row count stops",
  ],
  "admit_due_targets > ledger_insert_follow_up": [2, "the refusal is written as missed; nothing to wake"],
  "agent_close_channels > approval_submit": submitted,
  "allocate_queue_slot > post_schedule": [1, "a held post raises; the outcome is computed again after it"],
  "approval_deactivate_apply > agent_budget_ask": budgetAsk,
  "approval_finalize > ledger_admit_target": [2, "it writes the outbox itself and the tick wakes it"],
  "approval_undo > agent_budget_ask": budgetAsk,
  "approval_undo > agent_units_sync": units("the budget is asked right after"),
  "approval_variants_to_draft > agent_budget_ask": budgetAsk,
  "commit_import > approval_submit": submitted,
  "credential_put > channel_health_record": [1, "it writes everything itself; the flag is not needed"],
  "decide_budget_request > agent_budget_ask": budgetAsk,
  "decide_budget_request > agent_units_sync": units("the budget is asked right after"),
  "decide_budget_request > approval_submit": submitted,
  "erase_subject > revoke_member_oauth_grants": [1, "the tokens end inside it; requests are closed here"],
  "evergreen_fill_apply > approval_submit": submitted,
  "notification_delivery_mark > notice_create": [1, "false means the person was already told"],
  "operation_transition > ledger_add_evidence": [1, "only the new id; bad input raises"],
  "operation_transition > ledger_apply_part_proof": [1, "it cancels and records what it stops itself"],
  "operations_budget > agent_units_sync": units("units are only given back"),
  "portal_hold > agent_units_sync": [1, "each agent takes back the unit it had, over the cap too"],
  "post_apply_draft > post_guard_variant": [1, "with a dropped variant it raises or answers false"],
  "post_bulk_discard > agent_units_sync": units("the post is deleted"),
  "post_discard > agent_units_sync": units("the post is deleted"),
  "post_discard > post_cancel_sends": [1, "raises if a send began; the whole post is then deleted"],
  "post_schedule_apply > agent_units_sync": units("the budget is asked after, or a person wrote the post"),
  "post_undiscard > agent_units_sync": units("the budget was asked before, or the post goes to draft"),
  "post_unschedule > agent_budget_ask": budgetAsk,
  "post_unschedule > approval_resubmit": [1, "it writes its own state; the refusal is handled after it"],
  "post_unschedule > post_cancel_sends": [1, "raises if a send began; every picked channel is then a draft"],
  "recurrence_expand_apply > approval_submit": submitted,
  "resolve_operation > approval_resubmit": [
    1,
    "known fault, not safe: a missed post that was edited has no version to ask for, so it waits with no request",
  ],
  "resolve_operation_core > ledger_apply_part_proof": [1, "it cancels and records what it stops itself"],
  "restore_access_contact > portal_contact_set": [
    1,
    "a disable revokes inside; a contact missing from the copy has no access",
  ],
  "restore_access_handover > revoke_member_oauth_grants": fault,
  "restore_access_leave > revoke_member_oauth_grants": [
    1,
    "the tokens end inside it; requests are closed here",
  ],
  "restore_access_org_leave > revoke_member_oauth_grants": fault,
  "rss_item_schedule > approval_submit": submitted,
};

// Words that may stand before an opening bracket that is no argument list.
const NOT_A_CALL = new RegExp(
  "^(perform|select|from|where|and|or|not|when|then|else|case|in|exists|on|join|lateral|having" +
    "|values|as|materialized|union|intersect|except|all|distinct)$",
  "i",
);

// What a pass from the left can meet that is not code, and a quoted name, which is.
const MARK =
  /--[^\n]*|\/\*|\$(?:[a-z_]\w*)?\$|"(?:[^"]|"")*"|(?<![\w$])e'(?:''|\\[\s\S]|[^'\\])*'|'(?:[^']|'')*'/gi;

/** Where the block comment opened just before `from` ends; PostgreSQL lets them nest. */
function commentEnd(body: string, from: number): number {
  let depth = 1;
  for (const { 0: mark, index } of body.slice(from).matchAll(/\/\*|\*\//g)) {
    depth += mark === "/*" ? 1 : -1;
    if (depth === 0) return from + index + mark.length;
  }
  return body.length;
}

/** Where what `mark` opens ends, for a mark that ends at `from`. */
function markEnd(body: string, mark: string, from: number): number {
  if (mark === "/*") return commentEnd(body, from);
  if (!mark.startsWith("$")) return from;
  const close = body.indexOf(mark, from);
  return close < 0 ? body.length : close + mark.length;
}

/**
 * `body` with each comment a space and each string empty. One pass from the left, so a comment mark inside a string
 * starts no comment, and a quote inside a comment starts no string.
 */
function codeOf(body: string): string {
  const marks = new RegExp(MARK);
  let code = "";
  let from = 0;
  for (let found = marks.exec(body); found; found = marks.exec(body)) {
    const [mark] = found;
    const comment = mark === "/*" || mark.startsWith("-");
    code += body.slice(from, found.index) + (comment ? " " : mark.startsWith('"') ? mark : "''");
    from = marks.lastIndex = markEnd(body, mark, marks.lastIndex);
  }
  return code + body.slice(from);
}

/** Whether a call's argument list is still open at `at`. */
function argument(statement: string, at: number): boolean {
  const open: boolean[] = [];
  for (const { 0: bracket, index } of statement.slice(0, at).matchAll(/[()]/g)) {
    const word = /([a-z_]\w*|")\s*$/i.exec(statement.slice(0, index))?.[1];
    if (bracket === "(") open.push(Boolean(word) && !NOT_A_CALL.test(word ?? ""));
    else open.pop();
  }
  return open.includes(true);
}

/** What follows the argument list that opens just before `from`. */
function after(statement: string, from: number): string {
  let level = 1;
  let end = from;
  for (; end < statement.length && level > 0; end++) {
    if (statement[end] === "(") level++;
    else if (statement[end] === ")") level--;
  }
  return statement.slice(end);
}

/** Whether the value of the call that starts at `at` goes into another call or a condition. */
function used(statement: string, at: number, open: number): boolean {
  return (
    argument(statement, at) ||
    /(\b(where|and|or|not|on|having|when)|[=<>+*/|-])\s*$/i.test(statement.slice(0, at)) ||
    /^\s*([=<>!+*/|-]|is\b|in\b)/i.test(after(statement, open))
  );
}

// A call, with or without its schema, each name quoted or not.
const CALL = /(?:(?:\b([a-z_]\w*)|"([^"]+)")\.)?(?:\b([a-z_]\w*)|"([^"]+)")\s*\(/gi;

/** The functions of `answering` whose answer `body` drops, once for each call. */
function droppedCalls(body: string, answering: Set<string>): string[] {
  return [...codeOf(body).matchAll(/\bPERFORM\b([^;]*)/gi)].flatMap(([, statement = ""]) =>
    [...statement.matchAll(CALL)].flatMap((call) => {
      // An unquoted name is folded to lower case, a quoted one is taken as written.
      const schema = call[2] ?? call[1]?.toLowerCase();
      const name = call[4] ?? call[3]?.toLowerCase() ?? "";
      if (!answering.has(name) || (schema && schema !== "app")) return [];
      return used(statement, call.index, call.index + call[0].length) ? [] : [name];
    }),
  );
}

type Sites = Map<string, number>;

/** Every dropped answer in the database, as `caller > function` with its number of calls. */
async function droppedIn(pool: Pool): Promise<Sites> {
  const functions = await pool.query<{ name: string; body: string; returns: string }>(
    `SELECT p.proname AS name, p.prosrc AS body, p.prorettype::regtype::text AS returns
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
     WHERE n.nspname = 'app' AND p.prokind IN ('f', 'p') AND l.lanname IN ('plpgsql', 'sql')`,
  );
  const answering = new Set(
    functions.rows
      .filter((row) => !/^(void|trigger|event_trigger)$/.test(row.returns))
      .map((row) => row.name),
  );
  const sites: Sites = new Map();
  for (const { name, body } of functions.rows) {
    for (const callee of droppedCalls(body, answering)) {
      const site = `${name} > ${callee}`;
      sites.set(site, (sites.get(site) ?? 0) + 1);
    }
  }
  return sites;
}

/** What differs between the calls found and the two lists. */
function problems(sites: Sites, byFunction = BY_FUNCTION, byCall = BY_CALL): string[] {
  const callee = (site: string) => site.split(" > ")[1] ?? "";
  const found: string[] = [];
  for (const [site, calls] of sites) {
    if (Object.hasOwn(byFunction, callee(site))) continue;
    const listed = byCall[site]?.[0] ?? 0;
    if (calls !== listed) found.push(`${site}: ${calls} call(s) drop the answer, ${listed} listed`);
  }
  for (const site of Object.keys(byCall))
    if (!sites.has(site)) found.push(`${site}: listed, but no call drops it`);
  const dropped = new Set([...sites.keys()].map(callee));
  for (const name of Object.keys(byFunction))
    if (!dropped.has(name)) found.push(`${name}: listed, but no call drops it`);
  return found.sort();
}

// Statements that drop the answer of `app.planted_no()`, and statements that only look as if they did.
const DROPPED: Record<string, string> = {
  plain: "PERFORM app.planted_no();",
  bare: "PERFORM planted_no();",
  from: "PERFORM 1 FROM app.planted_no();",
  row: "PERFORM (app.planted_no()).planted_no;",
  case: "PERFORM CASE WHEN true THEN app.planted_no() END;",
  // A comment mark inside a string starts no comment.
  dashes: "v := '--'; PERFORM app.planted_no();",
  slash: "v := 'a/*'; PERFORM app.planted_no(); v := '*/';",
  escaped: "v := E'\\'--'; PERFORM app.planted_no();",
  dollar: "v := $q$ ' -- $q$; PERFORM app.planted_no();",
  upper: "PERFORM APP.Planted_No();",
  named: 'PERFORM "app"."planted_no"();',
  values: "PERFORM 1 FROM (VALUES (app.planted_no())) AS t;",
  with: "PERFORM 1 FROM (WITH x AS (SELECT app.planted_no()) SELECT 1 FROM x) AS t;",
  union: "PERFORM 1 UNION (SELECT app.planted_no()::int);",
  distinct: "PERFORM DISTINCT (app.planted_no()).planted_no;",
};
const KEPT: Record<string, string> = {
  argument: "PERFORM pg_sleep(app.planted_no()::int);",
  condition: "PERFORM 1 WHERE app.planted_no();",
  compared: "PERFORM app.planted_no() = true;",
  tested: "IF app.planted_no() THEN NULL; END IF;",
  quoted: "PERFORM length('app.planted_no()'); -- PERFORM app.planted_no();",
  nested: "/* a /* b */ PERFORM app.planted_no(); */ NULL;",
};

const env = readTestEnv();
let db: TestDatabase;

beforeAll(async () => {
  db = await cloneTemplate(env, inject("shoutoryTemplate"));
});
afterAll(() => db.drop());

describe("no function's answer is thrown away unjudged", () => {
  it("every dropped answer in the database is listed with its reason, and nothing listed is gone", async () => {
    expect(problems(await droppedIn(db.pool("owner")))).toEqual([]);
  });

  it("a call that leaves something behind is listed as a known fault, never as safe", () => {
    const faults = Object.keys(BY_CALL).filter((site) =>
      BY_CALL[site]?.[1].startsWith("known fault, not safe:"),
    );
    expect(faults.sort()).toEqual([
      "account_handover > revoke_member_oauth_grants",
      "resolve_operation > approval_resubmit",
      "restore_access_handover > revoke_member_oauth_grants",
      "restore_access_org_leave > revoke_member_oauth_grants",
    ]);
  });

  it("a second call in a listed pair, and a listed entry that is gone, are named", () => {
    const sites: Sites = new Map([
      ["a > f", 2],
      ["a > guard", 3],
    ]);
    const guards = { guard: "it raises", gone_guard: "it raises" };
    const calls: typeof BY_CALL = { "a > f": [1, "why"], "b > g": [1, "why"] };
    expect(problems(sites, guards, calls)).toEqual([
      "a > f: 2 call(s) drop the answer, 1 listed",
      "b > g: listed, but no call drops it",
      "gone_guard: listed, but no call drops it",
    ]);
  });

  it("a dropped false is found in each form a statement can take, and a used answer is not", async () => {
    const owner = db.pool("owner");
    await owner.query("CREATE FUNCTION app.planted_no() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$");
    for (const [form, statement] of Object.entries({ ...DROPPED, ...KEPT })) {
      const name = `planted_${form}`;
      await owner.query(
        // The statement ends its own line, so a comment in it does not swallow `END`.
        `CREATE FUNCTION app.${name}() RETURNS void LANGUAGE plpgsql
         AS $f$ DECLARE v text; BEGIN ${statement}\nEND $f$`,
      );
    }
    const planted = [...(await droppedIn(owner)).keys()].filter((site) => site.startsWith("planted_"));
    expect(planted.sort()).toEqual(
      Object.keys(DROPPED)
        .map((form) => `planted_${form} > planted_no`)
        .sort(),
    );
  });
});
