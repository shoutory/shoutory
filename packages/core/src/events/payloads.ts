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
