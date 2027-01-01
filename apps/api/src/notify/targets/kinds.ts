import type { EgressRequest } from "@shoutory/provider-sdk/egress";

// The three kinds of team chat. Each has one fixed host: an address on any other host, with another path shape, on a
// plain scheme or a port, is refused when it is saved, so a delivery never reaches a place the kind does not name.
export const TARGET_KINDS = ["slack", "discord", "telegram"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const EVENT_GROUPS = [
  "approval_requests",
  "approval_results",
  "post_failed",
  "post_missed",
  "post_held",
  "needs_check",
  "channel_access",
  "feed_stopped",
  "webhooks",
  "ai_key",
] as const;
export type EventGroup = (typeof EVENT_GROUPS)[number];

/** What a member may switch for themselves: the chat groups, and what is only ever told to the post's author. */
export const PREFERENCE_GROUPS = [...EVENT_GROUPS, "published"] as const;

/** What the screens call each kind: they show it through a `{name}` placeholder and never hold the words. */
export const TARGET_KIND_NAMES: Readonly<Record<TargetKind, string>> = {
  slack: "Slack",
  discord: "Discord",
  telegram: "Telegram",
};

export const TARGET_HOSTS: Readonly<Record<TargetKind, string>> = {
  slack: "hooks.slack.com",
  discord: "discord.com",
  telegram: "api.telegram.org",
};

// The path shapes are the documented webhook forms; the short Slack path and the Discord host variants are unverified
// against the providers' own pages, so only the forms below are accepted.
const WEBHOOK_PATH: Record<"slack" | "discord", RegExp> = {
  slack: /^\/services\/[A-Za-z0-9]{1,32}\/[A-Za-z0-9]{1,32}\/[A-Za-z0-9_-]{1,64}$/,
  discord: /^\/api\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{1,128}$/,
};
const TELEGRAM_TOKEN = /^\d{5,12}:[A-Za-z0-9_-]{30,64}$/;
const TELEGRAM_CHAT = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

export interface AddressInput {
  readonly url?: string | undefined;
  readonly token?: string | undefined;
  readonly chat_id?: string | undefined;
}

function webhookAddress(kind: "slack" | "discord", raw: string | undefined): string | null {
  const url = raw === undefined ? null : URL.parse(raw);
  if (url === null || url.protocol !== "https:" || url.hostname !== TARGET_HOSTS[kind]) return null;
  if (url.port !== "" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return null;
  }
  return WEBHOOK_PATH[kind].test(url.pathname) ? url.href : null;
}

/** The text to seal for an address, or null when the address is not one the kind allows. */
export function sealedAddress(kind: TargetKind, input: AddressInput): string | null {
  if (kind !== "telegram") return webhookAddress(kind, input.url);
  const { token, chat_id: chat } = input;
  if (token === undefined || chat === undefined) return null;
  if (!TELEGRAM_TOKEN.test(token) || !TELEGRAM_CHAT.test(chat)) return null;
  return JSON.stringify({ token, chat_id: chat });
}

const SENTENCES: Record<EventGroup | "test", { en: string; ar: string }> = {
  approval_requests: { en: "A post is waiting for approval.", ar: "ينتظر منشور الموافقة." },
  approval_results: { en: "An approval has a new result.", ar: "ظهرت نتيجة جديدة لطلب موافقة." },
  post_failed: { en: "A post failed to publish.", ar: "فشل نشر منشور." },
  post_missed: { en: "A post missed its time.", ar: "فات منشورًا موعده." },
  post_held: { en: "A post is held back.", ar: "هناك منشور محتجز." },
  needs_check: { en: "A post needs a check.", ar: "منشور يحتاج إلى مراجعة." },
  channel_access: { en: "A channel needs attention.", ar: "قناة تحتاج إلى انتباه." },
  feed_stopped: { en: "A feed stopped.", ar: "توقف مصدر." },
  webhooks: { en: "A webhook endpoint was turned off.", ar: "أُوقفت إحدى نقاط استقبال الويبهوك." },
  ai_key: { en: "An AI key was refused.", ar: "رُفض أحد مفاتيح الذكاء الاصطناعي." },
  test: { en: "Test message from Shoutory.", ar: "رسالة اختبار من شاوتوري." },
};

const WHERE = { en: "Open Notifications in Shoutory to see it.", ar: "افتح الإشعارات في شاوتوري لتراه." };

/** What was asked of a post that is already out, where that and not a send failed or ran out of time. */
export type Change = "edit" | "delete";

// Such a failure leaves the post on the channel, so it is not told as a send that failed.
const CHANGES: Partial<Record<EventGroup, Record<Change, { en: string; ar: string }>>> = {
  post_failed: {
    edit: { en: "A change to a published post could not be made.", ar: "تعذّر تعديل منشور بعد نشره." },
    delete: {
      en: "A published post could not be deleted. It is still there.",
      ar: "تعذّر حذف منشور بعد نشره، وما زال هناك.",
    },
  },
  post_missed: {
    edit: { en: "A change to a published post was not tried in time.", ar: "لم يُجرَّب تعديل منشور في وقته." },
    delete: {
      en: "A published post was not deleted in time. It is still there.",
      ar: "لم يُحذف منشور في وقته، وما زال هناك.",
    },
  },
};

/**
 * A fixed sentence in both languages and the link to the app, which the worker has only with an https public origin.
 * Without one, each sentence says where to look.
 */
export function messageText(group: EventGroup | "test", link: string | undefined, change?: Change): string {
  const changed = change === undefined || group === "test" ? undefined : CHANGES[group]?.[change];
  const { en, ar } = changed ?? SENTENCES[group];
  if (link !== undefined) return `${en}\n${ar}\n${link}`;
  return group === "test" ? `${en}\n${ar}` : `${en} ${WHERE.en}\n${ar} ${WHERE.ar}`;
}

/** The link of a message: only an https origin gives one, never a relative or plain-http address. */
export function appLink(origin: string | undefined, workspaceId: string): string | undefined {
  return origin?.startsWith("https://")
    ? `${origin.replace(/\/+$/, "")}/w/${workspaceId}/notifications`
    : undefined;
}

const JSON_HEADERS = { "content-type": "application/json" } as const;
// Every request leaves with the limits of the hardened helper: nothing is followed, ten seconds, 64 KiB back.
const LIMITS = { followRedirects: false, timeoutMs: 10_000, maxBytes: 65_536 } as const;

/** The request of one message to one target; the secret is opened by the caller and goes nowhere but into it. */
export function requestFor(kind: TargetKind, secret: string, text: string): EgressRequest {
  if (kind === "telegram") {
    const { token, chat_id: chat } = JSON.parse(secret) as { token: string; chat_id: string };
    return {
      ...LIMITS,
      url: `https://${TARGET_HOSTS.telegram}/bot${token}/sendMessage`,
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ chat_id: chat, text, link_preview_options: { is_disabled: true } }),
    };
  }
  const body = kind === "slack" ? { text } : { content: text, allowed_mentions: { parse: [] } };
  return { ...LIMITS, url: secret, method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) };
}
