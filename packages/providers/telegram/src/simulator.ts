import type {
  MatrixFault,
  MatrixOperation,
  StoredPost,
} from "@shoutory/provider-sdk/conformance/fault-matrix";
import {
  type Handler,
  type SimReply,
  type Simulator,
  startSimulator,
} from "@shoutory/testkit/simulator/server";

// The Bot API as core.telegram.org/bots/api documents it (read 2026-11-27): every method is a POST to
// /bot<token>/<method> and answers `{ok, result}` or `{ok:false, error_code, description, parameters?}`. The token is a
// path segment, so the simulator never writes a path into a log. As a real bot was answered (recorded 2026-12-29 and
// 2026-12-31): `deleteMessage` refuses a message that is gone and one older than 48 hours, a malformed token is not
// found, and a second `getUpdates` ends the one still waiting.

export interface TelegramSimulator extends Simulator {
  issueToken(): string;
  arm(operation: MatrixOperation | "upload", fault: MatrixFault): void;
  stored(): readonly StoredPost[];
  /** The chat each stored message was sent to, by its external id. */
  channels(): Readonly<Record<string, string>>;
  /** A person writes in a chat the bot is in; `channel` posts reach the bot as channel posts. */
  say(chat: Chat, text: string): void;
  /** Says what a chat is; one nobody has written in is a supergroup. */
  setChat(chat: Chat): void;
  /** What `getChatMember` answers for the bot in a chat (an administrator by default). */
  setMember(chatId: number, member: Readonly<Record<string, unknown>>): void;
  setWebhook(url: string): void;
}

const FIRST_BOT_ID = 777000;

interface Bot {
  readonly id: number;
  readonly is_bot: true;
  readonly first_name: string;
  readonly username: string;
}
const TEXT_LIMIT = 4096;
const CAPTION_LIMIT = 1024;
const PHOTO_LIMIT = 10_485_760;
const VIDEO_LIMIT = 52_428_800;
const DELETE_WINDOW_MS = 48 * 3_600_000;

// The members a live `getMe` answered besides the bot's name.
const ME_FACTS = {
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  supports_guest_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  has_topic_sidebar: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

// What a live `getChat` of a private channel answered besides its id, type and title.
const CHANNEL_FACTS = {
  invite_link: "https://t.me/+simulated",
  can_send_gift: true,
  has_visible_history: true,
  can_send_paid_media: true,
  accepted_gift_types: {
    unlimited_gifts: true,
    limited_gifts: true,
    unique_gifts: true,
    premium_subscription: true,
    gifts_from_channels: true,
  },
  available_reactions: [],
  max_reaction_count: 11,
  accent_color_id: 0,
};

// The rights a live `getChatMember` listed for a bot that administers a channel.
const ADMINISTRATOR = {
  status: "administrator",
  can_be_edited: false,
  can_manage_chat: true,
  can_change_info: true,
  can_post_messages: true,
  can_edit_messages: true,
  can_delete_messages: true,
  can_invite_users: true,
  can_restrict_members: true,
  can_promote_members: true,
  can_manage_video_chats: true,
  can_post_stories: true,
  can_edit_stories: true,
  can_delete_stories: true,
  can_manage_direct_messages: true,
  can_send_welcome_messages: true,
  is_anonymous: false,
  can_manage_voice_chats: true,
};

interface Message {
  readonly externalId: string;
  readonly kind: "t" | "p" | "v" | "g" | "a";
  text: string;
  readonly replyToExternalId?: string;
}

interface Chat {
  readonly id: number;
  readonly type: "channel" | "supergroup";
  readonly title: string;
}

// A `Message` as the answer holds it, by the members live sends to a channel answered (recorded 2026-12-29).
type Sent = Readonly<Record<string, unknown>>;

interface State {
  readonly now: () => Date;
  readonly sentAt: Map<number, number>;
  /** Ends the `getUpdates` that is still waiting, if there is one. */
  endPoll: (() => void) | undefined;
  readonly sent: Map<number, Sent>;
  readonly tokens: Map<string, Bot>;
  readonly messages: Map<string, Message>;
  readonly channels: Record<string, string>;
  readonly byId: Map<number, string>;
  readonly updates: { update_id: number; [key: string]: unknown }[];
  readonly members: Map<number, Readonly<Record<string, unknown>>>;
  readonly chats: Map<number, Chat>;
  webhook: string;
  nextMessage: number;
  nextUpdate: number;
}

const fail = (status: number, description: string, parameters?: unknown): SimReply => ({
  status,
  body: { ok: false, error_code: status, description, ...(parameters === undefined ? {} : { parameters }) },
});
const answer = (result: unknown): SimReply => ({ status: 200, body: { ok: true, result } });

interface Part {
  readonly name: string;
  readonly bytes: Buffer;
}

// A multipart/form-data body (RFC 7578): parts split on the boundary line, each with its headers, a blank line and the content.
function partsOf(request: { headers: Readonly<Record<string, string>>; body: Buffer }): Part[] {
  const boundary = /boundary=([^;]+)/.exec(request.headers["content-type"] ?? "")?.[1];
  if (boundary === undefined) return [];
  const parts: Part[] = [];
  const marker = Buffer.from(`--${boundary}`);
  let at = request.body.indexOf(marker);
  while (at !== -1) {
    const start = at + marker.length;
    const next = request.body.indexOf(marker, start);
    if (next === -1) break;
    const part = request.body.subarray(start + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    const name = /name="([^"]*)"/.exec(part.subarray(0, split).toString("utf8"))?.[1];
    if (name !== undefined) parts.push({ name, bytes: Buffer.from(part.subarray(split + 4)) });
    at = next;
  }
  return parts;
}

type Fields = Readonly<Record<string, unknown>>;

function fieldsOf(request: { headers: Readonly<Record<string, string>>; body: Buffer }): {
  fields: Fields;
  files: Map<string, Buffer>;
} {
  if ((request.headers["content-type"] ?? "").startsWith("application/json")) {
    return { fields: JSON.parse(request.body.toString("utf8")) as Fields, files: new Map() };
  }
  const parts = partsOf(request);
  const files = new Map(parts.map((part) => [part.name, part.bytes]));
  return {
    fields: Object.fromEntries(parts.map((part) => [part.name, part.bytes.toString("utf8")])),
    files,
  };
}

const authorized =
  (
    state: State,
    run: (
      fields: Fields,
      files: Map<string, Buffer>,
      effect: () => void,
      bot: Bot,
    ) => SimReply | Promise<SimReply>,
  ): Handler =>
  (request, { effect }) => {
    const token = (request.params.bot ?? "").replace(/^bot/, "");
    if (!/^\d+:/.test(token)) return fail(404, "Not Found");
    const bot = state.tokens.get(token);
    if (bot === undefined) return fail(401, "Unauthorized");
    const { fields, files } = fieldsOf(request);
    return run(fields, files, effect, bot);
  };

const chatOf = (fields: Fields): number => Number(fields.chat_id);

const chatFacts = (state: State, id: number): Chat =>
  state.chats.get(id) ?? { id, type: "supergroup", title: "Simulated chat" };

// A channel's post is signed by the channel, any other message by its sender.
function envelope(state: State, chatId: number, id: number): Sent {
  const chat = chatFacts(state, chatId);
  const sender =
    chat.type === "channel"
      ? { sender_chat: chat }
      : { from: { id: FIRST_BOT_ID, is_bot: true, first_name: "Shoutory Sim" } };
  return { message_id: id, ...sender, chat, date: 1 };
}

// One message for each content, under one external id.
function store(
  state: State,
  { kind, text, chatId }: { kind: Message["kind"]; text: string; chatId: number },
  contents: readonly Sent[],
  replyToExternalId?: string,
): Sent[] {
  const ids = contents.map(() => state.nextMessage++);
  const externalId = `${kind}:${ids.join(",")}`;
  const reply = replyToExternalId === undefined ? {} : { replyToExternalId };
  state.messages.set(externalId, { externalId, kind, text, ...reply });
  state.channels[externalId] = String(chatId);
  for (const id of ids) state.byId.set(id, externalId);
  return contents.map((content, at) => {
    const id = ids[at] ?? 0;
    const message = { ...envelope(state, chatId, id), ...content };
    state.sent.set(id, message);
    state.sentAt.set(id, state.now().getTime());
    return message;
  });
}

const captioned = (caption: string): Sent => (caption === "" ? {} : { caption });

const fileIds = (name: string, size: number) => ({
  file_id: `simulator-${name}-file`,
  file_unique_id: `simulator-${name}-unique`,
  file_size: size,
});

const shape = { width: 96, height: 64 };

function documentOf(name: string, mime: string, size: number) {
  const thumbnail = { ...fileIds(`${name}-thumbnail`, 100), ...shape };
  return { file_name: name, mime_type: mime, thumbnail, thumb: thumbnail, ...fileIds(name, size) };
}

const videoOf = (name: string, size: number) => ({
  duration: 1,
  ...shape,
  ...documentOf(name, "video/mp4", size),
});

const photoOf = (size: number) => ({ photo: [{ ...fileIds("photo", size), ...shape }] });

// A small GIF sent with `sendAnimation` came back as a `document` (recorded 2026-12-29), and every animation is answered
// so here. VERIFY what a real bot answers for a larger one.
function mediaOf(name: string, file: Buffer): Sent {
  if (name === "photo") return photoOf(file.length);
  if (name === "video") return { video: videoOf("video.mp4", file.length) };
  return { document: documentOf("animation.gif", "image/gif", file.length) };
}

function sendMessage(state: State): Handler {
  return authorized(state, (fields, _files, effect) => {
    const text = String(fields.text ?? "");
    if (text === "") return fail(400, "Bad Request: message text is empty");
    if ([...text].length > TEXT_LIMIT) return fail(400, "Bad Request: message is too long");
    const reply = fields.reply_parameters as { message_id?: number } | undefined;
    const parent = reply === undefined ? undefined : state.byId.get(Number(reply.message_id));
    if (reply !== undefined && parent === undefined) {
      return fail(400, "Bad Request: message to be replied not found");
    }
    effect();
    return answer(store(state, { kind: "t", text, chatId: chatOf(fields) }, [{ text }], parent)[0]);
  });
}

// sendPhoto, sendVideo and sendAnimation: one file in the field of its name, under one caption.
function sendFile(state: State, name: string, kind: Message["kind"], limit: number): Handler {
  return authorized(state, (fields, files, effect) => {
    const caption = String(fields.caption ?? "");
    const file = files.get(name);
    if (file === undefined) return fail(400, "Bad Request: wrong file identifier/HTTP URL specified");
    if (file.length > limit) return fail(400, "Bad Request: file is too big");
    if (caption.length > CAPTION_LIMIT) return fail(400, "Bad Request: message caption is too long");
    effect();
    const content = { ...mediaOf(name, file), ...captioned(caption) };
    return answer(store(state, { kind, text: caption, chatId: chatOf(fields) }, [content])[0]);
  });
}

interface AlbumItem {
  readonly type: "photo" | "video";
  readonly media: string;
  readonly caption?: string;
}

function sendMediaGroup(state: State): Handler {
  return authorized(state, (fields, files, effect) => {
    const group = JSON.parse(String(fields.media ?? "[]")) as AlbumItem[];
    if (group.length < 2 || group.length > 10) return fail(400, "Bad Request: wrong number of files");
    const attached = group.map((item) => files.get(item.media.replace("attach://", "")));
    if (attached.includes(undefined))
      return fail(400, "Bad Request: wrong file identifier/HTTP URL specified");
    effect();
    const message = { kind: "a", text: group[0]?.caption ?? "", chatId: chatOf(fields) } as const;
    const mediaGroup = { media_group_id: `simulator-group-${state.nextMessage}` };
    const contents = group.map((item, at) => ({
      ...mediaGroup,
      ...mediaOf(item.type, attached[at] ?? Buffer.alloc(0)),
      ...captioned(item.caption ?? ""),
    }));
    return answer(store(state, message, contents));
  });
}

const messageOf = (state: State, fields: Fields): Message | undefined => {
  const externalId = state.byId.get(Number(fields.message_id));
  return externalId === undefined ? undefined : state.messages.get(externalId);
};

function edit(state: State, field: "text" | "caption"): Handler {
  return authorized(state, (fields, _files, effect) => {
    const message = messageOf(state, fields);
    if (message === undefined) return fail(400, "Bad Request: message to edit not found");
    const text = String(fields[field] ?? "");
    if (text === message.text) return fail(400, "Bad Request: message is not modified");
    message.text = text;
    effect();
    const id = Number(fields.message_id);
    const { [field]: _old, ...kept } = state.sent.get(id) ?? envelope(state, chatOf(fields), id);
    const edited = { ...kept, edit_date: 2, ...(text === "" ? {} : { [field]: text }) };
    state.sent.set(id, edited);
    return answer(edited);
  });
}

function remove(state: State): Handler {
  return authorized(state, (fields, _files, effect) => {
    const id = Number(fields.message_id);
    const externalId = state.byId.get(id);
    if (externalId === undefined) return fail(400, "Bad Request: message to delete not found");
    if (state.now().getTime() - (state.sentAt.get(id) ?? 0) > DELETE_WINDOW_MS) {
      return fail(400, "Bad Request: message can't be deleted");
    }
    state.byId.delete(id);
    if (![...state.byId.values()].includes(externalId)) state.messages.delete(externalId);
    effect();
    return answer(true);
  });
}

// A long poll waits its timeout out unless another one arrives; true says this one was ended by that other.
function waitForAnother(state: State, milliseconds: number): Promise<boolean> {
  state.endPoll?.();
  state.endPoll = undefined;
  if (milliseconds <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      state.endPoll = undefined;
      resolve(false);
    }, milliseconds);
    state.endPoll = () => {
      clearTimeout(timer);
      resolve(true);
    };
  });
}

function getUpdates(state: State): Handler {
  return authorized(state, async (fields) => {
    if (state.webhook !== "")
      return fail(409, "Conflict: can't use getUpdates method while webhook is active");
    if (await waitForAnother(state, Number(fields.timeout ?? 0) * 1000))
      return fail(409, `${DESCRIPTIONS[409]}; make sure that only one bot instance is running`);
    const offset = Number(fields.offset ?? 0);
    state.updates.splice(
      0,
      state.updates.length,
      ...state.updates.filter((item) => item.update_id >= offset),
    );
    return answer(state.updates.slice(0, Number(fields.limit ?? 100)));
  });
}

// Telegram has no read of a message and takes no upload apart from a send, so the matrix arms neither.
const ROUTES: Readonly<Partial<Record<MatrixOperation | "upload", string>>> = {
  commit: "POST /:bot/sendMessage",
  delete: "POST /:bot/deleteMessage",
  edit: "POST /:bot/editMessageText",
};

const DESCRIPTIONS: Readonly<Record<number, string>> = {
  401: "Unauthorized",
  403: "Forbidden: bot was kicked from the channel chat",
  409: "Conflict: terminated by other getUpdates request",
  413: "Request Entity Too Large",
  429: "Too Many Requests: retry after 7",
};

function answerTo(fault: MatrixFault) {
  if (fault.kind !== "respond") return fault;
  const seconds =
    fault.retryAfter !== undefined && /^-?\d+$/.test(fault.retryAfter) ? Number(fault.retryAfter) : undefined;
  const description =
    fault.status === 400
      ? `Bad Request: ${fault.providerCode ?? "bad request"}`
      : (DESCRIPTIONS[fault.status] ?? "Internal Server Error");
  return {
    kind: "respond" as const,
    status: fault.status,
    body: {
      ok: false,
      error_code: fault.status,
      description,
      ...(seconds === undefined ? {} : { parameters: { retry_after: seconds } }),
      ...(fault.echoId === undefined ? {} : { id: fault.echoId }),
    },
    ...(fault.retryAfter === undefined ? {} : { headers: { "retry-after": fault.retryAfter } }),
    ...(fault.afterEffect === undefined ? {} : { afterEffect: fault.afterEffect }),
  };
}

// Every token is its own bot, as in Telegram, where the token starts with the bot's id.
function botNumber(position: number): Bot {
  return {
    id: FIRST_BOT_ID + position - 1,
    is_bot: true,
    first_name: "Shoutory Sim",
    username: position === 1 ? "shoutory_sim_bot" : `shoutory_sim_${position}_bot`,
  };
}

const emptyState = (now: () => Date): State => ({
  now,
  sentAt: new Map(),
  endPoll: undefined,
  tokens: new Map(),
  messages: new Map(),
  channels: {},
  byId: new Map(),
  updates: [],
  members: new Map(),
  chats: new Map(),
  webhook: "",
  nextMessage: 100,
  nextUpdate: 1,
  sent: new Map(),
});

export async function startTelegramSimulator(options: {
  readonly now: () => Date;
}): Promise<TelegramSimulator> {
  const state = emptyState(options.now);
  const simulator = await startSimulator(routesOf(state));
  let issued = 0;
  return {
    ...simulator,
    issueToken(): string {
      const bot = botNumber(++issued);
      const token = `${bot.id}:simulator-token-${issued}`;
      state.tokens.set(token, bot);
      return token;
    },
    arm(operation, fault): void {
      const route = ROUTES[operation];
      if (route === undefined) throw new Error(`the Telegram simulator plays no ${operation} fault`);
      simulator.faults.failNext(route, answerTo(fault));
    },
    stored: () => [...state.messages.values()].map(({ kind: _kind, ...post }) => post),
    channels: () => state.channels,
    say(chat, text): void {
      const post = { text, chat };
      state.chats.set(chat.id, chat);
      const key = chat.type === "channel" ? "channel_post" : "message";
      state.updates.push({ update_id: state.nextUpdate++, [key]: post });
    },
    setChat: (chat) => void state.chats.set(chat.id, chat),
    setMember: (chatId, member) => void state.members.set(chatId, member),
    setWebhook: (url) => {
      state.webhook = url;
    },
  };
}

function routesOf(state: State): Readonly<Record<string, Handler>> {
  return {
    "POST /:bot/getMe": authorized(state, (_fields, _files, _effect, bot) =>
      answer({ ...bot, ...ME_FACTS, active_usernames: [bot.username] }),
    ),
    "POST /:bot/getWebhookInfo": authorized(state, () => answer({ url: state.webhook })),
    "POST /:bot/getChatMember": authorized(state, (fields, _files, _effect, bot) =>
      answer(state.members.get(chatOf(fields)) ?? { ...ADMINISTRATOR, user: bot }),
    ),
    // getChat answers the chat's type; a chat nobody has written in is a supergroup.
    "POST /:bot/getChat": authorized(state, (fields) => {
      const id = chatOf(fields);
      const { type, title } = chatFacts(state, id);
      return answer(type === "channel" ? { id, title, type, ...CHANNEL_FACTS } : { id, type });
    }),
    "POST /:bot/getUpdates": getUpdates(state),
    "POST /:bot/sendMessage": sendMessage(state),
    "POST /:bot/sendPhoto": sendFile(state, "photo", "p", PHOTO_LIMIT),
    "POST /:bot/sendVideo": sendFile(state, "video", "v", VIDEO_LIMIT),
    "POST /:bot/sendAnimation": sendFile(state, "animation", "g", VIDEO_LIMIT),
    "POST /:bot/sendMediaGroup": sendMediaGroup(state),
    "POST /:bot/editMessageText": edit(state, "text"),
    "POST /:bot/editMessageCaption": edit(state, "caption"),
    "POST /:bot/deleteMessage": remove(state),
  };
}
