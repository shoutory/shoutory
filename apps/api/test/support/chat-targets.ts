import type { EgressRequest, EgressResponse } from "@shoutory/provider-sdk/egress";

// What a test needs to drive the team-chat target routes and deliveries: the body each kind is saved with, and an
// egress client that records every request and answers what the test says. The app is handed one client for each kind.
export const KINDS = ["slack", "discord", "telegram"] as const;
export type Kind = (typeof KINDS)[number];

export const HOSTS: Record<Kind, string> = {
  slack: "hooks.slack.com",
  discord: "discord.com",
  telegram: "api.telegram.org",
};

const SLACK_PATH = "/services/T0000TEST/B0000TEST/";
const DISCORD_PATH = "/api/webhooks/123456789012345678/";
const TELEGRAM_TOKEN_ID = "123456789:";
const TELEGRAM_CHAT = "-1001234567890";

/** The secret part of an address: a Slack or Discord webhook path ends in it, a Telegram token ends in it. */
export function bodyOf(kind: Kind, secret: string, change: Record<string, unknown> = {}) {
  const base = { kind, name: `Chat ${kind}`, event_groups: ["post_failed"] };
  const shape: Record<Kind, Record<string, unknown>> = {
    slack: { url: `https://${HOSTS.slack}${SLACK_PATH}${secret}` },
    discord: { url: `https://${HOSTS.discord}${DISCORD_PATH}${secret}` },
    // A bot token's secret part is a run of at least thirty characters; the canary stays at its start.
    telegram: { token: `${TELEGRAM_TOKEN_ID}${secret.padEnd(35, "x")}`, chat_id: TELEGRAM_CHAT },
  };
  return { ...base, ...shape[kind], ...change };
}

export interface Sent extends EgressRequest {
  readonly kind: string;
}
export const ok = (status = 200, headers: Record<string, string> = {}): EgressResponse => ({
  status,
  headers,
  body: new TextEncoder().encode("ok"),
  url: "https://hooks.example.test/in",
});

/** The client of the tests: `calls` holds each request, `reply` decides the answer, and `reset` clears both. */
export function chatEgress() {
  const calls: Sent[] = [];
  let reply: (request: Sent) => Promise<EgressResponse> | EgressResponse = () => ok();
  return {
    calls,
    answer(next: (request: Sent) => Promise<EgressResponse> | EgressResponse) {
      reply = next;
    },
    reset() {
      calls.length = 0;
      reply = () => ok();
    },
    forKind: (kind: string) => async (request: EgressRequest) => {
      const sent: Sent = { ...request, kind };
      calls.push(sent);
      return reply(sent);
    },
  };
}
