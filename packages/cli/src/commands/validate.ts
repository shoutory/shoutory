import { z } from "zod";
import type { Command, Context, Input } from "../command.js";
import { EXIT } from "../errors.js";
import { answerOf, send } from "../http.js";
import { DRAFT_OPTIONS, DRAFT_USAGE, draftSource } from "./draft-input.js";
import { signedInApi, workspaceOf } from "./signed-in.js";

const issue = z.looseObject({
  code: z.string(),
  field: z.string(),
  part_index: z.number().optional(),
  limit: z.number().optional(),
  actual: z.number().optional(),
  fix_hint: z.string(),
});
const verdict = z.object({
  data: z.looseObject({
    valid: z.boolean(),
    channels: z.array(z.looseObject({ channel_id: z.string(), valid: z.boolean(), issues: z.array(issue) })),
  }),
});

function said(channel: string, found: z.infer<typeof issue>): string {
  const part = found.part_index === undefined ? "" : `, part ${found.part_index + 1}`;
  const size = found.limit === undefined ? "" : `, ${found.actual ?? "?"} of ${found.limit}`;
  return `channel ${channel}: ${found.code} (${found.field}${part}${size}): ${found.fix_hint}`;
}

async function run(input: Input, context: Context) {
  const source = await draftSource(input);
  const api = await signedInApi(context);
  const workspace = await workspaceOf(input, api);
  const response = await send(api, {
    method: "POST",
    path: `/api/v1/workspaces/${workspace}/posts/validate`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(await source(api, workspace)),
  });
  const { data } = await answerOf(response, verdict, [api.token]);
  const lines = data.channels.flatMap((one) => one.issues.map((found) => said(one.channel_id, found)));
  return {
    json: data,
    lines: [data.valid ? "The draft is valid." : "The draft is not valid.", ...lines],
    ...(data.valid ? {} : { exit: EXIT.invalid }),
  };
}

export const postsValidate: Command = {
  name: "posts validate",
  usage: `posts validate ${DRAFT_USAGE} [--workspace <id>]`,
  options: DRAFT_OPTIONS,
  args: [],
  routes: [
    "GET /api/v1/workspaces/{workspace_id}/media/{media_id}",
    "POST /api/v1/workspaces/{workspace_id}/posts/validate",
  ],
  run,
};
