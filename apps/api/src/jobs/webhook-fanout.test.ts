import { SUBSCRIBABLE_EVENTS } from "@shoutory/core/events/catalog";
import { describe, expect, it, vi } from "vitest";
import { addWebhookFanout } from "./webhook-fanout.js";

const event = (type: string) => ({
  id: "event-1",
  type,
  workspaceId: "workspace-1",
  payload: {},
  attempts: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
});

describe("the fan-out beside the handler a type already has", () => {
  it.each([
    ["the handler fails", true, false],
    ["the fan-out fails", false, true],
  ])("runs both and fails the row when %s", async (_case, handlerFails, fanoutFails) => {
    const run = (fails: boolean) =>
      vi.fn(async () => {
        if (fails) throw new Error("planted failure");
      });
    const handler = run(handlerFails);
    const fanout = run(fanoutFails);
    const made = addWebhookFanout({ "operation.published": handler }, fanout);
    const signal = new AbortController().signal;
    await expect(made["operation.published"]?.(event("operation.published"), signal)).rejects.toThrow(
      "planted failure",
    );
    expect([handler.mock.calls.length, fanout.mock.calls.length]).toEqual([1, 1]);
  });

  it("is added to every type an endpoint can list and to no other", async () => {
    const fanout = vi.fn(async () => undefined);
    const types = [...SUBSCRIBABLE_EVENTS, "operation.claimed", "export.requested"];
    const made = addWebhookFanout(
      Object.fromEntries(types.map((type) => [type, async () => undefined])),
      fanout,
    );
    for (const type of types) await made[type]?.(event(type), new AbortController().signal);
    expect(fanout.mock.calls).toHaveLength(SUBSCRIBABLE_EVENTS.length);
  });
});
