import { manifestSchema } from "@shoutory/provider-sdk/manifest";

// Docs only until a live run records the answers: every number is what the cited page says and none was measured.
const POST_LEXICON =
  "https://github.com/bluesky-social/social-app/blob/main/lexicons/app/bsky/feed/post.json";
const IMAGES_LEXICON =
  "https://github.com/bluesky-social/social-app/blob/main/lexicons/app/bsky/embed/images.json";
const CHECKED = "2026-11-27";
const VIDEO_LEXICON = "https://github.com/bluesky-social/bsky/blob/main/lexicons/app/bsky/embed/video.json";
// The official app's own limit (src/lib/constants.ts, `VIDEO_MAX_DURATION_MS`); the lexicon states none.
const APP_LIMITS = "https://github.com/bluesky-social/social-app/blob/main/src/lib/constants.ts";
const video = (value: number, source = VIDEO_LEXICON) => ({ value, source, checked: "2026-12-23" });

export const blueskyManifest = manifestSchema.parse({
  id: "bluesky",
  displayName: "Bluesky",
  lifecycle: "beta",
  auth: { method: "oauth2_pkce" },
  scopes: ["atproto", "transition:generic"],
  capabilities: ["text", "image", "video", "thread", "first_comment", "delete", "refresh", "link_card"],
  // `uploadBlob` takes any image and the video embed only mp4.
  mediaTypes: ["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4"],
  // The text holds `@handle` and the adapter turns it into a mention facet (the rich text guide, read 2026-12-03 at the
  // address below after it moved from docs.bsky.app, says a mention marks a byte range of the text and names the account
  // by its DID); there is no lookup yet.
  mentionSyntax: {
    template: "@{handle}",
    source: "https://bsky.network/docs/about-bluesky-content/post-richtext/",
    checked: "2026-12-03",
  },
  readBackMode: "A",
  // The record key is chosen by the client, so a lost answer is settled by reading that key back (what a repeated key does is not yet measured).
  idempotency: { mechanism: "natural_key", keyWindowSeconds: 0, resendAfterUnknown: "read_back_only" },
  retrySafety: { prepare: "safe", commit: "read_back_first", readBack: "safe", delete: "safe" },
  // 5,000 points per hour and 3 points per created record (docs.bsky.app rate limits): 1,666 creates.
  rateLimits: [{ name: "writes", scope: "account", key: "account", max: 1666, windowSeconds: 3600 }],
  actionWindows: {},
  egressHostSource: "open",
  followUpRoles: ["thread_reply", "first_comment"],
  filesInPrepare: true,
  leaseSeconds: { prepare: 60, commit: 120, readBack: 60, delete: 60 },
  callTimeoutSeconds: 30,
  uploadTimeoutSeconds: 120,
  // VERIFY at a live run: no official figure for how long a video is processed.
  maxProcessingSeconds: 1800,
  retryAfterMaxSeconds: 900,
  dispatchMarginSeconds: 300,
  dailyCheck: true,
  maxInFlightSeconds: 60,
  readBackGapSeconds: 30,
  maxAttempts: 5,
  unverifiedHorizonDays: 30,
  clockSkewSeconds: 120,
  concurrency: 4,
  refreshErrorMap: { invalid_grant: "revoked" },
  absentAnswers: [{ status: 404 }],
  counting: { unit: "graphemes" },
  apiAccess: "official",
  apiVersions: [],
  limits: {
    textLength: { value: 300, source: POST_LEXICON, checked: CHECKED },
    textBytes: { value: 3000, source: POST_LEXICON, checked: CHECKED },
    mediaMaxCount: { value: 4, source: IMAGES_LEXICON, checked: CHECKED },
    imageMaxBytes: { value: 2_000_000, source: IMAGES_LEXICON, checked: CHECKED },
    videoMaxBytes: video(300_000_000),
    videoMaxDurationMs: video(600_000, APP_LIMITS),
    // A post holds one embed: one video, or up to four images.
    videoMaxCount: video(1),
    mediaMaxCountWithVideo: video(1),
  },
  // Not stated, so left out: the shape of a lone picture, whether several stand as tiles or slides, and the card's layout.
  look: {
    frame: "column",
    order: ["head", "text", "media", "card"],
    avatar: { shape: "round" },
    media: { most: { value: 4, source: IMAGES_LEXICON, checked: "2026-12-30" } },
    card: { only_without_media: true },
  },
});
