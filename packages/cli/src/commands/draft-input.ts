import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { type Input, textFlag, textFlags } from "../command.js";
import { CliError, EXIT } from "../errors.js";
import type { Api } from "../http.js";
import { idOf, read } from "./signed-in.js";

type SignedIn = Api & { token: string };

const medium = z.object({ data: z.object({ mime: z.string().nullable() }) });

/** The kind of post follows the files attached, read from their recorded types. */
export async function postType(api: SignedIn, workspace: string, media: string[]): Promise<string> {
  if (media.length === 0) return "text";
  const types = await Promise.all(
    media.map(async (id) => {
      const { data } = await read(api, `/api/v1/workspaces/${workspace}/media/${id}`, medium);
      return data.mime ?? "";
    }),
  );
  if (types.every((mime) => mime.startsWith("image/"))) return types.length === 1 ? "image" : "multi_image";
  if (types.length === 1 && types[0]?.startsWith("video/")) return "video";
  throw new CliError(EXIT.invalid, "attach one video, or one or more images");
}

/** The options of the commands that take a whole draft. */
export const DRAFT_OPTIONS = {
  channel: { type: "string", multiple: true },
  text: { type: "string" },
  media: { type: "string", multiple: true },
  file: { type: "string" },
  workspace: { type: "string" },
} as const;

export const DRAFT_USAGE = "(--channel <id>... [--text <text>] [--media <id>...] | --file <path>)";

// Only the shape is checked here; the server reads every field, so nothing of the file is dropped on the way.
const body = z.looseObject({ draft: z.looseObject({ variants: z.array(z.unknown()) }) });

const ids = (input: Input, name: string, what: string) => [
  ...new Set(textFlags(input, name).map((value) => idOf(value, what))),
];

type DraftBody = (api: SignedIn, workspace: string) => Promise<unknown>;

// Above the largest draft a person writes; a larger file is not read into memory.
const MAX_BYTES = 4 * 1024 * 1024;

const refused = (words: string) => new CliError(EXIT.invalid, words);

async function textOf(path: string): Promise<string> {
  const found = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    throw refused(`no file at ${path}; check the path`);
  });
  if (!found.isFile()) throw refused(`${path} is not a file`);
  if (found.size > MAX_BYTES) throw refused("the file is larger than 4 MiB, more than any draft");
  return readFile(path, "utf8");
}

/** The JSON a draft file holds. Nothing of a file that cannot be read is repeated: it may be any file. */
export async function readJsonFile(path: string): Promise<unknown> {
  const text = await textOf(path);
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw refused("the file is not JSON; nothing was sent");
    throw error;
  }
}

async function fromFile(path: string): Promise<DraftBody> {
  const held = await readJsonFile(path);
  if (!body.safeParse(held).success) {
    throw new CliError(EXIT.invalid, "the file is not a request body with draft.variants; nothing was sent");
  }
  return async () => held;
}

/** The request body a command sends, from a file or from the flags. Both are checked before any request. */
export async function draftSource(input: Input): Promise<DraftBody> {
  const channels = ids(input, "channel", "--channel");
  const media = ids(input, "media", "--media");
  const text = textFlag(input, "text");
  const file = textFlag(input, "file");
  if (file !== undefined) {
    if (channels.length > 0 || media.length > 0 || text !== undefined) {
      throw new CliError(EXIT.usage, "--file is the whole draft; give it alone");
    }
    return fromFile(file);
  }
  if (channels.length === 0) throw new CliError(EXIT.usage, "name a channel with --channel <id>");
  if (!text && media.length === 0) throw new CliError(EXIT.usage, "give --text or --media");
  return async (api, workspace) => {
    const post_type = await postType(api, workspace, media);
    // No alt_text: the server copies each file's own.
    const files = media.map((media_id) => ({ media_id, crop: null }));
    const variants = channels.map((channel_id) => {
      return { channel_id, locale: null, post_type, text: text ?? "", parts: [], settings: {}, media: files };
    });
    return { draft: { variants } };
  };
}
