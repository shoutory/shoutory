import { forms, MIN_SWEEP_LENGTH, REDACTED, sweeper } from "./scrubber.js";

// A provider that returns an identifier under another name is added here, with a test row.
export const IDENTIFIER_FIELDS: readonly string[] = [
  "id",
  "uri",
  "cid",
  "did",
  "handle",
  "rkey",
  "chat_id",
  "message_id",
  "message_thread_id",
  "channel_id",
  "guild_id",
  "webhook_id",
  "account_id",
  "in_reply_to_id",
  "username",
  "domain",
  "acct",
  "first_name",
  "last_name",
  "title",
  "display_name",
  "displayName",
  "note",
  "avatar",
  "header",
  // Telegram: a file, a thumbnail, an album, a chat's picture, and what leads into a chat.
  "file_id",
  "file_unique_id",
  "small_file_id",
  "small_file_unique_id",
  "big_file_id",
  "big_file_unique_id",
  "media_group_id",
  "linked_chat_id",
  "invite_link",
];

export interface PlaceholderMap {
  /** A value from a credential file or argument. */
  add(value: string): void;
  /** Adds the value of every identifier field found anywhere in a parsed answer. */
  learn(value: unknown): void;
  /** Replaces identifier fields of a JSON text by name, then every mapped value in any form. */
  redact(text: string): string;
  /** Replaces every mapped value in any form, whatever holds it. */
  sweep(text: string): string;
  /**
   * Throws, without naming the value, when a string or a key of the text still holds a mapped value in any encoding.
   * A string of JSON is read as what it holds, and a key of the fixed list may hold one.
   */
  refuseIfHolding(text: string): void;
}

const LOWER_CASE_FIELDS = new Set(IDENTIFIER_FIELDS.map((field) => field.toLowerCase()));
const isIdentifierField = (name: string) => LOWER_CASE_FIELDS.has(name.toLowerCase());

// A number stays a number, so the comparer still sees the same type.
function redactFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactFields);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, member]) => {
      if (!isIdentifierField(name)) return [name, redactFields(member)];
      if (typeof member === "number") return [name, 0];
      return [name, typeof member === "string" ? REDACTED : redactFields(member)];
    }),
  );
}

function valuesOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(valuesOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([name, member]) =>
    isIdentifierField(name) && (typeof member === "string" || typeof member === "number")
      ? [String(member)]
      : valuesOf(member),
  );
}

// The sweep covers the usual encodings; the refusal also checks the ones an answer is unlikely to echo.
const refusalForms = (value: string) => [
  ...forms(value),
  Buffer.from(value).toString("hex").toUpperCase(),
  encodeURIComponent(encodeURIComponent(value)),
];

// A chat may be titled like a member of an answer, so these keys say nothing about it: a recording's own envelope, the
// headers of the recorded answers and the members they hold. Any other key that holds a mapped value refuses the run.
const OWN_KEYS: ReadonlySet<string> = new Set(
  [
    "origin exchanges scenarios request response method url headers body status",
    "access-control-allow-methods access-control-allow-origin access-control-expose-headers alt-svc authorization",
    "cache-control cf-cache-status cf-ray content-length content-security-policy content-type date dpop dpop-nonce",
    "etag last-modified nel ratelimit-limit ratelimit-policy ratelimit-remaining ratelimit-reset report-to",
    "reporting-endpoints retry-after server set-cookie strict-transport-security user-agent vary via www-authenticate",
    "x-content-type-options x-discord-features x-powered-by x-ratelimit-bucket x-ratelimit-limit",
    "x-ratelimit-remaining x-ratelimit-reset x-ratelimit-reset-after x-ratelimit-scope",
    // Discord
    "allowed_mentions application_id attachments author avatar bot channel_id clan code components content",
    "content_scan_version content_type description discriminator edited_timestamp embeds filename flags global_name",
    "guild_id id mention_everyone mention_roles mentions message name parse pinned primary_guild proxy_url",
    "public_flags size timestamp title token tts type username webhook_id",
    // Telegram
    "caption chat chat_id date document duration edit_date file_id file_name file_size file_unique_id height",
    "media_group_id message_id mime_type ok parse_mode photo result sender_chat text thumb thumbnail video width",
    // Bluesky
    "$link $type blob cid collection commit createdAt error mimeType record ref repo rev rkey uri validationStatus",
    "value",
    // Mastodon
    "@1x @2x about accept-ranges account accounts acct active_month age api_versions app_registration_endpoint",
    "application approval_required authorization_endpoint automatic avatar_description avatar_static blurhash",
    "bookmarked card characters_reserved_per_url client_id client_secret client_secret_expires_at",
    "code_challenge_methods_supported collections configuration contact created_at current_user de",
    "description_limit discoverable display_name domain edited_at email emojis enabled error es favourited",
    "favourites_count feature_approval featured fields filtered followers_count following_count fr group",
    "hashtag_feeds header header_description header_static hide_collections hint icon idempotency-key",
    "image_matrix_limit image_size_limit in_reply_to_account_id in_reply_to_id indexable issuer language",
    "languages last_status_at limited_federation live_feeds local locked manual mastodon max_avatar_description_length",
    "max_characters max_characters_per_option max_description_length max_display_name_length max_expiration",
    "max_featured_tags max_header_description_length max_items max_media_attachments max_name_length",
    "max_note_length max_options max_pinned_statuses max_profile_fields media_attachments mentions min_age",
    "min_expiration muted nl noindex note oauth pinned polls poll privacy_policy profile_field_name_limit",
    "profile_field_value_limit prompt_values_supported public_key quote quote_approval quotes_count",
    "reason_required reblog reblogged reblogs_count redirect_uri redirect_uris referrer-policy registrations",
    "remote replies_count response_modes_supported response_types_supported revocation_endpoint roles ru",
    "rules scopes scopes_supported sensitive service_documentation show_featured show_media show_media_replies",
    "source_url spoiler_text src statuses statuses_count streaming supported_mime_types tagged_collections tags",
    "terms_of_service timelines_access title token_endpoint token_endpoint_auth_methods_supported translation",
    "translations trending_link_feeds uri usage userinfo_endpoint users vapid verified_at versions visibility",
    "grant_types_supported video_frame_rate_limit video_matrix_limit video_size_limit website wrapstodon",
    "x-cache x-cache-hits x-frame-options x-ratelimit-limit x-request-id x-runtime x-served-by x-timer",
    "x-xss-protection",
  ].flatMap((line) => line.split(" ")),
);

/** Every string, number and key of a parsed recording; a string of JSON, such as a body, is read as what it holds. */
function partsOf(value: unknown): string[] {
  if (typeof value === "string") {
    const inner = parseObject(value);
    return inner === undefined ? [value] : partsOf(inner);
  }
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) return value.flatMap(partsOf);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, member]) => [
    ...(OWN_KEYS.has(key) ? [] : [key]),
    ...partsOf(member),
  ]);
}

function parseObject(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function createPlaceholderMap(): PlaceholderMap {
  const values = new Set<string>();
  const add = (value: string) => {
    if (value.length >= MIN_SWEEP_LENGTH) values.add(value);
  };
  return {
    add,
    learn(value) {
      for (const found of valuesOf(value)) add(found);
    },
    redact(text) {
      const parsed = parseObject(text);
      const structural = parsed === undefined ? text : JSON.stringify(redactFields(parsed));
      return sweeper([...values])(structural);
    },
    sweep: (text) => sweeper([...values])(text),
    refuseIfHolding(text) {
      // The placeholder is our own word, so a mapped value found inside it names nobody.
      const parts = partsOf(text).map((part) => part.split(REDACTED).join("\n"));
      for (const value of values) {
        if (refusalForms(value).some((form) => parts.some((part) => part.includes(form))))
          throw new Error("the recording still holds a mapped value; nothing was written");
      }
    },
  };
}
