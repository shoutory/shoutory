import { z } from "zod";
import type { Command, Context, Input } from "../command.js";
import { CliError, EXIT } from "../errors.js";
import { type Api, answerOf, IN_POSTS, send, sendWrite } from "../http.js";
import { confirmed, mayConfirm } from "./confirm.js";
import { idOf, signedInApi, workspaceOf } from "./signed-in.js";

const PUBLISH = { verb: "publish", done: "published" } as const;

const variant = z.looseObject({
  channel_id: z.string(),
  locale: z.string().nullable(),
  text: z.string(),
  parts: z.array(z.looseObject({ kind: z.string(), text: z.string() })),
  settings: z.record(z.string(), z.unknown()).default({}),
  media: z.array(z.looseObject({ media_id: z.string(), alt_text: z.string().nullish() })),
  card: z.looseObject({ uri: z.string(), title: z.string() }).optional(),
});
const shown = z.object({
  data: z.looseObject({ state: z.string(), variants: z.array(variant) }),
});

/** Everything of one channel that goes out. */
function variantLines({ channel_id, locale, text, parts, settings, media, card }: z.infer<typeof variant>) {
  const language = locale === null ? "" : ` (${locale})`;
  const files = media.map((one) => one.media_id);
  return [
    `channel ${channel_id}${language}: ${text}`,
    ...parts.map((part) => `  ${part.kind}: ${part.text}`),
    ...(Object.keys(settings).length === 0 ? [] : [`  settings: ${JSON.stringify(settings)}`]),
    ...(files.length === 0 ? [] : [`  ${files.length} file(s): ${files.join(", ")}`]),
    ...media.flatMap((one) => (one.alt_text ? [`  alt text of ${one.media_id}: ${one.alt_text}`] : [])),
    ...(card === undefined ? [] : [`  link card: ${card.title} (${card.uri})`]),
  ];
}

/** The post as it stands, with the version it was read at. */
async function standing(api: Api & { token: string }, path: string) {
  const response = await send(api, { method: "GET", path });
  const { data } = await answerOf(response, shown, [api.token]);
  const version = response.headers.get("etag");
  if (version === null) throw new CliError(EXIT.other, "the server did not name the version of the post");
  return { ...data, version };
}

const published = z.object({
  data: z.looseObject({
    post_id: z.string(),
    outcome: z.enum(["scheduled", "needs_approval"]),
    warnings: z.array(z.looseObject({ count: z.number() })).optional(),
  }),
});

function outcomeLines({ post_id, outcome, warnings }: z.infer<typeof published>["data"]): string[] {
  const links = (warnings ?? []).reduce((sum, one) => sum + one.count, 0);
  const said =
    outcome === "needs_approval"
      ? `Post ${post_id} waits for approval; it is not published.`
      : `Post ${post_id} is queued to publish; it is not published yet. See shoutory-cli posts status ${post_id}.`;
  return links === 0 ? [said] : [said, `${links} link(s) could not be shortened and go out as written.`];
}

async function runPublish(input: Input, context: Context) {
  const id = idOf(input.args[0], "the post");
  mayConfirm(input, context, PUBLISH);
  const api = await signedInApi(context);
  const path = `/api/v1/workspaces/${await workspaceOf(input, api)}/posts/${id}`;
  const post = await standing(api, path);
  if (input.flags.yes !== true) {
    for (const line of post.variants.flatMap(variantLines)) context.say(line);
  }
  await confirmed(input, context, id, PUBLISH);
  // The version shown goes with it, so nothing goes out that was not seen.
  const headers = { "content-type": "application/json", "if-match": post.version };
  const request = { method: "POST", path: `${path}/publish`, headers, body: "{}" };
  const response = await sendWrite(api, request, { sleep: context.sleep, look: IN_POSTS });
  const { data } = await answerOf(response, published, [api.token]);
  return { json: data, lines: outcomeLines(data) };
}

const unscheduled = z.object({ data: z.looseObject({ post_id: z.string(), state: z.string() }) });

async function runUnschedule(input: Input, context: Context) {
  const id = idOf(input.args[0], "the post");
  const api = await signedInApi(context);
  const request = {
    method: "POST",
    path: `/api/v1/workspaces/${await workspaceOf(input, api)}/posts/${id}/unschedule`,
    headers: { "content-type": "application/json" },
    body: "{}",
  };
  const response = await sendWrite(api, request, { sleep: context.sleep, look: IN_POSTS });
  const { data } = await answerOf(response, unscheduled, [api.token]);
  return { json: data, lines: [`Post ${data.post_id} is off the schedule; it is now ${data.state}.`] };
}

export const postsUnschedule: Command = {
  name: "posts unschedule",
  usage: "posts unschedule <post-id> [--workspace <id>]",
  options: { workspace: { type: "string" } },
  args: ["post-id"],
  routes: ["POST /api/v1/workspaces/{workspace_id}/posts/{post_id}/unschedule"],
  run: runUnschedule,
};

export const postsPublish: Command = {
  name: "posts publish",
  usage: "posts publish <post-id> [--yes] [--workspace <id>]",
  options: { yes: { type: "boolean" }, workspace: { type: "string" } },
  args: ["post-id"],
  routes: [
    "GET /api/v1/workspaces/{workspace_id}/posts/{post_id}",
    "POST /api/v1/workspaces/{workspace_id}/posts/{post_id}/publish",
  ],
  run: runPublish,
};
