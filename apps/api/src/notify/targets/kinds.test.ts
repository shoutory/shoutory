import { describe, expect, it } from "vitest";
import { messageText, requestFor, type TargetKind } from "./kinds.js";

// What each kind is sent, as its provider documents it. Each row names the page and the day it was read.
// - Slack: https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/ (read 2026-12-06): a POST of
//   JSON with a top-level `text` to the webhook address; the answer is 200 with `ok`.
// - Discord: https://docs.discord.com/developers/resources/webhook (read 2026-12-06): a POST to
//   `/webhooks/{id}/{token}` with `content` (up to 2000 characters) and `allowed_mentions`; the answer is 204 with no
//   `wait`. The page lists JSON and form parameters and names no header, so the JSON content type is VERIFY against a
//   recorded answer.
// - Telegram: https://core.telegram.org/bots/api#sendmessage (read 2026-12-06): `https://api.telegram.org/bot<token>/
//   sendMessage`, JSON accepted, `chat_id`, `text` (1 to 4096 characters) and `link_preview_options` whose
//   `is_disabled` turns the preview off.
const SLACK = "https://hooks.slack.com/services/T0000TEST/B0000TEST/contract-hook";
const DISCORD = "https://discord.com/api/webhooks/123456789012345678/contract-hook";
const TELEGRAM = JSON.stringify({ token: `123456789:${"c".repeat(35)}`, chat_id: "-1001234567890" });

const ROWS: [TargetKind, string, string, Record<string, unknown>][] = [
  ["slack", SLACK, SLACK, { text: "TEXT" }],
  ["discord", DISCORD, DISCORD, { content: "TEXT", allowed_mentions: { parse: [] } }],
  [
    "telegram",
    TELEGRAM,
    `https://api.telegram.org/bot123456789:${"c".repeat(35)}/sendMessage`,
    { chat_id: "-1001234567890", text: "TEXT", link_preview_options: { is_disabled: true } },
  ],
];

describe("the request of each kind", () => {
  it.each(ROWS)(
    "%s is a JSON POST to the documented address with the documented body",
    (kind, secret, url, body) => {
      const sent = requestFor(kind, secret, "TEXT");
      expect(sent).toMatchObject({ url, method: "POST", headers: { "content-type": "application/json" } });
      expect(JSON.parse(String(sent.body))).toEqual(body);
    },
  );

  // With no public address there is no link, so the words alone must say what and where.
  it.each([
    ["needs_check", "A post needs a check.", "منشور يحتاج إلى مراجعة."],
    ["post_failed", "A post failed to publish.", "فشل نشر منشور."],
  ] as const)("of %s with no link names the thing and where to look", (group, en, ar) => {
    const text = messageText(group, undefined);
    expect(text).toContain(`${en} Open Notifications in Shoutory to see it.`);
    expect(text).toContain(`${ar} افتح الإشعارات في شاوتوري لتراه.`);
    expect(messageText(group, "https://app.example.test/w/x/notifications")).not.toContain("Open Notif");
  });

  it.each([
    ["post_failed", "edit", "A change to a published post could not be made."],
    ["post_failed", "delete", "A published post could not be deleted. It is still there."],
    ["post_missed", "edit", "A change to a published post was not tried in time."],
    ["post_missed", "delete", "A published post was not deleted in time. It is still there."],
  ] as const)("of %s for a failed %s has words of its own, not of a send", (group, change, en) => {
    expect(messageText(group, "https://app.example.test/w/x/notifications", change)).toContain(en);
  });

  it.each(["approval_requests", "feed_stopped", "test"] as const)(
    "the message of %s fits the shortest limit of the three kinds",
    (group) => {
      expect(messageText(group, "https://app.example.test/w/x/notifications").length).toBeLessThanOrEqual(
        2000,
      );
    },
  );
});
