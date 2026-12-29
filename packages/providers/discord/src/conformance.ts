import { SealedSecret } from "@shoutory/core/crypto";
import type { ProviderConformance, Scenario, ScenarioContext } from "@shoutory/provider-sdk/conformance/run";
import {
  CLEANUP_KEY,
  commitOf,
  deletePosts,
  editedPost,
  images,
  keepForCleanup,
  lostSend,
  sentPost,
  standardScenarios,
  tellRefused,
  utf16Scenarios,
} from "@shoutory/provider-sdk/conformance/scenarios";
import { requestPolicyOf } from "@shoutory/provider-sdk/egress/policy";
import { createDiscordAdapter } from "./adapter.js";
import { discordManifest } from "./manifest.js";
import { startDiscordSimulator } from "./simulator.js";

const FILE_COUNT = 11;
const SMALL_FILE_BYTES = 1024;
const PNG = "image/png";

const accountOf = (url: string) => ({ accessToken: new SealedSecret(url) });

// A send these steps expect to be refused. The adapter's own check of the files refuses some before anything is sent.
function withFiles(id: string, title: string, count: number, bytes: number): Scenario {
  return {
    id,
    title,
    phase: 1,
    async run(scenario) {
      const context = { ...scenario.context, media: images(PNG, count, bytes) };
      const result = await scenario.adapter.commit(
        context,
        commitOf(scenario, "Conformance run: files.", `conformance-${id}-1`),
      );
      if (result.providerCode === "invalid_input") tellRefused(scenario, id, result);
      else keepForCleanup(scenario, sentPost(scenario, id, result));
    },
  };
}

const NEVER_CONNECTED = new Set(["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED"]);

async function postRaw(scenario: ScenarioContext, text: string): Promise<Response> {
  try {
    return await scenario.context.fetch(`${scenario.account.accessToken.expose()}?wait=true`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: text }),
    });
  } catch (error) {
    const code = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code : undefined;
    if (code !== undefined && NEVER_CONNECTED.has(code))
      throw new Error(`the send never left (${code})`, { cause: error });
    throw new Error(lostSend().message, { cause: error });
  }
}

async function sendRaw(scenario: ScenarioContext, text: string): Promise<string | undefined> {
  const answer = await postRaw(scenario, text);
  // As in the adapter: a conflict or a server error may follow a created message.
  if (answer.status === 409 || answer.status >= 500) throw lostSend();
  if (!answer.ok) return undefined;
  const id = await sentId(answer);
  if (id === undefined) throw lostSend();
  return id;
}

// A parser's own message quotes the body, so it is not carried on.
async function sentId(answer: Response): Promise<string | undefined> {
  try {
    return ((await answer.json()) as { id?: string } | null)?.id;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const editKeepsAttachments: Scenario = {
  id: "edit-keeps-attachments",
  title: "edit the text of a post that has a file, then read it back",
  phase: 1,
  async run(scenario) {
    const context = { ...scenario.context, media: images(PNG, 1, SMALL_FILE_BYTES) };
    const sent = await scenario.adapter.commit(
      context,
      commitOf(scenario, "Conformance run: edit.", "conformance-edit-1"),
    );
    const externalId = sentPost(scenario, "edit-keeps-attachments", sent);
    keepForCleanup(scenario, externalId);
    if (externalId === undefined) return;
    const post = { externalId, account: scenario.account };
    const edited = await scenario.adapter.edit?.(scenario.context, post, {
      text: "Conformance run: edited.",
    });
    editedPost(scenario, "edit-keeps-attachments", edited);
    await scenario.adapter.readBack(scenario.context, post);
  },
};

const embed: Scenario = {
  id: "embed",
  title: "a post with an embed of a title, a text and a link",
  phase: 1,
  async run(scenario) {
    const sent = await scenario.adapter.commit(scenario.context, {
      ...commitOf(scenario, "Conformance run: embed.", "conformance-embed-1"),
      settings: {
        embed_title: "Conformance title",
        embed_text: "Conformance text.",
        embed_link: "https://example.com/conformance",
      },
    });
    keepForCleanup(scenario, sentPost(scenario, "embed", sent));
  },
};

// Two reads of the webhook itself: the answers carry the rate-limit headers the manifest still marks VERIFY.
const rateLimitHeaders: Scenario = {
  id: "rate-limit-headers",
  title: "the rate limit headers of two reads of the webhook",
  phase: 1,
  async run(scenario) {
    const url = scenario.account.accessToken.expose();
    await scenario.context.fetch(url);
    await scenario.context.fetch(url);
  },
};

const cleanup: Scenario = {
  id: "delete-probes",
  title: "delete the posts of the probes after they were seen",
  phase: 1,
  async run(scenario) {
    if (!scenario.state.has(CLEANUP_KEY)) return;
    await scenario.confirmSeen("the posts of the probes");
    await deletePosts(scenario, CLEANUP_KEY);
  },
};

export const discordConformance: ProviderConformance = {
  facts: {
    id: discordManifest.id,
    privateMode: true,
    verifies: ["the webhook host is one of the manifest's egress hosts"],
    takesAsGiven: ["the channel behind the webhook is private"],
  },
  adapter: createDiscordAdapter(),
  egress: () => {
    const policy = requestPolicyOf(discordManifest, undefined);
    if (!policy) throw new Error("no egress policy");
    return policy;
  },
  settings: () => ({}),
  scenarios: [
    ...standardScenarios(),
    ...utf16Scenarios(discordManifest.limits.textLength?.value ?? 0, sendRaw),
    withFiles("file-count", `${FILE_COUNT} files in one post`, FILE_COUNT, SMALL_FILE_BYTES),
    withFiles(
      "request-size",
      "one file that takes the request one byte above the documented size",
      1,
      (discordManifest.limits.requestMaxBytes?.value ?? 0) + 1,
    ),
    editKeepsAttachments,
    embed,
    rateLimitHeaders,
    cleanup,
  ],
  async startSimulator() {
    const sim = await startDiscordSimulator();
    return {
      account: accountOf(sim.urlFor()),
      badAccount: accountOf(sim.urlFor().replace(/\/[^/]+$/, "/conformance-bad-token-1")),
      url: sim.url,
      close: () => sim.close(),
    };
  },
  liveAccounts: (credentials) => {
    const url = credentials.webhookUrl;
    if (url === undefined || url === "") throw new Error("the credential file has no webhookUrl");
    return {
      account: accountOf(url),
      badAccount: accountOf(url.replace(/\/[^/]+$/, "/conformance-bad-token-1")),
    };
  },
};
