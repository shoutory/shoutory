import { errorCodeSchema } from "@shoutory/core/errors";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { Refusal } from "../../errors/refusal.js";
import type { AppEnv } from "../../http/define-route.js";
import { INPUT_RULES } from "../../http/input-fault.js";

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
    next_step: z.string().describe("What to do about it, in English."),
    fix_url: z.string().nullable().describe("The page of this installation that mends it, or null."),
    details: z
      .record(z.string(), detailValue)
      .optional()
      .describe(
        `What is known about the failure, such as a reason. A validation_failed on an input gives target (the part of the request), field (the path of the first fault) and rule, one of ${INPUT_RULES.join(", ")}.`,
      ),
    requestId: z.string(),
  }),
});

export const dataEnvelope = <T extends z.ZodType>(output: T) => z.object({ data: output });

/** The rows of one page of a list, how to position each, and anything the page says besides its rows. */
export class PageResult {
  constructor(
    readonly rows: readonly Record<string, unknown>[],
    readonly limit: number,
    readonly positionOf: (row: Record<string, unknown>) => { createdAt?: string; id: string },
    readonly meta: Record<string, unknown> = {},
  ) {}
}

/** The list envelope: each row parsed with the item schema, and the cursor of the last row when the page is full. */
export function pageBody<T extends Record<string, unknown>>(
  item: z.ZodType,
  rows: readonly T[],
  limit: number,
  positionOf: (row: T) => { createdAt?: string; id: string },
  seal: (position: { createdAt?: string; id: string }) => string,
  meta: Record<string, unknown> = {},
) {
  const data = rows.map((found) => {
    const parsed = item.safeParse(found);
    if (!parsed.success) {
      throw new Refusal(
        "internal_error",
        `a list row answered outside its output schema (${issuesOf(parsed.error)})`,
      );
    }
    return parsed.data;
  });
  const last = rows[rows.length - 1];
  const next = rows.length === limit && last ? seal(positionOf(last)) : null;
  return { data, meta: { ...meta, next_cursor: next } };
}

/** A handler's answer when its status depends on what it did: 204 carries no body, any other status carries the data. */
export class Answered {
  constructor(
    readonly status: 200 | 201 | 202 | 204,
    readonly data?: unknown,
  ) {}
}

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
