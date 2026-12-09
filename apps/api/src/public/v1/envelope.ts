import { errorCodeSchema } from "@shoutory/core/errors";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import type { AppEnv } from "../../routes/define-route.js";

// What a refusal may carry: the value types of RefusalDetails, and nothing else.
const settingIssue = z.strictObject({ variant: z.number().int(), key: z.string(), reason: z.string() });
const blockingOperation = z.strictObject({
  kind: z.literal("operation"),
  id: z.string(),
  post_id: z.string(),
  channel_name: z.string(),
  state: z.string(),
});
const detailValue = z.union([
  z.string(),
  z.boolean(),
  z.array(z.string()),
  z.array(settingIssue),
  z.array(blockingOperation),
]);

/** The one shape of every error answer of the public API. */
export const errorEnvelope = z.object({
  error: z.object({
    code: errorCodeSchema,
    message: z.string(),
    details: z.record(z.string(), detailValue).optional(),
    requestId: z.string(),
  }),
});

export const dataEnvelope = <T extends z.ZodType>(output: T) => z.object({ data: output });

// Only the schema's own keys and the issue kinds reach the log; a value never does, so a row that fails its schema
// leaks nothing through its own error.
function issuesOf(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".")}:${issue.code}`).join(", ");
}

/**
 * The answer of a publicApi route: the handler's result parsed with the route's output schema, which drops every key
 * the schema does not name. A result that does not fit is a defect, answered as the closed internal_error with no cause.
 */
export function publicAnswer(
  c: Context<AppEnv>,
  route: string,
  output: z.ZodType,
  status: ContentfulStatusCode,
  result: unknown,
): Response {
  if (result instanceof Response)
    throw new Refusal("internal_error", `${route} answered with a raw response`);
  const parsed = output.safeParse(result);
  if (!parsed.success) {
    throw new Refusal(
      "internal_error",
      `${route} answered outside its output schema (${issuesOf(parsed.error)})`,
    );
  }
  return c.json({ data: parsed.data }, status);
}
