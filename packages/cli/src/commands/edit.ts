import { z } from "zod";
import { type Command, type Context, type Input, textFlag, textFlags } from "../command.js";
import { CliError, EXIT } from "../errors.js";
import { type Api, answerOf, IN_POSTS, send, sendWrite } from "../http.js";
import { postType, readJsonFile } from "./draft-input.js";
import { idOf, signedInApi, workspaceOf } from "./signed-in.js";

// What a draft is made of. What a read adds beside it (ids, positions, targets) is not sent back.
const variant = z.object({
  channel_id: z.string(),
  locale: z.string().nullable().default(null),
  post_type: z.string(),
  text: z.string(),
  parts: z.array(z.object({ kind: z.string(), text: z.string() })).default([]),
  settings: z.record(z.string(), z.unknown()).default({}),
  media: z
    .array(
      z.object({
        media_id: z.string(),
        // Left out and null differ: the server fills in the first and keeps the second.
        alt_text: z.string().nullable().optional(),
        crop: z.unknown().default(null),
      }),
    )
    .default([]),
  // Sent back as read: a draft saved without it loses the card.
  card: z.record(z.string(), z.unknown()).optional(),
});
type Variant = z.infer<typeof variant>;

const target = z.looseObject({
  channel_id: z.string(),
  locale: z.string().nullable(),
  published_at: z.string().nullish(),
  actions: z.array(z.string()),
});
const shown = z.object({ data: z.looseObject({ variants: z.array(variant), targets: z.array(target) }) });
type Shown = z.infer<typeof shown>["data"];

const keyOf = (one: { channel_id: string; locale: string | null }) => `${one.channel_id} ${one.locale ?? ""}`;
const usage = (words: string) => new CliError(EXIT.usage, words);

type Change =
  | { readonly text: string | undefined; readonly media: readonly string[] }
  | { readonly file: string; readonly version: string };

function changeOf(input: Input): Change {
  const file = textFlag(input, "file");
  const version = textFlag(input, "if-version");
  const text = textFlag(input, "text");
  const media = [...new Set(textFlags(input, "media").map((one) => idOf(one, "--media")))];
  if (file !== undefined) {
    if (text !== undefined || media.length > 0) throw usage("--file is the whole draft; give it alone");
    if (version === undefined) {
      throw usage("--file needs --if-version, the current_version_id of the draft it was made from");
    }
    return { file, version: idOf(version, "--if-version") };
  }
  if (version !== undefined) throw usage("--if-version goes with --file");
  if (text === undefined && media.length === 0) throw usage("give --text, --media or --file");
  return { text, media };
}

/** The variants with the new text or files; a file that stays on a variant keeps its description and crop. */
async function revised(
  api: Api & { token: string },
  workspace: string,
  post: Shown,
  { text, media }: { text: string | undefined; media: readonly string[] },
): Promise<Variant[]> {
  const post_type = media.length === 0 ? undefined : await postType(api, workspace, [...media]);
  return post.variants.map((one) => {
    const next = text === undefined ? one : { ...one, text };
    if (post_type === undefined) return next;
    const kept = new Map(one.media.map((medium) => [medium.media_id, medium]));
    const files = media.map((media_id) => kept.get(media_id) ?? { media_id, crop: null });
    // A post with files takes no link card.
    return { ...next, post_type, media: files, card: undefined };
  });
}

async function fromFile(path: string): Promise<Variant[]> {
  const read = z.object({ variants: z.array(variant).min(1) }).safeParse(await readJsonFile(path));
  if (read.success) return read.data.variants;
  throw new CliError(EXIT.invalid, "the file does not hold the variants of a post; nothing was sent");
}

interface Live {
  readonly variants: Variant[];
  /** Channels sent as they stand, since they cannot be edited now. */
  readonly left: string[];
}

/** Every channel of a post with a published one is named; only those that list `edit` take the change. */
function onlyEditable(post: Shown, changed: Variant[]): Live {
  const editable = new Set(post.targets.filter((one) => one.actions.includes("edit")).map(keyOf));
  if (editable.size === 0) {
    throw new CliError(EXIT.invalid, "no published channel of this post can be edited; nothing was sent");
  }
  const wanted = new Map(changed.map((one) => [keyOf(one), one]));
  const standing = new Set(post.variants.map(keyOf));
  if (changed.some((one) => !standing.has(keyOf(one)))) {
    throw new CliError(EXIT.invalid, "a published post takes no new channel or language; nothing was sent");
  }
  const variants = post.variants.map((one) => {
    if (!editable.has(keyOf(one))) return one;
    const next = wanted.get(keyOf(one));
    if (next !== undefined) return next;
    throw new CliError(EXIT.invalid, `the file leaves out channel ${one.channel_id}; nothing was sent`);
  });
  const left = post.variants.filter((one) => !editable.has(keyOf(one))).map((one) => one.channel_id);
  return { variants, left };
}

const saved = z.object({
  data: z.looseObject({ id: z.string(), pending_changes: z.array(z.string()) }),
});
const edited = z.object({
  data: z.looseObject({ id: z.string(), outcome: z.enum(["ok", "needs_approval"]) }),
});

interface Write {
  readonly path: string;
  readonly version: string;
  readonly variants: Variant[];
}

function writeOf(method: string, { path, version, variants }: Write) {
  const headers = { "content-type": "application/json", "if-match": version };
  return { method, path, headers, body: JSON.stringify({ draft: { variants } }) };
}

async function editLive(context: Context, api: Api & { token: string }, write: Write, left: string[]) {
  const request = writeOf("POST", { ...write, path: `${write.path}/edit` });
  const response = await sendWrite(api, request, { sleep: context.sleep, look: IN_POSTS });
  const { data } = await answerOf(response, edited, [api.token]);
  const said =
    data.outcome === "needs_approval"
      ? `The change to post ${data.id} waits for approval; the post is unchanged until then.`
      : `Post ${data.id} is being changed on the networks; see shoutory-cli posts status ${data.id}.`;
  return { json: data, lines: [said, ...left.map((channel) => `Left as it is: channel ${channel}`)] };
}

async function save(context: Context, api: Api & { token: string }, write: Write) {
  const request = writeOf("PATCH", write);
  const response = await sendWrite(api, request, { sleep: context.sleep, look: IN_POSTS });
  const { data } = await answerOf(response, saved, [api.token]);
  const said =
    data.pending_changes.length > 0
      ? `Saved post ${data.id}; the old text still goes out until you schedule it again.`
      : `Saved post ${data.id}; nothing was sent to a network.`;
  return { json: data, lines: [said] };
}

async function run(input: Input, context: Context) {
  const id = idOf(input.args[0], "the post");
  const change = changeOf(input);
  const fileVariants = "file" in change ? await fromFile(change.file) : undefined;
  const api = await signedInApi(context);
  const workspace = await workspaceOf(input, api);
  const path = `/api/v1/workspaces/${workspace}/posts/${id}`;
  const response = await send(api, { method: "GET", path });
  const post = (await answerOf(response, shown, [api.token])).data;
  const version = "file" in change ? `"${change.version}"` : response.headers.get("etag");
  if (version === null) throw new CliError(EXIT.other, "the server did not name the version of the post");
  const changed = "file" in change ? (fileVariants ?? []) : await revised(api, workspace, post, change);
  if (!post.targets.some((one) => one.published_at)) {
    return save(context, api, { path, version, variants: changed });
  }
  const { variants, left } = onlyEditable(post, changed);
  return editLive(context, api, { path, version, variants }, left);
}

export const postsEdit: Command = {
  name: "posts edit",
  usage:
    "posts edit <post-id> ([--text <text>] [--media <id>...] | --file <path> --if-version <version>) " +
    "[--workspace <id>]",
  options: {
    text: { type: "string" },
    media: { type: "string", multiple: true },
    file: { type: "string" },
    "if-version": { type: "string" },
    workspace: { type: "string" },
  },
  args: ["post-id"],
  routes: [
    "GET /api/v1/workspaces/{workspace_id}/posts/{post_id}",
    "GET /api/v1/workspaces/{workspace_id}/media/{media_id}",
    "PATCH /api/v1/workspaces/{workspace_id}/posts/{post_id}",
    "POST /api/v1/workspaces/{workspace_id}/posts/{post_id}/edit",
  ],
  run,
};
