import { SealedSecret } from "@shoutory/core/crypto";
import type { AccountAccess } from "@shoutory/provider-sdk/adapter";
import type { ProviderConformance, Scenario, ScenarioContext } from "@shoutory/provider-sdk/conformance/run";
import { commitOf, standardScenarios, utf16Scenarios } from "@shoutory/provider-sdk/conformance/scenarios";
import { requestPolicyOf } from "@shoutory/provider-sdk/egress/policy";
import { createTelegramAdapter } from "./adapter.js";
import { callApi, getMe } from "./api.js";
import { telegramManifest } from "./manifest.js";
import { startTelegramSimulator } from "./simulator.js";

const SIMULATED_CHAT = "-1001234567890";
const OLD_KEY = "old";
const UPDATES_WAIT_SECONDS = 2;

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

// getChat answers the chat's type and, for a public one, its username; a private chat has none.
async function verify(scenario: ScenarioContext): Promise<string | undefined> {
  const chat = await read(scenario, "getChat", { chat_id: scenario.account.providerAccountId });
  if (!chat.ok) return "getChat was refused";
  const found = chat.result as { type?: string; username?: string };
  if (found.username !== undefined) return "the chat has a public username";
  return found.type === undefined ? "getChat gave no chat type" : undefined;
}

// The id has the adapter's own shape, so its delete takes it.
async function sendRaw(scenario: ScenarioContext, text: string): Promise<string | undefined> {
  const reply = await callApi(scenario.context, scenario.account.accessToken, {
    method: "sendMessage",
    kind: "unknown",
    json: { chat_id: scenario.account.providerAccountId, text },
  });
  const sent = reply.ok ? (reply.result as { message_id?: number }) : undefined;
  return sent?.message_id === undefined ? undefined : `t:${sent.message_id}`;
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
    if (result.ok && result.externalId !== undefined) scenario.state.set(OLD_KEY, result.externalId);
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
    await scenario.adapter.delete(scenario.context, { externalId, account: scenario.account });
  },
};

export const telegramConformance: ProviderConformance = {
  facts: {
    id: telegramManifest.id,
    privateMode: true,
    verifies: ["getChat reports the chat type and no public username before the first write"],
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
  verify,
  async startSimulator() {
    const sim = await startTelegramSimulator();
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
