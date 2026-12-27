import type { Scope } from "@shoutory/core/authz/scopes";
import { z } from "zod";
import { RESERVED_PREFIX } from "../http/idempotency-key.js";
import { faultOf } from "../http/input-fault.js";
import type { Call } from "./call.js";
import { notFound, said, ToolFailure, UNNAMED_NEXT } from "./result.js";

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
  /** For a write with no idempotency key: the tool that shows whether it was done. */
  readonly shownBy: string | undefined;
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
  /** For a write that takes an id: what to call to find it, said when the id is not there. */
  readonly findWith?: string;
  readonly shownBy?: string;
  readonly run: (args: z.infer<I>, call: Call) => Promise<Record<string, unknown>>;
}

async function naming(findWith: string | undefined, run: () => Promise<Record<string, unknown>>) {
  try {
    return await run();
  } catch (error) {
    const unnamed = error instanceof ToolFailure && error.nextStep === UNNAMED_NEXT;
    throw unnamed && findWith !== undefined ? notFound(findWith) : error;
  }
}

const HINTS = {
  read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  create: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
} as const;

// A rule we wrote ourselves says its own sentence; the field it is on stands before it.
function faultLine(error: z.ZodError, raw: unknown): string {
  const fault = faultOf(error, raw);
  const issue = error.issues[0];
  if (!fault || !issue) return "input is not valid.";
  if (issue.code === "custom" && issue.message !== "Invalid input") {
    const at = issue.path.length === 0 ? "" : `${fault.field}: `;
    return `${at}${issue.message.replace(/\.$/, "")} (${fault.rule}).`;
  }
  if (fault.rule !== "unknown_field") return `${fault.field} is missing or not valid (${fault.rule}).`;
  const where = fault.field === "input" ? "The input" : fault.field;
  return `${where} has a field this tool does not list (${fault.rule}).`;
}

function invalid(error: z.ZodError, raw: unknown): ToolFailure {
  return new ToolFailure(
    "validation_failed",
    faultLine(error, raw),
    "Send exactly the inputs the tool lists, in the shape it describes.",
  );
}

const present = (raw: unknown, name: string): boolean =>
  typeof raw === "object" && raw !== null && name in raw;

export function tool<I extends z.ZodObject>(spec: Spec<I>): ToolDef {
  // A tool that works with none named says so by taking an input without one.
  const named = spec.input.shape.workspace_id;
  const workspaceFree = named === undefined || z.safeParse(named, undefined).success;
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    scope: spec.scope,
    annotations: { ...HINTS[spec.kind], openWorldHint: spec.openWorld === true },
    input: spec.input,
    output: spec.output,
    fileParams: spec.fileParams,
    shownBy: spec.shownBy,
    invoke: async (raw, call) => {
      call.tool = spec.name;
      if (present(raw, "confirm")) {
        throw said("confirmation_not_supported", "confirmation_not_supported");
      }
      if (!workspaceFree && !present(raw, "workspace_id")) {
        throw said("workspace_required", "workspace_required");
      }
      const parsed = spec.input.safeParse(raw ?? {});
      if (!parsed.success) throw invalid(parsed.error, raw ?? {});
      return naming(spec.findWith, () => spec.run(parsed.data as z.infer<I>, call));
    },
  };
}

export const workspaceId = z.uuid().describe("The workspace to act in.");
export const postId = z.uuid().describe("The post's id.");
export const pageCursor = z.string().min(1).max(512).optional().describe("A next_cursor of the last page.");
export const idempotencyKey = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7e]+$/)
  .refine((key) => !key.startsWith(RESERVED_PREFIX), "must not start with fb:")
  .describe(
    "A fresh unique value for each new request, best a new UUID; send the same value to repeat one safely.",
  );
