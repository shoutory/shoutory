import { z } from "zod";
import { type Command, type Context, type Input, textFlag } from "../command.js";
import { CliError, EXIT } from "../errors.js";
import { type Api, ApiError, answerOf, IN_POSTS, send, sendWrite } from "../http.js";
import { HOLD_WORDS, wordsOf } from "../words.js";
import { confirmed, mayConfirm } from "./confirm.js";
import { DRAFT_OPTIONS, DRAFT_USAGE, draftSource } from "./draft-input.js";
import { idOf, read, signedInApi, workspaceOf } from "./signed-in.js";

const made = z.object({ data: z.looseObject({ id: z.string(), state: z.string() }) });

async function runCreate(input: Input, context: Context) {
  const source = await draftSource(input);
  const api = await signedInApi(context);
  const workspace = await workspaceOf(input, api);
  const request = {
    method: "POST",
    path: `/api/v1/workspaces/${workspace}/posts`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(await source(api, workspace)),
  };
  const response = await sendWrite(api, request, { sleep: context.sleep, look: IN_POSTS });
  const { data } = await answerOf(response, made, [api.token]);
  return { json: data, lines: [`Created post ${data.id} (${data.state}).`] };
}

export const postsCreate: Command = {
  name: "posts create",
  usage: `posts create ${DRAFT_USAGE} [--workspace <id>]`,
  options: DRAFT_OPTIONS,
  args: [],
  routes: [
    "GET /api/v1/workspaces/{workspace_id}/media/{media_id}",
    "POST /api/v1/workspaces/{workspace_id}/posts",
  ],
  run: runCreate,
};

const scheduled = z.object({
  data: z.looseObject({
    outcome: z.string(),
    post_id: z.string(),
    state: z.string(),
    local_due: z.string(),
    due_tz: z.string(),
  }),
});

function scheduleBody(input: Input): string {
  const at = textFlag(input, "at");
  const fold = textFlag(input, "fold");
  if (at === undefined) throw new CliError(EXIT.usage, "give the time with --at <yyyy-mm-ddThh:mm>");
  if (fold !== undefined && fold !== "earlier" && fold !== "later") {
    throw new CliError(EXIT.usage, "--fold is earlier or later");
  }
  return JSON.stringify({
    local_due: at,
    due_tz: textFlag(input, "tz"),
    fold,
    require_approval: input.flags["require-approval"] === true ? true : undefined,
  });
}

async function runSchedule(input: Input, context: Context) {
  const id = idOf(input.args[0], "the post");
  const request = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: scheduleBody(input),
  };
  const api = await signedInApi(context);
  const workspace = await workspaceOf(input, api);
  const path = `/api/v1/workspaces/${workspace}/posts/${id}/schedule`;
  const response = await sendWrite(api, { ...request, path }, { sleep: context.sleep, look: IN_POSTS });
  const { data } = await answerOf(response, scheduled, [api.token]);
  const what = data.outcome === "needs_approval" ? "waits for approval, asked for" : "is scheduled for";
  return { json: data, lines: [`Post ${data.post_id} ${what} ${data.local_due} ${data.due_tz}.`] };
}

export const postsSchedule: Command = {
  name: "posts schedule",
  usage:
    "posts schedule <post-id> --at <local time> [--tz <zone>] [--fold earlier|later] [--require-approval] " +
    "[--workspace <id>]",
  options: {
    at: { type: "string" },
    tz: { type: "string" },
    fold: { type: "string" },
    "require-approval": { type: "boolean" },
    workspace: { type: "string" },
  },
  args: ["post-id"],
  routes: ["POST /api/v1/workspaces/{workspace_id}/posts/{post_id}/schedule"],
  run: runSchedule,
};

const listed = z.looseObject({ id: z.string(), state: z.string(), excerpt: z.string().nullish() });
const postPage = z.object({ data: z.array(listed), meta: z.object({ next_cursor: z.string().nullable() }) });

async function runList(input: Input, context: Context) {
  const api = await signedInApi(context);
  const workspace = await workspaceOf(input, api);
  const query = new URLSearchParams();
  for (const name of ["status", "limit", "cursor"]) {
    const value = textFlag(input, name);
    if (value !== undefined) query.set(name, value);
  }
  const suffix = query.size === 0 ? "" : `?${query}`;
  const { data, meta } = await read(api, `/api/v1/workspaces/${workspace}/posts${suffix}`, postPage);
  const lines = data.map((one) => `${one.id}  ${one.state}  ${one.excerpt ?? ""}`);
  if (meta.next_cursor !== null) lines.push(`More posts: add --cursor ${meta.next_cursor}`);
  return {
    json: { posts: data, nextCursor: meta.next_cursor },
    lines: lines.length === 0 ? ["No post."] : lines,
  };
}

export const postsList: Command = {
  name: "posts list",
  usage: "posts list [--status <state>] [--limit <n>] [--cursor <c>] [--workspace <id>]",
  options: {
    status: { type: "string" },
    limit: { type: "string" },
    cursor: { type: "string" },
    workspace: { type: "string" },
  },
  args: [],
  routes: ["GET /api/v1/workspaces/{workspace_id}/posts"],
  run: runList,
};

const target = z.looseObject({
  channel_id: z.string(),
  schedule_state: z.string(),
  local_due: z.string().nullish(),
  due_tz: z.string().nullish(),
  published_at: z.string().nullish(),
  presence: z.string().nullish(),
  hold_reason: z.string().nullish(),
  // "settled" says only that the send is over; this says how it ended.
  operation: z
    .looseObject({ state: z.string(), reason_code: z.string().nullish(), kind: z.string().nullish() })
    .nullish(),
});
const standing = z.object({
  data: z.looseObject({ id: z.string(), state: z.string(), targets: z.array(target) }),
});

const PRESENCE: Readonly<Record<string, string>> = {
  removed_at_provider: "removed from the network",
  removal_reported: "removed from the network",
  removal_pending: "removal under way",
  removal_unknown: "removal not confirmed",
};

const isRemoved = (one: z.infer<typeof target>): boolean =>
  PRESENCE[one.presence ?? ""] === "removed from the network";

function targetLine(one: z.infer<typeof target>): string {
  const due = one.local_due ? `due ${one.local_due} ${one.due_tz ?? ""}` : "";
  const published = one.published_at ? `published ${one.published_at}` : "";
  const held = one.hold_reason ? `held: ${wordsOf(HOLD_WORDS, one.hold_reason)}` : "";
  const why = one.operation?.reason_code ? `: ${one.operation.reason_code}` : "";
  // A change or a removal is named, so its failure is not read as a post that never went out.
  const kind = one.operation?.kind;
  const named = kind === "edit" || kind === "delete" ? `${kind} ` : "";
  const ended = one.operation ? `${named}${one.operation.state}${why}` : "";
  const gone = PRESENCE[one.presence ?? ""];
  return ["  channel", one.channel_id, one.schedule_state, ended, due, published, gone, held]
    .filter(Boolean)
    .join("  ");
}

async function runStatus(input: Input, context: Context) {
  const id = idOf(input.args[0], "the post");
  const api = await signedInApi(context);
  const workspace = await workspaceOf(input, api);
  const { data } = await read(api, `/api/v1/workspaces/${workspace}/posts/${id}`, standing);
  const sent = data.targets.filter((one) => one.published_at);
  const after = sent.length > 0 && sent.every(isRemoved) ? "  then removed from the network" : "";
  return { json: data, lines: [`${data.id}  ${data.state}${after}`, ...data.targets.map(targetLine)] };
}

export const postsStatus: Command = {
  name: "posts status",
  usage: "posts status <post-id> [--workspace <id>]",
  options: { workspace: { type: "string" } },
  args: ["post-id"],
  routes: ["GET /api/v1/workspaces/{workspace_id}/posts/{post_id}"],
  run: runStatus,
};

const current = z.object({ data: z.looseObject({ id: z.string(), state: z.string() }) });
const removed = z.object({ data: z.looseObject({ state: z.string(), outcome: z.string() }) });

const DELETE = { verb: "delete", done: "deleted" } as const;

/** The version the deletion is for, so a post changed meanwhile is not deleted. */
async function versionOf(api: Api & { token: string }, path: string): Promise<string> {
  const response = await send(api, { method: "GET", path });
  await answerOf(response, current, [api.token]);
  const version = response.headers.get("etag");
  if (version !== null) return version;
  throw new CliError(EXIT.other, "the server did not name the version of the post");
}

// A key holds the scopes it was made with and its sign-in refuses the flag; only a sign-in by code can ask again.
function mayNotDelete(error: unknown, api: { server: URL; token: string }): never {
  if (error instanceof ApiError && error.reason === "scope_missing") {
    const again = `shoutory-cli login --server ${api.server.origin} --allow-delete`;
    const step = api.token.startsWith("shy_")
      ? "This key may not delete posts: create a key that has it."
      : `This sign-in may not delete posts: sign in again with ${again}`;
    throw new CliError(error.exit, error.message, [...error.details, step]);
  }
  throw error;
}

async function runDelete(input: Input, context: Context) {
  const id = idOf(input.args[0], "the post");
  mayConfirm(input, context, DELETE);
  const api = await signedInApi(context);
  const path = `/api/v1/workspaces/${await workspaceOf(input, api)}/posts/${id}`;
  const version = await versionOf(api, path);
  await confirmed(input, context, id, DELETE);
  const request = { method: "DELETE", path, headers: { "if-match": version } };
  const response = await sendWrite(api, request, { sleep: context.sleep, look: IN_POSTS });
  if (response.status === 204) return { json: { id, deleted: true }, lines: [`Deleted post ${id}.`] };
  const { data } = await answerOf(response, removed, [api.token]).catch((error: unknown) =>
    mayNotDelete(error, api),
  );
  const line =
    data.outcome === "needs_approval"
      ? `Deletion of post ${id} waits for approval; the post is ${data.state}.`
      : `Deletion asked for: post ${id} is ${data.state}.`;
  return { json: data, lines: [line] };
}

export const postsDelete: Command = {
  name: "posts delete",
  usage: "posts delete <post-id> [--yes] [--workspace <id>]",
  options: { yes: { type: "boolean" }, workspace: { type: "string" } },
  args: ["post-id"],
  routes: [
    "GET /api/v1/workspaces/{workspace_id}/posts/{post_id}",
    "DELETE /api/v1/workspaces/{workspace_id}/posts/{post_id}",
  ],
  run: runDelete,
};

const part = z.looseObject({ locale: z.string().nullable(), next_part_index: z.number() });
const resumed = z.object({
  data: z.looseObject({ outcome: z.string(), post_id: z.string(), variants: z.array(part) }),
});

async function runResume(input: Input, context: Context) {
  const id = idOf(input.args[0], "the post");
  const named = textFlag(input, "channel");
  if (named === undefined) throw new CliError(EXIT.usage, "name the channel with --channel <id>");
  const channel = idOf(named, "--channel");
  const api = await signedInApi(context);
  const request = {
    method: "POST",
    path: `/api/v1/workspaces/${await workspaceOf(input, api)}/posts/${id}/resume`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ channel_id: channel }),
  };
  const response = await sendWrite(api, request, { sleep: context.sleep, look: IN_POSTS });
  const { data } = await answerOf(response, resumed, [api.token]);
  const goesOn = data.variants.map(
    (one) => `  ${one.locale ?? "default"}: goes on from part ${one.next_part_index + 1}`,
  );
  return { json: data, lines: [`Post ${data.post_id}: ${data.outcome}.`, ...goesOn] };
}

export const postsResume: Command = {
  name: "posts resume",
  usage: "posts resume <post-id> --channel <id> [--workspace <id>]",
  options: { channel: { type: "string" }, workspace: { type: "string" } },
  args: ["post-id"],
  routes: ["POST /api/v1/workspaces/{workspace_id}/posts/{post_id}/resume"],
  run: runResume,
};
