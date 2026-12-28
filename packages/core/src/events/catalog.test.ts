import { describe, expect, it } from "vitest";
import { allowedPayload, EVENT_CATALOG, NOTIFYING_EVENT_TYPES, SUBSCRIBABLE_EVENTS } from "./catalog.js";
import { webhookTestEnvelope, webhookTestEnvelopeSchema } from "./payloads.js";

const entryOf = (name: string) => EVENT_CATALOG.find((entry) => entry.name === name);
const ON_THE_ATTENTION_LIST = [
  "approval.nobody_can_decide",
  "approval.waiting_overdue",
  "channel.needs_reconnect",
  "channel.token_expiring",
  "post.needs_a_person",
  "queue.day_empty",
];

describe("the event catalogue", () => {
  it("names each event once and never a wildcard", () => {
    const names = EVENT_CATALOG.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((name) => name.includes("*") || name === "")).toEqual([]);
  });
  it("lists the attention events as the entries that feed the attention list", () => {
    const fed = EVENT_CATALOG.filter((entry) => entry.feeds.includes("attention")).map((entry) => entry.name);
    expect([...fed].sort()).toEqual(ON_THE_ATTENTION_LIST);
  });

  it("keeps the events nothing writes out of the subscribable list and out of the outbox", () => {
    const computed = EVENT_CATALOG.filter((entry) => !entry.outbox).map((entry) => entry.name);
    expect(computed.sort()).toEqual(
      [
        "approval.waiting_overdue",
        "approval.nobody_can_decide",
        "channel.token_expiring",
        "post.needs_a_person",
        "queue.day_empty",
        "media.held",
        "post.draft_aging",
        "feed.failing",
        "notification_target.failing",
        "channel.at_risk",
        "post.published_notice",
        "approval.reminder",
      ].sort(),
    );
    for (const name of computed) expect(SUBSCRIBABLE_EVENTS).not.toContain(name);
  });

  it("makes channel.needs_reconnect both subscribable and an attention item", () => {
    expect(entryOf("channel.needs_reconnect")).toMatchObject({ subscribable: true, outbox: true });
  });

  it("keeps the test event off the catalogue", () => {
    expect(entryOf("webhook.test")).toBeUndefined();
  });

  it.each(["operation.failed", "operation.missed", "post.edit_failed", "post.delete_failed"])(
    "tells people of %s",
    (name) => expect(NOTIFYING_EVENT_TYPES).toContain(name),
  );

  it("lets no payload field carry a token, a secret, a password or an access-granting link", () => {
    const forbidden = /token|secret|password|url|link|signed/i;
    for (const entry of EVENT_CATALOG)
      expect(entry.fields.filter((field) => forbidden.test(field))).toEqual([]);
  });

  it("cuts a payload down to the fields of its entry", () => {
    const cut = allowedPayload("operation.failed", {
      operation_id: "o1",
      access_token: "x",
      url_signed: "y",
    });
    expect(cut).toEqual({ operation_id: "o1" });
  });
});

describe("the payload of a post event", () => {
  it.each([
    ["post.edit_published", true],
    ["post.edit_failed", true],
    ["post.deleted", true],
    ["post.delete_failed", true],
    ["post.created", false],
    ["post.scheduled", false],
  ])("%s carries the fields of the operation behind it: %s", (name, carries) => {
    const fields = { kind: "edit", from: "dispatching", to: "published" };
    expect(allowedPayload(name, fields)).toEqual(carries ? fields : {});
  });
});

describe("the signed sample", () => {
  it("is an envelope of type webhook.test with no sequence", () => {
    const envelope = webhookTestEnvelope({
      id: "018f0000-0000-7000-8000-000000000001",
      workspaceId: "018f0000-0000-7000-8000-000000000002",
      endpointId: "018f0000-0000-7000-8000-000000000003",
      createdAt: new Date("2026-12-22T10:00:00Z"),
    });
    expect(webhookTestEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(Object.keys(envelope)).not.toContain("sequence");
    expect(webhookTestEnvelopeSchema.safeParse({ ...envelope, sequence: 1 }).success).toBe(false);
  });
});
