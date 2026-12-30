import { randomUUID } from "node:crypto";
import {
  EVENT_CATALOG,
  NOTIFYING_EVENT_TYPES,
  OUTBOX_EVENT_TYPES,
  SUBSCRIBABLE_EVENTS,
} from "@shoutory/core/events/catalog";
import { describe, expect, it } from "vitest";
import { approvalDb, LEDGER } from "../support/approval-db.js";

const eventEntry = (name: string) => EVENT_CATALOG.find((entry) => entry.name === name);

// The event behind each kind of notice a person can receive.
const NOTICE_KIND_EVENTS: Readonly<Record<string, string>> = {
  approval_requested: "approval.requested",
  agent_budget_request: "approval.requested",
  approval_progress: "approval.decided",
  approval_approved: "approval.decided",
  approval_rejected: "approval.decided",
  approval_changes_requested: "approval.decided",
  approval_undone: "approval.undone",
  approval_blocked: "approval.admission_blocked",
  approval_grant_revoked: "approval.grant_revoked",
  approval_invalidated: "approval.invalidated",
  approval_manifest_changed: "approval.manifest_changed",
  approval_withdrawn: "approval.withdrawn",
  approval_no_approver: "approval.no_eligible_approver",
  client_hold: "post.held_by_client",
  operation_failed: "operation.failed",
  operation_late_evidence: "operation.late_evidence",
  operation_missed: "operation.missed",
  needs_human: "operation.needs_human",
  unverified: "operation.unverified",
  token_expiry: "channel.token_expiring",
  reconnect_deadline: "channel.needs_reconnect",
  held_media: "media.held",
  drafts_day_30: "post.draft_aging",
  feed_failing: "feed.failing",
  target_failing: "notification_target.failing",
  webhook_disabled: "webhook.disabled",
  ai_key_failing: "ai.key_failing",
  channel_at_risk: "channel.at_risk",
  post_published: "post.published_notice",
  approval_reminder: "approval.reminder",
};

// The states an operation ends in, and the ones that wait for a person: what an endpoint may hear of an operation.
const ENDED = ["published", "failed", "cancelled", "missed", "superseded_after_unknown_outcome"];
const WAITING = ["needs_human", "unknown_external_state", "unverified"];

// The catalogue in code against what the database holds: the list an endpoint may subscribe to, the kinds of notice,
// the types the notice definer answers and the definers that write each event.
const t = approvalDb();

const column = async (sql: string): Promise<string[]> =>
  (await t.rows(sql)).map((row) => Object.values(row)[0] as string);

describe("the event catalogue and the database", () => {
  it("lists for subscription exactly the rows of webhook_event_types, each at its version", async () => {
    const stored = await t.rows("SELECT code, version FROM app.webhook_event_types ORDER BY code");
    expect(stored.map((row) => [row.code, row.version])).toEqual(
      [...SUBSCRIBABLE_EVENTS].sort().map((name) => [name, eventEntry(name)?.version]),
    );
  });

  it("maps every kind of notice, and only those, onto an entry", async () => {
    const kinds = await column("SELECT kind FROM app.notification_kind_groups ORDER BY kind");
    expect(Object.keys(NOTICE_KIND_EVENTS).sort()).toEqual(kinds);
    expect(Object.values(NOTICE_KIND_EVENTS).filter((name) => eventEntry(name) === undefined)).toEqual([]);
  });

  const fanOut = async (type: string) =>
    (
      await t.exec(
        LEDGER,
        "SELECT app.notification_fan_out($1, $2, $3, '{}'::jsonb)",
        [type, randomUUID(), randomUUID()],
        "worker",
      )
    ).error?.code;

  it.each(NOTIFYING_EVENT_TYPES)("the notice definer answers %s", async (type) => {
    expect(await fanOut(type)).not.toBe("22023");
  });

  it("the notice definer refuses every other type of the catalogue", async () => {
    for (const type of OUTBOX_EVENT_TYPES.filter((name) => !NOTIFYING_EVENT_TYPES.includes(name))) {
      expect(await fanOut(type), type).toBe("22023");
    }
  });
});

describe("the event catalogue and what writes it", () => {
  it("has one operation event for each state of the ledger, and an endpoint hears only of the ones that stop", async () => {
    // "none" is where an insert starts, not a state an operation is in.
    const states = await column(
      `SELECT s FROM (SELECT to_state AS s FROM app.ledger_transitions UNION SELECT from_state FROM app.ledger_transitions) x
        WHERE s <> 'none'`,
    );
    const operations = EVENT_CATALOG.filter((entry) => entry.group === "operation");
    // These two name an event and no state: an operation that starts, and evidence that arrives after it ended.
    const named = operations
      .map((entry) => entry.name.replace("operation.", ""))
      .filter((state) => !["admitted", "late_evidence"].includes(state));
    expect([...named].sort()).toEqual([...states].sort());
    expect(
      operations
        .filter((entry) => entry.subscribable)
        .map((entry) => entry.name)
        .sort(),
    ).toEqual([...ENDED, ...WAITING].map((state) => `operation.${state}`).sort());
  });

  it("has a definer that writes each event the outbox carries", async () => {
    const bodies = await column(
      `SELECT p.prosrc FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app' AND (p.prosrc ~* 'insert into app\\.outbox' OR p.proname IN ('post_events', 'outbox_operation_event'))`,
    );
    const states = (await column("SELECT DISTINCT to_state FROM app.ledger_transitions")).map(
      (state) => `operation.${state}`,
    );
    const written = (name: string) =>
      bodies.some((body) => body.includes(`'${name}'`)) ||
      (states.includes(name) && bodies.some((body) => body.includes("'operation.' ||")));
    expect(EVENT_CATALOG.filter((entry) => entry.outbox && !written(entry.name)).map((e) => e.name)).toEqual(
      [],
    );
  });
});
