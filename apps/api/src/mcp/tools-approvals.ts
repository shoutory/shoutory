import { decideInput } from "@shoutory/core/approval/view-model";
import { z } from "zod";
import { dataOf } from "./result.js";
import { idempotencyKey, type ToolDef, tool, workspaceId } from "./tool.js";

const decideApproval = tool({
  name: "decide_approval",
  openWorld: true,
  findWith: "Find the request with list_posts or get_post_status.",
  title: "Decide an approval request",
  description:
    "Approves a post that waits for approval, asks for changes, or rejects it, as the person who holds this connection. Show the person the post and its request first and ask what they decide; never decide on your own. Not for a post you wrote and the person has not seen, not for a request over the daily budget (an admin decides those in Shoutory), and not to publish a post.",
  scope: "approvals:decide",
  kind: "write",
  input: z.strictObject({
    workspace_id: workspaceId,
    idempotency_key: idempotencyKey,
    request_id: z.uuid().describe("The approval request's id."),
    decision: decideInput.shape.decision,
    note: z.string().min(1).max(2000).optional().describe("Required to ask for changes or to reject."),
  }),
  output: z.object({ outcome: z.string(), request_state: z.string(), next_step: z.string() }),
  run: async (args, call) => {
    const workspace = args.workspace_id.toLowerCase();
    const key = await call.keyFor(workspace);
    call.need(key, "approvals:decide");
    const answer = dataOf(
      await call.rest(key, {
        method: "POST",
        path: `/api/v1/workspaces/${workspace}/approval-requests/${args.request_id.toLowerCase()}/decide`,
        body: { decision: args.decision, ...(args.note === undefined ? {} : { note: args.note }) },
        idempotencyKey: args.idempotency_key,
      }),
    );
    return {
      outcome: String(answer.outcome),
      request_state: String(answer.request_state),
      next_step:
        answer.outcome === "recorded"
          ? "The decision is recorded; the request waits for more approvers."
          : "The request is decided; nothing more to do for it.",
    };
  },
});

export const APPROVAL_TOOLS: readonly ToolDef[] = [decideApproval];
