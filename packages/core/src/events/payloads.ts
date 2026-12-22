import { z } from "zod";

// The signed sample an endpoint can ask for. It has no sequence because no delivery of it is ever counted.
export const webhookTestEnvelopeSchema = z.strictObject({
  id: z.uuid(),
  type: z.literal("webhook.test"),
  version: z.literal(1),
  created_at: z.iso.datetime(),
  workspace_id: z.uuid(),
  data: z.record(z.string(), z.unknown()),
});
export type WebhookTestEnvelope = z.infer<typeof webhookTestEnvelopeSchema>;

// The body of one delivery. The id is the event's, the same on every attempt; the sequence counts per endpoint.
export const webhookEnvelopeSchema = z.strictObject({
  id: z.uuid(),
  type: z.string(),
  version: z.number().int().positive(),
  created_at: z.iso.datetime(),
  workspace_id: z.uuid(),
  sequence: z.number().int().positive(),
  data: z.record(z.string(), z.unknown()),
});
export type WebhookEnvelope = z.infer<typeof webhookEnvelopeSchema>;

export function webhookTestEnvelope(input: {
  readonly id: string;
  readonly workspaceId: string;
  readonly endpointId: string;
  readonly createdAt: Date;
}): WebhookTestEnvelope {
  return {
    id: input.id,
    type: "webhook.test",
    version: 1,
    created_at: input.createdAt.toISOString(),
    workspace_id: input.workspaceId,
    data: { endpoint_id: input.endpointId },
  };
}
