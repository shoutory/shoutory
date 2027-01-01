import { countText } from "@shoutory/core/counting";
import type { SealedSecret } from "@shoutory/core/crypto";
import { mediaFits, mediaSetExcess } from "@shoutory/core/media";
import {
  type AccountAccess,
  type AdapterContext,
  type CommitInput,
  type ConnectAdapter,
  factsOf,
  type InspectInput,
  type MediaItem,
  MediaReadError,
  type ProviderAdapter,
  type RemotePost,
  type VerifySecretInput,
} from "@shoutory/provider-sdk/adapter";
import { type FormPart, multipartOf } from "@shoutory/provider-sdk/multipart";
import { errorResult, type ProviderResult, refusingFile } from "@shoutory/provider-sdk/result";
import { z } from "zod";
import {
  type Call,
  callApi,
  downloadFile,
  type Found,
  getMe,
  lost,
  mayPostIn,
  NO_EFFECT,
  type Reply,
} from "./api.js";
import { telegramManifest } from "./manifest.js";
import { pollChallenge } from "./updates.js";

// Built from https://core.telegram.org/bots/api (sendMessage, sendPhoto, sendMediaGroup, editMessageText,
// editMessageCaption, deleteMessage, deleteMessages, getChatMember, getMe, getWebhookInfo; read 2026-11-27). A send has
// no id to look for afterwards, so a lost answer is an unknown outcome and the ledger never sends it again.

const refusal = (providerCode: string): ProviderResult =>
  errorResult({ ...NO_EFFECT, errorClass: "permanent", providerCode });

const limitOf = (name: string): number => {
  const limit = telegramManifest.limits[name];
  if (limit === undefined) throw new Error(`the manifest states no ${name}`);
  return limit.value;
};

type FileKind = "photo" | "video" | "animation";

// What a file of each type is to Telegram, and the extension it is sent under.
const FILE_TYPES: Readonly<Record<string, readonly [FileKind, string]>> = {
  "image/jpeg": ["photo", "jpg"],
  "image/png": ["photo", "png"],
  "image/webp": ["photo", "webp"],
  "image/gif": ["animation", "gif"],
  "video/mp4": ["video", "mp4"],
};

// The method that sends one file alone, and the kind the post's id then keeps.
const ALONE = {
  photo: ["sendPhoto", "p"],
  video: ["sendVideo", "v"],
  animation: ["sendAnimation", "g"],
} as const;

const kindOf = (file: FormPart): FileKind => FILE_TYPES[file.type ?? ""]?.[0] ?? "photo";

// Parse mode HTML needs only `<`, `>` and `&` replaced (core.telegram.org/bots/api#html-style); the person's text is
// text, never markup, so it is escaped here and nowhere else.
const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

interface Target {
  readonly token: SealedSecret;
  readonly chatId: string;
}

function targetOf(account: AccountAccess | undefined): Target {
  if (account?.providerAccountId === undefined) throw new Error("a Telegram call needs the bot and the chat");
  return { token: account.accessToken, chatId: account.providerAccountId };
}

// A message is `t:` text, `p:` a photo, `v:` a video, `g:` an animation or `a:` an album; an album holds the id of
// every message it made, because deleting it takes them all. The format is this adapter's own.
const EXTERNAL_ID = /^([tpvga]):(\d+(?:,\d+)*)$/;

function parseId(externalId: string | undefined): { kind: string; ids: number[] } | undefined {
  const found = externalId === undefined ? null : EXTERNAL_ID.exec(externalId);
  if (found === null) return undefined;
  return { kind: found[1] ?? "", ids: (found[2] ?? "").split(",").map(Number) };
}

function textProblem(text: string, withMedia: boolean): ProviderResult | undefined {
  const length = countText(telegramManifest.counting, text);
  if (withMedia) return length > limitOf("captionLength") ? refusal("caption_too_long") : undefined;
  if (text.trim() === "") return refusal("text_empty");
  return length > limitOf("textLength") ? refusal("text_too_long") : undefined;
}

const FILE_REFUSALS: Readonly<Record<string, string>> = {
  unsupported_type: "media_unsupported",
  too_large: "media_too_large",
};

function mediaProblem(items: readonly MediaItem[]): ProviderResult | undefined {
  const files = items.map(factsOf);
  if (mediaSetExcess(files, telegramManifest)) return refusingFile(refusal("too_many_media"));
  for (const file of files) {
    const fit = mediaFits(file, telegramManifest);
    if (!fit.ok) return refusingFile(refusal(FILE_REFUSALS[fit.reason] ?? "media_refused"));
  }
  return undefined;
}

// Nothing is uploaded here: Telegram takes a file only inside the send, as multipart. This step answers for each
// medium so a file Telegram would refuse is stopped before anything is sent.
async function prepare(context: AdapterContext, input: CommitInput): Promise<ProviderResult> {
  const items = context.media?.items ?? [];
  const refused = textProblem(input.text, items.length > 0) ?? mediaProblem(items);
  if (refused) return refused;
  const position = input.mediaIds?.length ?? 0;
  if (position >= items.length) return { ok: true, ...NO_EFFECT };
  return { ok: true, ...NO_EFFECT, upload: { mediaId: String(position) } };
}

const messageSchema = z.object({ message_id: z.int() });
const albumSchema = z.array(messageSchema).min(2).max(10);

// An album answers one message per file; any other count leaves a message nobody holds the id of.
function sent(reply: Reply, kind: "t" | "p" | "v" | "g" | "a", files = 1): ProviderResult {
  if (!reply.ok) return reply.result;
  const parsed =
    kind === "a"
      ? albumSchema.safeParse(reply.result)
      : messageSchema.transform((message) => [message]).safeParse(reply.result);
  if (!parsed.success || parsed.data.length !== files) return lost();
  if (parsed.data.some((message) => message.message_id <= 0)) return lost();
  const ids = parsed.data.map((message) => message.message_id).join(",");
  return { ok: true, effect: "confirmed", externalId: `${kind}:${ids}` };
}

interface Upload extends FormPart {
  /** What Telegram is told of a video, so that it is shown in its shape and with its length. */
  readonly shown: Readonly<Record<string, number>>;
}

function shownOf(item: MediaItem | undefined): Upload["shown"] {
  if (item === undefined || !item.mime.startsWith("video/")) return {};
  const { width, height, durationMs } = item;
  return {
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(durationMs === undefined ? {} : { duration: Math.round(durationMs / 1000) }),
  };
}

async function readMedia(
  context: AdapterContext,
): Promise<{ readonly files: readonly Upload[] } | { readonly refused: ProviderResult }> {
  const media = context.media;
  if (media === undefined) throw new Error("a post with media needs the media reader");
  const files: Upload[] = [];
  try {
    for (const [position, item] of media.items.entries()) {
      const file = await media.read(position);
      const filename = `file${position}.${FILE_TYPES[item.mime]?.[1]}`;
      const shown = shownOf(item);
      files.push({ name: `file${position}`, filename, type: item.mime, body: file.bytes, shown });
    }
  } catch (error) {
    if (error instanceof MediaReadError) return { refused: refusal("media_unreadable") };
    throw error;
  }
  return { files };
}

const formOf = (fields: Readonly<Record<string, string>>, files: readonly FormPart[]) =>
  multipartOf([...Object.entries(fields).map(([name, body]) => ({ name, body })), ...files]);

async function sendFiles(
  context: AdapterContext,
  { token, chatId, parent }: Target & { readonly parent?: object },
  files: readonly Upload[],
  caption: string,
): Promise<ProviderResult> {
  const [first] = files;
  const chat = {
    chat_id: chatId,
    ...(parent === undefined ? {} : { reply_parameters: JSON.stringify(parent) }),
  };
  const captioned: Record<string, string> = caption === "" ? {} : { caption, parse_mode: "HTML" };
  if (files.length === 1 && first !== undefined) {
    const [method, id] = ALONE[kindOf(first)];
    const stated = Object.fromEntries(
      Object.entries(first.shown).map(([name, value]) => [name, String(value)]),
    );
    const form = formOf({ ...chat, ...captioned, ...stated }, [{ ...first, name: kindOf(first) }]);
    return sentFiles(await callApi(context, token, { method, kind: "unknown", form }), id);
  }
  const group = files.map((file, index) => ({
    type: kindOf(file),
    media: `attach://${file.name}`,
    ...file.shown,
    ...(index === 0 ? captioned : {}),
  }));
  const form = formOf({ ...chat, media: JSON.stringify(group) }, files);
  const reply = await callApi(context, token, { method: "sendMediaGroup", kind: "unknown", form });
  return sentFiles(reply, "a", files.length);
}

// Telegram's phrases for a file it does not take, and a request too large to hold the files.
function sentFiles(reply: Reply, kind: "p" | "v" | "g" | "a", files = 1): ProviderResult {
  if (!reply.ok && (reply.phrase === "media_refused" || reply.status === 413))
    return refusingFile(reply.result);
  return sent(reply, kind, files);
}

// The message a follow-up answers: the first one of the parent. A parent that is gone fails the send rather than
// letting it arrive as a message of its own.
function replyTo(parent: string) {
  const id = parseId(parent)?.ids[0];
  return id === undefined ? undefined : { message_id: id, allow_sending_without_reply: false };
}

async function commit(context: AdapterContext, input: CommitInput): Promise<ProviderResult> {
  const { token, chatId } = targetOf(input.account);
  const items = context.media?.items ?? [];
  const refused = textProblem(input.text, items.length > 0) ?? mediaProblem(items);
  if (refused) return refused;
  const parent = input.replyToExternalId;
  const reply = parent === undefined ? undefined : replyTo(parent);
  if (parent !== undefined && reply === undefined) return refusal("bad_external_id");
  const text = escapeHtml(input.text);
  if (items.length === 0) {
    const json = {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      ...(reply === undefined ? {} : { reply_parameters: reply }),
    };
    return sent(await callApi(context, token, { method: "sendMessage", kind: "unknown", json }), "t");
  }
  const read = await readMedia(context);
  if ("refused" in read) return read.refused;
  const to = { token, chatId, ...(reply === undefined ? {} : { parent: reply }) };
  return sendFiles(context, to, read.files, text);
}

// A repeated edit or delete is harmless and no read exists, so both say how a lost answer may be retried.
async function edit(
  context: AdapterContext,
  post: RemotePost,
  input: { readonly text: string },
): Promise<ProviderResult> {
  const { token, chatId } = targetOf(post.account);
  const parsed = parseId(post.externalId);
  if (parsed === undefined) return refusal("bad_external_id");
  const withMedia = parsed.kind !== "t";
  const refused = withMedia && input.text === "" ? undefined : textProblem(input.text, withMedia);
  if (refused) return refused;
  const text = escapeHtml(input.text);
  const body = { chat_id: chatId, message_id: parsed.ids[0], parse_mode: "HTML" };
  const call: Call = withMedia
    ? { method: "editMessageCaption", kind: "retryable_after_send", json: { ...body, caption: text } }
    : { method: "editMessageText", kind: "retryable_after_send", json: { ...body, text } };
  const reply = await callApi(context, token, call);
  // Telegram refuses an edit that changes nothing; the post already reads as wanted.
  if (reply.ok || reply.phrase === "not_modified") {
    return { ok: true, effect: "confirmed", externalId: post.externalId as string };
  }
  return reply.result;
}

async function remove(context: AdapterContext, post: RemotePost): Promise<ProviderResult> {
  const { token, chatId } = targetOf(post.account);
  const parsed = parseId(post.externalId);
  if (parsed === undefined) return refusal("bad_external_id");
  // One call per message: `deleteMessages` skips what it cannot find and still answers true, so it proves nothing about
  // an album (core.telegram.org/bots/api#deletemessages, read 2026-11-27). A message already gone is what a delete
  // wants; the first refusal ends the delete and is its answer, and a repeat starts over harmlessly.
  let deleted = 0;
  for (const id of parsed.ids) {
    const reply = await callApi(context, token, {
      method: "deleteMessage",
      kind: "retryable_after_send",
      json: { chat_id: chatId, message_id: id },
    });
    if (reply.ok) deleted += 1;
    else if (reply.phrase !== "message_gone") return reply.result;
  }
  return deleted > 0 ? { ok: true, effect: "confirmed" } : { ok: true, ...NO_EFFECT };
}

// An address that cannot be read is not "no webhook": the answer is then unknown and the bot does not pass.
const webhookInfo = z.object({ url: z.string().max(2048) });

// `getUpdates` fails while a webhook is set (core.telegram.org/bots/api#getupdates, read 2026-11-27), and a webhook
// is something the person set elsewhere: the bot is refused rather than its webhook removed.
async function verifySecret(context: AdapterContext, input: VerifySecretInput): Promise<ProviderResult> {
  if (input.kind !== "bot_token") return refusal("wrong_secret_kind");
  const bot = await getMe(context, input.secret);
  if (!bot.found) return bot.result;
  const info = await callApi(context, input.secret, { method: "getWebhookInfo", kind: "read" });
  if (!info.ok) return info.result;
  const webhook = webhookInfo.safeParse(info.result);
  if (!webhook.success) return errorResult({ ...NO_EFFECT, errorClass: "unknown" });
  if (webhook.data.url !== "") return refusal("webhook_set");
  const { id, username, first_name: name } = bot.value;
  return {
    ok: true,
    ...NO_EFFECT,
    identity: {
      providerAccountId: String(id),
      accountKind: "bot",
      displayName: name === "" ? (username ?? String(id)) : name,
      ...(username === undefined ? {} : { handle: username }),
    },
  };
}

const chatSchema = z.object({ type: z.string().max(32) });

// A plain member may post in a group but not in a channel, so the chat's type decides. A chat the bot can no longer
// read at all (removed, deleted) has no type: `undefined`, which the caller reads as lost rights.
async function chatTypeOf(
  context: AdapterContext,
  token: SealedSecret,
  chatId: string,
): Promise<Found<string | undefined>> {
  const reply = await callApi(context, token, { method: "getChat", kind: "read", json: { chat_id: chatId } });
  if (!reply.ok) {
    if (reply.status === 400 || reply.status === 403) return { found: true, value: undefined };
    return { found: false, result: reply.result };
  }
  const chat = chatSchema.safeParse(reply.result);
  if (!chat.success) return { found: false, result: errorResult({ ...NO_EFFECT, errorClass: "unknown" }) };
  return { found: true, value: chat.data.type };
}

// The bot's own membership says whether it can still write. Losing that is a refusal that will not pass by itself, but
// it is no revocation: the channel stays connected.
async function inspect(context: AdapterContext, input: InspectInput): Promise<ProviderResult> {
  const { token, chatId } = targetOf({
    accessToken: input.accessToken,
    ...(input.providerAccountId === undefined ? {} : { providerAccountId: input.providerAccountId }),
  });
  const bot = await getMe(context, token);
  if (!bot.found) return bot.result;
  const chat = await chatTypeOf(context, token, chatId);
  if (!chat.found) return chat.result;
  if (chat.value === undefined) return refusal("chat_unreachable");
  const may = await mayPostIn(context, token, { botId: bot.value.id, chatId, chatType: chat.value });
  if (!may.found) return may.result;
  return may.value ? { ok: true, ...NO_EFFECT, health: "ok" } : refusal("may_not_post");
}

const readBack = async (): Promise<ProviderResult> => refusal("no_read_back");

// `getChat` answers the chat's photo as file ids and `getFile` the path of one (core.telegram.org/bots/api#chatphoto
// and #getfile, read 2027-01-01). A path is taken only as plain segments, so it can add nothing else to the address.
const photoSchema = z.object({ photo: z.object({ small_file_id: z.string().max(512) }).optional() });
const fileSchema = z.object({
  file_path: z
    .string()
    .max(256)
    .regex(/^[\w-]+(\/[\w-]+)*(\.\w+)?$/),
});

async function picture(context: AdapterContext, input: InspectInput): Promise<ProviderResult> {
  const { accessToken: token, providerAccountId: chatId } = input;
  if (chatId === undefined) return refusal("bad_request");
  const chat = await callApi(context, token, { method: "getChat", kind: "read", json: { chat_id: chatId } });
  if (!chat.ok) return chat.result;
  const shown = photoSchema.safeParse(chat.result);
  if (!shown.success) return errorResult({ ...NO_EFFECT, errorClass: "unknown" });
  if (shown.data.photo === undefined) return { ok: true, ...NO_EFFECT };
  const json = { file_id: shown.data.photo.small_file_id };
  const named = await callApi(context, token, { method: "getFile", kind: "read", json });
  if (!named.ok) return named.result;
  const file = fileSchema.safeParse(named.result);
  if (!file.success) return errorResult({ ...NO_EFFECT, errorClass: "unknown" });
  return downloadFile(context, token, file.data.file_path);
}

const connect: ConnectAdapter = { verifySecret, pollChallenge };

export const createTelegramAdapter = (): ProviderAdapter => ({
  prepare,
  commit,
  readBack,
  edit,
  delete: remove,
  inspect,
  picture,
  connect,
});
