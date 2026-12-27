import { randomBytes } from "node:crypto";
import { MAX_UPLOAD_BYTES } from "@shoutory/core/media";
import { z } from "zod";
import type { ResolvedKey } from "../auth/api-key.js";
import { list as listMedia } from "../media/list.js";
import { isHeic, isPictureOrVideo, linkDigest } from "../media/shared.js";
import { readPostsPage } from "../posts/page.js";
import type { Call } from "./call.js";
import { fitted, fittedPage, shorter } from "./fit.js";
import { titleOf } from "./outcome.js";
import { asRecord, dataOf, notFound, pageOf, ToolFailure } from "./result.js";
import { scheduledOf, scheduledTimes } from "./scheduled.js";
import { pageCursor, type ToolDef, tool, workspaceId } from "./tool.js";

const SEARCH_LIMIT = 20;
// One search looks in this many workspaces at most, and in all of them for this long together.
const SEARCH_WORKSPACES = 20;
const SEARCH_BUDGET_MS = 5000;
const TITLE_CHARS = 80;
const LINK_TOKEN_BYTES = 32;
const STATE_ENDED = new Set(["disconnected"]);
const NEEDS_RECONNECT = new Set(["needs_reconnect", "revoked_by_provider"]);

const pageUrl = (call: Call, workspace: string, rest: string) =>
  `${call.endpoint.publicOrigin}/w/${workspace}/${rest}`;
const connectUrl = (call: Call, workspace: string, provider: string) =>
  pageUrl(call, workspace, `channels?connect=${encodeURIComponent(provider)}`);
const titleOfPost = (text: unknown): string => titleOf(text, TITLE_CHARS);

const channelItem = z.object({
  id: z.string(),
  name: z.string(),
  network: z.string(),
  state: z.string(),
  state_reason: z.string().optional(),
  reconnect_link: z.string().optional(),
});

// Fifty of the longest entries fit one answer.
async function channelsOf(call: Call, workspace: string, cursor: string | undefined) {
  const key = await call.keyFor(workspace);
  call.need(key, "channels:read");
  return pageOf(
    await call.rest(key, {
      method: "GET",
      path: `/api/v1/workspaces/${workspace}/channels`,
      query: { limit: "50", ...(cursor === undefined ? {} : { cursor }) },
    }),
  );
}

const listChannels = tool({
  name: "list_channels",
  title: "List channels",
  description:
    "Lists the social channels connected in one workspace, 50 a page (next_cursor gives the next), each with its state, and links a person opens to connect another network or to reconnect a broken one. Use it to learn the channel ids other tools take and for the connect links; for the networks' limits, queue slots and what needs attention use get_workspace_context. Not for posts, and not for connecting a channel: a person does that in Shoutory through the links.",
  scope: "channels:read",
  kind: "read",
  input: z.strictObject({ workspace_id: workspaceId, cursor: pageCursor }),
  output: z.object({
    channels: z.array(channelItem),
    connect_links: z.array(z.object({ network: z.string(), url: z.string() })),
    count: z.number(),
    next_cursor: z.string().optional(),
    next_step: z.string(),
  }),
  run: async ({ workspace_id: workspace, cursor }, call) => {
    const page = await channelsOf(call, workspace, cursor);
    const rows = page.rows.filter((row) => !STATE_ENDED.has(String(row.connection_state)));
    const channels = rows.map((row) => {
      const state = String(row.connection_state);
      return {
        id: String(row.id),
        name: String(row.nickname ?? row.display_name),
        network: String(row.provider_id),
        state,
        ...(typeof row.state_reason === "string" ? { state_reason: row.state_reason } : {}),
        // The channel's own page has the Reconnect button.
        ...(NEEDS_RECONNECT.has(state)
          ? { reconnect_link: pageUrl(call, workspace, `channels/${String(row.id)}`) }
          : {}),
      };
    });
    const connect_links = Object.entries(call.deps.providers)
      .filter(([, provider]) => provider.adapter.connect !== undefined)
      .map(([network]) => ({ network, url: connectUrl(call, workspace, network) }));
    return {
      channels,
      connect_links,
      count: channels.length,
      ...(page.next === null ? {} : { next_cursor: page.next }),
      next_step: channelsNext(channels.length, page.next !== null),
    };
  },
});

function channelsNext(shown: number, more: boolean): string {
  if (shown > 0)
    return "Use a connected channel's id in create_draft or create_posts. Share a reconnect_link with the person for a channel that needs it.";
  // A page of removed channels only says nothing about the pages after it.
  return more
    ? "This page shows no channel. Call again with next_cursor."
    : "No channel is connected. Ask the person to open a connect link and add a network.";
}

const mediaQuery = z.strictObject({
  workspace_id: workspaceId,
  q: z.string().trim().min(1).max(255).optional().describe("Words in the file's name, such as launch."),
  type: z.enum(["image", "video"]).optional(),
  state: z
    .enum(["pending_upload", "uploaded", "scanning", "processing", "ready", "rejected"])
    .optional()
    .describe("How far the file's processing is. Only a ready file can be attached."),
  tag: z.string().min(1).max(64).optional().describe("Only items with exactly this tag."),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.uuid().optional().describe("The next_cursor of the previous page."),
});

async function mediaPage(call: Call, key: ResolvedKey, args: z.infer<typeof mediaQuery>, limit: number) {
  const rows = await call.scoped(
    key,
    args.workspace_id,
    { write: false, permission: "library.view" },
    (tx, scope) =>
      listMedia(tx, scope.workspaceId, {
        limit,
        ...(args.q === undefined ? {} : { q: args.q }),
        ...(args.type === undefined ? {} : { type: args.type }),
        ...(args.state === undefined ? {} : { state: args.state }),
        ...(args.tag === undefined ? {} : { tag: args.tag }),
        ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
      }),
  );
  const items = rows.map((row) => ({
    id: String(row.id),
    file_name: String(row.file_name),
    type: String(row.mime),
    state: String(row.state),
    tags: row.tags,
    size_bytes: row.byte_size,
    width: row.width,
    height: row.height,
    duration_ms: row.duration_ms,
  }));
  const last = items.at(-1);
  return {
    items,
    count: items.length,
    ...(items.length === limit && last ? { next_cursor: last.id } : {}),
    next_step:
      items.length === 0
        ? "Nothing matched. Try a shorter name, or upload a file with create_upload_link."
        : "Use an item's id as a media id when you create a draft.",
  };
}

const findMedia = tool({
  name: "find_media",
  title: "Find media",
  description:
    "Searches the workspace's media library by file name, type, state or tag and answers each item's name, type, size, state and tags. Use it to see what is already uploaded before attaching media to a draft. Not for uploading (use create_upload_link) and it gives no download link.",
  scope: "media:read",
  kind: "read",
  input: mediaQuery,
  output: z.object({
    items: z.array(
      z
        .object({
          id: z.string(),
          file_name: z.string(),
          type: z.string(),
          state: z.string(),
          tags: z.array(z.string()),
        })
        .loose(),
    ),
    count: z.number(),
    next_cursor: z.string().optional(),
    next_step: z.string(),
  }),
  run: async (args, call) => {
    const key = await call.keyFor(args.workspace_id);
    call.need(key, "media:read");
    return fittedPage(args.limit, (limit) => mediaPage(call, key, args, limit));
  },
});

const search = tool({
  name: "search",
  title: "Search posts",
  description:
    "Searches the text of posts in every workspace this connection reaches and answers up to 20 matches, newest first, each with an id, a short title and a link. Use fetch with an id for the full post. Not for listing recent posts (use list_posts) and it never changes anything.",
  scope: "posts:read",
  kind: "read",
  input: z.strictObject({
    query: z
      .string()
      .trim()
      .min(2)
      .max(200)
      .describe("Words to look for in the text of posts, such as spring sale."),
  }),
  output: z.object({ results: z.array(z.object({ id: z.string(), title: z.string(), url: z.string() })) }),
  run: async ({ query }, call) => {
    const found: { id: string; title: string; url: string; at: number }[] = [];
    const deadline = Date.now() + SEARCH_BUDGET_MS;
    for (const grant of (await call.reaching("posts:read")).slice(0, SEARCH_WORKSPACES)) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await call.spend(grant.key);
      const rows = await call.scoped(
        grant.key,
        grant.workspaceId,
        { write: false, permission: "posts.view" },
        async (tx) => {
          await tx.query(`SET LOCAL statement_timeout = ${Math.ceil(left)}`);
          return readPostsPage(tx, grant.workspaceId, { limit: SEARCH_LIMIT, q: query });
        },
      );
      for (const row of rows) {
        found.push({
          id: String(row.id),
          title: titleOfPost(row.excerpt),
          url: pageUrl(call, grant.workspaceId, `posts/${String(row.id)}`),
          at: new Date(row.updated_at as string | Date).getTime(),
        });
      }
    }
    found.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
    return { results: found.slice(0, SEARCH_LIMIT).map(({ id, title, url }) => ({ id, title, url })) };
  },
});

const fetchPost = tool({
  name: "fetch",
  title: "Fetch a post",
  description:
    "Reads one post by the id search or list_posts gave: its full text, status and channels. Use it after search. Not for finding posts (use search), not for where a post stands after scheduling or for its version_id (use get_post_status), and it never changes anything.",
  scope: "posts:read",
  kind: "read",
  input: z.strictObject({
    id: z
      .uuid()
      .describe(
        "A post's id, as search or list_posts gave it, such as 0190b8e2-7c1a-7f3e-9a10-2b6c1d4e5f60.",
      ),
  }),
  output: z.object({
    id: z.string(),
    title: z.string(),
    text: z.string(),
    url: z.string(),
    truncated: z.boolean().optional(),
    metadata: z
      .object({ status: z.string(), channels: z.array(z.string()), scheduled: scheduledTimes })
      .loose(),
  }),
  run: async ({ id }, call) => {
    for (const grant of await call.reaching("posts:read")) {
      await call.spend(grant.key);
      const read = await call.endpoint.call(call.c, grant.key, {
        method: "GET",
        path: `/api/v1/workspaces/${grant.workspaceId}/posts/${id.toLowerCase()}`,
      });
      // A workspace that does not hold the post, or where the key may no longer read, is passed over alike.
      if (read.status === 404 || read.status === 403) continue;
      const post = dataOf(read);
      const variants = Array.isArray(post.variants) ? post.variants.map(asRecord) : [];
      // The title is the text that goes out, as in search; `text` below stays the post's text as written now.
      const targets = Array.isArray(post.targets) ? post.targets.map(asRecord) : [];
      const sent = targets.find((target) => target.sent)?.sent;
      const answer = {
        id: String(post.id),
        title: titleOfPost(sent ? asRecord(sent).text : variants[0]?.text),
        // Channels usually share one text: it is given once.
        text: [...new Set(variants.map((variant) => String(variant.text ?? "")))].join("\n\n"),
        url: pageUrl(call, grant.workspaceId, `posts/${String(post.id)}`),
        metadata: {
          status: String(post.status),
          channels: variants.map((variant) => String(variant.channel_id)),
          workspace_id: grant.workspaceId,
          updated_at: post.updated_at,
          ...scheduledOf(post),
        },
      };
      return fitted<typeof answer & { truncated?: boolean }>(answer, (now) =>
        now.text === "" ? undefined : { ...now, text: shorter(now.text), truncated: true },
      );
    }
    throw notFound();
  },
});

const uploadLink = tool({
  name: "create_upload_link",
  shownBy: "find_media",
  title: "Create an upload link",
  description:
    "Registers a file to upload and answers a one-time PUT link, valid for 15 minutes, that takes the file's bytes with no credential. Use it for a file that is on the person's computer. Send the bytes to upload_url with PUT, then use media_id in a draft. Not for files over 64 MiB (use the Shoutory CLI) and not for downloading.",
  scope: "drafts:create",
  kind: "create",
  input: z.strictObject({
    workspace_id: workspaceId,
    filename: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^\p{Cc}]+$/u)
      .describe("The file's name with its extension, such as launch.png."),
    content_type: z
      .string()
      .min(3)
      .max(255)
      .regex(/^[^\p{Cc}]+$/u)
      .describe("The file's media type, such as image/png."),
    size_bytes: z.number().int().min(1).describe("The file's exact size in bytes, such as 482133."),
  }),
  output: z.object({
    media_id: z.string(),
    upload_url: z.string(),
    expires_at: z.string(),
    method: z.literal("PUT"),
  }),
  run: async (args, call) => {
    if (args.size_bytes > MAX_UPLOAD_BYTES) {
      throw new ToolFailure(
        "too_large",
        "The file is larger than an upload link takes.",
        "Upload it with the Shoutory CLI, which sends large files in parts.",
      );
    }
    if (isHeic(args.content_type, args.filename)) {
      throw new ToolFailure("unprocessable", "A HEIC photo cannot be read.", "Send it as a JPEG or a PNG.");
    }
    if (!isPictureOrVideo(args.content_type)) {
      throw new ToolFailure(
        "unprocessable",
        "Only a picture or a video can be uploaded.",
        "Give content_type as the file's own type, such as image/png or video/mp4.",
      );
    }
    const key = await call.keyFor(args.workspace_id);
    call.need(key, "drafts:create");
    const token = randomBytes(LINK_TOKEN_BYTES).toString("base64url");
    const made = await call.scoped(
      key,
      args.workspace_id,
      { write: true, permission: "library.edit" },
      async (tx, scope) => {
        const asset = await tx.query<{ id: string }>(
          "SELECT app.media_register($1, $2, $3, 'upload', NULL, NULL, NULL, $4::bigint, $5::bigint) AS id",
          [scope.workspaceId, args.filename, args.content_type, args.size_bytes, call.deps.mediaCap],
        );
        const id = asset.rows[0]?.id as string;
        const link = await tx.query<{ expires_at: Date }>(
          "SELECT app.media_upload_link_set($1, $2, $3) AS expires_at",
          [scope.workspaceId, id, linkDigest(call.endpoint, token)],
        );
        return { id, expires: link.rows[0]?.expires_at as Date };
      },
    );
    return {
      media_id: made.id,
      upload_url: `${call.endpoint.publicOrigin}/api/v1/uploads/${token}`,
      expires_at: made.expires.toISOString(),
      method: "PUT",
    };
  },
});

export const FIND_TOOLS: readonly ToolDef[] = [listChannels, findMedia, search, fetchPost, uploadLink];
