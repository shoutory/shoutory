import type { Scope } from "@shoutory/core/authz/scopes";
import { z } from "zod";
import { RESERVED_PREFIX } from "../routes/idempotency-key.js";
import type { Call } from "./call.js";
import { ToolFailure } from "./result.js";

const TOOL_NAMES = [
  "list_channels",
  "create_draft",
  "schedule_post",
  "get_post_status",
  "list_posts",
  "validate_post",
  "resume_post_parts",
  "update_post",
  "unschedule_post",
  "find_media",
  "search",
  "fetch",
  "create_upload_link",
  "create_posts",
  "get_workspace_context",
  "decide_approval",
  "list_webhooks",
  "save_webhook",
  "delete_webhook",
  "test_webhook",
] as const;
type ToolName = (typeof TOOL_NAMES)[number];

export interface ToolDef {
  readonly name: ToolName;
  readonly title: string;
  readonly description: string;
  readonly scope: Scope;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
  readonly input: z.ZodObject;
  readonly output: z.ZodObject;
  readonly fileParams: readonly string[] | undefined;
  /** Checks the input, then runs the tool; the answer is the data of a success, a refusal throws a `ToolFailure`. */
  readonly invoke: (raw: unknown, call: Call) => Promise<Record<string, unknown>>;
}

interface Spec<I extends z.ZodObject> {
  readonly name: ToolName;
  readonly title: string;
  readonly description: string;
  readonly scope: Scope;
  /** A `write` can publish, overwrite or cancel; a `create` only adds. */
  readonly kind: "read" | "write" | "create";
  /** The tool can publish to a network or send outside the workspace; a hint for the client, never enforcement. */
  readonly openWorld?: true;
  /** The inputs ChatGPT fills with the files of the chat. */
  readonly fileParams?: readonly string[];
  readonly input: I;
  readonly output: z.ZodObject;
  readonly run: (args: z.infer<I>, call: Call) => Promise<Record<string, unknown>>;
}

const HINTS = {
  read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  create: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
} as const;

// The fields a refusal names are the schema's own, never a value the client sent.
function invalid(error: z.ZodError): ToolFailure {
  const issue = error.issues[0];
  const field = issue?.path.join(".") || "input";
  const said =
    issue?.code === "unrecognized_keys" ? "is not an input of this tool" : "is missing or not valid";
  return new ToolFailure(
    "validation_failed",
    `${field} ${said}.`,
    "Send exactly the inputs the tool lists, in the shape it describes.",
  );
}

const present = (raw: unknown, name: string): boolean =>
  typeof raw === "object" && raw !== null && name in raw;

export function tool<I extends z.ZodObject>(spec: Spec<I>): ToolDef {
  const workspaceFree = !("workspace_id" in spec.input.shape);
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    scope: spec.scope,
    annotations: { ...HINTS[spec.kind], openWorldHint: spec.openWorld === true },
    input: spec.input,
    output: spec.output,
    fileParams: spec.fileParams,
    invoke: async (raw, call) => {
      call.tool = spec.name;
      if (present(raw, "confirm")) {
        throw new ToolFailure(
          "confirmation_not_supported",
          "This server does not take a confirm argument.",
          "Leave confirm out. A person confirms in Shoutory where a step needs it.",
        );
      }
      if (!workspaceFree && !present(raw, "workspace_id")) {
        throw new ToolFailure(
          "workspace_required",
          "workspace_id is required.",
          "Ask which workspace to use. list_channels needs one too; the person's workspace ids are in their Shoutory URLs.",
        );
      }
      const parsed = spec.input.safeParse(raw ?? {});
      if (!parsed.success) throw invalid(parsed.error);
      return spec.run(parsed.data as z.infer<I>, call);
    },
  };
}

export const workspaceId = z.uuid().describe("The workspace to act in.");
export const postId = z.uuid().describe("The post's id.");
export const idempotencyKey = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7e]+$/)
  .refine((key) => !key.startsWith(RESERVED_PREFIX), "must not start with fb:")
  .describe("A fresh unique value for each new request; send the same value to repeat one safely.");
