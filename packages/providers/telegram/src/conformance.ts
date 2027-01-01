import { readFile } from "node:fs/promises";
import { SealedSecret } from "@shoutory/core/crypto";
import type { AccountAccess, MediaReader } from "@shoutory/provider-sdk/adapter";
import type {
  Probe,
  ProviderConformance,
  Scenario,
  ScenarioContext,
} from "@shoutory/provider-sdk/conformance/run";
import {
  answered,
  classAndStatus,
  commitOf,
  deletePost,
  editedPost,
  lostSend,
  sentPost,
  standardScenarios,
  utf16Scenarios,
} from "@shoutory/provider-sdk/conformance/scenarios";
import { requestPolicyOf } from "@shoutory/provider-sdk/egress/policy";
import { createTelegramAdapter } from "./adapter.js";
import { callApi, getMe } from "./api.js";
import { telegramManifest } from "./manifest.js";
import { startTelegramSimulator } from "./simulator.js";

const SIMULATED_CHAT = "-1001234567890";
const OLD_KEY = "old";
const UPDATES_WAIT_SECONDS = 2;
const OLD_POST_MS = 49 * 3_600_000;

const field = (credentials: Readonly<Record<string, string>>, name: string): string => {
  const value = credentials[name];
  if (value === undefined || value === "") throw new Error(`the credential file has no ${name}`);
  return value;
};

const accountOf = (token: string, chatId: string): AccountAccess => ({
  accessToken: new SealedSecret(token),
  providerAccountId: chatId,
});

const read = (scenario: ScenarioContext, method: string, json: Record<string, unknown>) =>
  callApi(scenario.context, scenario.account.accessToken, { method, kind: "read", json });

// getChat answers the chat's type and, for a public one, its username; a private chat has none. A channel's posts are
// forwarded to the chat it is linked to, where others may read them (core.telegram.org/bots/api#chatfullinfo).
async function verify(scenario: ScenarioContext): Promise<string | undefined> {
  const chat = await read(scenario, "getChat", { chat_id: scenario.account.providerAccountId });
  if (!chat.ok) {
    // Only an answer is a refusal: a failed line or a server error says nothing of the chat.
    const refused = chat.status !== undefined && chat.status < 500;
    const why = classAndStatus({ errorClass: chat.result.errorClass, httpStatus: chat.status });
    return `getChat ${refused ? "was refused" : "got no answer"} (${why})`;
  }
  const found = chat.result as { type?: string; username?: string; linked_chat_id?: number };
  if (found.username !== undefined) return "the chat has a public username";
  if (found.linked_chat_id !== undefined) return "the chat is linked to another chat";
  return found.type === undefined ? "getChat gave no chat type" : undefined;
}

// The id has the adapter's own shape, so its delete takes it.
async function sendRaw(scenario: ScenarioContext, text: string): Promise<string | undefined> {
  const reply = await callApi(scenario.context, scenario.account.accessToken, {
    method: "sendMessage",
    kind: "unknown",
    json: { chat_id: scenario.account.providerAccountId, text },
  });
  // A refusal is an answer this step is after.
  if (!reply.ok) {
    answered(reply.result);
    return undefined;
  }
  const sent = reply.result as { message_id?: number };
  if (sent.message_id === undefined) throw lostSend({ errorClass: "unknown", httpStatus: 200 });
  return `t:${sent.message_id}`;
}

const chatRights: Scenario = {
  id: "chat-rights",
  title: "what the bot may do in the chat, for a group and a topic",
  phase: 1,
  async run(scenario) {
    const bot = await getMe(scenario.context, scenario.account.accessToken);
    await read(scenario, "getChat", { chat_id: scenario.account.providerAccountId });
    if (bot.found)
      await read(scenario, "getChatMember", {
        chat_id: scenario.account.providerAccountId,
        user_id: bot.value.id,
      });
  },
};

// Two readers of one bot's updates: Telegram answers the second one with a conflict.
const updatesConflict: Scenario = {
  id: "updates-conflict",
  title: "two getUpdates readers of one bot",
  phase: 1,
  async run(scenario) {
    const poll = () => read(scenario, "getUpdates", { offset: 0, timeout: UPDATES_WAIT_SECONDS });
    await Promise.all([poll(), poll()]);
  },
};

const writeOld: Scenario = {
  id: "write-old",
  title: "publish a post that a later delete tries after 48 hours",
  phase: 1,
  async run(scenario) {
    const result = await scenario.adapter.commit(
      scenario.context,
      commitOf(scenario, "Conformance run: old post.", "conformance-old-1"),
    );
    const externalId = sentPost(scenario, "write-old", result);
    if (externalId !== undefined) scenario.state.set(OLD_KEY, externalId);
  },
};

const deleteOld: Scenario = {
  id: "delete-old",
  title: "delete the old post after it was seen",
  phase: 2,
  async run(scenario) {
    const externalId = scenario.state.get(OLD_KEY);
    if (externalId === undefined) return;
    await scenario.confirmSeen("the old post");
    // A live run has waited this long between its phases.
    scenario.elapse(OLD_POST_MS);
    await deletePost(scenario, externalId);
  },
};

// The files of the probes, made with ffmpeg 9.1 from its `testsrc`, `testsrc2` and `color` sources at 96x64: one
// frame for each still picture, two seconds at 5 frames a second for the moving ones, one second of H.264 for the video.
const PROBE_FILES = {
  "photo.jpg": { mime: "image/jpeg" },
  "photo.png": { mime: "image/png" },
  "photo.webp": { mime: "image/webp" },
  "moving.webp": { mime: "image/webp", animated: true },
  "moving.gif": { mime: "image/gif", animated: true },
  "clip.mp4": { mime: "video/mp4", durationMs: 1000 },
} as const;

async function probeMedia(names: readonly (keyof typeof PROBE_FILES)[]): Promise<MediaReader> {
  const files = await Promise.all(
    names.map(async (name) => ({
      ...PROBE_FILES[name],
      bytes: await readFile(new URL(`../probes/${name}`, import.meta.url)),
    })),
  );
  return {
    items: files.map(({ bytes, ...facts }) => ({
      ...facts,
      size: bytes.byteLength,
      width: 96,
      height: 64,
      altText: null,
    })),
    read: async (position) => {
      const file = files[position];
      if (file === undefined) throw new Error(`there is no file ${position}`);
      return { bytes: file.bytes, altText: null };
    },
  };
}

async function sendProbe(
  scenario: ScenarioContext,
  id: string,
  text: string,
  names: readonly (keyof typeof PROBE_FILES)[] = [],
): Promise<string | undefined> {
  const context =
    names.length === 0 ? scenario.context : { ...scenario.context, media: await probeMedia(names) };
  const commit = commitOf(scenario, text, `conformance-${id}-1`);
  const externalId = sentPost(scenario, id, await scenario.adapter.commit(context, commit));
  if (externalId !== undefined) scenario.state.set(id, externalId);
  return externalId;
}

const sends = (id: string, title: string, ...names: readonly (keyof typeof PROBE_FILES)[]): Probe => ({
  id,
  title,
  run: async (scenario) => void (await sendProbe(scenario, id, `Conformance run: ${id}.`, names)),
});

const captionEdit: Probe = {
  id: "caption-edit",
  title: "edit the caption of a photo",
  async run(scenario) {
    const externalId = await sendProbe(scenario, "caption-edit", "Conformance run: caption.", ["photo.jpg"]);
    if (externalId === undefined) return;
    const post = { externalId, account: scenario.account };
    // Optional in the adapter's type; the probe test requires the `editMessageCaption` request this makes.
    const edited = await scenario.adapter.edit?.(scenario.context, post, {
      text: "Conformance run: caption, edited.",
    });
    editedPost(scenario, "caption-edit", edited);
  },
};

// A username has 5 to 32 characters (core.telegram.org/method/account.updateUsername, read 2026-12-29), so this one of
// 38 is nobody's.
const NOBODY = "@shoutory_conformance_nobody_holds_this";

const mentionUnknown: Probe = {
  id: "mention-unknown",
  title: "a mention of a name no account can have",
  run: async (scenario) =>
    void (await sendProbe(scenario, "mention-unknown", `Conformance run: ${NOBODY} is nobody.`)),
};

// Deletes every post the run holds an id of, each part of an album too.
const deleteProbes: Probe = {
  id: "delete-probes",
  title: "delete the posts of the run after they were seen",
  async run(scenario) {
    if (scenario.state.size === 0) return;
    await scenario.confirmSeen("the posts of this run");
    for (const [key, externalId] of [...scenario.state]) {
      const post = { externalId, account: scenario.account };
      const result = await scenario.adapter.delete(scenario.context, post);
      if (!result.ok) throw new Error(`a delete was refused (${result.providerCode ?? result.errorClass})`);
      scenario.state.delete(key);
    }
  },
};

const probes: readonly Probe[] = [
  sends("photo-jpeg", "a JPEG as a photo", "photo.jpg"),
  sends("photo-png", "a PNG as a photo", "photo.png"),
  sends("photo-webp", "a WebP as a photo", "photo.webp"),
  sends("photo-webp-moving", "a moving WebP as a photo", "moving.webp"),
  sends("send-gif", "a GIF as an animation", "moving.gif"),
  sends("send-video", "a video", "clip.mp4"),
  sends("send-album", "an album of a photo and a video", "photo.jpg", "clip.mp4"),
  captionEdit,
  mentionUnknown,
  deleteProbes,
];

export const telegramConformance: ProviderConformance = {
  facts: {
    id: telegramManifest.id,
    privateMode: true,
    verifies: ["getChat reports the chat type, no public username and no linked chat before the first write"],
    takesAsGiven: [
      "the bot token and chat id belong to the dedicated test bot and a private chat or channel",
    ],
  },
  adapter: createTelegramAdapter(),
  egress: () => {
    const policy = requestPolicyOf(telegramManifest, undefined);
    if (!policy) throw new Error("no egress policy");
    return policy;
  },
  settings: () => ({}),
  scenarios: [
    ...standardScenarios(),
    ...utf16Scenarios(telegramManifest.limits.textLength?.value ?? 0, sendRaw),
    chatRights,
    updatesConflict,
    writeOld,
    deleteOld,
  ],
  probes,
  verify,
  async startSimulator(clock) {
    const sim = await startTelegramSimulator({ now: () => clock.now() });
    // The live test chat is a channel, whose answers differ from a group's.
    sim.setChat({ id: Number(SIMULATED_CHAT), type: "channel", title: "Simulated channel" });
    return {
      account: accountOf(sim.issueToken(), SIMULATED_CHAT),
      badAccount: accountOf("conformance-bad-token-1", SIMULATED_CHAT),
      url: sim.url,
      close: () => sim.close(),
    };
  },
  liveAccounts: (credentials) => ({
    account: accountOf(field(credentials, "botToken"), field(credentials, "chatId")),
    badAccount: accountOf("conformance-bad-token-1", field(credentials, "chatId")),
  }),
};
