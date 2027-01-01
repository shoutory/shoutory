import { manifestSchema } from "@shoutory/provider-sdk/manifest";

// Docs only until a live run records the answers: every number is what the cited page says and none was measured.
const WEBHOOK_DOCS = "https://docs.discord.com/developers/resources/webhook";
const MESSAGE_DOCS = "https://docs.discord.com/developers/resources/message";
const CHECKED = "2026-11-27";
const EMBED_DOCS = `${MESSAGE_DOCS}#embed-object-embed-limits`;

export const discordManifest = manifestSchema.parse({
  id: "discord",
  displayName: "Discord",
  lifecycle: "beta",
  auth: {
    method: "webhook_url",
    // The menu and button names: https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks
    secretSource: {
      en: 'In Discord, edit the channel, open Integrations, then Webhooks. Make a webhook and press "Copy Webhook URL".',
      ar: "في Discord، عدّل القناة وافتح Integrations ثم Webhooks. أنشئ ويبهوك واضغط «Copy Webhook URL».",
    },
  },
  scopes: [],
  capabilities: ["text", "image", "video", "edit", "delete", "thread"],
  // A send has no id to look for after a lost answer, so an unknown outcome is never sent again.
  readBackMode: "E",
  idempotency: { mechanism: "none", keyWindowSeconds: 0, resendAfterUnknown: "read_back_only" },
  retrySafety: { prepare: "safe", commit: "never", readBack: "safe", edit: "safe", delete: "safe" },
  // VERIFY: no page read gives a number; the docs say to read the headers. This is a conservative guess for one webhook.
  rateLimits: [{ name: "webhook", scope: "webhook", key: "webhook", max: 5, windowSeconds: 2 }],
  actionWindows: {},
  // Other hosts join after a live check (the first two are the ones the docs name).
  egressHosts: ["discord.com", "discordapp.com"],
  // A webhook cannot reply (docs.discord.com/developers/resources/webhook, read 2026-12-23): a part is a follow-up
  // message in the same channel, and there is no first comment apart from it.
  followUpRoles: ["thread_reply"],
  followUpsAreMessages: true,
  // The files travel in the commit request, which gets the most a stopping worker can wait for: 100 seconds allows
  // about 0.25 MiB per second for a 25 MiB request.
  leaseSeconds: { prepare: 30, commit: 180, readBack: 30, edit: 60, delete: 60 },
  callTimeoutSeconds: 100,
  uploadTimeoutSeconds: 120,
  // One embed, read from the settings of the post; an empty one is left out.
  providerDefault: { embed_title: "", embed_text: "", embed_link: "" },
  settingsText: {
    embed_title: { max: 256 },
    embed_text: { max: 4096 },
    // Our own bound: the page states none for a URL.
    embed_link: { max: 2048, link: true },
  },
  retryAfterMaxSeconds: 900,
  dispatchMarginSeconds: 300,
  dailyCheck: true,
  maxInFlightSeconds: 180,
  readBackGapSeconds: 30,
  maxAttempts: 5,
  unverifiedHorizonDays: 30,
  clockSkewSeconds: 120,
  concurrency: 4,
  refreshErrorMap: {},
  absentAnswers: [],
  // The docs say "characters" without a rule; a live send of 1001 emoji (2002 UTF-16 units) was taken on 2026-12-29.
  // VERIFY: whether a grapheme of several code points counts once is not measured; counting each is the stricter reading.
  counting: { unit: "codepoints" },
  apiAccess: "official",
  apiVersions: [],
  limits: {
    textLength: { value: 2000, source: `${WEBHOOK_DOCS}#execute-webhook`, checked: CHECKED },
    // VERIFY: the embed limits are counted as the text is, in code points; no live send has measured an embed.
    embedTitleMax: { value: 256, source: EMBED_DOCS, checked: "2026-12-27" },
    embedDescriptionMax: { value: 4096, source: EMBED_DOCS, checked: "2026-12-27" },
    // The sum of every text of every embed of one message.
    embedTextMax: { value: 6000, source: EMBED_DOCS, checked: "2026-12-27" },
    imageMaxBytes: {
      value: 20_971_520,
      source: "https://docs.discord.com/developers/reference",
      checked: CHECKED,
    },
    // The same page: the upload limit applies to each file, whatever its type.
    videoMaxBytes: {
      value: 20_971_520,
      source: "https://docs.discord.com/developers/reference",
      checked: "2026-12-23",
    },
    // VERIFY: no page read states a file count; ten is Discord's known limit until a live check shows it.
    mediaMaxCount: { value: 10, source: MESSAGE_DOCS, checked: "2026-12-23" },
    videoMaxCount: { value: 1, source: MESSAGE_DOCS, checked: "2026-12-23" },
    // VERIFY: stated for create-message; an execute-webhook request is assumed to share it until a live check.
    requestMaxBytes: { value: 26_214_400, source: MESSAGE_DOCS, checked: CHECKED },
    altTextLength: { value: 1024, source: MESSAGE_DOCS, checked: "2026-12-23" },
  },
  // Not stated, so left out: whether text stands above the files, how many files are shown and in what grid, and how an
  // embed is laid out.
  look: {
    frame: "message",
    avatar: { shape: "round" },
  },
});
