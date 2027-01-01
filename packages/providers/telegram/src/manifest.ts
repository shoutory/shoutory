import { manifestSchema } from "@shoutory/provider-sdk/manifest";

// Docs only until a live run records the answers: every number is what the cited page says and none was measured.
const BOT_API = "https://core.telegram.org/bots/api";
const CHECKED = "2026-11-27";

export const telegramManifest = manifestSchema.parse({
  id: "telegram",
  displayName: "Telegram",
  lifecycle: "beta",
  auth: {
    method: "bot_token",
    // core.telegram.org/bots/features#botfather (read 2026-12-27).
    secretSource: {
      en: "In Telegram, open a chat with @BotFather, send /newbot and follow its questions. It gives you the token.",
      ar: "في Telegram، افتح محادثة مع ‎@BotFather‎ وأرسل ‎/newbot‎ وأجب عن أسئلته، فيعطيك رمز البوت.",
    },
  },
  scopes: [],
  capabilities: ["text", "image", "video", "edit", "delete", "thread", "first_comment"],
  // A mention is `@username`, a `mention` entity of a message (core.telegram.org/bots/api#messageentity, read
  // 2026-12-02). VERIFY: the sendMessage text rule for a username that names no member; no user search exists to look
  // one up.
  mentionSyntax: {
    template: "@{handle}",
    source: "https://core.telegram.org/bots/api#messageentity",
    checked: "2026-12-02",
  },
  // A send has no id to look for after a lost answer, so an unknown outcome is never sent again.
  readBackMode: "E",
  idempotency: { mechanism: "none", keyWindowSeconds: 0, resendAfterUnknown: "read_back_only" },
  retrySafety: { prepare: "safe", commit: "never", readBack: "safe", edit: "safe", delete: "safe" },
  // About one message a second to a chat and 20 a minute to a group (core.telegram.org/bots/faq, read 2026-11-27). The
  // 30 a second a bot may send overall has no bucket key here, so a 429 pauses instead.
  rateLimits: [
    { name: "chat_second", scope: "chat", key: "chat", max: 1, windowSeconds: 1 },
    { name: "chat_minute", scope: "chat", key: "chat", max: 20, windowSeconds: 60 },
  ],
  // `deleteMessage` removes a message within 48 hours (core.telegram.org/bots/api#deletemessage, read 2026-11-27).
  actionWindows: { delete: 172_800 },
  egressHosts: ["api.telegram.org"],
  // A follow-up is a reply to the message before it (core.telegram.org/bots/api#replyparameters, read 2026-12-23).
  followUpRoles: ["thread_reply", "first_comment"],
  // A send carries its files, so the commit call gets the most a stopping worker can wait for, inside its lease and
  // the in-flight limit.
  leaseSeconds: { prepare: 30, commit: 180, readBack: 30, edit: 60, delete: 60 },
  callTimeoutSeconds: 100,
  uploadTimeoutSeconds: 120,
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
  // VERIFY: the page says "characters after entities parsing" and measures entities in UTF-16 code units
  // (core.telegram.org/bots/api#sendmessage, read 2026-11-27) but never names the unit; UTF-16 is the strictest reading.
  counting: { unit: "utf16" },
  apiAccess: "official",
  apiVersions: [],
  // VERIFY: the page does not list the image types sendPhoto takes; these are the ones it shows in its examples. A GIF
  // goes out as an animation, and Telegram plays MPEG4 video (other formats may arrive as a document).
  mediaTypes: ["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4"],
  // Only a GIF goes out by `sendAnimation`; a moving WebP goes by `sendPhoto`, under a photo's limits.
  animationTypes: ["image/gif"],
  limits: {
    textLength: { value: 4096, source: `${BOT_API}#sendmessage`, checked: CHECKED },
    captionLength: { value: 1024, source: `${BOT_API}#sendphoto`, checked: CHECKED },
    mediaMaxCount: { value: 10, source: `${BOT_API}#sendmediagroup`, checked: CHECKED },
    // "up to 50 MB" for a video and for an animation. The page does not say whether an MB is 10^6 or 2^20 bytes, and
    // the smaller reading is the one taken.
    videoMaxBytes: { value: 50_000_000, source: `${BOT_API}#sendvideo`, checked: "2026-12-23" },
    animatedMaxBytes: { value: 50_000_000, source: `${BOT_API}#sendanimation`, checked: "2026-12-23" },
    videoMaxCount: { value: 1, source: `${BOT_API}#sendmediagroup`, checked: "2026-12-23" },
    // An animation cannot be part of an album: sendMediaGroup takes none.
    mediaMaxCountWithAnimation: { value: 1, source: `${BOT_API}#sendmediagroup`, checked: "2026-12-23" },
    // "10 MB max size for photos" by multipart upload, 5 MB by URL
    // (core.telegram.org/bots/api#sending-files, read 2026-11-27). The page does not say whether an MB is 10^6 or 2^20
    // bytes; the smaller reading is the one taken, and a photo over it is sent as a smaller copy.
    imageMaxBytes: { value: 10_000_000, source: `${BOT_API}#sending-files`, checked: CHECKED },
    // A photo's width and height "must not exceed 10000 in total", and its ratio "must be at most 20" (sendPhoto).
    imageMaxSideSum: { value: 10_000, source: `${BOT_API}#sendphoto`, checked: "2026-12-23" },
    imageMaxRatio: { value: 20, source: `${BOT_API}#sendphoto`, checked: "2026-12-23" },
    // No method takes a description of a file, so none is carried.
    altTextLength: { value: 0, source: `${BOT_API}#sendphoto`, checked: "2026-12-23" },
  },
  // A caption stands below its media and a link preview below its text unless a send says otherwise (#sendphoto,
  // #linkpreviewoptions). Not stated, so left out: how an album is laid out and whether a channel's bubble has an avatar.
  look: {
    frame: "bubble",
    order: ["head", "media", "text", "card"],
    media: { most: { value: 10, source: `${BOT_API}#sendmediagroup`, checked: "2026-12-30" } },
    card: { place: "below_text", only_without_media: true },
  },
});
