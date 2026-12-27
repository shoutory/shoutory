import { SealedSecret } from "@shoutory/core/crypto";
import type { ProviderConformance, Scenario, ScenarioContext } from "@shoutory/provider-sdk/conformance/run";
import {
  commitOf,
  images,
  standardScenarios,
  utf16Scenarios,
} from "@shoutory/provider-sdk/conformance/scenarios";
import { requestPolicyOf } from "@shoutory/provider-sdk/egress/policy";
import { createDiscordAdapter } from "./adapter.js";
import { discordManifest } from "./manifest.js";
import { startDiscordSimulator } from "./simulator.js";

const CLEANUP = "cleanup";
const FILE_COUNT = 11;
const SMALL_FILE_BYTES = 1024;
const PNG = "image/png";

const accountOf = (url: string) => ({ accessToken: new SealedSecret(url) });

const keep = (scenario: ScenarioContext, id: string | undefined) => {
  if (id !== undefined) scenario.state.set(CLEANUP, `${scenario.state.get(CLEANUP) ?? ""} ${id}`.trim());
};

// The probes send files straight to the commit, past the adapter's own local check, so the service gives the answer.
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
      keep(scenario, result.externalId);
    },
  };
}

async function sendRaw(scenario: ScenarioContext, text: string): Promise<string | undefined> {
  const answer = await scenario.context.fetch(`${scenario.account.accessToken.expose()}?wait=true`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: text }),
  });
  if (!answer.ok) return undefined;
  const sent = (await answer.json()) as { id?: string };
  return sent.id;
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
    keep(scenario, sent.externalId);
    if (sent.externalId === undefined) return;
    const post = { externalId: sent.externalId, account: scenario.account };
    await scenario.adapter.edit?.(scenario.context, post, { text: "Conformance run: edited." });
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
    keep(scenario, sent.externalId);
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
    const ids = (scenario.state.get(CLEANUP) ?? "").split(" ").filter(Boolean);
    if (ids.length === 0) return;
    await scenario.confirmSeen("the posts of the probes");
    for (const externalId of ids)
      await scenario.adapter.delete(scenario.context, { externalId, account: scenario.account });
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
