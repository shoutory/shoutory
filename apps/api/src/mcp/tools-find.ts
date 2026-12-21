import { randomBytes } from "node:crypto";
import { MAX_UPLOAD_BYTES } from "@shoutory/core/media";
import { z } from "zod";
import { list as listMedia } from "../routes/media/library.js";
import { linkDigest } from "../routes/media/upload-link.js";
import { readPostsPage } from "../routes/posts/posts.js";
import type { Call } from "./call.js";
import { asRecord, dataOf, notFound, pageOf, ToolFailure } from "./result.js";
import { type ToolDef, tool, workspaceId } from "./tool.js";

const MAX_PAGES = 5;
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
const titleOf = (text: unknown): string =>
  typeof text === "string" && text.trim() !== ""
    ? Array.from(text.trim().replaceAll(/\s+/g, " ")).slice(0, TITLE_CHARS).join("")
    : "(no text)";

const channelItem = z.object({
  id: z.string(),
  name: z.string(),
  network: z.string(),
  state: z.string(),
  reconnect_link: z.string().optional(),
});

async function channelsOf(call: Call, workspace: string) {
  const key = await call.keyFor(workspace);
  call.need(key, "channels:read");
  const rows: Record<string, unknown>[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const answer = await call.rest(key, {
      method: "GET",
      path: `/api/v1/workspaces/${workspace}/channels`,
      query: { limit: "100", ...(cursor === null ? {} : { cursor }) },
    });
    const got = pageOf(answer);
    rows.push(...got.rows);
    cursor = got.next;
    if (cursor === null) break;
  }
  return rows;
}

const listChannels = tool({
  name: "list_channels",
  title: "List channels",
  description:
    "Lists the social channels connected in one workspace, each with its state, and links a person opens to connect another network or to reconnect a broken one. Use it first, to learn the channel ids other tools take. Not for posts, and not for connecting a channel: a person does that in Shoutory through the links.",
  scope: "channels:read",
  kind: "read",
  input: z.strictObject({ workspace_id: workspaceId }),
  output: z.object({
    channels: z.array(channelItem),
    connect_links: z.array(z.object({ network: z.string(), url: z.string() })),
    count: z.number(),
    next_step: z.string(),
  }),
  run: async ({ workspace_id: workspace }, call) => {
    const rows = (await channelsOf(call, workspace)).filter(
      (row) => !STATE_ENDED.has(String(row.connection_state)),
    );
    const channels = rows.map((row) => {
      const state = String(row.connection_state);
      return {
        id: String(row.id),
        name: String(row.nickname ?? row.display_name),
        network: String(row.provider_id),
        state,
        ...(NEEDS_RECONNECT.has(state)
          ? { reconnect_link: connectUrl(call, workspace, String(row.provider_id)) }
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
      next_step:
        channels.length === 0
          ? "No channel is connected. Ask the person to open a connect link and add a network."
          : "Use a connected channel's id in create_draft or create_posts. Share a reconnect_link with the person for a channel that needs it.",
    };
  },
});

const findMedia = tool({
  name: "find_media",
  title: "Find media",
  description:
    "Searches the workspace's media library by file name and answers each item's name, type, size and state. Use it to see what is already uploaded before attaching media to a draft. Not for uploading (use create_upload_link) and it gives no download link.",
  scope: "media:read",
  kind: "read",
  input: z.strictObject({
    workspace_id: workspaceId,
    q: z.string().trim().min(1).max(255).optional(),
    type: z.enum(["image", "video"]).optional(),
    limit: z.number().int().min(1).max(50).default(20),
    cursor: z.uuid().optional(),
  }),
  output: z.object({
    items: z.array(
      z.object({ id: z.string(), file_name: z.string(), type: z.string(), state: z.string() }).loose(),
    ),
    count: z.number(),
    next_cursor: z.string().optional(),
    next_step: z.string(),
  }),
  run: async (args, call) => {
    const key = await call.keyFor(args.workspace_id);
    call.need(key, "media:read");
    const rows = await call.scoped(
      key,
      args.workspace_id,
      { write: false, permission: "library.view" },
      (tx, scope) =>
        listMedia(tx, scope.workspaceId, {
          limit: args.limit,
          ...(args.q === undefined ? {} : { q: args.q }),
          ...(args.type === undefined ? {} : { type: args.type }),
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
        }),
    );
    const items = rows.map((row) => ({
      id: String(row.id),
      file_name: String(row.file_name),
      type: String(row.mime),
      state: String(row.state),
      size_bytes: row.byte_size,
      width: row.width,
      height: row.height,
      duration_ms: row.duration_ms,
    }));
    const last = items.at(-1);
    return {
      items,
      count: items.length,
      ...(items.length === args.limit && last ? { next_cursor: last.id } : {}),
      next_step:
        items.length === 0
          ? "Nothing matched. Try a shorter name, or upload a file with create_upload_link."
          : "Use an item's id as a media id when you create a draft.",
    };
  },
});

const search = tool({
  name: "search",
  title: "Search posts",
  description:
    "Searches the text of posts in every workspace this connection reaches and answers up to 20 matches, newest first, each with an id, a short title and a link. Use fetch with an id for the full post. Not for listing recent posts (use list_posts) and it never changes anything.",
  scope: "posts:read",
  kind: "read",
  input: z.strictObject({ query: z.string().trim().min(2).max(200) }),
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
          title: titleOf(row.excerpt),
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
    "Reads one post by the id search or list_posts gave: its full text, status and channels. Use it after search. Not for finding posts (use search) and it never changes anything.",
  scope: "posts:read",
  kind: "read",
  input: z.strictObject({ id: z.uuid() }),
  output: z.object({
    id: z.string(),
    title: z.string(),
    text: z.string(),
    url: z.string(),
    metadata: z.object({ status: z.string(), channels: z.array(z.string()) }).loose(),
  }),
  run: async ({ id }, call) => {
    for (const grant of await call.reaching("posts:read")) {
      await call.spend(grant.key);
      const answer = await call.endpoint.call(call.c, grant.key, {
        method: "GET",
        path: `/api/v1/workspaces/${grant.workspaceId}/posts/${id.toLowerCase()}`,
      });
      // A workspace that does not hold the post, or where the key may no longer read, is passed over alike.
      if (answer.status === 404 || answer.status === 403) continue;
      const post = dataOf(answer);
      const variants = Array.isArray(post.variants) ? post.variants.map(asRecord) : [];
      return {
        id: String(post.id),
        title: titleOf(variants[0]?.text),
        text: variants.map((variant) => String(variant.text ?? "")).join("\n\n"),
        url: pageUrl(call, grant.workspaceId, `posts/${String(post.id)}`),
        metadata: {
          status: String(post.status),
          channels: variants.map((variant) => String(variant.channel_id)),
          workspace_id: grant.workspaceId,
          updated_at: post.updated_at,
        },
      };
    }
    throw notFound();
  },
});

const uploadLink = tool({
  name: "create_upload_link",
  title: "Create an upload link",
  description:
    "Registers a file to upload and answers a one-time PUT link, valid for 15 minutes, that takes the file's bytes with no credential. Send the bytes to upload_url with PUT, then use media_id in a draft. Not for files over 64 MiB (use the Shoutory CLI) and not for downloading.",
  scope: "drafts:create",
  kind: "create",
  input: z.strictObject({
    workspace_id: workspaceId,
    filename: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^\p{Cc}]+$/u),
    content_type: z
      .string()
      .min(3)
      .max(255)
      .regex(/^[^\p{Cc}]+$/u),
    size_bytes: z.number().int().min(1),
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
